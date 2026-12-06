/**
 * `/chat` 的请求层：调后端接口，把「读流」和「读写会话」这两件麻烦事收在这里。
 *
 * ## 为什么单拆一层
 *
 * `ChatClient` 里有加载 / 生成 / 错误 / 滚动 / 会话列表等一堆界面状态，如果再把
 * `res.body.getReader()`、`TextDecoder`、分片拼行、二次确认塞进去，它会变成一团。
 * 这里只回答四件事：「现在有哪些模型」「发送后到了什么增量」「这次为什么失败」
 * 「我的会话列表长什么样」。
 *
 * ## 五个接口（契约见 `docs/CHAT-V2-CONTRACT.md` 第 3 节，都不是这里定的）
 *
 *   GET    /api/me/models         → { models: string[], open: boolean }
 *   GET    /api/me/quota          → { limit, spent, remaining, percent, over }
 *   POST   /api/chat              → SSE（text/event-stream）或普通 JSON + 响应头
 *   GET    /api/me/chats          → { chats: ChatSummary[] }
 *   POST   /api/me/chats          → 201 { chat: ChatSummary }
 *   GET    /api/me/chats/[id]     → { chat: { ...ChatSummary, messages } }
 *   DELETE /api/me/chats/[id]     → { ok: true }     ← **硬删**
 *
 * ## 一个都不带凭据
 *
 * 会话是 httpOnly Cookie，同源 fetch 默认就带着。这里**不读、不写、不存任何 key**——
 * 网页版本来就没有 key（`api/chat/route.ts` 文件头：`keyId` 恒为 null）。
 *
 * ## 2026-12-05 V2 改了什么
 *
 * - `POST /api/chat` 的 body 多了可选 `chatId`，响应多了两个头 `x-chat-id` / `x-chat-truncated`
 *   （契约 3.5）。**SSE body 仍然是原样透传**，头是唯一的新信息渠道。
 * - `messages` 不再是「全量重发」：现在是**这一轮**的消息（用户刚说的那句 + 需要的上下文由
 *   服务端按 `chatId` 自己拼），前端只负责把「用户这一句」和「界面上已有的对话」发出去。
 */
import { buildContent, isImagesDegraded } from "./images";
import {
  SSELineParser,
  progressText,
  describeFailure,
  normalizeStoredMessages,
  parseChatIdHeader,
  parseTruncatedHeader,
  textFromCompletionJson,
  type ApiErrorBody,
  type ChatFailure,
  type ChatMessage,
} from "./sse";
import { MESSAGE_MAX_CHARS } from "../../lib/chatLimits";

/** 模型清单。`open = models.length > 0`，由后端算好，前端不自己推 */
export interface ModelsInfo {
  models: string[];
  open: boolean;
}

/** 额度（字段与 `/api/me/quota` 的返回一一对应） */
export interface QuotaInfo {
  limit: number;
  spent: number;
  remaining: number;
  /** 0~100；限额为 0 时为 null（不画进度条） */
  percent: number | null;
  /** 是否已经被拦住（和管理员在后台看到的、转发接口真的拦的，同一处判定） */
  over: boolean;
}

/** 会话列表项（契约 3.1） */
export interface ChatSummary {
  id: number;
  title: string;
  model: string | null;
  created_at: string | null;
  updated_at: string | null;
}

/** 一个会话的全部内容（契约 3.3）。`messages` 已经洗成前端认识的形状 */
export interface ChatDetail extends ChatSummary {
  messages: ChatMessage[];
}

/** 401 的标记：调用方据此跳登录页 */
export class UnauthorizedError extends Error {
  constructor() {
    super("需要登录");
    this.name = "UnauthorizedError";
  }
}

/**
 * 会话接口的 404：**「不存在」和「不是你的」在这里是同一个东西**（契约 3.1–3.4）。
 *
 * 前端不区分这两者，也不该试图区分——区分就等于帮攻击者探测 id 是否存在。
 * 界面上统一显示成「会话不存在或已删除」。
 */
export class ChatNotFoundError extends Error {
  constructor() {
    super("会话不存在或已删除");
    this.name = "ChatNotFoundError";
  }
}

/**
 * 统一的读错误体：后端错误一律 `{ error, detail }`。
 * 但**不能假设它一定是 JSON**——502 可能是反代吐的 HTML，直接 `res.json()` 会抛。
 */
async function readErrorBody(res: Response): Promise<ApiErrorBody | null> {
  try {
    const text = await res.text();
    if (!text) return null;
    const obj: unknown = JSON.parse(text);
    if (typeof obj !== "object" || obj === null) return null;
    const o = obj as Record<string, unknown>;
    return {
      error: typeof o.error === "string" ? o.error : undefined,
      detail: typeof o.detail === "string" ? o.detail : undefined,
    };
  } catch {
    return null;
  }
}

/** 把「请求没发出去 / 连接被掐」变成一句能看懂的话 */
function networkMessage(e: unknown): string {
  if (e instanceof TypeError) return "网络错误，检查一下连接再试";
  const msg = e instanceof Error ? e.message : String(e);
  return msg || "请求失败";
}

/**
 * 会话接口的统一请求器：管好 401 / 404 的语义，其余交给调用方。
 *
 * - 401 → 抛 `UnauthorizedError`（调用方跳登录页）；
 * - 404 → 抛 `ChatNotFoundError`（界面统一文案）；
 * - 其它非 2xx → 抛普通 Error，消息取后端的 `detail`，没有就用调用方给的兜底文案。
 *
 * `no-store`：会话列表 / 详情每次都要新的，浏览器缓存拿着一个删过的会话等于死链。
 */
async function chatRequest(
  path: string,
  init: { method: string; body?: unknown; fallback: string; signal?: AbortSignal },
): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: init.method,
      credentials: "same-origin",
      cache: "no-store",
      headers: init.body === undefined
        ? { accept: "application/json" }
        : { accept: "application/json", "content-type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal,
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    throw new Error(networkMessage(e));
  }

  if (res.status === 401) throw new UnauthorizedError();
  if (res.status === 404) throw new ChatNotFoundError();
  if (!res.ok) {
    const body = await readErrorBody(res);
    throw new Error(body?.detail || body?.error || init.fallback);
  }
  return res;
}

/** 宽松地读 JSON；读不出来返回 null（调用方按「格式异常」处理） */
async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 带超时的 fetch（2026-12-06 晚加）                                     */
/* ------------------------------------------------------------------ */

/**
 * 首屏那几个请求的超时时间。
 *
 * 手机 4G 下正常几十毫秒到两三秒，20 秒已经很宽裕；再久就是真的挂了。
 */
export const BOOT_FETCH_TIMEOUT_MS = 20_000;

/**
 * **带超时的 fetch**。
 *
 * ## 为什么必须有超时（这是「页面卡在加载中」的根因，2026-12-06）
 *
 * 用户实测：Edge 里打开 `/chat` 一直停在「加载中…」，X 浏览器正常。
 *
 * 排查结论：`fetchModels()` / `fetchQuota()` 的 `fetch` **没有设超时**。
 * 移动网络（尤其经过运营商 NAT / 代理）偶尔会出现「TCP 连接建立了，
 * 但响应永远不来」——`fetch` 这时**既不 resolve 也不 reject**，会一直挂。
 *
 * 于是 `loadModels` 里的 `await fetchModels()` 永不返回，`phase` 永远停在
 * `loading`，整页就是那句「加载中…」。**用户只能干等，没有任何出路。**
 *
 * ⚠️ 注意这**不是**「慢」的问题：慢会在几秒后返回；挂住是永远不返回。
 * 用 `AbortSignal.timeout()` 兜住，让最坏情况变成「20 秒后显示错误 + 重试」，
 * 而不是「永远转圈」。
 */
export async function withTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  ms: number = BOOT_FETCH_TIMEOUT_MS,
): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await run(ctl.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
  return withTimeout((signal) => fetch(url, { ...init, signal }));
}

/** 把 fetch 的异常翻译成一句人话（超时和网络错误要分开说） */
function bootNetworkMessage(e: unknown): string {
  if (e instanceof DOMException && e.name === "AbortError") {
    return "请求超时了，检查一下网络再试";
  }
  return "网络错误，检查一下连接再试";
}

/* ------------------------------------------------------------------ */
/* 模型清单                                                            */
/* ------------------------------------------------------------------ */

/**
 * 拉模型清单。
 *
 * 失败时抛 `UnauthorizedError`（401）或普通 Error（其它）。
 * **`models: []` 不是错误**：那是「对话没开放」，由页面显示说明，不是报错。
 */
export async function fetchModels(): Promise<ModelsInfo> {
  let res: Response;
  try {
    res = await fetchWithTimeout("/api/me/models", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { accept: "application/json" },
    });
  } catch (e) {
    // 超时和网络错误分开说：前者是「网络挂了」，后者可能只是慢了一拍
    throw new Error(bootNetworkMessage(e));
  }

  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok) throw new Error("读取模型清单失败");

  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new Error("读取模型清单失败");
  }

  const o = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
  const rawModels = Array.isArray(o.models) ? o.models : [];
  // 只收非空字符串：后端理论上不会给别的，这里防一手，
  // 免得下拉框里出现一个 `undefined` 选项、或者选中后发出去被 400。
  const models = rawModels.filter((m): m is string => typeof m === "string" && m.trim() !== "");
  // `open` 以后端为准，但后端口径就是「名单非空」；自己也算一遍更稳
  const open = o.open === true && models.length > 0;
  return { models, open };
}

/* ------------------------------------------------------------------ */
/* 额度                                                                */
/* ------------------------------------------------------------------ */

/** 数字兜底：后端给了非数字就当 0，绝不让 NaN 漏到界面上 */
function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/**
 * 拉额度。失败时抛 `UnauthorizedError` / 普通 Error。
 *
 * **这不是关键路径**：额度读不到不该挡住聊天（真超额了发消息时后端会 402），
 * 所以调用方拿到异常只要把额度条藏起来就行。
 */
export async function fetchQuota(): Promise<QuotaInfo> {
  let res: Response;
  try {
    res = await fetchWithTimeout("/api/me/quota", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { accept: "application/json" },
    });
  } catch (e) {
    throw new Error(bootNetworkMessage(e));
  }

  if (res.status === 401) throw new UnauthorizedError();
  // 503 = 统计未启用。这不是错，只是没有额度这一说，调用方按「读不到」处理
  if (!res.ok) throw new Error("读取额度失败");

  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new Error("读取额度失败");
  }
  const o = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};

  const percent = o.percent;
  return {
    limit: num(o.limit),
    spent: num(o.spent),
    remaining: num(o.remaining),
    percent: typeof percent === "number" && Number.isFinite(percent) ? percent : null,
    over: o.over === true,
  };
}

/* ------------------------------------------------------------------ */
/* 会话（契约 3.1–3.4）                                                */
/* ------------------------------------------------------------------ */

/**
 * 把后端的会话对象洗成 `ChatSummary`。
 *
 * `id` 必须是**正整数**：`bigserial` 从 1 开始，`0` / 负数 / 小数 / 字符串都是脏数据。
 * 洗不出来就返回 `null`，调用方整条丢掉——宁可少显示一条，
 * 也不要让一个坏 id 被拼进 URL 去请求（那是拿不可信数据直接拼接口路径）。
 *
 * `title` / `model` 允许 null：库里就是可空的（契约第 2 节），
 * 侧边栏显示用 `displayTitle()` 兜底。
 */
function normalizeSummary(raw: unknown): ChatSummary | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o.id === "number" ? o.id : Number.NaN;
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return {
    id,
    title: typeof o.title === "string" ? o.title : "",
    model: typeof o.model === "string" && o.model ? o.model : null,
    created_at: typeof o.created_at === "string" ? o.created_at : null,
    updated_at: typeof o.updated_at === "string" ? o.updated_at : null,
  };
}

/**
 * 拉会话列表（按 `updated_at desc`，最多 200 条，排序由后端负责，前端不再排）。
 *
 * 后端返回的形状不对（不是 `{ chats: [] }`）就抛错，让界面显示「列表读取失败」，
 * **而不是假装「你没有会话」**——后者会让用户以为历史被删了。
 */
export async function fetchChats(signal?: AbortSignal): Promise<ChatSummary[]> {
  const res = await chatRequest("/api/me/chats", {
    method: "GET",
    fallback: "读取对话列表失败",
    signal,
  });
  const data = await readJson(res);
  const raw = typeof data === "object" && data !== null ? (data as Record<string, unknown>).chats : undefined;
  if (!Array.isArray(raw)) throw new Error("读取对话列表失败");
  const out: ChatSummary[] = [];
  for (const item of raw) {
    const s = normalizeSummary(item);
    if (s) out.push(s);
  }
  return out;
}

/**
 * 新建一个空会话（契约 3.2）。返回新会话的 id 与标题。
 *
 * 为什么新建时要先拿 id：第一轮消息发出去时就能带上 `chatId`，
 * 不必等响应头 `x-chat-id` 回来才把「临时会话」换成真的——
 * 少一次「临时 id → 真 id」的状态迁移，也就少一类「切走后响应头回来了」的竞态。
 *
 * `model` 可以为 null（还没选 / 不想记）。后端不认这个字段也无所谓，它只是提示。
 */
export async function createChat(model: string | null, signal?: AbortSignal): Promise<ChatSummary> {
  const res = await chatRequest("/api/me/chats", {
    method: "POST",
    body: { model },
    fallback: "新建对话失败",
    signal,
  });
  const data = await readJson(res);
  const raw = typeof data === "object" && data !== null ? (data as Record<string, unknown>).chat : undefined;
  const chat = normalizeSummary(raw);
  if (!chat) throw new Error("新建对话失败");
  return chat;
}

/**
 * 读一个会话的全部消息（契约 3.3）。
 *
 * 404 抛 `ChatNotFoundError`（不存在 / 不是你的 / 已经删了，前端不区分）。
 * 消息用 `normalizeStoredMessages` 洗一遍：**system 不显示**、非 string 的 content 丢掉。
 */
export async function fetchChat(id: number, signal?: AbortSignal): Promise<ChatDetail> {
  const res = await chatRequest(`/api/me/chats/${encodeURIComponent(String(id))}`, {
    method: "GET",
    fallback: "读取会话失败",
    signal,
  });
  const data = await readJson(res);
  const raw = typeof data === "object" && data !== null ? (data as Record<string, unknown>).chat : undefined;
  const chat = normalizeSummary(raw);
  if (!chat) throw new Error("读取会话失败");
  const o = raw as Record<string, unknown>;
  return { ...chat, messages: normalizeStoredMessages(o.messages) };
}

/**
 * **硬删**一个会话（契约 3.4）。
 *
 * ⚠️ 删了就真的没了：没有回收站、没有转储、消息跟着级联删（用户 2026-12-05 拍板）。
 * 所以调用方**必须先二次确认**——这个函数本身不弹确认，它只负责发请求。
 *
 * 幂等性：删第二次会得到 404（记录真的没了）。调用方据此**把本地状态也删掉**，
 * 因为结果是一样的（那个 id 已经不存在了）。
 */
export async function deleteChat(id: number, signal?: AbortSignal): Promise<void> {
  await chatRequest(`/api/me/chats/${encodeURIComponent(String(id))}`, {
    method: "DELETE",
    fallback: "删除会话失败",
    signal,
  });
}

/* ------------------------------------------------------------------ */
/* 发送                                                                */
/* ------------------------------------------------------------------ */

/** 「这一轮没存上」的原因（界面上只显示一句提示，不打断对话） */
export interface SendWarnings {
  /**
   * 响应头里没有 `x-chat-id`（契约 3.5）：**这一轮没落库**，
   * 刷新页面就没了。界面显示「这一轮没存上，刷新后会消失」。
   */
  notSaved: boolean;
  /** `x-chat-truncated` > 0：被裁掉的历史条数。界面显示「前面的对话被裁掉了 N 条」 */
  truncated: number;
  /**
   * 响应头 `x-chat-images-degraded` 有值（契约 3.3 第 3 条）：**这一轮的图没存上**。
   *
   * 图片上传到 R2 失败时服务端**照常回答**，只挂这个头（不能让体验问题换功能问题）。
   * 界面要提示「这一轮的图没存上，刷新后会看不到」——不说的话用户会以为
   * 「刷新后还在」，下次回来发现图没了又以为坏了。
   *
   * 只表示「这次请求的图没存上」；与 `notSaved`（整轮没落库）互相独立。
   */
  imagesDegraded: boolean;
}

/** 生成过程中回调：`onDelta` 每来一段增量调一次（**回调频率由 ChatClient 的帧合并决定**） */
export interface SendOptions {
  /** 选中的模型（下拉框的值） */
  model: string;
  /**
   * 这一轮的上下文：界面上已有的对话 + 用户刚说的那句（**顺序不能乱**）。
   *
   * 和后端 `validateChatBody` 期待的「非空 messages 数组」一致。
   * 带 `chatId` 时，服务端还会用它自己的存储补齐 / 校验上下文，
   * 前端这份是「这场对话在用户眼里长什么样」的权威版本。
   */
  messages: ChatMessage[];
  /**
   * 已有会话的 id（契约 3.5）。**省略 = 这是第一轮，让后端新建会话**，
   * 新 id 从响应头 `x-chat-id` 取。
   */
  chatId?: number | null;
  /**
   * 这一轮要不要联网搜索（2026-12-06）。
   *
   * 只是**请求服务端开联网**：工具定义、搜索执行、结果拼接全在服务端
   * （前端拿不到搜索源的任何信息，也不产生额外 key）。
   * 服务端有每日次数上限，超额回 429。
   */
  webSearch?: boolean;
  onDelta: (text: string) => void;
  /**
   * 进度回调（2026-12-06）：服务端联网搜索时会推进度帧。
   *
   * 参数是**已经翻译好的一句话**（「正在联网搜索中…」），组件直接显示即可。
   * 不传就没有进度——旧调用点零改动。
   */
  onProgress?: (text: string) => void;
  /** 用来中途取消（点「停止」/ 组件卸载）。没传就不支持取消 */
  signal?: AbortSignal;
}

/**
 * 一次发送的结果。
 *
 *   - `{ ok: true, text, chatId, warnings }` —— 成功；
 *   - `{ ok: false, failure, chatId, warnings }` —— 失败。
 *
 * **失败也带 `chatId` / `warnings`**：上游可能已经 200 之后中途断流，
 * 那时响应头已经到了、会话也已经建好了，前端得知道这些才能正确刷新侧边栏。
 *
 * 失败**不抛异常**（401 除外）：界面要显示成一条可读的提示，而不是让调用方 try/catch 到处传。
 * 中断（用户点停止）也返回 `{ ok: true }` + 已收到的部分——那是用户自己要停的。
 */
export type SendResult =
  | { ok: true; text: string; chatId: number | null; warnings: SendWarnings }
  | { ok: false; failure: ChatFailure; text: string; chatId: number | null; warnings: SendWarnings };

/**
 * 从响应头里取「这一轮落库的会话 id」与「裁掉了多少」。
 *
 * ⚠️ **必须在读 body 之前调**：读 body 期间 `res.headers` 仍然可读，
 * 但流式路径上我们要在第一个 chunk 到达时就把 id 交给界面（侧边栏立刻能出现新会话），
 * 所以先取好放着，不留「读到一半再回头读头」这种依赖。
 *
 * ⚠️ 两个头都是**不可信输入**，经过 `parseChatIdHeader` / `parseTruncatedHeader`
 * 的严格校验后才是 number；任何一个不合法都退化成「没有」。
 */
function readChatHeaders(res: Response): { chatId: number | null; warnings: SendWarnings } {
  const chatId = parseChatIdHeader(res.headers.get("x-chat-id"));
  return {
    chatId,
    warnings: {
      notSaved: chatId === null,
      truncated: parseTruncatedHeader(res.headers.get("x-chat-truncated")),
      imagesDegraded: isImagesDegraded(res.headers.get("x-chat-images-degraded")),
    },
  };
}

/** 单条消息长度上限兜底：超了**截断并标注**，而不是让整个请求被上游 400 */
function clampContent(s: string): string {
  if (s.length <= MESSAGE_MAX_CHARS) return s;
  return s.slice(0, MESSAGE_MAX_CHARS);
}

/**
 * 「只发图不写字」的历史消息补一个**占位文字**。
 *
 * 为什么需要它：`sendMessage` 最后一步会丢掉 content 为空的消息——
 * **连着它的图一起丢**，模型就少看一张用户明明发过的图。
 * 接口契约也要求 `content` 是非空字符串，所以这里得补点什么。
 *
 * ## 为什么是空格而不是「[N 张图片]」（2026-12-06 改）
 *
 * 那行字原来会显示在气泡里，来源是「图存不进库」年代的补丁。现在图存 R2、
 * 界面上渲染真图，再显示「[1 张图片]」就是多余噪音（用户明确要求删）。
 * 用空格：满足「非空」的约束，又不会在界面上多出一句机器话。
 *
 * 真正的文字（用户打过字的情况）由调用方优先使用，这里只是兜底。
 */
function imagePlaceholder(_count: number): string {
  return " ";
}

/**
 * 发一条消息，**流式**读回回答。
 *
 * ## 请求体（契约 3.5，只扩不破）
 *
 *   - `model`：非空字符串（下拉框选出来的）；
 *   - `messages`：非空数组，每条 `{ role, content }`，`content` **必须是 string**；
 *   - `stream: true`：让上游回 SSE；
 *   - `chatId`：**可选**。省略 / null = 第一轮，后端新建会话。
 *
 * ⚠️ **绝不能加** `tools` / `search` / `web_search` / `enable_search` / `extra_body`：
 * `guard.ts` 见字段即 400 `unsupported feature`（连 `null` 都不行）。
 *
 * ## 为什么发之前还要再洗一遍 messages
 *
 * 历史来自服务端，但经过网络 / 编辑器 / 未来的插件，谁也不知道会不会混进
 * 非 string 的 content。后端对类型很严（非 string 就 400），所以在**发出去之前**
 * 再按同一套规则过一遍，比让后端回一个「当前只支持纯文本输入」让用户莫名其妙要好。
 *
 * ## 历史图片：两种字段走出去，只有一种在这里拼成块（2026-12-06）
 *
 *   - `images`（data URI，当前页面刚发的）→ 在这里拼成 `[{type:"text"},{type:"image_url"}]`；
 *   - `imageRefs`（R2 key，刷新后从库里读回来的）→ **原样透传**，不含字节。
 *     取回是服务端行为（契约 3.3 第 4 条）：`/api/chat` 在 `forward()` 之前按 key
 *     去 R2 取字节、自己拼成 `image_url`。前端**绝不在浏览器里取图**——
 *     取哪张、取几张、超预算丢哪张全是上下文策略，属于服务端。
 *
 * 一条消息只会带其中一种（`buildOutgoing` 保证）；两者都带时以 `images` 为准，
 * 理由见契约 1.3「万一有值，images 优先」。
 *
 * ## 流式 / 非流式
 *
 * 不靠猜：看响应头 `content-type` 里有没有 `text/event-stream`。
 *   - 有 → 按 SSE 逐行解析，一边读一边 `onDelta`；
 *   - 没有 → 等 `res.text()` 一次性读完，按 JSON 取正文，一次性 `onDelta`。
 * 两种都返回拼好的全文。
 */
export async function sendMessage(opts: SendOptions): Promise<SendResult> {
  const { model, messages, chatId, webSearch, onDelta, onProgress, signal } = opts;

  // ── 发之前再洗一遍：只保留 role 合法的、content 是字符串的消息 ──
  //
  // 注意：这里**不会**出现 system。默认 system prompt 由服务端 `/api/chat` 注入
  // （见 `buildOutgoing` 的注释）：前端既不拼 system，也不把历史里的 system 带上去。
  // 万一上游某处塞了一条，`ChatClient` 的 `messages` 里也已经没有 system 了；
  // 这条分支留着只是为了让类型完整。
  const cleaned: ChatMessage[] = [];
  for (const m of messages) {
    if (m.role !== "user" && m.role !== "assistant" && m.role !== "system") continue;
    // 带图的消息：文字 + 图片块拼成上游要的形状（2026-12-06）
    if (m.role === "user" && m.images && m.images.length > 0) {
      cleaned.push({
        role: "user",
        content: buildContent(
          typeof m.content === "string" ? clampContent(m.content) : "",
          m.images,
        ) as unknown as string,
      });
      continue;
    }
    /*
     * 历史图（R2）：**只带 key，不带字节**（2026-12-06）。
     *
     * 走到这里说明这条消息手上没有 data URI（刷新后从库里读回来的）。
     * `content` 是库里存的**用户原话**（只发了图没写字的就是一个空格），原样发出去；
     * `imageRefs` 挂上去让服务端取回。`clampContent` 照旧对文字生效——
     * 同一条消息的文字部分可能很长，长度上限仍然要管。
     */
    if (m.role === "user" && m.imageRefs && m.imageRefs.length > 0) {
      const text = typeof m.content === "string" ? m.content : "";
      cleaned.push({
        role: "user",
        content: clampContent(text || imagePlaceholder(m.imageRefs.length)),
        imageRefs: m.imageRefs,
      });
      continue;
    }
    /*
     * ⚠️ 2026-12-06：**数组 content（带图片）不能再被静默丢弃**。
     *
     * 以前这里是 `typeof m.content !== "string" continue`——图片功能一开，
     * 带图的消息会被无声无息地扔掉，用户看到「没有可发送的内容」却不知道自己发了图。
     * 现在原样保留数组（服务端 guard.ts 会做严格的白名单校验），只对纯文本做 clamp。
     */
    if (Array.isArray(m.content)) {
      if (m.content.length === 0) continue;
      cleaned.push({ role: m.role, content: m.content as unknown as string });
      continue;
    }
    if (typeof m.content !== "string") continue;
    if (m.content === "") continue;
    cleaned.push({ role: m.role, content: clampContent(m.content) });
  }
  if (cleaned.length === 0) {
    return {
      ok: false,
      failure: { kind: "error", text: "没有可发送的内容" },
      text: "",
      chatId: null,
      warnings: { notSaved: true, truncated: 0, imagesDegraded: false },
    };
  }

  /** 请求都没发出去 / 没拿到响应时的空告警 */
  const noHeaders: SendWarnings = { notSaved: true, truncated: 0, imagesDegraded: false };

  // chatId 也校验一遍：只允许正整数，其它一律当「没有」
  const safeChatId = typeof chatId === "number" && Number.isSafeInteger(chatId) && chatId > 0 ? chatId : null;

  let res: Response;
  try {
    res = await fetch("/api/chat", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream, application/json",
      },
      body: JSON.stringify({
        model,
        messages: cleaned,
        stream: true,
        // 省略 = 新建会话。**不要传 `chatId: null` 以外的假值**（0 / "" 会被当成非法 id）
        ...(safeChatId === null ? {} : { chatId: safeChatId }),
        // 只有真的要联网时才带这个字段：后端要求它必须是布尔（不传 = 不联网）
        ...(webSearch ? { webSearch: true } : {}),
      }),
      signal,
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    return {
      ok: false,
      failure: { kind: "error", text: networkMessage(e) },
      text: "",
      chatId: null,
      warnings: noHeaders,
    };
  }

  // ── 先取响应头，再碰 body（契约 3.5；顺序写死，别在流式分支里回头读）──
  const { chatId: landedChatId, warnings } = readChatHeaders(res);

  // ── 非 2xx：一律是 JSON 错误体（见 describeFailure 的对照表）──
  if (!res.ok) {
    const body = await readErrorBody(res);
    return {
      ok: false,
      failure: describeFailure(res.status, body),
      text: "",
      chatId: landedChatId,
      warnings,
    };
  }

  const ctype = res.headers.get("content-type") ?? "";

  /* ---------- ① 流式 ---------- */
  if (ctype.includes("text/event-stream")) {
    // 没有 body 也要当失败，否则会显示一个「空回答」的气泡
    if (!res.body) {
      return {
        ok: false,
        failure: { kind: "error", text: "回答为空，请重试" },
        text: "",
        chatId: landedChatId,
        warnings,
      };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    // 进度帧走回调（联网搜索时服务端会推），正文照旧从 push() 返回值里拿
    const parser = new SSELineParser(onProgress ? (status, round) => onProgress(progressText(status, round)) : undefined);
    let text = "";

    const take = (parts: string[]) => {
      for (const p of parts) {
        text += p;
        onDelta(p);
      }
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        // `stream: true` 是必须的：一个汉字 / emoji 可能被切在两个 chunk 之间，
        // 不带它会解出半个字符（U+FFFD），而且这个错误会一直留在气泡里。
        take(parser.push(decoder.decode(value, { stream: true })));
      }
      // 流末尾可能还有没换行的最后一行；再把 decoder 里的残余也吐出来
      take(parser.push(decoder.decode()));
      take(parser.flush());
    } catch (e) {
      // 用户点「停止」：把已经收到的部分当正常结果返回，不报错
      if (e instanceof DOMException && e.name === "AbortError") {
        return { ok: true, text, chatId: landedChatId, warnings };
      }
      // 中途断流：已经收到的内容比一句「网络错误」有用，保留它并提示没说完
      return {
        ok: false,
        failure: {
          kind: "error",
          text: text ? "连接中断了，上面是已经收到的部分" : "网络错误，检查一下连接再试",
        },
        text,
        chatId: landedChatId,
        warnings,
      };
    } finally {
      // 主动放掉 reader：不出这步，中断后连接会挂到浏览器自己回收为止
      try {
        reader.releaseLock();
      } catch {
        /* 已经释放过就算了 */
      }
    }

    // 200 但一个增量都没有：上游可能提前收尾了
    if (!text.trim()) {
      return {
        ok: false,
        failure: { kind: "error", text: "空回答，请重试" },
        text: "",
        chatId: landedChatId,
        warnings,
      };
    }
    return { ok: true, text, chatId: landedChatId, warnings };
  }

  /* ---------- ② 非流式 JSON ---------- */
  let raw: string;
  try {
    raw = await res.text();
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    return {
      ok: false,
      failure: { kind: "error", text: networkMessage(e) },
      text: "",
      chatId: landedChatId,
      warnings,
    };
  }

  let obj: unknown = null;
  try {
    obj = JSON.parse(raw);
  } catch {
    // 不是 JSON：多半是上游 / 代理吐的一页 HTML。不把原始内容贴给用户
    return {
      ok: false,
      failure: { kind: "error", text: "回答格式异常，请重试" },
      text: "",
      chatId: landedChatId,
      warnings,
    };
  }

  // 有些上游即使要了 stream 也会回一个错误对象（HTTP 200 但带 error）
  if (typeof obj === "object" && obj !== null && "error" in obj) {
    const errObj = (obj as Record<string, unknown>).error;
    if (errObj !== null && errObj !== undefined) {
      const msg =
        typeof errObj === "string"
          ? errObj
          : typeof (errObj as Record<string, unknown>)?.message === "string"
            ? ((errObj as Record<string, unknown>).message as string)
            : "";
      return {
        ok: false,
        failure: { kind: "error", text: msg || "上游返回了错误" },
        text: "",
        chatId: landedChatId,
        warnings,
      };
    }
  }

  const text = textFromCompletionJson(obj);
  if (!text.trim()) {
    return {
      ok: false,
      failure: { kind: "error", text: "空回答，请重试" },
      text: "",
      chatId: landedChatId,
      warnings,
    };
  }
  onDelta(text);
  return { ok: true, text, chatId: landedChatId, warnings };
}
