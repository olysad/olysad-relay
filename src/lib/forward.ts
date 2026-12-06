import { after } from "next/server";

import { relayTarget } from "./config";
import { CHAT_PATH, trackCall } from "./usage";
import { truncateErrorBody } from "./upstreamError";
import { teeForUsage, usageFromJson, type SSEUsage } from "./stream";
import { getUpstreamKey } from "./settings";
import { getCustomHeaders } from "./headers";
import { invalidateSpent, isOverLimit, limitOfUser, spentByUser } from "./quota";
import { estimateCostUsd } from "./pricing";
import { hitRateLimitShared } from "./ratelimit";
import { clientIp } from "./clientIp";
import { isModelAllowed } from "./modelWhitelist";

/**
 * 转发核心的**唯一实现**。
 *
 * ## 为什么要有这个文件
 *
 * 2026-12 「站内网页对话」要做：用户登录后不配任何 key 就能在网页里聊天。
 * 做法**不是**给网页造一把隐藏密钥，而是让网站后端以已登录账号的身份
 * **直接调用转发核心**——普通函数调用，不走内部 HTTP，全程不产生任何 key。
 *
 * 于是 `src/app/[...path]/route.ts` 里 `extractToken` 之后的那一整段
 * （限流 → 额度闸门 → 上游选择 → body 解析 → fetch → 记账 → 返回）
 * 搬到了这里，成为**两个入口共用的唯一一份实现**：
 *
 *   route.ts（认 sk-oly-* 密钥）─┐
 *                                ├─► forward()
 *   /api/chat（认 Cookie 会话） ──┘
 *
 * ## 硬约束（动这个文件之前必须读）
 *
 * 1. **搬家 ≠ 重写。** 那段代码里每一条注释都对应一次「以前记错钱」的事故：
 *    `include_usage` 强制注入（不信任客户端参数）、多格式 usage 解析、
 *    估算占位、`invalidateSpent` 的时机、`after()` 里写库（防 Vercel 提前掐）、
 *    502 也记一行、上游地址只进日志不进响应。**任何「顺手优化」都必须单独提交。**
 * 2. **`forward()` 是唯一记账入口。** 不许有任何调用方自己另写一套计费。
 * 3. **不依赖 HTTP 头做鉴权。** 身份由调用方以参数传入；这里的 `req` 只用来读
 *    method / headers / body（转发用），**不再解析 Authorization**。
 *
 * ## 搬家记录（task-2，2026-12-05）
 *
 * 代码从 `src/app/[...path]/route.ts` 的 `handle()` 里整段搬来，逻辑一行没重写。
 * 与原来只有两处不同，都在 `opts` 控制下，不传 `opts` 时行为与原 `handle()` 完全一致：
 *   1. 限流键：`opts?.rateKey ?? (keyId != null ? ... : "relay:global")`
 *   2. 模型白名单：`opts?.allowedModels != null` 时校验，不通过 400（不转发、不记账）
 */

/** 调用方身份。`route.ts` 从 sk-oly-* 密钥解析出来，`/api/chat` 从会话 cookie 得到 */
export interface ForwardIdentity {
  /** 要打到上游的路径段，例如 `["v1","chat","completions"]`。**永远不要由前端决定** */
  segs: string[];
  /** 归属的密钥 id；网页版恒为 null（不归属于任何一把密钥） */
  keyId: number | null;
  /** 归属的账号 id；限额按它求和，是计费归属的**唯一依据** */
  userId: number | null;
}

export interface ForwardOptions {
  /**
   * 限流桶名。不传时沿用老规则：
   *   `keyId != null ? "relay:key:<keyId>" : "relay:global"`
   *
   * 网页入口**必须**传 `relay:user:<userId>`——否则 `keyId` 恒为 null，
   * 所有网页用户会落进同一个 `relay:global` 桶，互相限流（见 docs/CHAT-UI.md）。
   */
  rateKey?: string;

  /**
   * 模型白名单。**不传 = 不校验**（API 路径保持老行为，任何模型都能调）。
   *
   * 网页入口必须传（见 `modelWhitelist.ts` 的说明）：查不到单价的模型在限额上等于免费。
   * 传了之后：`model` 不在名单里 → 400 `model not allowed`，**不转发、不记账**。
   *
   * 注意传 `[]`（空数组）也是「传了」——语义是全部拒绝，不是「不校验」。
   * 判断「传没传」用 `opts.rateKey !== undefined` 这类 `!== undefined`，不要用真值判断。
   */
  allowedModels?: string[] | null;

  /**
   * 流式调用结束时，把嗅探到的**回答正文**交出来（2026-12-05 新增）。
   *
   * ## 为什么需要这个钩子
   *
   * 网页对话要把这一轮的回答落库。流式响应服务端是原样透传的，
   * 如果不交出正文，落库的 assistant 消息只能是空串——历史里每条 AI 回复都是空的，
   * 对话历史等于废掉（实测踩到：库里 10 条 assistant 全是长度 0）。
   *
   * ## 为什么不自己再 tee 一份流
   *
   * `teeForUsage` 已经在读同一条流了，正文是**顺手**从同一个解析里取的
   * （`SSEUsage.text`，零额外 IO）。再 tee 一次会多一份缓冲和一条 reader，
   * 而且谁先 GC 谁断流的风险也翻倍。
   *
   * ## 语义
   *
   * - **只对流式调用**有意义（非流式的正文调用方自己从响应体取）。
   * - 在 `after()` 里、**记账之后**调用，参数是嗅探到的完整正文（可能为空串）。
   * - **只读通知**：这个回调抛错会被吞掉（记一行日志），不影响记账、不影响响应。
   * - 不传就什么都不做（API 入口保持老行为）。
   */
  onStreamText?: (
    text: string,
    toolCalls?: import("./stream").SniffedToolCall[],
  ) => void | Promise<void>;
}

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
 *      （这一道在 route.ts 里，因为它只在鉴权**失败**时才跑，forward() 收到请求时已经鉴权过了。）
 *
 * 一律按「攻击者改不了的东西」做键（密钥 id / 固定桶名），不按 IP——
 * x-forwarded-for 是请求头，可以随便伪造，拿它当键等于把绕过方法直接告诉对方。
 */
const KEY_RATE_PER_MINUTE = 300;

function tooManyRequests(resetInSeconds: number): Response {
  return Response.json(
    { error: "too many requests", detail: `请求太频繁，${resetInSeconds} 秒后再试` },
    { status: 429, headers: { "Retry-After": String(resetInSeconds) } },
  );
}

/**
 * 429 响应（无效密钥失败计数那条路也用这个）。
 *
 * 导出成函数而不是把常量搬走：`INVALID_KEY_RATE_PER_MINUTE` 属于「未鉴权」那条闸门，
 * 它判断的是 auth 结果，应当留在 route.ts（forward() 收到的请求已经鉴权过了）。
 * 两边只共用**响应形状**，不共用判断。
 */
export { tooManyRequests };

/**
 * 取请求的查询串（带 `?`，没有就是空串）。
 *
 * NextRequest 上就是 `nextUrl.search`（搬家前用的就是它，逐字不变）；
 * 普通 Request 没有 nextUrl，退回标准 URL 解析。
 */
function searchOf(req: Request): string {
  const nextUrl = (req as { nextUrl?: { search?: string } }).nextUrl;
  if (nextUrl && typeof nextUrl.search === "string") return nextUrl.search;
  return new URL(req.url).search;
}

/**
 * 读一次上游坏响应的正文并截断（只给 status >= 400 用）。
 *
 * 为什么单独抽出来：调用点只该看见「有 / 没有」，不该看见 clone / text / 截断这些细节。
 * 失败返回 null 而不是抛——观测能力不能反过来把一次转发搞挂。
 */
async function readUpstreamErrorBody(res: Response): Promise<string | null> {
  try {
    return truncateErrorBody(await res.clone().text());
  } catch {
    return null;
  }
}

/**
 * 转发一次上游调用，并完成记账。
 *
 * 返回值就是给调用方的响应：流式时是原样透传的 SSE（带 teeForUsage 嗅探），
 * 非流式时是缓冲后的完整响应。**两个入口都不应再包装/改写这个响应。**
 *
 * @throws 只在上游不可达时返回 502 响应（不抛异常）；其它失败也以响应形式返回，
 *         调用方无需 try/catch 业务错误。
 */
export async function forward(
  identity: ForwardIdentity,
  req: Request,
  opts?: ForwardOptions,
): Promise<Response> {
  const started = Date.now();
  const { segs, keyId, userId } = identity;

  // 已通过鉴权：按密钥限流。全局令牌（keyId 为 null）没有密钥 id，用固定桶名，
  // 全站共用一个额度——它本来就该只给服务器间调用用，量很小。
  // 计数在数据库里（hitRateLimitShared），多实例共享同一份额度。
  //
  // 桶名由调用方用 `opts.rateKey` 指定时不走上面那条规则（网页入口按 `relay:user:<id>`，
  // 否则 keyId 恒为 null，所有网页用户会挤进同一个 relay:global 桶互相限流）。
  // **不传 rateKey 时（API 路径）键与改之前一字不差**。用 `??` 而不是 `||`：
  // 传空串就是传了空串，不去猜调用方想要什么。
  const rateBucket = opts?.rateKey ?? (keyId != null ? `relay:key:${keyId}` : "relay:global");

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
    hitRateLimitShared(rateBucket, KEY_RATE_PER_MINUTE),
    userId != null ? limitOfUser(userId) : Promise.resolve(null),
    getUpstreamKey(),
    getCustomHeaders(),
  ]);
  // 限流优先于额度：先 429，再到下面判 402
  if (!rl.allowed) return tooManyRequests(rl.resetInSeconds);

  // ---- 体积闸门 + body 解析 + 模型白名单 ----
  //
  // 这三段原来排在「上游密钥 → headers 组装」之后，现在提到限流之后、额度闸门之前。
  // **为什么要提前**：模型白名单要在**任何读库、任何记账副作用之前**判（拒绝时
  // 不能已经查过 spentByUser、不能已经取过 clientIp）。判定需要的只有 body 里的 model，
  // 与上游密钥 / headers 无关，所以把「读 body」提前不会改变任何已有分支的行为：
  // 413 的判定条件、顺序，以及 include_usage 注入的结果都一字未动。
  //
  // 对老路径（API 入口，不传 allowedModels）的可见差异有两条，都不是逻辑错误：
  //   1. body 会在额度闸门之前被读完。原本 402/503 的请求最后也要读 body，
  //      提前读不会改变**返回值**；
  //   2. ⚠️ **413 与 402 的优先级变了**（对抗复核 2026-12-05 指出，原注释写「不改变任何
  //      状态码与顺序」是不准确的）：一个同时「超额度」且「body 超大」的请求，
  //      旧版先判额度回 402，现在先判体积回 413。
  //      这是 body 前移的**有意代价**（不搬就没法让白名单在任何读库之前判）。
  //      413 本身也合理：body 都不该收，就没必要先花一次全表金额求和。
  //      测试 `tests/forward-equivalence.test.ts` 已钉住这个新顺序。
  //
  // 注意 `CHAT_PATH` 这个判定：原来用的是 `reqPath`（`"/" + finalSegs.join("/")`，
  // finalSegs 可能已经扣掉了「路径里带的上游密钥」那一段）。那一段只可能出现在
  // **首段**，而对话接口的路径首段永远是 `v1`，所以「按 original segs 判」与
  // 「按 finalSegs 判」对 `/v1/chat/completions` 永远同真同假。
  // 这里单独存成 `isChatPath` 并且**只用来做 include_usage 的那一处判断**：
  // 记账用的 `reqPath` 下面还要用 finalSegs 重新算一次，两者别混用。
  const isChatPath = "/" + segs.join("/") === CHAT_PATH;
  const hasBody = !["GET", "HEAD"].includes(req.method);
  // 体积闸门：Content-Length 能提前判就先判（不读 body 直接回 413），
  // 读不到再看实际读出来的长度（分块传输没有 Content-Length）。
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return tooLarge();
  const rawBody = hasBody ? await req.arrayBuffer() : undefined;
  if (rawBody && rawBody.byteLength > MAX_BODY_BYTES) return tooLarge();

  let model: string | null = null;
  let outBody: Uint8Array | undefined = rawBody ? new Uint8Array(rawBody) : undefined;
  if (rawBody && req.headers.get("content-type")?.includes("json")) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(rawBody));
      // **模型名一律 trim**（2026-12-05，对抗复核抓到的漏钱路径）。
      //
      // 模型名是客户端可控的，而下游有两处对它做了不同的处理：
      //   - `modelWhitelist.isModelAllowed` 判定前 trim（所以 `" m "` 能过白名单）
      //   - `pricing.lookup` 以前**不** trim（所以同样一个 `" m "` 查不到单价）
      // 两边不一致的结果：过了白名单、却按 0 元记账 → 这次调用在限额上完全免费。
      // 那正是白名单要堵的洞，从侧门又开了回来。
      //
      // 修法取「归一化在最上游做一次」：这里 trim 之后，白名单判定、记账、
      // 发给上游的 body 用的都是同一个值，下游不可能再各算各的。
      // `pricing.lookup` 那边另加了一层 trim 兜底（见该函数注释），
      // 因为 `[...path]` 老入口的其它协议路径不经过这里。
      //
      // 顺带的好处：上游收到的就是干净名字，不会因为多余空格被当成未知模型。
      if (typeof parsed?.model === "string") {
        model = parsed.model.trim();
        if (parsed.model !== model) {
          parsed.model = model;
          outBody = new TextEncoder().encode(JSON.stringify(parsed));
        }
      }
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
      if (parsed?.stream === true && isChatPath) {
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

  // 模型白名单（**唯一一处新增的闸门**，只在 opts.allowedModels 传了时生效）。
  //
  // 位置是刻意的：必须放在 body 解析出 model **之后**（否则拿不到要判的模型），
  // 又必须放在**额度闸门与所有计费副作用之前**（额度闸门要查 spentByUser、
  // 后面还要取 clientIp、最终要 fetch）。拒绝时：**不转发、不记账、不查额度、
  // 不取 IP、不写 usage**。
  // 2026-12-05 这一版就是为了「拒绝时不查 spentByUser」把 body 解析一路提上来的；
  // 谁要是再把它挪到额度闸门之后，网页入口每拒绝一个白名单外的模型就会白跑一次
  // 全表金额求和——那是攻击者最想触发的放大点。
  //
  // ⚠️ **但不能说「零副作用」**（对抗复核 2026-12-05 指出，原注释不准确）：
  // 上面的并行块里已经调用过 `hitRateLimitShared`，那是**数据库 RPC 写库**。
  // 所以「循环发白名单外的模型」每次仍会计一次限流。这**是有意保留**的：
  //   1. 限流本来就该在鉴权通过后第一时间扣，挪到白名单之后等于让
  //      攻击者可以用被拒的请求**免费**探测/刷接口；
  //   2. 限流计数是 upsert 自增，比 spentByUser 的全表分页求和便宜几个数量级，
  //      放大效应不可同日而语。
  // 换句话说：这里挡掉的是**贵的**副作用（金额求和、IP 解密、上游调用），
  // 不是**所有**副作用。改注释时别再写回「零副作用」。
  //
  // 判断「传没传」用 `!= null`：传 `[]` 也是传了，语义是全部拒绝（fail-closed），
  // 不是「不校验」——`isModelAllowed` 那边也是这么定的。
  //
  // 白名单为什么必须存在（见 modelWhitelist.ts）：查不到单价的模型
  // `estimateCostUsd` 返回 null → `rowCost` 按 0 算 → 在限额上等于免费。
  if (opts?.allowedModels != null && !isModelAllowed(opts.allowedModels, model)) {
    return Response.json(
      { error: "model not allowed", detail: "该模型不在试点范围内" },
      { status: 400 },
    );
  }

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
  // 记账用的路径：**上游密钥段已经扣掉之后**的路径（与原实现一致）
  const reqPath = "/" + finalSegs.join("/");
  // 路径里带了上游密钥那一段：转发时扣掉，上游只该看到 /v1/...
  //
  // 查询串取法与搬家前**逐字一致**：原来写的是 `req.nextUrl.search`（NextRequest 的
  // 懒解析 URL）。现在包在 searchOf() 里，仍然是**同一个属性、同一份实现**，
  // 只是不再依赖参数类型恰好是 NextRequest（`/api/chat` 传普通 Request 进来时没有
  // 这个字段，退回 `new URL(req.url).search`）。
  //
  // 为什么不直接统一写 `new URL(req.url).search`：URLSearchParams 的序列化在各 Host
  // 实现间可能差一个编码，而这一段是**发给上游的地址**，不值得冒这个险。
  const upstreamUrl = `${relayTarget()}/${finalSegs.join("/")}${searchOf(req)}`;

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
        // 502 是「连不上上游」，本来就拿不到正文（fetch 就抛了），所以是 null。
        // 这里显式写 null 是为了让以后有人加分支时看得见「这一格要填」。
        error_body: null,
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

  // 上游错误正文（2026-12-05，TECH-DEBT.md A5 第 1 项）。
  //
  // **只有 status >= 400 才读，而且只读这一次。** 成功路径完全不碰：
  // 流式成功要交给 `teeForUsage`，非流式成功马上 `arrayBuffer()`，
  // 任何一次多余的读取都会得到 `Body is unusable: Body has already been read`。
  //
  // 读法：先 `clone()` 再 `text()`。克隆出来的流与原流互不影响，
  // 所以这条既不破坏上面两种成功路径，也不会让上游连接多挂一份。
  //
  // 读取失败（远程已关、解码异常）一律当「没有正文」：观测能力是锦上添花，
  // **绝不能因为读错误正文失败而改变这次转发的返回值**。
  //
  // 截断在 `truncateErrorBody()` 里统一做（2048 字节），调用点别自己再写一份。
  const errorBody = res.status >= 400 ? await readUpstreamErrorBody(res) : null;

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
        ...(errorBody != null ? { error_body: errorBody } : {}),
      });
      // 刚花掉的钱要立刻反映到限额判断里：spentByUser 有 2 秒缓存，不清的话
      // 下一次调用可能还读着旧值，卡在限额边上的账号就能多过一笔。
      if (userId != null) invalidateSpent(userId);

      // 正文钩子（见 ForwardOptions.onStreamText）：网页对话靠它把回答落库。
      //
      // **放在记账之后**：落库失败绝不能影响记账；反过来记账万一抛了，
      // 也不能让对话历史跟着丢——所以两个各自 try。
      // 钩子自己抛错只记一行日志，不往上报（after() 里抛也没人接）。
      if (opts?.onStreamText) {
        try {
          // 第二个参数是工具调用（联网搜索用）。老调用方只接一个参数，
          // 多传不会影响它们——JS 忽略多余实参，类型上是可选的。
          await opts.onStreamText(u.text ?? "", u.toolCalls);
        } catch (e) {
          console.error("[relay] 流式正文回调失败（不影响记账）:", (e as Error).message);
        }
      }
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
      ...(errorBody != null ? { error_body: errorBody } : {}),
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
