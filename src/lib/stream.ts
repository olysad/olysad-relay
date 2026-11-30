/**
 * 流式响应里拿不到最终 usage（除非上游主动回传）。
 * 这里在转发的同时旁路嗅探 SSE 分片，把 usage 字段抠出来，
 * 但不影响返回给客户端的字节流。
 */
export function teeForUsage(res: Response, onUsage: (u: SSEUsage) => void): Response {
  const ctype = res.headers.get("content-type") ?? "";
  if (!res.body || !ctype.includes("text/event-stream")) return res;

  const [toClient, toSniff] = res.body.tee();
  sniffSSE(toSniff, onUsage).catch(() => {});

  const headers = new Headers(res.headers);
  return new Response(toClient, { status: res.status, headers });
}

export interface SSEUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  model?: string;
}

async function sniffSSE(stream: ReadableStream<Uint8Array>, onUsage: (u: SSEUsage) => void) {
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
    if (found.total_tokens || found.prompt_tokens || found.completion_tokens) onUsage(found);
  } catch {
    /* 嗅探失败静默，不影响主流程 */
  }
}
