/**
 * 流式响应里拿不到最终 usage（除非上游主动回传）。
 * 这里在转发的同时旁路嗅探 SSE 分片，把 usage 字段抠出来，
 * 但不影响返回给客户端的字节流。
 *
 * 重要：调用方不能把「嗅探结果」当成必有的东西。
 * 上游（某些模型尤其如此）流式响应可能压根不带 usage 字段，
 * 这时 sniffDone 会 resolve 一个空对象——调用方仍然要记一行调用记录，
 * 只是 token 数留空。否则这次调用就会在控制台上完全消失。
 */
export interface TeeResult {
  /** 返回给客户端的响应 */
  response: Response;
  /** 嗅探结束（流读完后）resolve 出来的 usage；拿不到就是空对象，不会 reject */
  sniffDone: Promise<SSEUsage>;
}

export function teeForUsage(res: Response): TeeResult {
  const ctype = res.headers.get("content-type") ?? "";
  if (!res.body || !ctype.includes("text/event-stream")) {
    return { response: res, sniffDone: Promise.resolve({ seen: false }) };
  }

  const [toClient, toSniff] = res.body.tee();
  const sniffDone = sniffSSE(toSniff);

  const headers = new Headers(res.headers);
  return {
    response: new Response(toClient, { status: res.status, headers }),
    sniffDone,
  };
}

export interface SSEUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  model?: string;
  /**
   * 流里到底出现过没出现 usage 分片。
   * 不是所有上游都回 usage（比如 claude-sonnet-5-5），区分「没有」和「没拿到」用来
   * 决定要不要给这次调用记金额。
   */
  seen: boolean;
  /**
   * 嗅探侧累计读到的字节数（含 SSE 的 data: 前缀、JSON 包装等）。
   * 上游没回 usage 时，路由拿它粗估 completion token 做限额占位——
   * token 数拿不到，至少别让这次调用白嫖。tee 两侧读的是同一份字节，
   * 这里累计的就是「这次流一共发了多少」。
   */
  bytes?: number;
  /**
   * 从流里拼出来的**正文**（2026-12-05 新增）。
   *
   * 为什么要它：网页对话要把这一轮的回答落库（`relay_chat_messages`），
   * 而流式响应在服务端是**原样透传**的，不解析正文的话只能存空串——
   * 那样对话历史里每一条 assistant 都是空的，等于把历史废掉。
   *
   * 这里顺手收集是**零额外成本**的：嗅探侧本来就在逐行解析 SSE，
   * 只是在已有的解析里多取一个字段。**不要**为此再 `tee` 一份流。
   *
   * 只对「有 choices[0].delta.content / delta.text」的形状收集；
   * 拿不到就是空串。上限见 `MAX_SNIFF_TEXT_CHARS`。
   */
  text?: string;
  /**
   * 从流里拼出来的**工具调用**（2026-12-06 新增，联网搜索用）。
   *
   * 为什么需要：联网走「本地 tools」——模型先回一个 `tool_calls`（正文通常是空的），
   * 由我们自己执行搜索、再带着结果请求一次。流式下 `tool_calls` 的
   * `function.arguments` 是**按分片累加**的（每片只有一小段 JSON 字符串），
   * 必须在这里拼完整，到结束时才知道要搜什么。
   *
   * 只有 `choices[0].delta.tool_calls` 一种形状；没有就是 `undefined`。
   * 每个元素的 `arguments` 已是**拼接后的完整字符串**（调用方再 `JSON.parse`）。
   */
  toolCalls?: SniffedToolCall[];
  /** 流是不是以 `finish_reason: "tool_calls"` 结束的。用于区分「模型要调工具」和「只是聊完了」 */
  finishReason?: string;
}

/** 嗅探到的工具调用（已拼完分片） */
export interface SniffedToolCall {
  id: string;
  name: string;
  /** 原始参数字符串（JSON）。调用方自己 parse，拼不起来就说明是坏数据 */
  arguments: string;
}

/**
 * 嗅探侧最多收集多少字符的正文。
 *
 * 这不是「消息长度上限」（那是 `chatLimits.MESSAGE_MAX_CHARS`），而是
 * **嗅探器内存的保险丝**：正常情况下回答远短于此；真遇到异常长的流，
 * 停在这里也不至于把 Vercel 实例内存吃满。截断与否在写入方处理。
 */
const MAX_SNIFF_TEXT_CHARS = 200_000;

/** 只认正数：0 / 缺失 / 非数字一律当「没拿到」，不要用 0 覆盖前面已经嗅到的值 */
function posNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

type Obj = Record<string, unknown>;

/** 值是个普通对象才当容器看，数组 / null / 标量都不算 */
function asObj(v: unknown): Obj | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null;
}

/**
 * 从一段 JSON（非流式响应体 / 流里的一个 SSE 分片）里抠 usage，兼容三种主流形状：
 *   - OpenAI：usage.prompt_tokens / completion_tokens / total_tokens
 *   - Anthropic（/v1/messages）：usage.input_tokens / output_tokens，流里也可能在 message.usage
 *   - Gemini：usageMetadata.promptTokenCount / candidatesTokenCount / totalTokenCount
 *
 * 为什么要这个函数：这个路由是 catch-all，转发的路径不止 /v1/chat/completions，
 * 以前只认 OpenAI 那三个字段，Anthropic / Gemini 明明回了 token 也被当成
 * 「没有 usage」——流式白嫖的另一个口子。
 *
 * 返回 null 表示这一片里根本没有可识别的 usage 容器（调用方据此判断 seen）；
 * 拿到了容器就返回 seen: true，缺的字段保持 undefined（只写正数）。
 */
export function usageFromJson(obj: unknown): SSEUsage | null {
  const o = asObj(obj);
  if (!o) return null;
  const u = asObj(o.usage) ?? asObj(asObj(o.message)?.usage);
  const g = asObj(o.usageMetadata);
  if (!u && !g) return null;

  const out: SSEUsage = { seen: true };
  if (u) {
    out.prompt_tokens = posNum(u.prompt_tokens) ?? posNum(u.input_tokens);
    out.completion_tokens = posNum(u.completion_tokens) ?? posNum(u.output_tokens);
    out.total_tokens = posNum(u.total_tokens);
  }
  if (g) {
    out.prompt_tokens = out.prompt_tokens ?? posNum(g.promptTokenCount);
    out.completion_tokens = out.completion_tokens ?? posNum(g.candidatesTokenCount);
    out.total_tokens = out.total_tokens ?? posNum(g.totalTokenCount);
  }
  return out;
}

/**
 * 把一片里解析出的 usage 并进累计结果。
 * 语义沿用原来的 Object.assign：**后到的覆盖先到的**（有些上游先发一个空 usage 占位，
 * 最后一帧才是真值），但只覆盖真的拿到了正数的字段。model 由调用方单独处理（取第一次出现）。
 */
function absorb(found: SSEUsage, obj: unknown): void {
  const u = usageFromJson(obj);
  if (!u) return;
  if (u.prompt_tokens !== undefined) found.prompt_tokens = u.prompt_tokens;
  if (u.completion_tokens !== undefined) found.completion_tokens = u.completion_tokens;
  if (u.total_tokens !== undefined) found.total_tokens = u.total_tokens;
  found.seen = true;
}

async function sniffSSE(stream: ReadableStream<Uint8Array>): Promise<SSEUsage> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let bytes = 0;
  // 嗅探结果：拿不到 usage 就是空对象，不会 reject
  const found: SSEUsage = { seen: false };
  // 正文收集器的累加器（见 SSEUsage.text）。和 usage 共用同一次解析
  let text = "";
  /**
   * 工具调用的累加器（见 SSEUsage.toolCalls）。
   * 按 `index` 归位：流式分片里每个 tool_call 只带 index 和一小段 arguments，
   * 用 index 而不是 id 做键——**首片才有 id**，后续分片没有。
   */
  const toolAcc = new Map<number, { id: string; name: string; arguments: string }>();
  let finishReason: string | undefined;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // 先累计字节：客户端中途断开、下面抛错时，已经读到的部分仍然要能用于估算
      bytes += value.byteLength;
      buf += decoder.decode(value, { stream: true });
      // 只留最后一段未闭合的行
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const obj = JSON.parse(payload);
          absorb(found, obj);
          if (typeof obj?.model === "string" && !found.model) found.model = obj.model;
          // 顺手收正文：**只取纯文本增量，只认 string**（数组形式是多模态，本阶段不支持）
          if (text.length < MAX_SNIFF_TEXT_CHARS) {
            text += deltaTextFrom(obj);
          }
          // 顺手收工具调用：和正文共用同一次解析，零额外 IO
          const tc = toolCallsFrom(obj);
          if (tc) {
            for (const piece of tc) {
              const cur = toolAcc.get(piece.index) ?? { id: "", name: "", arguments: "" };
              if (piece.id) cur.id = piece.id;
              if (piece.name) cur.name = piece.name;
              cur.arguments += piece.args;
              toolAcc.set(piece.index, cur);
            }
          }
          const fr = finishReasonFrom(obj);
          if (fr) finishReason = fr;
        } catch { /* 单个分片解析失败不影响整体 */ }
      }
    }
  } catch {
    /* 嗅探失败静默，不影响主流程；调用方照样会用空 usage 记一行 */
  }

  // 流末尾可能还剩一段没换行的 data:
  const tail = buf.trim();
  if (tail.startsWith("data:")) {
    try {
      absorb(found, JSON.parse(tail.slice(5).trim()));
    } catch { /* 不是合法 JSON，忽略 */ }
  }

  // 客户端断开时嗅探可能提前结束，这里记的是「已经读到的字节」，仍然是有效的下限
  found.bytes = bytes;
  // 正文按字符上限截一下，写库方不用再判断长度
  found.text = text.length > MAX_SNIFF_TEXT_CHARS ? text.slice(0, MAX_SNIFF_TEXT_CHARS) : text;
  // 工具调用：按 index 排序（多个工具可能并行发起），id 空的那条直接丢掉——
  // 没有 id 就没法在下一轮回传结果，留着只会让调用方困惑
  if (toolAcc.size > 0) {
    const list = [...toolAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v)
      .filter((v) => v.id && v.name);
    if (list.length > 0) found.toolCalls = list;
  }
  if (finishReason) found.finishReason = finishReason;
  return found;
}

/**
 * 从一个 SSE 分片里取**工具调用分片**。
 *
 * 只认 OpenAI 流式形状：
 * `choices[0].delta.tool_calls[{ index, id?, function: { name?, arguments? } }]`
 *
 * `arguments` 在流式里是**逐片累加的字符串片段**（常常是不完整的 JSON 前缀），
 * 所以这里只负责原样收集，语义上的「拼好」由调用方用 index 累加完成。
 */
function toolCallsFrom(
  obj: unknown,
): Array<{ index: number; id: string; name: string; args: string }> | null {
  if (typeof obj !== "object" || obj === null) return null;
  const choices = (obj as Record<string, unknown>).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (typeof first !== "object" || first === null) return null;
  const delta = (first as Record<string, unknown>).delta;
  if (typeof delta !== "object" || delta === null) return null;
  const raw = (delta as Record<string, unknown>).tool_calls;
  if (!Array.isArray(raw) || raw.length === 0) return null;

  /** 最近一次见到的 index，给「没有 index 也没有 id」的后续分片兜底用 */
  let lastIndex: number | null = null;
  const out: Array<{ index: number; id: string; name: string; args: string }> = [];
  for (let pos = 0; pos < raw.length; pos++) {
    const t = raw[pos];
    if (typeof t !== "object" || t === null) continue;
    const tt = t as Record<string, unknown>;
    /*
     * index 的取法（2026-12-06 审查修）：
     *
     * 规范要求每个分片都带 index，但第三方兼容上游**不保证**。
     * 以前 `?? 0` 兜底，缺 index 时**两个并行调用会塌成一条**，参数拼成
     * `{"query":{"query":"A"}"B"}` 这种坏 JSON。
     *
     * 现在的策略：
     *   1. 数字 index → 用（含 0）。也接受字符串数字（有些上游会这么传）；
     *   2. 缺 index 但有 id（说明是**新调用**的首片）→ 用「本帧出现位置」推断，
     *      这样同帧的两个新调用不会撞同一个槽位；
     *   3. 缺 index 也没 id（后续参数分片）→ 归到最近一次见到的 index。
     *      没有任何已知 index 时丢弃该分片：拼错参数比少一个参数更糟。
     */
    let idx: number | null = null;
    if (typeof tt.index === "number" && Number.isInteger(tt.index) && tt.index >= 0) {
      idx = tt.index;
    } else if (typeof tt.index === "string" && /^\d+$/.test(tt.index)) {
      idx = Number(tt.index);
    }
    const id = typeof tt.id === "string" ? tt.id : "";
    if (idx === null) {
      if (id) idx = pos; // 新调用首片：按出现位置推断
      else if (lastIndex !== null) idx = lastIndex; // 后续分片：跟上一个
      else continue; // 无从判断，丢弃
    }
    lastIndex = idx;
    const fn = tt.function;
    let name = "";
    let args = "";
    if (typeof fn === "object" && fn !== null) {
      const f = fn as Record<string, unknown>;
      if (typeof f.name === "string") name = f.name;
      if (typeof f.arguments === "string") args = f.arguments;
    }
    out.push({ index: idx, id, name, args });
  }
  return out.length ? out : null;
}

/** 取 `choices[0].finish_reason`（工具轮是 `"tool_calls"`，正常结束是 `"stop"`） */
function finishReasonFrom(obj: unknown): string | null {
  if (typeof obj !== "object" || obj === null) return null;
  const choices = (obj as Record<string, unknown>).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (typeof first !== "object" || first === null) return null;
  const fr = (first as Record<string, unknown>).finish_reason;
  return typeof fr === "string" && fr ? fr : null;
}

/**
 * 从一个 SSE 分片里取**纯文本增量**。
 *
 * 只认三种形状（和前端 `chat/sse.ts` 的 `textFromChunk` 保持同一套认法，
 * 但这里**不复用**它：那个在前端目录，`lib/` 不该反向依赖 `app/`）：
 *   1. OpenAI 系：`choices[0].delta.content`
 *   2. Anthropic 系：`delta.text`（content_block_delta）
 *   3. 补全老形状：`choices[0].text`
 *
 * **只接受 string**：数组（多模态）、对象一律当没有。本阶段只做纯文本，
 * 收到别的形状说明上游给了不该给的东西，宁可漏存也不要存错。
 */
function deltaTextFrom(obj: unknown): string {
  if (typeof obj !== "object" || obj === null) return "";
  const o = obj as Record<string, unknown>;

  const choices = o.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0];
    if (typeof first === "object" && first !== null) {
      const c = first as Record<string, unknown>;
      const delta = c.delta;
      if (typeof delta === "object" && delta !== null) {
        const t = (delta as Record<string, unknown>).content;
        if (typeof t === "string") return t;
      }
      const t2 = c.text;
      if (typeof t2 === "string") return t2;
    }
  }
  const delta = o.delta;
  if (typeof delta === "object" && delta !== null) {
    const t = (delta as Record<string, unknown>).text;
    if (typeof t === "string") return t;
  }
  return "";
}
