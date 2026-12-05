/**
 * `/chat` 的请求层：调后端三个接口，把「读流」这件麻烦事收在这里。
 *
 * ## 为什么单拆一层
 *
 * `ChatClient` 里有加载 / 生成 / 错误 / 滚动等一堆界面状态，如果再把
 * `res.body.getReader()`、`TextDecoder`、分片拼行塞进去，它会变成一团。
 * 这里只回答三件事：「现在有哪些模型」「发送后到了什么增量」「这次为什么失败」。
 *
 * ## 三个接口（都不是我写的，契约见各路由文件头）
 *
 *   GET  /api/me/models  → { models: string[], open: boolean }
 *   GET  /api/me/quota   → { limit, spent, remaining, percent, over }
 *   POST /api/chat       → SSE（text/event-stream）或普通 JSON
 *
 * ## 一个都不带凭据
 *
 * 会话是 httpOnly Cookie，同源 fetch 默认就带着。这里**不读、不写、不存任何 key**——
 * 网页版本来就没有 key（`api/chat/route.ts` 文件头：`keyId` 恒为 null）。
 *
 * ## 第一阶段范围
 *
 * 请求体**只有** `{ model, messages }`。没有 `tools` / `search` / `extra_body`
 * （后端 `guard.ts` 见到这些字段直接 400），也没有图片相关内容：
 * 每条消息的 `content` 只可能是 `string`。
 */
import {
  SSELineParser,
  describeFailure,
  textFromCompletionJson,
  type ApiErrorBody,
  type ChatFailure,
  type ChatMessage,
} from "./sse";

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

/** 401 的标记：调用方据此跳登录页 */
export class UnauthorizedError extends Error {
  constructor() {
    super("需要登录");
    this.name = "UnauthorizedError";
  }
}

/** 带「要不要去充值」标记的失败，方便界面在气泡下方挂一个 /orders 链接 */
export interface SendFailure {
  failure: ChatFailure;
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
    res = await fetch("/api/me/models", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { accept: "application/json" },
    });
  } catch {
    throw new Error("网络错误，检查一下连接再试");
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
    res = await fetch("/api/me/quota", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { accept: "application/json" },
    });
  } catch {
    throw new Error("网络错误，检查一下连接再试");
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
/* 发送                                                                */
/* ------------------------------------------------------------------ */

/** 生成过程中回调：`onDelta` 每来一段增量调一次 */
export interface SendOptions {
  model: string;
  /** **全量**重发：历史 + 这次用户刚说的话，一条不少 */
  messages: ChatMessage[];
  onDelta: (text: string) => void;
  /** 用来中途取消（点「停止」/ 组件卸载）。没传就不支持取消 */
  signal?: AbortSignal;
}

/**
 * 一次发送的结果。
 *
 *   - `{ ok: true, text }` —— 成功，`text` 是完整回答（流式时是拼起来的全文）；
 *   - `{ ok: false, failure }` —— 失败，`failure` 里是给用户看的话。
 *
 * 失败**不抛异常**：界面要显示成一条可读的提示，而不是让调用方 try/catch 到处传。
 * 只有真正的中断（用户点停止）会抛 `AbortError`，由调用方静默处理。
 */
export type SendResult = { ok: true; text: string } | { ok: false; failure: ChatFailure };

/**
 * 发一条消息，**流式**读回回答。
 *
 * ## 请求体
 *
 * 只有三个顶层键，且和后端 `guard.ts` 的规则逐条对齐：
 *   - `model`：非空字符串（下拉框选出来的）；
 *   - `messages`：非空数组，每条 `{ role, content }`，`content` **必须是 string**；
 *   - `stream: true`：让上游回 SSE。这是 `forward.ts` 允许原样透传的字段之一，
 *     不涉及联网 / 工具，所以不违反第一阶段的限制。
 *
 * ⚠️ **绝不能加** `tools` / `search` / `web_search` / `enable_search` / `extra_body`：
 * `guard.ts` 见字段即 400 `unsupported feature`（连 `null` 都不行）。
 *
 * ## 为什么发之前要再洗一遍 messages
 *
 * 历史是从 localStorage 读回来的（可能被改过 / 是旧版本留下的）。后端对 `content`
 * 的类型很严（非 string 就 400），所以在**发出去之前**再按同一套规则过一遍，
 * 比让后端回一个「当前只支持纯文本输入」让用户莫名其妙要好。
 * 这一步同时也保证了：这里**不可能**发出数组形式的 content。
 *
 * ## 流式 / 非流式
 *
 * 不靠猜：看响应头 `content-type` 里有没有 `text/event-stream`。
 *   - 有 → 按 SSE 逐行解析，一边读一边 `onDelta`（真正的逐字追加）；
 *   - 没有 → 等 `res.text()` 一次性读完，按 JSON 取正文，一次性 `onDelta`。
 * 两种都返回拼好的全文，调用方只认返回值就行。
 */
export async function sendMessage(opts: SendOptions): Promise<SendResult> {
  const { model, messages, onDelta, signal } = opts;

  // ── 发之前再洗一遍：只保留 role 合法的、content 是字符串的消息 ──
  const cleaned: ChatMessage[] = [];
  for (const m of messages) {
    if (m.role !== "user" && m.role !== "assistant" && m.role !== "system") continue;
    if (typeof m.content !== "string") continue;
    cleaned.push({ role: m.role, content: m.content });
  }
  if (cleaned.length === 0) {
    return { ok: false, failure: { kind: "error", text: "没有可发送的内容" } };
  }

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
      body: JSON.stringify({ model, messages: cleaned, stream: true }),
      signal,
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    return { ok: false, failure: { kind: "error", text: networkMessage(e) } };
  }

  // ── 非 2xx：一律是 JSON 错误体（见 describeFailure 的对照表）──
  if (!res.ok) {
    const body = await readErrorBody(res);
    return { ok: false, failure: describeFailure(res.status, body) };
  }

  const ctype = res.headers.get("content-type") ?? "";

  /* ---------- ① 流式 ---------- */
  if (ctype.includes("text/event-stream")) {
    // 没有 body 也要当失败，否则会显示一个「空回答」的气泡
    if (!res.body) {
      return { ok: false, failure: { kind: "error", text: "回答为空，请重试" } };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SSELineParser();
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
        return { ok: true, text };
      }
      // 中途断流：已经收到的内容比一句「网络错误」有用，保留它并提示没说完
      return {
        ok: false,
        failure: {
          kind: "error",
          text: text ? "连接中断了，上面是已经收到的部分" : "网络错误，检查一下连接再试",
        },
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
      return { ok: false, failure: { kind: "error", text: "空回答，请重试" } };
    }
    return { ok: true, text };
  }

  /* ---------- ② 非流式 JSON ---------- */
  let raw: string;
  try {
    raw = await res.text();
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    return { ok: false, failure: { kind: "error", text: networkMessage(e) } };
  }

  let obj: unknown = null;
  try {
    obj = JSON.parse(raw);
  } catch {
    // 不是 JSON：多半是上游 / 代理吐的一页 HTML。不把原始内容贴给用户
    return { ok: false, failure: { kind: "error", text: "回答格式异常，请重试" } };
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
      return { ok: false, failure: { kind: "error", text: msg || "上游返回了错误" } };
    }
  }

  const text = textFromCompletionJson(obj);
  if (!text.trim()) {
    return { ok: false, failure: { kind: "error", text: "空回答，请重试" } };
  }
  onDelta(text);
  return { ok: true, text };
}
