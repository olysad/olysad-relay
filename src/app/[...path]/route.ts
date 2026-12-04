import { NextRequest, after } from "next/server";
import { notFoundDocument } from "@/app/_components/notFoundPage";
import { RELAY_TOKEN, relayTarget, statsEnabled } from "@/lib/config";
import { CHAT_PATH, trackCall } from "@/lib/usage";
import { teeForUsage, usageFromJson, type SSEUsage } from "@/lib/stream";
import { authenticateRelayToken, looksLikeKey, readRelayKey, touchKey } from "@/lib/keys";
import { getUpstreamKey } from "@/lib/settings";
import { getCustomHeaders } from "@/lib/headers";
import { invalidateSpent, isOverLimit, limitOfUser, spentByUser } from "@/lib/quota";
import { estimateCostUsd } from "@/lib/pricing";
import { hitRateLimit, hitRateLimitShared } from "@/lib/ratelimit";
import { clientIp } from "@/lib/clientIp";

// Vercel Hobby 上限 5 分钟
export const maxDuration = 300;
export const dynamic = "force-dynamic";

/**
 * 请求体上限（字节）。这个路由**不限形状**地转发任意 JSON / 二进制，
 * 不加限制时一次请求就能把整个函数内存（Vercel 512MB）撑爆——
 * 而且 `await req.arrayBuffer()` 是「先全部读进内存再转发」，
 * 攻击者只要发个超大 body 就能白白吃掉一份内存，不需要密钥也能试着打。
 *
 * 30MB 覆盖真实的对话请求绰绰有余：文本 + 几张 base64 图片，
 * OpenAI 的单条消息上限在几十 MB 以内。先看 Content-Length 早退，
 * 缺了这个头（分块传输）就在读到超限时中断。
 */
const MAX_BODY_BYTES = 30 * 1024 * 1024;

/**
 * 这次调用要不要写一个「估算占位金额」。
 *
 * 只在同时满足下面几条时才估：
 *   - 状态码 < 400（失败调用没有消耗，不该占用限额）；
 *   - prompt / completion token 都没拿到（有真值就交给正常结算，别用粗估覆盖）；
 *   - 路径是对话接口（`usage.ts` 的 `CHAT_PATH`）。
 * 金额用 estimateCostUsd 按字节数粗估，模型没单价就返回 null（不写这一列）。
 * **只写 estimated_usd，绝不写 cost_usd**：粗估只用来占限额，正式金额由结算流程定。
 */
async function estimateForRow(args: {
  path: string;
  status: number;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  promptBytes: number;
  completionBytes: number;
}): Promise<number | null> {
  if (args.status >= 400) return null;
  if (args.promptTokens != null || args.completionTokens != null) return null;
  if (args.path !== CHAT_PATH) return null;
  // 字节封顶：带图请求的 base64 会让 body 暴涨（5MB 图 ≈ 125 万 token），
  // 不封顶的话一次估算就能把用户永久顶到 402。64KB 只覆盖普通文本对话的占位，
  // 不是精确计费；真实金额仍由管理员刷新账单时的 delta 决定。
  const MAX_EST_BYTES = 64 * 1024;
  const promptBytes = Math.min(Math.max(0, args.promptBytes), MAX_EST_BYTES);
  const completionBytes = Math.min(Math.max(0, args.completionBytes), MAX_EST_BYTES);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // 估算要查单价表，Supabase 慢的时候不能拖住写库（否则连接/记录可能一起丢）。
    // 1 秒拿不到结果就放弃这一列：少个估算只是限额宽松一点，比丢记录好。
    return await Promise.race([
      estimateCostUsd(args.model, promptBytes, completionBytes),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 1000);
      }),
    ]);
  } catch (e) {
    // 估算失败不影响记账本身，缺这一列只是限额少算一点
    console.error("[relay] 估算金额失败:", (e as Error).message);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function tooLarge(): Response {
  return Response.json(
    { error: "request body too large", detail: `请求体不能超过 ${MAX_BODY_BYTES / 1024 / 1024} MB` },
    { status: 413 },
  );
}

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailers", "transfer-encoding", "upgrade", "host", "content-length",
]);

// 不该给上游看的 header。
//   - authorization：**一律不转发**。这个头现在装的是调用方的 relay 密钥（见 keys.ts），
//     上游密钥由服务端从数据库读并现场拼（见下文），所以鉴权完成后整段丢掉，
//     后面再 set 成上游那把——调用方的密钥永远到不了上游。
//   - x-relay-key：已经彻底废弃的旧头。留着这一条只是防御性地把老客户端
//     顺手带上的东西也挡在门外（它本来也不带密钥了，鉴权不认它）。
//   - x-relay-origin-key（2026-12-04）：**本站自己的来源校验凭据**，由 Cloudflare
//     用 Transform Rule 注入，服务端拿它和库里的 origin_verify_key 比对，
//     判定「这个请求确实经过了 CF」（见 lib/clientIp.ts）。
//     **绝不能转发给上游**：它是全站共用的静态密钥，转发一次就等于把它交给第三方；
//     上游（或上游日志）拿到之后，就能在 Vercel 域名上伪造这个头 + 伪造
//     CF-Connecting-IP，让登录 IP 桶按攻击者指定的 IP 计数——等于拆掉这一道防线。
//     同理它也不允许被管理员配成「自定义上游请求头」（见 lib/headers.ts 的 RESERVED）。
// 按原样拼小写比较，来源是 req.headers.forEach 给出的（它已经统一小写）。
const REQUEST_HEADER_DENY = new Set(["x-relay-key", "authorization", "x-relay-origin-key"]);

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
 * 这次转发要用哪把上游密钥。
 *
 * 两种来源，优先级从上到下：
 *   1. 站点配置：管理员在后台存的那把（数据库，AES-256-GCM 加密）。这是默认做法，
 *      调用方带 `Authorization: Bearer sk-oly-*`，上游密钥由服务端补上。
 *   2. 路径里带：`/sk-上游密钥/v1/...`。迁移期兼容老调用方，也方便临时测某把上游密钥。
 *      这里**仍然禁止**从 Authorization 拿上游密钥——那个头已经整个扣掉了。
 *
 * 约定：站点配了上游密钥时，路径里的那段**不认**，免得两把密钥悄悄互相顶替。
 * 站点没配时路径里带才生效：临时用一下行，长期应在后台配好。
 *
 * 这条约定保证：这个网站只用自己的上游密钥，调用方不能拿别的密钥借道。
 * auth = null 表示两处都没有，这次转发直接 503，不往上游打。
 *
 * 首段要先排除掉已知的 API 路径段（v1 / v1beta / api / dashboard），
 * 否则 /v1beta/models 这种会把 "v1beta" 当成密钥吃掉。
 */
const KEY_SEG_RE = /^[A-Za-z0-9._-]{16,}$/;
/** 一看就是接口路径的首段，永远不当密钥 */
const API_SEGMENTS = new Set(["v1", "v1beta", "api", "dashboard"]);

type UpstreamAuth = { mode: "configured" } | { mode: "path"; value: string };

function resolveUpstreamAuth(
  configuredKey: string | null,
  segs: string[],
): { auth: UpstreamAuth | null; segs: string[] } {
  if (configuredKey) return { auth: { mode: "configured" }, segs };

  const first = segs[0];
  if (first && !API_SEGMENTS.has(first) && !first.startsWith("sk-oly-") && KEY_SEG_RE.test(first)) {
    return { auth: { mode: "path", value: first }, segs: segs.slice(1) };
  }
  return { auth: null, segs };
}

/**
 * 转发前的一道「防滥用」闸门。两道，键都**不用 IP**：
 *
 *   1. **已验证密钥的请求频率**（每把密钥）：
 *      300 次 / 分钟。正常对话远到不了，主要是挡住「一把密钥被脚本刷」这种
 *      「一次请求一次 Supabase 查询 + 一次上游调用」的放大攻击。
 *      注意 `spentByUser` 每次都要分页扫一遍金额表，高频调用会把它打爆，
 *      这是最需要挡住的一类滥用。
 *      用 `hitRateLimitShared`：计数在数据库里，多实例共享，阈值才是真的 300。
 *   2. **无效密钥的失败次数**（全局一个桶）：
 *      100 次 / 分钟。挡「拿假密钥狂刷」——每个假密钥都会先过 looksLikeKey，
 *      长得像的就要查一次库；不挡的话，一轮随机串就能把 Supabase 的查询配额烧掉。
 *      **故意仍用进程内计数**（`hitRateLimit`）：这是攻击者最容易打的路径，
 *      每次失败都写一次数据库等于帮对方放大攻击，还会把限流本身变成数据库的负担。
 *      代价是多实例时实际放行量 ≈ 实例数 × 100，这个取舍见 ratelimit.ts 文件头。
 *
 * 一律按「攻击者改不了的东西」做键（密钥 id / 固定桶名），不按 IP——
 * x-forwarded-for 是请求头，可以随便伪造，拿它当键等于把绕过方法直接告诉对方。
 */
const KEY_RATE_PER_MINUTE = 300;
const INVALID_KEY_RATE_PER_MINUTE = 100;

function tooManyRequests(resetInSeconds: number): Response {
  return Response.json(
    { error: "too many requests", detail: `请求太频繁，${resetInSeconds} 秒后再试` },
    { status: 429, headers: { "Retry-After": String(resetInSeconds) } },
  );
}

async function handle(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  const started = Date.now();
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

  // 已通过鉴权：按密钥限流。全局令牌（keyId 为 null）没有密钥 id，用固定桶名，
  // 全站共用一个额度——它本来就该只给服务器间调用用，量很小。
  // 计数在数据库里（hitRateLimitShared），多实例共享同一份额度。
  //
  // **并行块**：限流（RPC 写库）、限额点查、上游密钥、自定义请求头四路同时发车。
  //
  // 改之前这条链是串行的：hitRateLimitShared → Promise.all([limitOfUser,
  // getUpstreamKey, getCustomHeaders]) → spentByUser，等于「1 次 RPC 写库 + 1 次点查
  // + 1 次分页求和」依次排队，首字节白白多等好几轮往返。
  //
  // 改之后挡在转发之前的串行往返（只数「必须等」的轮次）：
  //   - 站点设置（上游密钥 / 自定义请求头）缓存命中：3 轮
  //       = 鉴权 1 + 并行块 1（限流 RPC 与限额点查同批回来）+ spentByUser 1；
  //     改前是 4 轮（鉴权、限流、并行块、spentByUser 各一轮）。
  //   - 站点设置缓存未命中：并行块那一轮要等 getUpstreamKey / getCustomHeaders
  //     各自回库，所以仍是 3 轮，只是该轮里塞了 4 个请求（改前是 1 + 1 + 3 + 1）。
  //   换句话说：轮数靠「合并」省下的是限流那一轮，与缓存是否命中无关；
  //   缓存命中省的是并行块那一轮里的请求个数和等待时间。
  //
  // 限流和额度都放在这一个块里判，**但返回错误的先后顺序一个字没变**：先看 rl（429），
  // 再看额度（402）。并行只是把「谁先算完」变成不定，返回值仍按下面的顺序逐个检查，
  // 所以「同时超限流又超额度」时回的仍然是 429，和改之前一致。
  //
  // spentByUser 能提成 Promise，但不能塞进这个块（见 quota.ts 的 2 秒缓存）：
  // 它只该在「有账号 + 有限额」且限流没拒绝时才查。它读库失败时是 reject（由下面
  // 的 catch 兜成 402），所以**能力上**可以提前启动一个 Promise；但提前启动等于给
  // 「本来会被 429 挡掉」的请求白跑一次全表分页求和（账号没额度时更明显），账面
  // 数字不变、只是白花数据库的钱；而限额结果是同一个块里回来的，提前启动省不下
  // 任何一轮往返。所以保持串行：这多出的 1 轮是判额度无法避免的代价。
  const [rl, limit, configuredKey, customHeaders] = await Promise.all([
    hitRateLimitShared(keyId != null ? `relay:key:${keyId}` : "relay:global", KEY_RATE_PER_MINUTE),
    userId != null ? limitOfUser(userId) : Promise.resolve(null),
    getUpstreamKey(),
    getCustomHeaders(),
  ]);
  // 限流优先于额度：先 429，再到下面判 402
  if (!rl.allowed) return tooManyRequests(rl.resetInSeconds);

  // 额度闸门（判断逻辑与文案原样未动）：这个账号所有密钥累计花掉的钱 >= 管理员设的限额，就暂停服务。
  //
  // 时机是最关键的：「调用前查、调用后才记账」意味着卡在 4.9 / 5 时这一笔仍会放行
  // （账单可能冲到 5.1），从**下一笔**起才回 402。这正是需求里说的「下一次就暂停」。
  //
  // 只在钥匙归到某个账号（userId 有值）时判：全局令牌 / 路径里带密钥的老用法
  // 不归属任何账号，没有额度可言。
  //
  // **没有「不限」这一档了**（2026-12-01）：没设过限额的账号读出来就是 0，也就是一律拦。
  // 所以这里不能像以前那样「限额为 null 就跳过统计」——现在每一笔都要判。
  // 代价是每次转发多两次查询（限额点查 + 金额分页求和），这是拿可用性换钱的取舍，
  // 见 quota.ts 文件头。
  //
  // 查库失败 → limitOfUser 返回 0 → 这里 402。**宁可这一次调用失败，也不能让它白花**。
  if (userId != null && limit !== null) {
    let spent: number;
    try {
      spent = await spentByUser(userId);
    } catch (e) {
      // 读不到已花金额时**不能放行**：和「读不到限额按 0 拦」是同一套取舍。
      // 这条查询现在带 user_id + estimated_usd，失败面比原来大，不能让它冒成 500。
      console.error("[relay] 读取已花金额失败:", (e as Error).message);
      return Response.json(
        {
          error: "usage limit unavailable",
          detail: "额度状态暂时读不到，请稍后再试（这不是你的密钥问题）",
        },
        { status: 402 },
      );
    }
    if (isOverLimit(limit, spent)) {
      return Response.json(
        {
          error: "usage limit exceeded",
          detail:
            limit === 0
              ? "这个账号还没有可用额度（限额为 $0），已暂停服务。请联系管理员分配额度后再用。"
              : `这个账号的已用额度已经用完（已用 $${spent.toFixed(2)} / 限额 $${limit.toFixed(2)}），` +
                "已暂停服务。充值后管理员会在后台调高限额，之后自动恢复。",
        },
        { status: 402 },
      );
    }
  }

  // 上游密钥：默认用站点后台配的那把。配置读不出来（Supabase 挂了 / 没配）时，
  // 只有路径里带了才放行，否则直接 503——不带着空密钥去打上游。
  const { auth: upstreamAuth, segs: finalSegs } = resolveUpstreamAuth(configuredKey, segs);
  if (!upstreamAuth) {
    return Response.json(
      {
        error: "upstream key not configured",
        detail: "管理员还没在后台配置上游密钥，请联系管理员",
      },
      { status: 503 },
    );
  }
  // 路径里带了上游密钥那一段：转发时扣掉，上游只该看到 /v1/...
  const upstreamUrl = `${relayTarget()}/${finalSegs.join("/")}${req.nextUrl.search}`;

  // 调用方自带的 header 原样转发，除了两类：
  //   - 逐跳头（HOP_BY_HOP）；
  //   - 调用方的 Authorization（里面是 relay 密钥）和已废弃的 x-relay-key
  //     （REQUEST_HEADER_DENY）。Authorization 由下面现场拼一把上游的，
  //     调用方带什么都不继承——relay 密钥绝不会泄露给上游。
  const headers = new Headers();
  req.headers.forEach((v, k) => {
    const key = k.toLowerCase();
    if (HOP_BY_HOP.has(key) || REQUEST_HEADER_DENY.has(key)) return;
    headers.set(k, v);
  });
  headers.set(
    "authorization",
    `Bearer ${upstreamAuth.mode === "path" ? upstreamAuth.value : configuredKey}`,
  );
  // 后台配的自定义请求头：**不按路径区分，所有上游请求都带**。
  // 故意放在调用方 header 之后 set：同名时以后台配置为准（那些通常是上游要的鉴权头，
  // 不能让调用方随手顶掉）。Authorization 不在可配置范围内，见 lib/headers.ts 的 RESERVED。
  for (const h of customHeaders) headers.set(h.name, h.value);

  const hasBody = !["GET", "HEAD"].includes(req.method);
  // 体积闸门：Content-Length 能提前判就先判（不读 body 直接回 413），
  // 读不到再看实际读出来的长度（分块传输没有 Content-Length）。
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return tooLarge();
  const rawBody = hasBody ? await req.arrayBuffer() : undefined;
  if (rawBody && rawBody.byteLength > MAX_BODY_BYTES) return tooLarge();

  let model: string | null = null;
  let outBody: Uint8Array | undefined = rawBody ? new Uint8Array(rawBody) : undefined;
  const reqPath = "/" + finalSegs.join("/");
  if (rawBody && req.headers.get("content-type")?.includes("json")) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(rawBody));
      if (typeof parsed?.model === "string") model = parsed.model;
      // 只要声明了流式，就**强制**带上 stream_options.include_usage——上游才会在
      // 最后一个分片回 usage，token 统计才准，也才堵得住「不带 usage 白嫖」。
      //
      // 这里**不信任客户端参数**：以前客户端传 `{}` 或 `{"include_usage":false}`
      // 就能阻止注入，流里没有 usage、按「无金额」结清 → 免费。现在客户端传什么都
      // 关不掉，合法的其它字段（比如 future 的扩展项）仍然保留。
      //
      // 只对对话接口注入：`/v1/messages`、`/v1beta/...` 这些协议不一定认识
      // `stream_options`，硬塞可能直接 400；它们自己的流式响应本来就带
      // usage / usageMetadata，靠 stream.ts 的多格式解析就能记到 token。
      // 安全取舍在对话主路径上覆盖全部，兼容性风险不扩散到整站。
      if (parsed?.stream === true && reqPath === CHAT_PATH) {
        const prev = parsed.stream_options;
        parsed.stream_options = {
          ...(prev && typeof prev === "object" && !Array.isArray(prev) ? prev : {}),
          include_usage: true,
        };
        outBody = new TextEncoder().encode(JSON.stringify(parsed));
      }
    } catch {
      /* 请求体不是合法 JSON，不影响转发 */
    }
  }

  // 客户端 IP：clientIp() 自 2026-12-04 起是 async（要读 IP 信任配置，见 clientIp.ts），
  // 所以必须在 baseRow **之前**单独 await 出来。baseRow 是同步字面量，里面塞不了 await。
  //
  // 为什么在这里而不是等到写库时（after() 里）再取：
  //   - client_ip 是 baseRow 的一部分，三个后置回调（502 / 流式 / 非流式）都用它的展开值，
  //     放这里只有一处，语义和以前一致（就是「转发那一刻」的来源 IP）；
  //   - 放 after() 里确实能完全避开首字节延迟，但那就得把 baseRow 改成延迟求值、
  //     或者让 ip 变成一个 Promise 再在每个回调里 await —— 三种回调 + 展开写法都要动，
  //     改动面和出错面都比「多一个 await」大得多。
  //
  // 开销（实测依据见 settings.ts：SETTINGS_CACHE_MS = 60_000）：
  //   - 缓存命中（绝大多数请求）：两次内存 Map 查找 + 一次解密缓存比对，纯 CPU、约微秒级，
  //     不产生任何网络往返，对首字节的影响可以忽略；
  //   - 缓存未命中（进程冷启动后的第一个请求 / 后台刚改过配置后的第一个请求）：
  //     会真的查一次库（模式 + 密钥两个配置，resolveClientIp 内 Promise.all 并行）。
  //     这一次与 fetch 上游**串行**，会加在这一个请求的首字节上；之后 60 秒内都命中内存。
  const ip = await clientIp(req);
  const baseRow = {
    path: reqPath,
    prompt_tokens: null,
    completion_tokens: null,
    total_tokens: null,
    client_ip: ip,
    // 记账关联到密钥：用量页按密钥筛选靠这一列
    key_id: keyId,
    // 记账关联到账号：限额按 user_id 求和，删密钥 / 换密钥都不会漏。
    // 全局令牌和「路径里带密钥」的老用法不归属任何账号，正好是 null。
    user_id: userId,
  };

  let res: Response;
  try {
    res = await fetch(upstreamUrl, {
      method: req.method,
      headers,
      body: outBody ? new Uint8Array(outBody) : undefined,
      ...(outBody ? { duplex: "half" } : {}),
      signal: AbortSignal.timeout(290_000),
    } as RequestInit);
  } catch (e) {
    // 转发失败也记一行（状态 502），但不算金额：这次调用没有产生消耗
    after(async () => {
      await trackCall({
        ...baseRow,
        model,
        status: 502,
        duration_ms: Date.now() - started,
        streamed: false,
      });
      // 上面这行虽然没记金额，但清一次缓存无副作用且与其它写库点保持一致，
      // 避免「刚有调用落库、spentByUser 却还读着 2 秒前的旧值」的窗口期。
      if (userId != null) invalidateSpent(userId);
    });
    // 真实错误（含上游地址）只进服务端日志；响应体**不能**带任何上游细节，
    // 否则等于把内网地址 / 上游域名直接告诉调用方。
    console.error("[relay] 转发上游失败:", upstreamUrl, (e as Error).message);
    return Response.json(
      {
        error: "upstream unreachable",
        detail: "无法连接上游，请稍后重试",
      },
      { status: 502 },
    );
  }

  const ctype = res.headers.get("content-type") ?? "";
  const streamed = ctype.includes("text/event-stream");

  if (streamed) {
    const { response, sniffDone } = teeForUsage(res);
    // 流式调用无条件记一行：哪怕上游没回 usage，这次调用也要出现在控制台上，
    // 只是 token 留空。写库放在 after() 里，保证响应（含流）结束后还能跑完，
    // 不被 Vercel 在响应结束时提前掐掉。
    after(async () => {
      const u = await sniffDone;
      const est = await estimateForRow({
        path: baseRow.path,
        status: res.status,
        model: u.model ?? model,
        promptTokens: u.prompt_tokens ?? null,
        completionTokens: u.completion_tokens ?? null,
        // 请求原始 body 的字节数；GET / HEAD 没有 body 就是 0
        promptBytes: rawBody?.byteLength ?? 0,
        // 上游没回 usage 时用「嗅探侧累计收到的字节」压低限；客户端中途断开也保留已读部分
        completionBytes: u.bytes ?? 0,
      });
      await trackCall({
        ...baseRow,
        // 从流里嗅到的是**上游真实回的模型名**（可能和请求里写的不一样，比如别名的展开），
        // 优先用它；嗅不到才退回请求体里那个。以前这里把模型整个丢掉了，
        // 流式调用全记成 model=null，配额和统计都按「未知模型」算——记错了钱。
        model: u.model ?? model,
        status: res.status,
        prompt_tokens: u.prompt_tokens ?? null,
        completion_tokens: u.completion_tokens ?? null,
        total_tokens: u.total_tokens ?? null,
        duration_ms: Date.now() - started,
        streamed: true,
        ...(est != null ? { estimated_usd: est } : {}),
      });
      // 刚花掉的钱要立刻反映到限额判断里：spentByUser 有 2 秒缓存，不清的话
      // 下一次调用可能还读着旧值，卡在限额边上的账号就能多过一笔。
      if (userId != null) invalidateSpent(userId);
    });
    return response;
  }

  const buf = await res.arrayBuffer();
  // 非流式也走同一套多格式解析（OpenAI / Anthropic / Gemini），
  // 不再只认 OpenAI 的 prompt_tokens/completion_tokens。
  let usage: SSEUsage | null = null;
  if (ctype.includes("json")) {
    try {
      usage = usageFromJson(JSON.parse(new TextDecoder().decode(buf)));
    } catch {
      /* 非 JSON 响应，不统计 token */
    }
  }

  after(async () => {
    const est = await estimateForRow({
      path: baseRow.path,
      status: res.status,
      model,
      promptTokens: usage?.prompt_tokens ?? null,
      completionTokens: usage?.completion_tokens ?? null,
      promptBytes: rawBody?.byteLength ?? 0,
      completionBytes: buf.byteLength,
    });
    await trackCall({
      ...baseRow,
      model,
      status: res.status,
      prompt_tokens: usage?.prompt_tokens ?? null,
      completion_tokens: usage?.completion_tokens ?? null,
      total_tokens: usage?.total_tokens ?? null,
      duration_ms: Date.now() - started,
      streamed: false,
      ...(est != null ? { estimated_usd: est } : {}),
    });
    // 同上：清掉 spentByUser 的 2 秒缓存，这笔花费下一请求就能看到
    if (userId != null) invalidateSpent(userId);
  });

  const outHeaders = new Headers();
  res.headers.forEach((v, k) => {
    if (!HOP_BY_HOP.has(k.toLowerCase())) outHeaders.set(k, v);
  });
  return new Response(buf, { status: res.status, headers: outHeaders });
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
export const HEAD = handle;
export const OPTIONS = handle;
