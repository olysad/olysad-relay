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
}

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
  return found;
}
