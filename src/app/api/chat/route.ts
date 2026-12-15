import { NextRequest } from "next/server";
import { after } from "next/server";
import { jsonError, serverError } from "@/lib/apiAuth";
import {
  appendSystemNote,
  appendSystemNoteInPlace,
  dataUriBytesOf,
  historyImagesMissingNote,
  injectDefaultSystemPrompt,
  planHistoryImages,
  trimHistory,
  trimHistoryNote,
  type HistoryImageRef,
} from "@/lib/chatLimits";
import { createChat, saveTurn, type ImageRef } from "@/lib/chatStore";
import { forward } from "@/lib/forward";
import { getWebModelWhitelist } from "@/lib/modelWhitelist";
import { requireUser } from "@/lib/session";
import {
  MAX_TOOL_ROUNDS,
  WEB_SEARCH_MAX_CALLS_PER_ROUND,
  WEB_SEARCH_DAILY_LIMIT,
  WEB_SEARCH_DAILY_WINDOW_MS,
  WEB_SEARCH_TOOL_NAME,
  deepseekSearch,
  formatSearchResults,
  webSearchTool,
  withWebSearchPrompt,
  type SearchOutcome,
} from "@/lib/webSearch";
import { hitRateLimitShared } from "@/lib/ratelimit";
import { recordWebSearch } from "@/lib/webSearchLog";
import { findUserById, isBanned } from "@/lib/users";
import { SETTING_KEYS, getSecret } from "@/lib/settings";
import type { ChatRole } from "@/lib/chatStore";
import { checkOrigin, chatSegs, validateChatBody } from "./guard";
import {
  countDataUris,
  dataUrisOf,
  isOwnImageKey,
  restoreHistoryImages,
  uploadTurnImages,
  type UploadTurnImagesResult,
} from "./r2Images";

// 跟 /[...path] 一样：Vercel Hobby 上限 5 分钟。流式对话可能聊很久，
// 不声明就会用默认超时（10 秒级），长回答直接断流。
export const maxDuration = 300;
export const dynamic = "force-dynamic";

/**
 * 站内网页对话的**适配层**。
 *
 * 只做四件小事：**认证（Cookie 会话）→ 查白名单 → 校验并裁剪 body → 把请求交给
 * `forward()` 转发，并把这一轮写进服务端会话**。真正的转发、限流、额度闸门、
 * 计费、记账、SSE 嗅探全在 `src/lib/forward.ts` 里，这里是**第二个入口**，
 * 和 `/v1/*`（认 `sk-oly-*` 密钥）共用同一份实现。
 *
 * ```
 * 浏览器 POST /api/chat { model, messages, stream, chatId? }
 *    → CSRF（Origin 必须本站）
 *    → requireUser()          未登录 401
 *    → getWebModelWhitelist() 空 = 503
 *    → 体积闸门 / validateChatBody()  文本+图片形状 / 禁止自带 tools / chatId / webSearch
 *    → planHistoryImages()    历史图片保险丝：全量携带，超预算才从最旧的丢图
 *    → restoreHistoryImages() 把「只有 key 没有字节」的历史图从 R2 取回来（取不到就跳过）
 *    → injectDefaultSystemPrompt()  没给 system 就插一条默认的（前端不拼）
 *    → appendSystemNote()     图没带全时把原因写进 system（丢了几张 / 几张取不到）
 *    → trimHistory()          **2026-12-15 起停用**（全量历史照发，见下方注释）
 *    → uploadTurnImages()     这一轮的图存进 R2（失败只降级，不阻断回答）
 *    → forward({segs:写死, keyId:null, userId}, req, {rateKey, allowedModels})
 *    → 响应原样透传（含 SSE）+ 响应头：x-chat-id / x-chat-truncated / x-chat-images-degraded
 *    → after()：把这一轮（user + assistant）写进 relay_chats / relay_chat_messages
 * ```
 *
 * ## 它**绝对不做**的事
 *
 * 1. **不生成任何 key。** 身份就是会话里的 userId，`keyId` 恒为 `null`
 *    （记账里 `key_id = null` 就是「网页版」，见 docs/CHAT-UI.md）。
 * 2. **不走 HTTP。** `forward()` 是普通函数调用，没有「后端 fetch 自己的域名」
 *    那一环，也就没有 Host 匹配、超时、多实例一致性这些问题。
 * 3. **不解析成功响应，但有一处例外。** 普通请求的流式 SSE 原样透传——
 *    `teeForUsage` 已经在 `forward()` 里嗅探 usage 了，这里再包一层只会破坏流。
 *    **例外是联网路径的最后一轮**（2026-12-06）：工具循环用非流式跑完拿到 JSON，
 *    再由 `sseFromJson()` **本地合成**成 SSE 交给浏览器。这样不必为了「要流式」
 *    再向上游发一次请求（那会双倍计费）。合成帧的形状就是上游那三帧
 *    （`delta.content` → `finish_reason` → `[DONE]`），`chat/sse.ts` 照常解析。
 *    ⚠️ 合成出来的那一帧里的 `usage` 只作展示，**对账请看 `relay_usage`**。
 *
 * ## 这一版的两个新增（2026-12-05，docs/CHAT-UI.md 「接口契约」3.6）
 *
 * - **会话落库**：历史从浏览器 localStorage 搬到服务端（`relay_chats`）。
 *   用户拍板「旧历史直接丢弃」，所以**不做迁移**。
 * - **上下文裁剪**：每轮全量重发，超了 `MAX_HISTORY_MESSAGES` / `MAX_HISTORY_CHARS`
 *   就从**最老的**开始裁，`system` 永远保留。**裁了要告诉前端**
 *   （响应头 `x-chat-truncated`），否则用户会以为 AI 失忆。
 *   **2026-12-15 起停用**：用户反馈裁剪影响体验，把 `trimHistory()` 整段注释掉，
 *   全量历史照发（恢复办法见第 ⑤.3 节那段代码旁注释）。
 *
 * ## 能力范围（2026-12-06 起；原来的「只做纯文本」已经作废，别再照旧读）
 *
 * 已开放：
 *   - **图片**：`content` 可以是 `[{type:"text"}, {type:"image_url"}]` 数组，
 *     严格白名单（格式 / 单张 4MB / 每条 4 张 / 每次 6 张 / **只收 data URI**）。
 *     **2026-12-06 起图片还会存进 R2**（`lib/r2.ts` + `./r2Images.ts`）：
 *     历史消息多了 `imageRefs?: [{key,mime,bytes}]`，追问时按 key 从 R2 取回重新拼成
 *     `image_url` 发给上游，这样「重新打开会话后追问图」也能答上来。
 *     **存图失败只是降级**（响应头 `x-chat-images-degraded`），回答照常。
 *   - **联网搜索**：前端传 `webSearch:true`，工具定义与搜索执行**全在服务端**
 *     （`lib/webSearch.ts`），有每日次数闸门，搜索费由站长承担、不进用户额度。
 *
 * **仍然拒绝的**（见 `./guard.ts`，两条都是安全边界，不是疏漏）：
 *   - 调用方自带的 `tools` / `tool_choice` / `search` / `web_search` /
 *     `enable_search` / `extra_body` —— 工具必须由服务端注入，否则等于把
 *     「上游行为旋钮」交给免密钥的网页入口；
 *   - `role: "tool"` / `"function"`（伪造工具历史）；
 *   - 远程 http(s) 图片 URL（SSRF 面）与非白名单 `data:` 类型。
 */

/** 只收 POST。其余方法一律 405（含 GET：这个口子不提供任何读取能力） */
function methodNotAllowed(): Response {
  return new Response(JSON.stringify({ error: "method not allowed", detail: "只支持 POST" }), {
    status: 405,
    headers: { "content-type": "application/json", allow: "POST" },
  });
}

/* ------------------------------------------------------------------ */
/* 落库辅助                                                            */
/* ------------------------------------------------------------------ */

/**
 * 从一条 assistant 消息里读出纯文本。
 *
 * 非流式时响应体是完整 JSON，直接从 `choices[0].message.content` 取；
 * 流式时前端自己拼 SSE，服务端**不解析流**（那会把 `teeForUsage` 的活干重一遍，
 * 而且流已经原样送给浏览器了）。
 *
 * 取不到就返回空串——这一轮 assistant 消息存成空串，用户看到的是界面上那段回答
 * （从流里拼的），只是服务端这一份是空的。**不为了补全去劫持流**：
 * 一旦在服务端重读流，`teeForUsage` 的 usage 嗅探就可能拿不到数据，
 * 那会直接影响计费。
 */
function assistantTextFromJson(obj: unknown): string {
  if (typeof obj !== "object" || obj === null) return "";
  const choices = (obj as Record<string, unknown>).choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0];
    if (typeof first === "object" && first !== null) {
      const msg = (first as Record<string, unknown>).message;
      if (typeof msg === "object" && msg !== null) {
        const c = (msg as Record<string, unknown>).content;
        if (typeof c === "string") return c;
      }
    }
  }
  return "";
}

/** 判断响应是不是 SSE 流 */
function isEventStream(res: Response): boolean {
  return (res.headers.get("content-type") ?? "").includes("text/event-stream");
}

/**
 * 从一轮**非流式**上游响应里取出 `tool_calls`（联网循环用）。
 *
 * 只认 `choices[0].message.tool_calls`，且**只认我们自己声明的那个工具名**：
 * 模型回一个别的函数名（提示注入 / 上游串味）一律当「没要工具」，
 * 绝不执行。返回 `null` 表示这一轮没有工具调用。
 */
function toolCallsOf(parsed: unknown): {
  calls: Array<{ id: string; argsRaw: string }>;
  /** 超限未执行、但必须回 tool 消息的调用 id（否则上游 400，见函数内注释） */
  skippedIds: string[];
  content: string;
  raw: unknown;
} | null {
  if (typeof parsed !== "object" || parsed === null) return null;
  const choices = (parsed as Record<string, unknown>).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (typeof first !== "object" || first === null) return null;
  const msg = (first as Record<string, unknown>).message;
  if (typeof msg !== "object" || msg === null) return null;
  const m = msg as Record<string, unknown>;
  const rawCalls = m.tool_calls;
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) return null;

  const calls: Array<{ id: string; argsRaw: string }> = [];
  /**
   * 超出单批上限、**不执行但必须回一句**的调用 id。
   *
   * 🚨 2026-12-06 对抗审查抓到的 400 坑（billing P1 指出）：
   * OpenAI 兼容协议要求 —— assistant 消息里的**每一个** `tool_calls[].id`
   * 都必须在后面有一条 `role:"tool"` 消息对应，否则上游直接 400。
   * 所以超限的调用**不能直接从上下文里删掉**（那会修改 `raw` 与消息对不上），
   * 也不能只 `continue` 丢掉（那会出现「有 tool_calls 无 tool」的断裂）。
   * 正确做法：保留它们的 id，由调用方补一条说明性的 tool 结果。
   */
  const skippedIds: string[] = [];

  for (const c of rawCalls) {
    if (typeof c !== "object" || c === null) continue;
    const cc = c as Record<string, unknown>;
    const fn = cc.function;
    if (typeof fn !== "object" || fn === null) continue;
    const f = fn as Record<string, unknown>;
    // **只认自己声明的工具名**，别的名字直接忽略（不是我们给的调用，也不该回 tool 消息）
    if (f.name !== WEB_SEARCH_TOOL_NAME) continue;
    const id = typeof cc.id === "string" ? cc.id : "";
    if (!id) continue;
    // 🚨 单批硬上限（2026-12-06 对抗审查 P0-3 修）：
    // 模型（或被提示注入诱导）可以在一次回复里要几十个 web_search，
    // 下面的 Promise.all 会全接——每次都是真金白银。只限「批数」不够，必须限「每批条数」。
    if (calls.length >= WEB_SEARCH_MAX_CALLS_PER_ROUND) {
      skippedIds.push(id);
      continue;
    }
    calls.push({ id, argsRaw: typeof f.arguments === "string" ? f.arguments : "{}" });
  }

  /*
   * 注意这里的判定：只要**有我们认得的调用**（含被超限跳过的）就进循环，
   * 因为那些被跳过的 id 同样需要回一条 tool 消息把上下文补完整。
   */
  if (calls.length === 0 && skippedIds.length === 0) return null;
  return {
    calls,
    skippedIds,
    content: typeof m.content === "string" ? m.content : "",
    raw: rawCalls,
  };
}

/**
 * 一帧**进度**事件的 SSE 文本（2026-12-06 新增）。
 *
 * ## 为什么需要它
 *
 * 联网的工具循环是**服务端串行跑**的：调模型 → 模型要搜索 → 搜几次 → 再调模型……
 * 每一轮都是一次完整的上游请求，用户在这期间**什么都收不到**，界面上就是
 * 「点了发送，然后干等十几秒，最后答案整段蹦出来」。
 *
 * 现在循环里每做一步就攒一帧进度，最后随正文一起交给前端，前端据此先显示
 * 「正在联网搜索中（第 N 次）」再开始打字机。
 *
 * ⚠️ **这些帧不是实时推送的**——它们攒在 `progressFrames` 里，和最终响应一起发。
 * 真正的实时进度要把整个工具循环搬进 `ReadableStream`，改动面太大，本轮不做。
 * 所以用户看到的是「搜索中/第 N 轮」的**顺序**是对的，但和正文在同一时刻到达。
 *
 * ## 协议形状
 *
 * 用 OpenAI 的扩展字段 `x_relay` 放进度，**不改 `choices`**——
 * 这样即使某个客户端不认识它，也只会当成一帧“没有正文的 delta”，无害。
 *
 * ```
 * data: {"x_relay":{"status":"searching","round":1,"queries":["…"]}}
 * data: {"x_relay":{"status":"thinking","round":2}}
 * ```
 *
 * 前端 `chat/sse.ts` 的 `SSELineParser` 已经会跳过没有正文的帧，
 * 所以**老的解析路径不会被这帧搞坏**；新路径另外读 `x_relay`。
 */
function sseProgressFrame(status: "searching" | "thinking", round: number, detail?: string): string {
  const payload: Record<string, unknown> = { status, round };
  if (detail) payload.detail = detail;
  return `data: ${JSON.stringify({ x_relay: payload })}\n\n`;
}

/**
 * 把一份**非流式**的 chat completion JSON 包装成 SSE 流（`text/event-stream`）。
 *
 * 用途见调用点：联网的工具循环用非流式跑中间轮，最后一轮的结果在这里本地转成 SSE，
 * **避免为了流式再向上游多发一次请求**（那会双倍计费，见 P1-1）。
 *
 * 形状尽量贴近上游真实流，让前端的 `chat/sse.ts` 不用改：
 * ```
 * data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"..."}}]}
 *
 * data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}
 *
 * data: [DONE]
 *
 * ```
 * `usage` 一并带上：前端不读它，但带着更接近真实形状，排查时也看得到。
 * 正文取不到（比如模型只回了空 content）时**仍然发 [DONE]**——
 * 前端会正常结束，不会一直转圈等下一帧。
 */
function sseFromJson(parsed: unknown, progressPrefix = ""): Response {
  const obj = (typeof parsed === "object" && parsed !== null ? parsed : {}) as Record<string, unknown>;
  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  const first = (choices[0] ?? {}) as Record<string, unknown>;
  const message = (first.message ?? {}) as Record<string, unknown>;

  // content 只认字符串：多模态数组等形状这里不处理，退化成空正文（前端会正常结束）
  const content = typeof message.content === "string" ? message.content : "";
  const finish = typeof first.finish_reason === "string" ? first.finish_reason : "stop";

  const frames: string[] = [
    // 进度帧全部排在正文前面（它们是在正文产生之前发生的）
    ...(progressPrefix ? [progressPrefix] : []),
    `data: ${JSON.stringify({
      id: obj.id,
      object: "chat.completion.chunk",
      created: obj.created,
      model: obj.model,
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: obj.id,
      object: "chat.completion.chunk",
      created: obj.created,
      model: obj.model,
      choices: [{ index: 0, delta: {}, finish_reason: finish }],
      ...(obj.usage ? { usage: obj.usage } : {}),
    })}\n\n`,
    "data: [DONE]\n\n",
  ];

  return new Response(frames.join(""), {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      // 和上游一致的提示：这条流是即时产生的，别让代理缓冲
      "x-accel-buffering": "no",
    },
  });
}

/** 执行一次搜索工具调用。参数解析失败不抛错，按「搜不到」回给模型 */
async function runSearchTool(
  call: { id: string; argsRaw: string },
  apiKey: string,
  ctx: { userId: number; chatId: number | null; model: string },
): Promise<SearchOutcome> {
  let query = "";
  try {
    const args = JSON.parse(call.argsRaw) as { query?: unknown };
    if (typeof args?.query === "string") query = args.query.trim();
  } catch {
    // 参数坏掉也算一次「搜索失败」：留一条流水，排查时能看到模型给的是什么坏参数
    void recordWebSearch({
      userId: ctx.userId, chatId: ctx.chatId, model: ctx.model,
      query: "", ok: false, resultCount: 0, durationMs: 0,
    });
    return { ok: false, results: [], error: "模型给出的搜索参数不是合法 JSON" };
  }
  if (!query) {
    void recordWebSearch({
      userId: ctx.userId, chatId: ctx.chatId, model: ctx.model,
      query: "", ok: false, resultCount: 0, durationMs: 0,
    });
    return { ok: false, results: [], error: "搜索关键词为空" };
  }
  if (query.length > 200) query = query.slice(0, 200);

  const started = Date.now();
  const outcome = await deepseekSearch(query, apiKey);
  /*
   * 记流水（P0-1：搜索费原来完全没有账）。
   *
   * **不 await**：记账慢 / 失败绝不能拖慢用户看回答，也绝不能影响这次搜索的结果。
   * `recordWebSearch` 内部自己判空、自己 try/catch，抛不出东西来。
   */
  void recordWebSearch({
    userId: ctx.userId,
    chatId: ctx.chatId,
    model: ctx.model,
    query,
    ok: outcome.ok,
    resultCount: outcome.results.length,
    durationMs: Date.now() - started,
  });
  return outcome;
}

/**
 * 准备「发送时快照」：**真正发给上游的那份上下文**，而不是用户这一句。
 *
 * 需求原文（TECH-DEBT A3 细节 1）：出账单纠纷、复现 bug 全靠它。
 * 注意它和 `content` 不一定一样：system prompt、裁剪、模型替换都会让两者不同。
 *
 * 存的是裁剪后的 `messages` + 模型名 + stream 标记：**照着它重放，就能还原
 * 这一次上游收到的语义**（字节级不一定一致，因为 forward 还会注入
 * `stream_options.include_usage`，那部分不在快照职责内）。
 */
function snapshotOf(model: string, messages: unknown[]): Record<string, unknown> {
  return { model, messages, stream: true, note: "发送时快照（已裁剪）" };
}

export async function POST(req: NextRequest): Promise<Response> {
  // ── ① CSRF：同源校验 ──────────────────────────────────────────────
  //
  // **必须排在鉴权之前**：跨站页面诱导浏览器发来的请求根本不该走到「查会话」那一步
  // （那是一次验签 + 一次回库查用户）。先挡掉，省一次库，也少一处日志噪音。
  const origin = checkOrigin(req.headers);
  if (!origin.ok) {
    // 原因只进服务端日志（排查用），响应里不回——不告诉探测者「你差哪一个头」。
    // 回 403「请求来源不被接受」而不是 401：这不是登录问题。
    console.warn("[chat] CSRF 拒绝:", origin.reason);
    return jsonError(403, "请求来源不被接受", "只能从本站页面发起对话请求");
  }

  // ── ② 认人：Cookie 会话 ──────────────────────────────────────────
  //
  // 用 requireUser()（session.ts:60）而不是 requireApiUser(req)：
  // 前者走 `cookies()`，后者从 req 的 Cookie 头手工解析（apiAuth.ts:85）。
  // 注意 requireUser 内部有「查库失败退回签名」的降级（session.ts:69-75）。
  // 那个降级**可以接受**：这里要的只是「这个人是谁」，
  // 真正能花钱的闸门（额度 / 上游密钥 / 记账）都在 forward() 里，
  // 每一个都会回库，不会因为降级而漏算钱。
  const user = await requireUser();
  if (!user) return jsonError(401, "未登录", "请先登录再使用网页对话");

  // ── ③ 模型白名单（成本闸门）──────────────────────────────────────
  //
  // `getWebModelWhitelist()` 的语义（modelWhitelist.ts:143）：
  //   - 库里**没配过** → 回退到代码里的试点默认名单（**非空**，18 个模型）；
  //   - 库里**配成空数组** → `[]`（主动关闭）；
  //   - **读库失败** → `[]`（fail-closed，不拿默认名单顶上）。
  //
  // 所以「返回 `[]`」的含义是「现在不能开」，而不是「没配就不限制」。
  // 这里把它当成**总开关**：空名单 → 503，连 body 都不读。
  //
  // 503 的文案刻意**不写「请联系管理员」**（用户 2026-12-05 定的）：
  // 普通用户看到那句会真的去问，而管理员未必知道自己在 /admin 里关了什么。
  let whitelist: string[];
  try {
    whitelist = await getWebModelWhitelist();
  } catch (e) {
    // getWebModelWhitelist 自己已经兜了读库异常并回 []，这里只是防御性兜底：
    // 万一以后它改成会抛，绝不能让它冒成 500（500 会让人去查错方向）。
    return serverError("读取模型名单失败", e);
  }
  if (!Array.isArray(whitelist) || whitelist.length === 0) {
    return jsonError(503, "网页对话暂未开放");
  }

  // ── ④ 请求体校验（文本+图片形状 / 禁止自带 tools / chatId / webSearch）──
  //
  // **必须在 forward() 之前**：forward 一旦被调用就会查限流、查额度、查上游密钥，
  // 而多模态 / 联网请求是「本阶段不支持」而不是「这次失败」，
  // 不该占用任何一次库查询，也不该在记账里留下任何痕迹。
  //
  // **体积闸门必须在这里先判一次**（2026-12-05，对抗复核抓到的线上挂风险）。
  //
  // 为什么不靠 forward() 里那个 30MB 闸门：`forward()` 的闸门在它自己读 body 时
  // 才生效，位置在「白名单 / 额度」之后。而这个入口为了校验 `content` 必须提前把
  // body 读成 JSON——`clone().json()` 会**先把整条流读满内存**，819MB 的 body
  // 在走到 forward 的闸门之前就已经全部进来了，外加 clone 的 tee 缓冲还会翻倍。
  // 结果是网页入口绕过了 forward 里那道「防撑爆 Vercel 内存」的防线。
  //
  // 这里判完，forward 的闸门仍然保留（API 入口还要用），两边都挡不冲突。
  const CHAT_MAX_BODY_BYTES = 30 * 1024 * 1024;
  const declaredLen = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLen) && declaredLen > CHAT_MAX_BODY_BYTES) {
    return jsonError(413, "request body too large", "请求体不能超过 30 MB");
  }

  // 这里读的是**克隆出来**的请求体，不是 `req` 自己的 body。
  //
  // ⚠️ 这个 clone 是必须的，不是保险措施：`forward()` 内部会 `await req.arrayBuffer()`
  // 把 body 原样读出来转发，而一个 Request 的 body 流**只能读一次**。
  // 直接 `await req.json()` 会先把流读空，接着 forward 里读到的就是
  // `TypeError: Body is unusable: Body has already been read`（实测踩到）。
  // `req.clone()` 会 tee 出两条独立的流，校验用一条，转发用另一条，互不影响。
  //
  // 注意 clone **必须在向前读之前**做，而且只做一次。
  let raw: unknown;
  try {
    raw = await req.clone().json();
  } catch {
    return jsonError(400, "invalid body", "请求体必须是合法的 JSON");
  }

  const checked = validateChatBody(raw);
  if (!checked.ok) {
    return jsonError(checked.status, checked.error, checked.detail);
  }

  /*
   * ── 联网：本地 tools（2026-12-06）─────────────────────────────────
   *
   * 开了联网才注入工具定义和联网 system prompt。**同一个请求体只构造这一次**，
   * 后面的工具循环复用——工具循环里每一轮都必须带着同一份工具定义，
   * 否则模型第二轮就不知道还能不能继续搜。
   *
   * 注入 `tools` 是安全的：`guard.ts` 早就把调用方自带的 `tools` 拒掉了
   * （FORBIDDEN_TOP_LEVEL_FIELDS），所以这里的 `tools` **一定是服务端的**，
   * 调用方无法通过请求体换掉它。
   */
  const baseBody: Record<string, unknown> = { ...(checked.body as Record<string, unknown>) };
  // webSearch 是我们自己的开关字段，**不转发给上游**（上游不认识，多传只会脏）
  delete baseBody.webSearch;
  if (checked.webSearch) {
    baseBody.tools = [webSearchTool()];
    baseBody.tool_choice = "auto";
  }

  // ── ⑤ 上下文裁剪（E2 的「部分修」：条数 + 字符两个上限）────────────
  //
  // 网页版**每轮全量重发历史**（后端无状态），所以不加预算的话：
  // 聊得越长越贵越慢，最后会被上游直接拒掉。这里从**最老的**开始裁，
  // `system` 永远保留（那是「AI 的人格 / 规则」，裁掉了行为会突变）。
  //
  // 裁了就**必须告诉前端**（响应头 `x-chat-truncated`），否则用户会以为 AI 失忆。
  //
  // 为什么放在 `forward()` 之前而不是 inside：forward 是两条入口共用的核心，
  // **搬家 ≠ 重写**——页面层的预算规则不该塞进 API 入口。以后要做真正的
  // token 预算（E2 全量修），也是改这里 + chatLimits.ts，不动 forward。
  // **先注入默认 system，再裁剪**（顺序不能反，见 chatLimits 的
  // `injectDefaultSystemPrompt` 注释）：`trimHistory` 的规则是「system 无条件保留
  // 且排在最前」，先注入再裁，system 自然被保住；反过来会让 `sent_payload`
  // 里的快照和真正发出去的顺序对不上。
  //
  // 注入**只在一条 system 都没有时**发生：前端自己给了 system 就用前端的，
  // 不静默覆盖。默认文案是**服务端的唯一来源**，前端不拼（见 guard.ts 的
  // 「messages 里 role 只允许 user / assistant / system」——前端拼 system 也能过，
  // 但那样文案就散在两处了）。
  //
  // ── ⑤.1 历史图片：真实字节预算 → 从 R2 取回（2026-12-06）────────────
  //
  // 重新打开的会话，前端手里只有 `imageRefs` 的 **key**、没有字节。不取回来的话，
  // 模型上下文里只有「[N 张图片]」那行占位文字，追问图就答不上来（这次要修的核心）。
  //
  // **全量携带，不设张数上限**（用户 2026-12-06 拍板）：
  // 「历史当中用户上传了几张图片，我们就要全量提交几张图片」。
  // 不要在这里加「只带最近 K 张」之类的省钱逻辑。
  //
  // ## 唯一的限制：真实字节预算（评审 B / C 抓到的 P0）
  //
  // 三处闸门原来**全部**按「2000 字符/张」算，没有一处看真实体积：
  //   - 第一版本保险丝 600_000 字符 → 300 张才动手；
  //   - `trimHistory` 的 40_000 字符 → `contentWeight` 对图片也是常量 2000，能装 20 张；
  //   - `guard.ts` 的 `IMAGE_MAX_TOTAL`（6 张）只看请求体，**看不到这里服务端自己拼进去的历史图**。
  // 而一张 4MB 的图 base64 后是 5.33MB。结果是「什么都拦不住」，图全取回来 →
  // `forward()` 的 30MB 闸门 **6 张就顶穿** → 413 → **这一轮彻底答不出来**。
  //
  // 现在这里按真实字节算，并且**在 `trimHistory` 之前**就把图砍到能发的大小，
  // 让这道预算成为**实际生效的那道闸门**（见下面的顺序说明）。
  //
  // ## 顺序（不能换）
  //
  //   1. **第一轮**（取图之前）：用 refs 里的 `bytes` 预估 → 砍掉最旧的消息的图。
  //      **连字节都不取**，省掉白取一次的开销，也不会出现「取回来一百张再扔掉」。
  //   2. `restoreHistoryImages()`：只取第一轮挑剩下的。
  //   3. **第二轮**（取图之后）：拼好的 content 里是真实 data URI，按**实际字符数**再兜一刀，
  //      防 `bytes` 字段写错 / 手改库 / 老数据缺字段。
  //   4. `trimHistory()`：这时图已经砍到 24MB 以内了。
  //
  // 两轮调的是同一个 `planHistoryImages()`，规则只有一处。
  //
  // ## 为什么必须在 trimHistory **之前**砍（关键）
  //
  // `trimHistory` 是「从最旧的整条消息砍起」的老规则（40 条 / 40_000 字符），
  // 我们的字节预算是「只摘图、保留文字」。两步的粒度不同，**必须先按字节砍图**：
  //   - 先砍图：老消息还在，只是图不发，模型仍然看得到上下文；
  //   - 反过来（先 trimHistory）：40 条上限会先把整条老消息连图带字一起切掉，
  //     我们的保险丝就永远轮不到，而且被切掉的图**没有任何 system 说明**。
  // ## 哪道闸门先到（**不是「必然」，要按图的体积分档**）
  //
  // 评审 B 复验时拿真实 `trimHistory` 纠正过这一点，别把结论写宽：
  //
  //   - **大图（~4MB）**：24MB 预算只装 4 张，而 `trimHistory` 的 40_000 字符
  //     （每张图按 `IMAGE_CHAR_WEIGHT`=2000 记）能装 20 张 → **字节预算先撞，早约 5 倍**；
  //   - **小图（~4KB）**：24MB 能装约 **4600 张**，`trimHistory` 20 张就裁 →
  //     **反过来是 `trimHistory` 先撞**。
  //
  // 所以本段真正的保证只有一条：**图的总体积不会顶穿 30MB 闸门**，
  // 这和「谁先撞」无关——trimHistory 先撞时，那是既有的条数/字符规则在起作用
  // （对所有长对话都一样，非图片也一样），不是这次引入的行为。
  //
  // 为什么在 system 注入**之前**做：丢了几张 / 几张取不到这几句说明要写进 system，
  // 而 system 一旦进了 `trimHistory` 就成了「无条件保留」的那条，顺序反了说明会丢。
  //
  // ⚠️ 历史图有没有 `imageRefs` 是前端「这次怎么发的」决定的，不是请求体形状的一部分，
  // `guard.ts` 不校验它（guard 只认 content，见那里的 strict 白名单）。所以这里要
  // **宽松地**把 `imageRefs` 挑出来：不是数组就当没有（老前端 / 被改过的请求），
  // 不能因为一个额外字段把整轮对话 400 掉——那正是「用体验问题换功能问题」。
  const requestMessages = checked.body.messages as unknown[];
  const imageRefsOf = (m: unknown): HistoryImageRef[] | undefined => {
    if (typeof m !== "object" || m === null) return undefined;
    const refs = (m as Record<string, unknown>).imageRefs;
    if (!Array.isArray(refs)) return undefined;
    const clean: HistoryImageRef[] = [];
    for (const r of refs) {
      if (typeof r !== "object" || r === null) continue;
      const o = r as Record<string, unknown>;
      if (typeof o.key !== "string" || !o.key) continue;
      /*
       * 🚨 归属 + 形状校验（2026-12-06 评审 A 的 🔴-1 / 🟡-3）。
       *
       * 请求体里的 `imageRefs[].key` 是**用户可控的**。不校验的话，登录用户 1 只要塞
       * `{key:"u12/c5/xxx.jpg"}`，别人的图就会被取回来拼进他自己的上游上下文——
       * `/api/img` 的归属防线在追问这条路上完全失效，还能当 key 存在性探测器。
       *
       * `restoreHistoryImages()` 内部**也**判了一次（那道才是兜底，防止将来多一个调用点），
       * 这里再判一次是为了让**预算统计**从一开始就不把别人的图算进去
       * （否则「丢了几张」的数字会被别人的 key 污染）。两道都调同一个 `isOwnImageKey()`。
       */
      if (!isOwnImageKey(o.key, user.id)) {
        console.warn("[chat] 请求体里有不属于当前用户的 imageRefs key，已忽略");
        continue;
      }
      // bytes 认不出就当 0（第一轮按 0 估最保守：不因为一条脏数据把图全丢掉；
      // 第二轮会按 data URI 的真实长度兜住）
      const bytes = typeof o.bytes === "number" && Number.isFinite(o.bytes) && o.bytes > 0 ? o.bytes : 0;
      clean.push({ key: o.key, bytes });
    }
    // 摘掉认不出的条目后为空 = 没有图（空的 imageRefs 数组不该走进保险丝）
    return clean.length > 0 ? clean : undefined;
  };

  // ── 第一轮：按 refs 的真实字节预估，砍掉最旧的消息的图（不取字节）──
  const historyPlan = planHistoryImages(
    requestMessages as Array<{ role: string }>,
    imageRefsOf,
  );
  // ── 取图：只取第一轮挑剩下的 ──────────────────────────────────
  const restoredImages = await restoreHistoryImages(
    historyPlan.kept,
    (m) => dataUrisOf(m.content).length,
    // 归属校验在 restoreHistoryImages 内部（🔴-1）：请求体里的 key 是用户可控的，
    // 这里只传「我是谁」，不传「要取哪些」——取哪些由那边按 `u<userId>/` 自己判
    user.id,
  );
  // ── 第二轮：取回的 data URI 已占真实字节，超出剩余预算的再砍一轮（防脏 bytes）──
  /** 取回前后的图张数差 = 第二轮额外砍掉的张数（第二轮的 `droppedImages` 是相对取回后的） */
  const restoredImageCount = countDataUris(restoredImages.messages);
  const afterRestorePlan = planHistoryImages(
    restoredImages.messages as Array<{ role: string; content?: unknown }>,
    (m) => dataUriBytesOf(m.content),
    /*
     * ⚠️ 传**原始总预算**，不是 `historyPlan.budgetBytes`（剩余额度）。
     *
     * 第二轮的输入 `restoredImages.messages` 已经是**第一轮砍过的结果**：
     * 里面只剩「第一轮判定装得下」的那些图。再拿「剩余额度」当绝对额度，
     * 等于把第一轮已占的体积扣了两次 —— 实测 12 张 4MB 会只带出 1 张（应为 4 张）。
     */
    undefined,
    /*
     * ⚠️ **这两项必须和上面的 `imageRefsOf` 配对**（评审 B 复验抓到的 🔴）：
     *   - 这一轮的图**在 `content` 的 image_url 块里**，不在 `imageRefs` 上 →
     *     `strip: "content"` 才是真删（默认的 `"refs"` 等于什么都没删，
     *     账面 `droppedImages` 有数、实际照发，端到端照样 413）；
     *   - `dataUriBytesOf` 给的是 data URI 的**实际字符数**，已经是 body 字节 →
     *     `bytesAreFinal: true` 不再乘 4/3（否则高估 33%，多丢约 25% 的图，
     *     和「全量携带」的拍板冲突）。
     */
    { strip: "content", bytesAreFinal: true },
  );
  const afterRestoreImageCount = countDataUris(afterRestorePlan.kept);
  /** 第二轮额外砍掉的张数（取回后、再按真实体积砍掉的） */
  const secondRoundDropped = Math.max(0, restoredImageCount - afterRestoreImageCount);

  /*
   * 三条说明分开写、一起并进 system：原因是不同的，合并成一句会说不清
   * 「到底是保险丝主动丢的、还是 R2 取不到、还是体积兜底丢的」。
   * **没有触发的那条必须是 null**——「什么都没丢」却告诉模型「有图没带上」会误导它。
   */
  const imageNotes = [
    historyPlan.note,
    secondRoundDropped > 0
      ? `另有 ${secondRoundDropped} 张图因请求体积超出上限，没有随本次请求发送。`
      : null,
    // 「取不到」的口径 = 想带的 N 张里有 M 张最终没带上（R2 取失败 + 第二轮回体积删减）
    historyImagesMissingNote(
      restoredImages.attempted,
      restoredImages.missing + secondRoundDropped,
    ),
  ]
    .filter((n): n is string => typeof n === "string" && n.length > 0)
    .join("\n");

  const withSystem = appendSystemNote(
    injectDefaultSystemPrompt(afterRestorePlan.kept as unknown[]),
    imageNotes,
  );
  // ── 2026-12-15 用户拍板：上下文裁剪整段停用 ──────────────────────
  // 从历史里裁掉最老的消息会影响体验（模型失忆、一问一答被拆开），
  // 先把裁剪停掉，全量历史照发。下面这段是原来的裁剪调用，留作对照；
  // 恢复时把 `afterTrim` / `droppedCount` 两处改回去即可（测试里的
  // 源码接线断言也一并恢复）。
  // const trimmed = trimHistory(withSystem);
  // const droppedCount = trimmed.dropped;

  /*
   * ── ⑤.3 裁掉的消息要告诉**模型**（2026-12-06 用户拍板）──────────────
   *
   * `droppedCount` 原来只进响应头 `x-chat-truncated`（告诉用户），模型完全不知道
   * 前面还有内容——它会把「用户就说了这些」当成事实，于是可能对更早的内容胡编。
   *
   * ## 为什么放在 `trimHistory()` **之后**，而且必须「替换」不是「追加」
   *
   * 说明的文本要的正是 `trimHistory` 的结果（`dropped`），所以只能在它之后。
   * 而 `trimHistory` 的规则是「system 无条件保留且排在最前」，返回的
   * `messages[0]` **一定是**那条唯一的 system（`withSystem` 已经被
   * `injectDefaultSystemPrompt()` 注入过一条了），所以**在它之后改 system 是安全的**：
   *   - 不会被裁掉（它已经在保留名单里，裁剪已经结束了）；
   *   - 但**必须替换索引 0，不能追加**——追加会让上游收到两条 system，
   *     有的模型只取第一条、有的拼接，行为不可控；而且后面联网分支的
   *     `withWebSearchPrompt()` 还会再动一次 system，这里保持「只有一条」它才能正常工作。
   *
   * ## 为什么不就地改 `trimmed.messages[0]`
   *
   * `trimHistory` 的注释明写「返回的是原对象的引用（不复制、不改造）」——
   * 那条 system 是 `withSystem` 里的同一个对象，就地改会污染调用方手里的原数组
   * （`sent_payload` 快照拿的就是它）。所以 `appendSystemNoteInPlace()` 返回
   * **新数组 + 新 system 对象**，其余消息保持原引用。
   *
   * `dropped === 0` 时什么都不做（原样返回同一个数组）——不给正常对话加噪音。
   */
  // const afterTrim = appendSystemNoteInPlace(trimmed.messages, trimHistoryNote(droppedCount));
  // 裁剪停用期间：不裁、也不写那条「前面有 N 条没带上」的 system 说明。
  const afterTrim = withSystem;
  const droppedCount = 0;

  // 传给 forward 的请求体：用裁剪后的 messages **替换原值**。
  //
  // ⚠️ 这里**必须**改一份新的 Request，不能就地改 body——`req` 已经读过一次（clone 的
  // 是克隆体），原 `req` 的 body 流还在，改它不安全。做法是：新建一个 Request，
  // body 用新的 JSON（裁剪后的 messages），其余（method / headers / url）沿用原请求。
  // 注意 `chatId` 我们自己用，**会原样留在 body 里转发给上游**（与「只校验、不改造」
  // 一致：上游多半忽略未知字段，删掉反而让人排查不到）。
  // ⚠️ **`content-length` 必须删掉**（2026-12-05 自查抓到）。
  //
  // 裁剪改变了 body 的真实长度：原来的头是用户那条完整请求的长度，现在 body 短了。
  // 原样带过去会有两个后果：
  //   1. `forward()` 里那道体积闸门用的是 `content-length`——**裁剪后本该能过的大请求
  //      仍然会被判 413**，等于白裁；
  //   2. Node 的 fetch 看到 `content-length` 与实际 body 不一致，可能直接抛错或
  //      让上游读请求体超时。
  //
  // 删掉之后由 fetch 按实际 body 重新算（不传 `content-length` 就是让它自己算），
  // 代价是变成分块传输——对上游完全合法，也更诚实。
  // 这一轮实际落库的会话 id。`null` = 没存上（前端据此显示「这轮没存上」）。
  //
  // ⚠️ 声明必须在这里（forward 之前）：流式的 `onStreamText` 钩子在**调用 forward 时**
  // 就要传进去，而钩子是在流结束时才执行——那时 `savedChatId` 已经被下面
  // 同步建会话的代码填好了，所以闭包读到的必然是最终值。
  let savedChatId: number | null = checked.chatId;

  /**
   * 这一轮图片上传的结果（⑤.2 里启动、⑦ 之前落地）。
   *
   * 声明在这里而不是上传那一行：**联网分支**下 `forward` 在工具循环里被调用多次，
   * 上传结果要到循环结束时才等得到；两处（联网 / 普通）都要把结果交给同一个变量，
   * 后面落库和响应头都读它。初值取「没图」的形状，保证任何分支都不会读到 undefined。
   */
  let uploadedImages: UploadTurnImagesResult = {
    refs: [],
    failed: 0,
    degraded: null,
    intended: 0,
  };

  /**
   * 这一轮用户说了什么（落库用）。`null` = 不落库（这一轮没有 user 消息）。
   *
   * 2026-12-06（R2 存图）从 `trimmed.messages` 改成 `withSystem`：取回的图要在这一轮
   * **上传进 R2**，而上传的正是 `lastUser.content` 里的 data URI。裁剪只可能**从最旧的**
   * 砍起，但代码不该依赖这一点——真裁到最新那条时，用 `trimmed` 会拿到一条更早的
   * user 消息去落库，把「用户刚说的那句」和「哪张图属于它」同时弄错。
   * `withSystem` 里最后一条 user 消息才是这一轮的那句（和 `trimHistory` 至少保留一条的规矩一致）。
   */
  const lastUser = withSystem
    .slice()
    .reverse()
    .find((m) => (m as { role?: string }).role === "user") as
    | { role: ChatRole; content: unknown }
    | undefined;

  /**
   * 用户消息**存进库的文本**。
   *
   * 带图片时 content 是数组，数据库那一列是 `text`——**不能把 base64 塞进去**
   * （一张 4MB 的图就是 5MB 文本，表会被撑爆）。所以只存文字部分，
   * 图片的字节进 R2、引用写 `images` 列。
   *
   * ## 为什么不再拼「[N 张图片]」占位（2026-12-06 删）
   *
   * 那行字是**图还存不进库的年代**留下的补丁：当时图只能活在页面内存里，
   * 回看时总得有句话交代「这里本来有图」。现在图存进 R2 了，界面上直接渲染真图，
   * 再挂一行 `[1 张图片]` 就成了「文字气泡里莫名其妙多一句机器话」——
   * 用户明确要求删掉。
   *
   * 代价（有意接受）：迁移前的老消息 `images` 为 null，界面上就只剩用户当时打的字。
   * 那些图本来也从没存过，没有任何办法还原，留一句占位反而让人以为能找回来。
   *
   * ## 只发图不写字怎么落库
   *
   * `content` 是 `not null`，而且前端会把空串消息当空气泡丢掉。
   * 所以这种情况下写一个**空格**（不是空串）：语义上「这条消息没有文字」，
   * 但既满足列约束、又不会被当成空消息过滤掉。
   */
  const userTextForDb = (): string => {
    const c = lastUser?.content;
    if (typeof c === "string") return c;
    if (!Array.isArray(c)) return "";
    const texts: string[] = [];
    for (const b of c) {
      if (typeof b !== "object" || b === null) continue;
      const bb = b as Record<string, unknown>;
      if (bb.type === "text" && typeof bb.text === "string") texts.push(bb.text);
    }
    const joined = texts.join("\n").trim();
    // 只发了图没写字 → 存一个空格占位（见上面「只发图不写字」）
    return joined || " ";
  };

  /*
   * ── ⑤.2 这一轮的图存进 R2（2026-12-06）──────────────────────────
   *
   * 放在 `forward()` 之前、落库之前：回答照常流式返回，上传和它**并行**——
   * 下面的 `forward()` 是异步的，`Promise.all` 让「等上游首字节」和「等 R2 收图」
   * 同时进行，正常情况下不增加用户感知的等待。
   *
   * ## 为什么不用 `after()` 丢到响应之后
   *
   * `x-chat-images-degraded` 是**响应头**，必须在返回响应**之前**就决定。
   * 丢到 `after()` 里就只能事后写库或者寄希望于前端轮询，两条都不成立。
   *
   * ## 失败口径（硬要求）
   *
   * `uploadTurnImages()` **从不抛错**：R2 没配置就返回空、单张失败就跳过那张。
   * 这里拿到结果后只做两件事：把 refs 塞进落库的那条 user 消息、
   * 需要时打上降级标记。**图存不上绝不能让消息发不出去**——图是体验，
   * 回答是功能，不能用体验问题换功能问题。
   *
   * ## 为什么 chatId 可能传 0
   *
   * 新会话第一轮此时还没有 id（会话要等回答出来才建）。契约 1.2 允许中间段写 `c0`，
   * 清理按 `u<userId>/` 前缀扫，不受影响。**不为拿 id 提前建会话**：
   * 回答失败时那会留下一个空会话，比 c0 分组更糟。
   */
  const turnImageUris = dataUrisOf(lastUser?.content);
  /*
   * **不 await**：先拿到 Promise，和下面的 `forward()` 一起 `Promise.all` 等。
   * `uploadTurnImages()` 从不 reject，所以这里不会有「未处理的拒绝」。
   *
   * 为什么值得并行：一段回答的首字节要等上游思考，通常 1 秒以上；
   * 而 R2 一次 PUT 在手机网络上几百毫秒。串行等于把 R2 这段时间**整个加在首字节前面**，
   * 并行之后只要「上游不比 R2 快」，用户就完全感觉不到存图这一步。
   */
  const uploadImagesPromise = uploadTurnImages(user.id, savedChatId ?? 0, turnImageUris);

  // 这一轮要落库的内容。`null` = 不落库（本轮没有 user 消息）。
  //
  // ⚠️ `images` 在这里**还不知道**：key 要等 ⑤.2 的上传落地才有。所以先占个位，
  // 真正写进库是在 `persistTurn()` 里——那时上传结果已经等到了（每条分支都 `await` 过）。
  const userIdMessage = lastUser
    ? {
        content: userTextForDb(),
        // 用 `afterTrim`：快照要能重放出「上游实际收到的上下文」，其中 system 已经带了裁剪说明
        sentPayload: snapshotOf(checked.model, afterTrim),
        // R2 存图（2026-12-06）：`saveTurn` 里只有非空数组才写库，`undefined` = 这条消息没有图。
        // **这里固定是 undefined**：key 要等 ⑤.2 的上传落地才有，
        // 真正填进去的地方是 `persistTurn()`（那里上传一定已经完成了）。
        images: undefined as ImageRef[] | undefined,
      }
    : null;

  /** 把这一轮（user + assistant）写进库。流式 / 非流式两条路共用。 */
  const persistTurn = async (chatId: number, answer: string) => {
    if (!userIdMessage) return;
    /*
     * 空正文不落库（2026-12-06 code-quality 复审 P2-B）。
     *
     * `assistantTextFromJson` 的契约是「永远返回 string，永不返回 null」，
     * 所以 `localAnswer` 在模型回了空 content 时是 `""` 而不是 `null`——
     * 那样会落库一条**空白 AI 回复**，正是 2026-12-05 那次「历史里 AI 全是空」的坏数据。
     *
     * 宁可这一轮 assistant 不存（用户至少看不到一条空回复），也不要存坏数据。
     * 注意这里**只拦空串**：正常回答哪怕只有一个字也要存。
     */
    if (!answer.trim()) {
      console.warn("[chat] 这一轮没有正文，跳过 assistant 落库（避免空白历史）");
      return;
    }
    try {
      /*
       * R2 存图（2026-12-06）：user 消息的 `images` 只在**成功存进 R2 之后**才有值。
       *
       * 为什么这里是读 `uploadedImages` 而不是构造 `userIdMessage` 时就填好：
       * 上传和 `forward` 是并行的（⑤.2），构造那一刻 key 还不存在。
       * 到这里（⑦ 落库）上传已经落地（每条分支都等过 `uploadImagesPromise`），
       * 读到的一定是最终结果。
       *
       * 为什么用**副本**而不是改 `userIdMessage` 本身：`sent_payload` 之类别的字段
       * 不该被顺手影响，而且这个对象可能在被别处引用。
       *
       * 全部失败 / 没配置时 `uploadedImages.refs` 是空数组 → 传 `undefined`，
       * `saveTurn` / `appendMessage` 就不会写这一列（保持老行为：没有图）。
       * 存不上的那几张没有 key，硬写进去只会在界面留一个裂图。
       */
      const userTurn = {
        ...userIdMessage,
        images: uploadedImages.refs.length > 0 ? uploadedImages.refs : undefined,
      };
      await saveTurn(user.id, {
        chatId,
        turn: { userIdMessage: userTurn, assistantMessage: { content: answer } },
      });
    } catch (e) {
      console.error("[chat] 保存对话轮次失败:", (e as Error).message);
    }
  };

  const forwardHeaders = new Headers(req.headers);
  forwardHeaders.delete("content-length");

  /** 用当前这轮的消息重新造一个转发请求（每轮 tool 循环都要造一份） */
  const buildForwardReq = (messages: unknown[], base: Record<string, unknown>) =>
    new Request(req.url, {
      method: req.method,
      headers: forwardHeaders,
      body: JSON.stringify({ ...base, messages }),
      // @ts-expect-error Node 的 fetch 要求 half duplex 才能带 body 流；标准类型里没有这个字段
      duplex: "half",
    });

  // ── ⑥ 交给转发核心 ───────────────────────────────────────────────
  //
  // `segs` **写死**（guard.ts 的 chatSegs()）：前端传什么都影响不了打哪个上游接口。
  // `keyId: null`：网页版不属于任何一把密钥（记账 key_id = null 即「网页版」）。
  // `userId`：计费归属与限额求和的**唯一依据**。
  //
  // `rateKey` 必须传 `relay:user:<id>`：不传的话 `keyId` 恒为 null，
  // 所有网页用户会挤进同一个 `relay:global` 桶（300 次/分钟全站共享），互相限流。
  //
  // `allowedModels`：不在名单 → 400 `model not allowed`，不转发、不记账。
  //
  // 响应（含 SSE 流）**原样返回**，不包装、不改形状、不重算 usage。
  // 唯一的额外信息是**响应头**（见 ⑥.5）——流本身一个字节都不动。
  const forwardOpts = {
    rateKey: `relay:user:${user.id}`,
    allowedModels: whitelist,
    /*
     * 流式时把回答正文交出来（`SSEUsage.text`，forward 的嗅探侧顺手收集的）。
     * 不交出正文的话，落库的 assistant 消息只能是空串——2026-12-05 第一版
     * 就是这么干的，结果库里每条 AI 回复长度都是 0，对话历史等于废掉。
     *
     * 这里在 forward 的 after() 里、记账之后被调用；`savedChatId` 是在调用
     * forward 之后才被填的（同步建会话），而钩子要到流结束才执行，所以能读到最终值。
     */
    onStreamText: (text: string) => {
      const cid = savedChatId;
      if (cid == null) return; // 这一轮没会话可写
      // 流结束 ≠ 2xx：中途被掐断 / 上游报错时也写进去，但只写已经收到的部分。
      // 这样用户看到的历史和当时界面上的一致。
      return persistTurn(cid, text);
    },
  };

  /*
   * ── 联网的工具循环（2026-12-06）─────────────────────────────────────
   *
   * 为什么循环放在**这一层**而不是 forward 里：forward 是两条入口共用的记账核心，
   * 「多跑几轮」是网页对话的产品能力，不该塞进 API 入口（API 用户自己管 tools）。
   *
   * 每一轮都是一次**真实的 `forward()` 调用**，所以每一轮都照常限流、判额度、
   * 记账——不存在「工具轮不花钱」的免费通道。轮数上限 `MAX_TOOL_ROUNDS` 兜底，
   * 防止模型搜个不停把额度刷穿。
   *
   * ⚠️ 流式时最外层的响应**必须原样透传**给浏览器（约定不能破），
   * 中间轮次只有我们自己看得到，所以中间轮次一律**非流式**跑（`stream:false`），
   * 这样才能在服务端稳定地读出 `tool_calls` 并执行。
   */
  const wantsStream = checked.body.stream !== false;
  // 用 `afterTrim`：它才是「system 里已经带上裁剪说明」的那份，也是真正发上游的
  let loopMessages = afterTrim;
  let res: Response;
  let toolRounds = 0;
  /**
   * 联网工具循环攒下来的进度帧（SSE 文本）。
   *
   * 搜索是服务端串行跑的，每一轮都要等一次完整的上游调用。这些帧让前端能显示
   * 「正在联网搜索中（第 N 轮）」，而不是干等。**不是实时推的**，攒齐后
   * 随最终响应一起发——理由见下面的 `sseProgressFrame` 注释。
   */
  let progressFrames = "";
  /**
   * 本地构造的响应（`sseFromJson`）里已经有的正文。
   *
   * 🚨 2026-12-06 code-quality 审查抓到的 P0 回归：
   * `sseFromJson` 是我们自己 `new Response()` 出来的，**不经过 `forward()`**，
   * 所以挂在 forward `after()` 里的 `onStreamText` **永远不会被调用**。
   * 结果：联网 + 流式（前端默认路径）时三条落库分支全部落空，
   * **整轮 user + assistant 消息都丢了**——历史里联网的对话凭空消失。
   *
   * 这里把正文显式带出来，后面按「非流式」处理直接写库。
   */
  let localAnswer: string | null = null;

  if (checked.webSearch) {
    /*
     * ── 搜索凭据（2026-12-06）──────────────────────────────────────
     *
     * 从 `relay_settings` 读（加密存储，后台配）。**没配就不放行**：
     * 否则会变成「联网开着但每次都说搜不到」，用户完全看不出是配置问题。
     * 503 而不是 500：这不是程序出错，是功能没开通。
     *
     * 只在这里读一次，工具循环里复用同一个值——别在循环里反复查库。
     */
    let searchKey = "";
    try {
      /*
       * 🚨 必须用 getSecret 不是 getSetting（2026-12-06 code-quality 审查抓到的 P0）。
       *
       * `webSearchKey` 登记在 `SECRET_KEYS` 里，`setSetting` 落库时用 AES-GCM 加密，
       * 库里存的是 `v1:iv:tag:body` 密文。`getSetting` 是**读原始值、不解密**的
       * （settings.ts 里它的注释写明了这一点），拿它读出来就是那串密文——
       * 直接塞进 `Authorization: Bearer v1:...` 发给 DeepSeek 必然 401，
       * 表现是「联网开了但永远搜不到」，而且后台显示「已配置」，极难排查。
       */
      searchKey = (await getSecret(SETTING_KEYS.webSearchKey)) ?? "";
    } catch (e) {
      return serverError("读取搜索凭据失败", e);
    }
    if (!searchKey) {
      return jsonError(
        503,
        "web search unavailable",
        "联网搜索暂未开放（管理员还没有配置搜索服务）。可以先关掉联网直接提问。",
      );
    }

    /*
     * ── 每日搜索额度（2026-12-06，按**真实搜索次数**扣）──────────────────
     *
     * 搜索费是**站长自己出的钱**（不进用户额度），所以必须有硬上限。
     *
     * ⚠️ **对抗审查 P0-2 修**：原来是在进循环前按「请求」扣一次，
     * 但一次请求能引发 `MAX_TOOL_ROUNDS × WEB_SEARCH_MAX_CALLS_PER_ROUND` 次搜索
     * （= 6 次），限额和花费之间**没有线性关系**——名义 50 次，实际能搜 300 次，
     * 最坏成本被放大 6 倍。
     *
     * 现在改成：**每一次真实搜索之前**各扣一次。这样
     * `WEB_SEARCH_DAILY_LIMIT` 才名副其实——它就是「这个用户一天能搜多少次」。
     *
     * 扣减失败（额度用完）时不再执行那次搜索，并把「已达上限」作为 tool 结果
     * 回给模型，让它基于已有结果收尾——而不是把用户整轮对话打挂（429 只留给
     * **一次都还没搜**的情况，见下面）。
     *
     * ⚠️ 限流后端故障时 `hitRateLimitShared` 会退回内存计数并**放行**。
     *    对搜索这种花钱的口子这是明知的取舍：故障期间可能超额，
     *    但不会让所有人搜不了。真正的兜底是单批 / 轮数上限。
     */
    /*
     * 封禁复核（2026-12-06 对抗审查 P1-b）。
     *
     * `requireUser()` 已经判过封禁（session.ts:39），正常不会走到这里还带着封禁身份。
     * 唯一的缝隙是**查库失败时会降级信任签名**（session.ts:44-63 的已知取舍）——
     * 那种窗口期里，被封的账号仍可能打进来。
     *
     * 对普通转发来说这个取舍可以接受（下次请求就拦住了）；
     * 但**搜索费是站长自己出的钱**，比 token 更需要保守，所以这里再判一次。
     * 多读一次库是有意的成本：花钱的入口不该依赖降级路径。
     */
    const freshUser = await findUserById(user.id);
    if (freshUser && isBanned(freshUser)) {
      return jsonError(403, "account banned", "这个账号已被停用，无法使用联网搜索。");
    }

    const hitSearchQuota = () =>
      hitRateLimitShared(
        `websearch:user:${user.id}`,
        WEB_SEARCH_DAILY_LIMIT,
        WEB_SEARCH_DAILY_WINDOW_MS,
      );

    // 进循环前先探一次：额度已用尽就直接 429，连模型都不调（省一次失败调用）
    const firstQuota = await hitSearchQuota();
    if (!firstQuota.allowed) {
      return jsonError(
        429,
        "web search limit",
        `你今天的联网搜索次数已经用完（每天 ${WEB_SEARCH_DAILY_LIMIT} 次，` +
          `约 ${Math.ceil(firstQuota.resetInSeconds / 3600)} 小时后恢复）。` +
          `可以先关掉联网直接提问。`,
      );
    }

    // 先给 system 追加联网规则（**只在真的开了联网时**，见 webSearch.ts 的说明）
    loopMessages = withWebSearchPrompt(loopMessages);

    // 中间轮次强制非流式：我们要在服务端读 tool_calls
    const innerBody = { ...baseBody, stream: false };

    for (;;) {
      const r = await forward(
        { segs: chatSegs(), keyId: null, userId: user.id },
        buildForwardReq(loopMessages, innerBody),
        forwardOpts,
      );
      if (!r.ok) {
        // 上游报错（额度 402 / 400 / 5xx）：**直接把这一轮的响应交出去**，
        // 不再循环。错误体是 forward 造给用户看的，照原样返回最诚实。
        res = r;
        // 循环结束了：R2 上传也要落地（否则 `Promise.all` 那处永远等不到）
        uploadedImages = await uploadImagesPromise;
        break;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(await r.text());
      } catch {
        // 中间轮次读不出 JSON：交给用户一个明确的错误，而不是静默返回半截
        res = jsonError(502, "upstream error", "上游返回的内容无法解析");
        uploadedImages = await uploadImagesPromise;
        break;
      }

      const msg = toolCallsOf(parsed);
      const hitRoundLimit = msg != null && msg.calls.length > 0 && toolRounds >= MAX_TOOL_ROUNDS;
      if (!msg || msg.calls.length === 0) {
        /*
         * 模型这一轮没有再要工具：这一轮的 JSON **就是最终回答**。
         *
         * ⚠️ 2026-12-06 对抗审查 P1-1 修：**绝不能再发一次流式请求**。
         *
         * 原来的写法是「拿到非流式结果后，为了给浏览器 SSE 再 forward 一次」。
         * 那是**两次独立的上游调用、两笔真实 token 费用**，而用户只看到第二次的结果
         * ——第一笔纯属白烧，还带着 6 条搜索结果的长上下文，不便宜。
         *
         * 现在：开了流式就把已经拿到的正文**本地包装成 SSE**。
         * 前端拿到的仍然是一条正常的 `text/event-stream`（`chat/sse.ts` 的解析照常工作）：
         * 一个 `data:` 帧带正文，然后 `[DONE]`。没有第二次计费，也没有协议破坏。
         *
         * 代价（明知的）：这一轮没有真实的逐字流式，回答会**一次性出现**。
         * 联网场景下这点可以接受——用户等搜索结果时本来就已经等了，而且
         * 省下一整次上游调用比「最后一轮有打字机效果」更值。
         *
         * ✅ 2026-12-06 补：**前端仍然有打字机效果**。服务端一次性给出整段正文，
         * 浏览器那边的 `TypewriterBuffer` 照样按帧吐字（见 `chat/sse.ts`）。
         * 所以「一下子全出来」的观感其实是**服务端攒着不给**造成的，不是打字机坏了。
         * 现在进度帧先到、正文随后，前端就有了「搜索中 → 打字机」两段体验。
         */
        /* 记下这一轮的正文：sseFromJson 不走 forward，落库钩子不会被触发，得自己交出去 */
        localAnswer = assistantTextFromJson(parsed);
        /*
         * 这一支就是联网分支的终点（后面 `break`）。R2 上传在这里落地：
         * 它可能已经完成了，也可能还在跑——`await` 等的只是「落地」，
         * 不是重新发起。不在这里等的话，后面落库和响应头会读到一个空结果。
         */
        uploadedImages = await uploadImagesPromise;
        if (wantsStream) {
          // 进度帧排在正文前面，前端先显示「正在联网搜索中」再开始播字
          res = sseFromJson(parsed, progressFrames);
        } else {
          res = new Response(JSON.stringify(parsed), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        break;
      }

      /*
       * 到了轮数上限，模型**还在要工具**。
       *
       * 绝不能把这一轮的原始响应交给用户：那是一个 `finish_reason: "tool_calls"`
       * 的 JSON，正文是空的或只有「我来查一下」——前端会把它当成完整回答显示出来，
       * 而搜索结果根本没被使用（2026-12-06 自查发现）。
       *
       * 正确做法：**不再执行搜索**，给模型一个「工具用完了」的答复，
       * 逼它基于已有信息收尾。
       */
      if (hitRoundLimit) {
        const capped = [
          ...loopMessages,
          { role: "assistant", content: msg!.content || null, tool_calls: msg!.raw },
          ...msg!.calls.map((call) => ({
            role: "tool",
            tool_call_id: call.id,
            content: "已达本次对话的搜索次数上限，不能继续搜索。请基于已有结果作答，并说明信息可能不完整。",
          })),
          /*
           * ⚠️ skippedIds 也必须补（2026-12-06 redteam 复核指出的遗漏）。
           *
           * 第 4 轮的 `msg.calls` 同样被单批上限截过——只补 `calls` 会让被跳过的 id
           * 在上下文里找不到对应的 tool 消息。虽然这一轮之后不再发给上游（400 大概率
           * 不会真发生），但会让上面那段「每个 tool_calls 都要有 tool 消息」的注释
           * 变成假话，而那句注释正是防回归的依据。**两个数组必须一起补。**
           *
           * 文案也写准：这一条是**单批上限**挡的，不是「对话总次数」（两者都要说清）。
           */
          ...msg!.skippedIds.map((id) => ({
            role: "tool",
            tool_call_id: id,
            content:
              `一批里最多执行 ${WEB_SEARCH_MAX_CALLS_PER_ROUND} 个搜索，` +
              `这个调用没有执行（本次对话的搜索次数也已到上限）。请基于已有结果作答。`,
          })),
        ];
        /*
         * 这是联网分支的**最后一次**上游调用，后面不再循环 —— 所以在这里把 R2 上传
         * 一起等到（和普通分支同一个口径，见 ⑤.2）。之前那些中间轮次不用等：
         * 它们的结果用户看不到，等上传只会拖慢轮次之间的循环。
         */
        const [fwdRes, uploadRes] = await Promise.all([
          forward(
            { segs: chatSegs(), keyId: null, userId: user.id },
            buildForwardReq(capped, { ...baseBody, stream: wantsStream }),
            forwardOpts,
          ),
          uploadImagesPromise,
        ]);
        res = fwdRes;
        uploadedImages = uploadRes;
        break;
      }

      // 模型要调工具：**逐个扣额度**再执行搜索 → 把结果拼回对话 → 下一轮
      toolRounds++;
      const calls = msg.calls;

      /*
       * 记一帧进度（2026-12-06 新增）。
       *
       * ⚠️ **这些帧不是实时推出去的，而是攒起来塞进最终的那个 SSE 响应。**
       *
       * 为什么不做成真流式：函数现在是一个同步 `await` 的循环，要真推流就得把
       * 整个循环搬进 `ReadableStream` 的 `start()` 里，而 `x-chat-id` / 落库 /
       * `after()` 都依赖循环结束后的状态——那样改动面太大、风险远高于收益。
       *
       * 攒起来发仍然是**有意义的进度**：前端拿到流之后按到达顺序先显示
       * 「正在联网搜索中（第 N 轮）」，再开始打字机播正文。用户看到的顺序是对的，
       * 只是「搜索中」这段和正文一起到达（实际延迟由上游决定）。
       *
       * 真正的实时进度需要把循环搬进 stream，登记在 TECH-DEBT 里，不在本轮做。
       */
      progressFrames += sseProgressFrame("searching", toolRounds);

      /*
       * 每一次真实搜索单独扣一次额度（P0-2）。
       *
       * `hitSearchQuota()` 是原子自增，所以并发调用（Promise.all）也是安全的：
       * 每个调用各自抢一个名额，抢不到的那次**不执行搜索**，
       * 改成回一句「已达上限」，让模型基于已有结果收尾——
       * 而不是抛 429 把整轮对话打挂（用户已经花掉的 token 不该白费）。
       */
      const outcomes = await Promise.all(
        calls.map(async (call) => {
          const q = await hitSearchQuota();
          if (!q.allowed) {
            return {
              ok: false,
              results: [],
              error: "今天的联网搜索次数已用完",
            } satisfies SearchOutcome;
          }
          return runSearchTool(call, searchKey, {
            userId: user.id,
            chatId: savedChatId,
            model: checked.model,
          });
        }),
      );
      /*
       * 每个 call（**含被超限跳过的**）都必须有一条 `role:"tool"` 回给上游。
       *
       * 🚨 漏了 skippedIds 那几条，assistant 的 `tool_calls[].id` 就找不到对应的
       * tool 消息，OpenAI 兼容接口会直接 400（2026-12-06 对抗审查指出的坑）。
       */
      const toolMsgs = [
        ...calls.map((call, i) => ({
          role: "tool",
          tool_call_id: call.id,
          content: formatSearchResults(outcomes[i]!),
        })),
        ...msg!.skippedIds.map((id) => ({
          role: "tool",
          tool_call_id: id,
          content:
            `本次最多执行 ${WEB_SEARCH_MAX_CALLS_PER_ROUND} 个搜索，这个调用没有执行。` +
            `如果已有结果足够，请直接作答；不够就基于现有信息回答并说明信息可能不完整。`,
        })),
      ];
      loopMessages = [
        ...loopMessages,
        { role: "assistant", content: msg.content || null, tool_calls: msg.raw },
        ...toolMsgs,
      ];
    }
  } else {
    /*
     * 和 R2 上传**并行**（见 ⑤.2 的注释）：`Promise.all` 只负责「两个都等到」，
     * `forward` 的返回值就是这里的 `res`，上传的结果交给下面的 ⑦ 用。
     */
    const [fwdRes, uploadRes] = await Promise.all([
      forward(
        { segs: chatSegs(), keyId: null, userId: user.id },
        buildForwardReq(loopMessages, { ...baseBody, stream: checked.body.stream as boolean | undefined }),
        forwardOpts,
      ),
      uploadImagesPromise,
    ]);
    res = fwdRes;
    uploadedImages = uploadRes;
  }

  // ── ⑦ 落库：这一轮写进服务端会话 ──────────────────────────────────
  //
  // 放 `after()` 里：**绝不能因为存库慢 / 失败而拖慢或搞挂回答**。
  // 写库失败的后果是「这一轮没存上」，前端靠「响应有没有 `x-chat-id`」知道。
  //
  // 存什么：
  //   - user 消息：`content` 是用户这一轮**最后一条** user 消息的原文；
  //     `sent_payload` 是**发送时快照**（裁剪后的完整上下文 + 模型）；
  //   - assistant 消息：**这一轮的回答正文**。流式和非流式走两条不同的路
  //     （见下面 `streamed` 的分支），但都必须是真的正文。
  //
  // ⚠️ **曾经这里流式一律存空串**（2026-12-05 第一版），理由是「服务端不解析流」。
  // 上线实测发现后果很严重：库里 user 消息都在、assistant 全是长度 0，
  // 对话历史点开只见自己说的话、AI 的回复全没了——等于把历史废掉。
  // 现在改成从 `forward` 的嗅探侧顺手取正文（`opts.onStreamText`），
  // 不再需要单独 tee 一条流。
  //
  // ⚠️ 只有 **2xx** 才落库。4xx / 5xx 时这一轮没有产生回答，存进去会出现
  // 「用户说了一句、AI 一片空白」的坏数据；用户重发即可。
  const ok = res.ok;

  /*
   * 「是不是真流式」和「正文要不要等流结束」是两件事。
   *
   * `streamed`：响应是不是 SSE（决定能不能 `res.clone().json()`）；
   * `needsStreamHook`：正文是不是还得靠 forward 的 `onStreamText` 交出来。
   * 本地 `sseFromJson` 造的那条**是** SSE，但正文我们手上已经有（`localAnswer`），
   * 不需要也不可能有钩子——这正是上面 P0 回归的修法。
   */
  const streamed = isEventStream(res);
  const needsStreamHook = streamed && localAnswer === null;

  /*
   * 非流式：正文在响应体里，**读 clone** 取。
   * 绝不能读 `res.body` 本身——那会把响应吸干，浏览器那边就什么都收不到了
   * （PITFALLS 里有同一条：body 只能读一次）。
   *
   * 流式：`null`，正文由 `onStreamText` 在流结束时交出。
   * 两条路最终都写进同一个 `assistantMessage.content`。
   */
  let assistantText: string | null = localAnswer;
  if (ok && lastUser && !streamed) {
    try {
      assistantText = assistantTextFromJson(await res.clone().json());
    } catch {
      assistantText = "";
    }
  }

  if (ok && userIdMessage) {
    // `after()` 的语义：响应（含流）结束后再跑，Vercel 不会提前掐。
    //
    // **为什么「新建会话」是同步等待的**：`x-chat-id` 要在响应头里带出去，
    // 所以建库必须发生在返回响应之前（一次 insert，几十毫秒）。
    // 它只在「新会话第一轮」发生，而且**只建空会话**——
    // 消息要等回答出来才写（流式时正文在流结束才拿得到）。
    if (savedChatId == null) {
      try {
        const created = await createChat(user.id, checked.model);
        savedChatId = created.id;
      } catch (e) {
        savedChatId = null;
        console.error("[chat] 新建会话失败（这一轮不落库）:", (e as Error).message);
      }
    }

    if (savedChatId != null && !needsStreamHook) {
      // 正文已经在手上（非流式 / 本地包装的 SSE）：整个落库放 after()，不占首字节时间
      const chatId = savedChatId;
      const answer = assistantText ?? "";
      after(() => persistTurn(chatId, answer));
    }
    // 流式：不在这里落库。正文要等流结束才拿得到，由 `onStreamText` 交出并写库。
    //
    // ⚠️ 钩子**必须在调用 forward 的那一刻就传进去**（见上面工具循环里每一处
    // `forward(..., forwardOpts)`）——事后补挂是挂不上的，因为响应流已经交出去了。
    // 这里靠一个闭包变量中转：`savedChatId` 在 forward 返回后才可能从 null 变成真 id，
    // 而 `onStreamText` 是在流结束（更晚）才被调用，所以读到的必然是最终值。
  }

  // ── ⑥.5 加响应头（流原样不动）────────────────────────────────────
  //
  // ⚠️ 绝不能用 `res.clone()` 再包一层：那样两个 Response 各持一半流，
  // 谁先被 GC 谁的流就断。正确做法是 `new Response(res.body, {...})`——
  // **转发同一个 body 引用**，只是换了个带额外头的 Response 壳。
  //
  // 只在「这一轮真的存了」时才带 `x-chat-id`；否则前端没法区分
  // 「存上了」和「静默失败」。
  const outHeaders = new Headers(res.headers);
  if (savedChatId != null) outHeaders.set("x-chat-id", String(savedChatId));
  // 裁剪了多少条：**只有当 x-chat-id 存在时才告诉前端**？不——裁了就要说，
  // 和存没存上无关（用户该知道上下文被裁了，否则会以为 AI 失忆）。
  if (droppedCount > 0) outHeaders.set("x-chat-truncated", String(droppedCount));
  /*
   * 图片降级（2026-12-06，契约 3.3 第 3 点）：这一轮的图**没存上**，但回答照常。
   *
   * 值是可读的简短英文 token（现在是 `upload-failed`；只有「至少一张存失败」时才出现，
   * 全部成功 / R2 没配置都不带）。前端只判断「这个头在不在」，值留给排查用。
   *
   * 只在 `res.ok` 时带：上游报错时这一轮本来就没落库（没有 `x-chat-id`），
   * 前端会走错误提示，再叠一句「图没存上」只是噪音。
   */
  if (res.ok && uploadedImages.degraded) {
    outHeaders.set("x-chat-images-degraded", uploadedImages.degraded);
  }

  return new Response(res.body, { status: res.status, headers: outHeaders });
}

/** 405：这个口子只收 POST */
export const GET = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
export const HEAD = methodNotAllowed;
export const OPTIONS = methodNotAllowed;
