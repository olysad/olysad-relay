/**
 * `/chat` 的**纯函数**工具层：SSE 解析、错误分支判定、历史存取。
 *
 * 为什么单独拆一个文件、且不放任何 React / DOM 依赖：
 *  - 这几段是最容易写错、也最难靠肉眼验证的部分（跨 chunk 切开的行、`\r\n`、
 *    `[DONE]`、上游改字段名、localStorage 里是脏数据），单独放能被直接读、
 *    也能在组件之外被推导验证；ChatClient 只负责把它们接到界面上。
 *  - 这个文件和 `api/chat/guard.ts` 是同一个思路：判断归判断，渲染归渲染。
 *
 * ## 第一阶段范围（2026-12-05 用户明确）
 *
 * **只做纯文本聊天。** 这里没有任何联网 / 图片 / 附件 / 工具调用的字段或分支：
 * 请求体只有 `{ model, messages }`，`content` 只可能是 `string`，
 * 收到的增量也只取纯文本那一份。
 */

/* ------------------------------------------------------------------ */
/* 1. 消息与历史                                                       */
/* ------------------------------------------------------------------ */

/**
 * 一条消息。`role` 与后端 `guard.ts` 的 `ALLOWED_ROLES` 一致。
 *
 * `content` **永远是 string**，不存在联合类型、不存在数组形式。
 * 前端只要能表达字符串，就不可能拼出 `[{type:"image_url"}]` 这种被后端拒掉的形状——
 * 这是类型层面上的保证，不只靠调用处自觉。
 */
export interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

/** localStorage 的键。带版本号：以后真要做多会话再说，现在只存一条对话线 */
export const HISTORY_KEY = "relay-chat-history-v1";

/** 单条消息最多存多少字。防止有人往 localstorage 塞进一屏的代码后被浏览器拒写 */
const STORAGE_MAX_MESSAGES = 200;
const STORAGE_MAX_CHARS = 200_000;

/**
 * 读历史。**任何异常都返回空数组**：localStorage 可能被禁用（隐私模式 / 第三方
 * iframe 里 Safari 会直接抛）、可能存着旧版本格式、也可能是别人塞的乱码。
 * 聊天页最不该做的事就是「因为历史读不出来，整页白屏」。
 *
 * 校验很严：`role` 必须是三者之一、`content` 必须是 `string`。其它一律丢掉——
 * 特别是**丢掉 `content` 是数组的条目**（旧版本或别的脚本写进去的多模态形状），
 * 免得把它原样发回后端吃一个 400。
 */
export function loadHistory(storage: Storage | null): ChatMessage[] {
  if (!storage) return [];
  let raw: string | null = null;
  try {
    raw = storage.getItem(HISTORY_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const out: ChatMessage[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const m = item as Record<string, unknown>;
    const role = m.role;
    const content = m.content;
    if (role !== "user" && role !== "assistant" && role !== "system") continue;
    if (typeof content !== "string") continue;
    out.push({ role, content });
    if (out.length >= STORAGE_MAX_MESSAGES) break;
  }
  return out;
}

/**
 * 存历史。**写不进去就算了**（配额满 / 隐私模式），绝不因此打断对话。
 *
 * 只存 `role` + `content` 两个字段：不存模型名、不存时间戳、更不存任何凭据
 * （本来也没有凭据——会话在 httpOnly Cookie 里，JS 读不到）。
 *
 * ⚠️ **「不存模型名」目前是个缺口**：用户选的模型没有任何地方记着，
 * 刷新页面会静默回退到白名单第一个（见 TECH-DEBT.md 的 A6）。
 * 修的时候**另起一个键**存选择（如 `relay-chat-model-v1`），
 * **不要**往这里的消息条目上加 `model` 字段——那个结构要留给 A3 的服务端表。
 */
export function saveHistory(storage: Storage | null, messages: ChatMessage[]): void {
  if (!storage) return;
  try {
    // 超长的对话从头截：用户最近说的话比半小时前的重要，而且从头发送时
    // 中间截断会让上下文不连续（一问一答对不上），从头截至少是一致的子序列。
    const keep: ChatMessage[] = [];
    let chars = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      chars += m.content.length;
      if (keep.length > 0 && (keep.length >= STORAGE_MAX_MESSAGES || chars > STORAGE_MAX_CHARS)) break;
      keep.unshift({ role: m.role, content: m.content });
    }
    storage.setItem(HISTORY_KEY, JSON.stringify(keep));
  } catch {
    /* 存不下就算了，不影响这次对话 */
  }
}

/** 清空历史。同样吞掉异常（隐私模式里 removeItem 也可能抛） */
export function clearHistory(storage: Storage | null): void {
  if (!storage) return;
  try {
    storage.removeItem(HISTORY_KEY);
  } catch {
    /* 同上 */
  }
}

/* ------------------------------------------------------------------ */
/* 2. SSE 解析                                                         */
/* ------------------------------------------------------------------ */

/**
 * 一行 `data:` 解析出来的结果。
 *
 *   - `{ kind: "text", text }` —— 有内容增量，追加到气泡里；
 *   - `null` —— 这一行不用管（`[DONE]`、空行、注释、没内容的帧、解析失败的帧）。
 *
 * **解析失败返回 null 而不是抛**：单个坏帧不该让整段回答作废，
 * 上游偶尔会在流里混进一行我们看不懂的东西（新字段、心跳注释）。
 */
export type SSEDelta = { text: string } | null;

/**
 * 从一帧 JSON 里取纯文本增量。
 *
 * 同时认三种形状，**只为「上游换了家」时还能用**，不是为了支持多模态：
 *   1. OpenAI / 兼容层：`choices[0].delta.content`（正常情况就是这个）；
 *   2. Anthropic 风格：`delta.text`（`content_block_delta` 事件）；
 *   3. 少数上游把最后一段放在 `choices[0].text`（补全接口的老形状）。
 *
 * 三处都**只接受 string**：如果 `content` 是数组（多模态），这里直接当没有——
 * 不拼、不降级、不显示占位。本阶段拿到的必须是纯文本。
 */
export function textFromChunk(obj: unknown): string {
  if (typeof obj !== "object" || obj === null) return "";
  const o = obj as Record<string, unknown>;

  const pick = (v: unknown): string => (typeof v === "string" ? v : "");

  // ① OpenAI 系
  const choices = o.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0];
    if (typeof first === "object" && first !== null) {
      const c = first as Record<string, unknown>;
      const delta = c.delta;
      if (typeof delta === "object" && delta !== null) {
        const t = pick((delta as Record<string, unknown>).content);
        if (t) return t;
      }
      // ③ 补全接口的老形状
      const t2 = pick(c.text);
      if (t2) return t2;
    }
  }

  // ② Anthropic 系
  const delta = o.delta;
  if (typeof delta === "object" && delta !== null) {
    const t = pick((delta as Record<string, unknown>).text);
    if (t) return t;
  }

  return "";
}

/**
 * 解析**一行** SSE。行首的 `data:` 之后才是 JSON。
 *
 * 为什么不处理 `event:` / `id:` / `retry:`：我们只需要正文，
 * 而正文只在 `data:` 行里；不处理就少一处会写错的状态机。
 */
export function parseSSELine(line: string): SSEDelta {
  // 去掉行尾的 \r（有些上游用 CRLF）
  const s = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (!s.startsWith("data:")) return null;

  const payload = s.slice(5).trim();
  // 空 payload 是心跳（SSE 里 `data:` 单独一行就是发一个空事件），忽略
  if (!payload) return null;
  // 流结束标记
  if (payload === "[DONE]") return null;

  let obj: unknown;
  try {
    obj = JSON.parse(payload);
  } catch {
    return null;
  }
  const text = textFromChunk(obj);
  return text ? { text } : null;
}

/**
 * 按行切分的增量解析器。**跨 chunk 的半行由它保管**，这是手写 SSE 最容易漏的地方：
 * 一个 `data: {...}` 完全可能被 TCP / HTTP chunk 从中间切开，
 * 直接对每个 chunk 按行 split 会丢掉被切开的那一帧。
 *
 * 用法：把读到的每个 chunk 喂给 `push()`，它会回一串增量；
 * 流结束时再调一次 `flush()` 收尾（最后一帧可能没有换行符）。
 */
export class SSELineParser {
  private buf = "";

  /** 喂一段文本，回来这次的增量（可能 0 到多段） */
  push(chunk: string): string[] {
    this.buf += chunk;
    const out: string[] = [];

    // 统一按 \n 切；\r 在 parseSSELine 里去掉。
    // 最后一个元素是「还没收到换行的半行」，留到下次。
    const lines = this.buf.split("\n");
    this.buf = lines.pop() ?? "";

    for (const line of lines) {
      const d = parseSSELine(line);
      if (d) out.push(d.text);
    }
    return out;
  }

  /** 流结束：把缓冲区里最后半行也处理掉 */
  flush(): string[] {
    const rest = this.buf;
    this.buf = "";
    if (!rest.trim()) return [];
    const d = parseSSELine(rest);
    return d ? [d.text] : [];
  }
}

/* ------------------------------------------------------------------ */
/* 3. 错误分支                                                         */
/* ------------------------------------------------------------------ */

/** 接口约定的错误体：`{ error: 稳定标识, detail: 给用户看的中文 }` */
export interface ApiErrorBody {
  error?: string;
  detail?: string;
}

/**
 * 一次失败的判定结果。
 *
 *   - `kind: "login"` —— 401，跳登录页，不提示；
 *   - `kind: "quota"` —— 402，额度用完。**`text` 照抄响应里的 `detail`**，
 *     下面再补一个去 `/orders` 的入口（`needOrders`）；
 *   - `kind: "closed"` —— 503，网页对话未开放（名单为空 / 上游密钥没配）；
 *   - `kind: "error"` —— 其它，`text` 是可以直接显示的一句话。
 */
export type ChatFailure =
  | { kind: "login" }
  | { kind: "quota"; text: string; needOrders: true }
  | { kind: "closed"; text: string }
  | { kind: "error"; text: string };

/**
 * 把「状态码 + 错误体」翻译成一句话。
 *
 * 对照表（后端 `api/chat/route.ts` + `guard.ts` + `forward.ts`）：
 *
 *   | 状态 | error                       | 给用户的话                       |
 *   |------|-----------------------------|----------------------------------|
 *   | 401  | （未登录）                  | 跳 /login                        |
 *   | 403  | （请求来源不被接受）        | 请求来源异常，请刷新页面重试     |
 *   | 400  | model not allowed           | 该模型不在试点范围内             |
 *   | 400  | unsupported content         | 当前只支持纯文本输入             |
 *   | 400  | unsupported feature         | 当前不支持联网搜索等功能         |
 *   | 400  | unsupported role            | 消息格式异常（内部 bug）         |
 *   | 400  | invalid body/model/messages | 请求格式异常                     |
 *   | 402  | usage limit exceeded 等     | **照抄 detail** + 去充值         |
 *   | 429  | too many requests           | 照抄 detail（带剩余秒数）        |
 *   | 503  | （白名单为空 / 上游未配）   | 网页对话暂未开放                 |
 *
 * 402 **不写死文案**：`forward.ts` 里 402 有三种（没分配额度 / 已用完 / 额度状态读不到），
 * 各自把金额都算进 `detail` 里了，前端抄一遍只会抄歪，所以直接显示后端那句。
 * 只有后端没给 `detail` 时才退回一句兜底。
 */
export function describeFailure(status: number, body: ApiErrorBody | null): ChatFailure {
  if (status === 401) return { kind: "login" };

  const code = typeof body?.error === "string" ? body.error : "";
  const detail = typeof body?.detail === "string" ? body.detail.trim() : "";

  if (status === 403) {
    return { kind: "error", text: "请求来源异常，请刷新页面重试" };
  }

  if (status === 402) {
    return {
      kind: "quota",
      // 照抄后端：那句话里带着已用 / 限额的具体金额
      text: detail || "额度用完了，去充值后自动恢复",
      needOrders: true,
    };
  }

  if (status === 503) {
    return { kind: "closed", text: detail || "网页对话暂未开放" };
  }

  if (code === "model not allowed") {
    return { kind: "error", text: "该模型不在试点范围内" };
  }
  if (code === "unsupported content") {
    return { kind: "error", text: "当前只支持纯文本输入" };
  }
  if (code === "unsupported feature") {
    return { kind: "error", text: "当前不支持联网搜索等功能" };
  }
  if (code === "unsupported role") {
    return { kind: "error", text: "消息格式异常" };
  }
  if (code === "invalid body" || code === "invalid model" || code === "invalid messages") {
    return { kind: "error", text: "请求格式异常" };
  }

  // 429 限流：带上后端算好的「N 秒后再试」
  if (status === 429) {
    return { kind: "error", text: detail || "请求太频繁，稍后再试" };
  }

  // 剩下的（500 / 502 / 上游自己回的错误）：后端给了中文就用它的，
  // 没有就报状态码，别让用户对着一片空白发呆。
  return { kind: "error", text: detail || `请求失败（HTTP ${status}）` };
}

/**
 * 非流式 JSON 响应里取正文。
 *
 * 正常情况是 OpenAI 的 `choices[0].message.content`；顺带认 Anthropic 的
 * `content: [{type:"text", text}]`。**只接受 string**，数组一律不拼。
 * 取不到就返回空串，由调用方判断「回答是空的」。
 */
export function textFromCompletionJson(obj: unknown): string {
  if (typeof obj !== "object" || obj === null) return "";
  const o = obj as Record<string, unknown>;

  const choices = o.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0];
    if (typeof first === "object" && first !== null) {
      const msg = (first as Record<string, unknown>).message;
      if (typeof msg === "object" && msg !== null) {
        const c = (msg as Record<string, unknown>).content;
        if (typeof c === "string") return c;
      }
      const t = (first as Record<string, unknown>).text;
      if (typeof t === "string") return t;
    }
  }

  const content = o.content;
  if (Array.isArray(content)) {
    let out = "";
    for (const block of content) {
      if (typeof block === "object" && block !== null) {
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string") out += b.text;
      }
    }
    return out;
  }

  return "";
}
