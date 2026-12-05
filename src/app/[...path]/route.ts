import { NextRequest } from "next/server";
import { notFoundDocument } from "@/app/_components/notFoundPage";
import { RELAY_TOKEN, statsEnabled } from "@/lib/config";
import { authenticateRelayToken, looksLikeKey, readRelayKey, touchKey } from "@/lib/keys";
import { hitRateLimit } from "@/lib/ratelimit";
import { forward, tooManyRequests } from "@/lib/forward";

// Vercel Hobby 上限 5 分钟
export const maxDuration = 300;
export const dynamic = "force-dynamic";

/**
 * 这个文件现在只剩**两道**：认钥匙、把请求交给 forward()。
 *
 * 2026-12 「站内网页对话」要复用转发核心，于是 `extractToken` 之后的全部逻辑
 * （限流 → 额度闸门 → 上游密钥 → body 解析 → fetch → 记账 → 返回）
 * 整段搬进了 `src/lib/forward.ts`，两个入口共用那一份实现。
 * **搬的是位置，不是逻辑**：搬家时一行逻辑没重写，注释也原样带过去了。
 *
 * 留在这里的是「这个请求有没有资格进转发核心」：
 *   - 从 Authorization / URL 首段里找出 relay 密钥（extractToken）；
 *   - 认不出时：OPTIONS 预检回 204、失败计数超了回 429、浏览器找网页回 404 页面、其余 401；
 *   - 认出来之后：forward(identity, req)，响应原样返回。
 *
 * 别把计费 / 记账相关的逻辑往这里搬回来——`forward()` 是**唯一记账入口**
 * （见 forward.ts 文件头第 2 条）。
 */

/**
 * 无效密钥的失败次数上限（次 / 分钟，全局一个桶）。
 *
 * 这一条**故意仍用进程内计数**（`hitRateLimit`）：这是攻击者最容易打的路径，
 * 每次失败都写一次数据库等于帮对方放大攻击，还会把限流本身变成数据库的负担。
 * 代价是多实例时实际放行量 ≈ 实例数 × 100，这个取舍见 ratelimit.ts 文件头。
 * （已验证密钥的 300 次/分钟那道闸在 forward.ts 里，用的是数据库共享计数。）
 */
const INVALID_KEY_RATE_PER_MINUTE = 100;

/**
 * 这次请求是不是「浏览器在找一个网页」，而不是「程序在调接口」？
 *
 * 起因：这个 catch-all 路由几乎吃掉了所有没人认领的路径，以前一律回
 * `{"error":"invalid or missing relay key"}` 的 401，于是用户手滑打错个网址，
 * 屏幕上就是一坨白色 JSON——看着像站点挂了。
 *
 * 判定只认两个信号，都必须是「一看就是浏览器」的：
 *   1. Accept 头里明确声明要 HTML（浏览器地址栏直接访问就是这个值），且
 *      **不**把 JSON 排在前面——OpenAI 兼容客户端一般发 Accept: application/json；
 *   2. 不带 Authorization 头。带了就说明是程序在调接口，哪怕它 Accept 写了 HTML
 *      也按接口处理：它期待的是能解析的错误体。
 *
 * 注意这里**不**改变鉴权结果的语义：认成网页时也不许放行，只是把 401 换成 404 页面。
 * 真正的门在下面 extractToken，没变。
 *
 * 代价认清楚：探测者从此能靠「回 HTML 还是回 JSON」区分「浏览器在找网页」
 * 和「API 调用被拒」。但这两种请求本来就长得不一样（Accept / Authorization 就摆在头上），
 * 区分它们不泄露任何密钥或内部路径，是值得的取舍。
 */
function wantsHtml(req: NextRequest): boolean {
  if (req.headers.get("authorization")) return false;
  const accept = (req.headers.get("accept") ?? "").toLowerCase();
  if (!accept.includes("text/html")) return false;
  // "application/json, text/html" 这种 JSON 优先的仍按接口处理
  const jsonAt = accept.indexOf("application/json");
  const htmlAt = accept.indexOf("text/html");
  return jsonAt === -1 || jsonAt > htmlAt;
}

/**
 * 渲染 404 页面（浏览器找网页时用）。
 *
 * 直接拿 _components/notFoundPage.ts 里的完整 HTML 文档回出去——
 * 和 app/not-found.tsx 是同一份内容，改一处两边一起变。
 *
 * 为什么不用 React 渲染：route handler 里引用 react-dom/server 会被
 * Next 直接拒绝构建，那边的报错写得明白。纯字符串这条路没有这个限制。
 */
function htmlNotFound(): Response {
  return new Response(notFoundDocument(), {
    status: 404,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

/** 鉴权结果：keyId / userId 是命中库里的哪把密钥、属于谁（全局令牌时为 null） */
interface Authz {
  ok: boolean;
  segs: string[];
  keyId: number | null;
  userId: number | null;
}

/**
 * 找调用方的 relay 密钥，来源只有两个，优先级从上到下：
 *   1. `Authorization: Bearer sk-oly-*` —— 标准写法（见 keys.ts 的 readRelayKey）
 *   2. URL 首段 `sk-oly-xxx/v1/...` —— 老 curl 用法，转发时把这段扣掉
 *
 * 旧的自定义头 `X-Relay-Key` 已经取消、**不再认**（2026-12-01 换回标准 Authorization）。
 * 它出现的原因已经没了：以前 Authorization 要被原样透传给上游，所以被占用；
 * 现在上游密钥由服务端配置、那个头不转发，正好空出来给 relay 密钥用。
 *
 * 别把「这里读 Authorization」误会成「Authorization 会透传给上游」：
 * 鉴权只是取值，转发前那个头会被整个丢掉再换成上游密钥（见下面的 headers 组装）。
 *
 * 令牌分两种：
 *   - sk-oly-* 密钥：查 relay_keys，只有 active 才放行，并记下 key_id 用于记账
 *   - RELAY_TOKEN（全局令牌）：环境变量里配了才认；线上这个变量会被删掉，
 *     空串时这里直接跳过，绝不能因此放行任何人
 */
async function extractToken(req: NextRequest, segs: string[]): Promise<Authz> {
  const headerToken = (readRelayKey(req.headers) ?? "").trim();
  const pathToken = segs[0]?.trim() ?? "";

  const candidates: { token: string; fromPath: boolean }[] = [];
  if (headerToken) candidates.push({ token: headerToken, fromPath: false });
  // 首段只有当它确实是 sk-oly-* 密钥（或正好是配了的全局令牌）时才当令牌看，
  // 否则 /v1/models 里的 "v1" 也会被误当成令牌
  const pathIsKey = pathToken.startsWith("sk-oly-");
  const pathIsGlobal = RELAY_TOKEN !== "" && pathToken === RELAY_TOKEN;
  if (pathIsKey || pathIsGlobal) candidates.push({ token: pathToken, fromPath: true });

  for (const { token, fromPath } of candidates) {
    const cleaned = fromPath ? segs.slice(1) : segs;

    // 全局令牌优先判断：它只认环境变量里的那一把
    if (RELAY_TOKEN && token === RELAY_TOKEN) {
      return { ok: true, segs: cleaned, keyId: null, userId: null };
    }

    // 用户密钥：长得像才查库，省掉一次无谓的请求
    if (looksLikeKey(token) && statsEnabled()) {
      try {
        const hit = await authenticateRelayToken(token);
        if (hit) {
          // last_used_at 不阻塞转发：写失败只是少个时间戳
          touchKey(hit.keyId);
          return { ok: true, segs: cleaned, keyId: hit.keyId, userId: hit.userId };
        }
      } catch (e) {
        // 查库失败按「鉴权不通过」处理：宁可拒绝，也不能让一个没验证过的令牌过闸
        console.error("[relay] 校验密钥失败:", (e as Error).message);
      }
    }
  }

  return { ok: false, segs, keyId: null, userId: null };
}

/**
 * 薄壳：认钥匙 → 交给 forward()。
 *
 * `req` 必须**原样**传进去（不要重包成普通 Request）：forward() 要读
 * `new URL(req.url).search` 拼上游地址，也依赖 Headers 的实现行为。
 *
 * 这里不传 `opts`：API 入口保持老行为（任何模型都能调、按密钥限流）。
 * 模型白名单和按用户的限流桶是**网页入口**（`/api/chat`）的事。
 */
async function handle(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  const { path } = await ctx.params;
  const { ok: authorized, segs, keyId, userId } = await extractToken(req, path ?? []);

  if (!authorized) {
    // 浏览器的 CORS 预检故意不带鉴权头（也不该带）。这里直接回空的 204，
    // 让预检通过；不转发上游、不写库。
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204 });
    }
    // 无效密钥计数：OPTIONS 预检不计数（它本来就不带密钥，线上浏览器会先打一次），
    // 其余一律记一笔。超了就 429——文案还是那句 401 的，免得给探测者额外信号。
    // **这里保持内存计数**：这是攻击者最容易打的路径，每次失败都写库会帮对方放大攻击。
    const bad = hitRateLimit("relay:invalid-key", INVALID_KEY_RATE_PER_MINUTE);
    if (!bad.allowed) return tooManyRequests(bad.resetInSeconds);

    // 浏览器在找网页（地址栏直接访问 / 打错网址）：给 404 页面，
    // 别再甩一坨 JSON 出去。接口调用方仍然走下面原来的 401。
    // 状态码用 404 而不是 401：「这个地址没有东西」对浏览器是准确的说法。
    // （顺带一提：本路由的 401 不带 WWW-Authenticate，所以其实不会触发
    //   浏览器的登录弹窗；真正的问题是纯 JSON 在浏览器里没法看。）
    if (wantsHtml(req)) return htmlNotFound();

    return Response.json({ error: "invalid or missing relay key" }, { status: 401 });
  }

  return forward({ segs, keyId, userId }, req);
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
export const HEAD = handle;
export const OPTIONS = handle;
