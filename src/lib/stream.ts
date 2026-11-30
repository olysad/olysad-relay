/**
 * 流式响应里拿不到最终 usage（除非上游主动回传）。
 * 这里在转发的同时旁路嗅探 SSE 分片，把 usage 字段抠出来，
 * 但不影响返回给客户端的字节流。
 *
 * 重要：调用方不能把「嗅探结果」当成必有的东西。
 * 上游（如 AIHubMix 的某些模型）流式响应可能压根不带 usage 字段，
 * 这时 sniffDone 会 resolve 一个空对象——调用方仍然要记一行调用记录，
 * 只是 token 数留空。否则这次调用就会在面板上完全消失。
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
    return { response: res, sniffDone: Promise.resolve({}) };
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
}

async function sniffSSE(stream: ReadableStream<Uint8Array>): Promise<SSEUsage> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const found: SSEUsage = {};

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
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
          if (obj?.usage) Object.assign(found, obj.usage);
          if (typeof obj?.model === "string" && !found.model) found.model = obj.model;
        } catch { /* 单个分片解析失败不影响整体 */ }
      }
    }
  } catch {
    /* 嗅探失败静默，不影响主流程；调用方照样会用空 usage 记一行 */
  }

  return found;
}
