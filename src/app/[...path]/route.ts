import { NextRequest, after } from "next/server";
import { RELAY_TOKEN, relayTarget } from "@/lib/config";
import { trackCall } from "@/lib/usage";
import { teeForUsage } from "@/lib/stream";

// Vercel Hobby 上限 5 分钟
export const maxDuration = 300;
export const dynamic = "force-dynamic";

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailers", "transfer-encoding", "upgrade", "host", "content-length",
]);

// 只属于本服务、不该给上游看的 header。跟逐跳头分开列：这里的头语义上能转发，
// 只是得由我们扣下。
const RELAY_HEADER_DENY = new Set(["x-relay-token"]);

function extractToken(req: NextRequest, segs: string[]): { authorized: boolean; segs: string[] } {
  if (!RELAY_TOKEN) return { authorized: true, segs };
  if (req.headers.get("x-relay-token") === RELAY_TOKEN) return { authorized: true, segs };
  if (segs[0] === RELAY_TOKEN) return { authorized: true, segs: segs.slice(1) };
  return { authorized: false, segs };
}

function clientIp(req: NextRequest): string | null {
  return (
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    req.headers.get("x-real-ip") ??
    null
  );
}

async function handle(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  const started = Date.now();
  const { path } = await ctx.params;
  const { authorized, segs } = extractToken(req, path ?? []);

  if (!authorized) {
    // 浏览器的 CORS 预检故意不带鉴权头（也不该带）。这里直接回空的 204，
    // 让预检通过；不转发上游、不写库。
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204 });
    }
    return Response.json({ error: "relay token required" }, { status: 401 });
  }

  const upstreamUrl = `${relayTarget()}/${segs.join("/")}${req.nextUrl.search}`;

  // 调用方自带的 header 原样转发，但 relay 自己的口令不离开本服务：
  // 上游拿到 x-relay-token 既没有用，还会跟着日志/报错散到别处。
  const headers = new Headers();
  req.headers.forEach((v, k) => {
    const key = k.toLowerCase();
    if (HOP_BY_HOP.has(key) || RELAY_HEADER_DENY.has(key)) return;
    headers.set(k, v);
  });

  const hasBody = !["GET", "HEAD"].includes(req.method);
  const rawBody = hasBody ? await req.arrayBuffer() : undefined;

  let model: string | null = null;
  let outBody: Uint8Array | undefined = rawBody ? new Uint8Array(rawBody) : undefined;
  if (rawBody && req.headers.get("content-type")?.includes("json")) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(rawBody));
      if (typeof parsed?.model === "string") model = parsed.model;
      // 流式请求默认不带 usage；补上 stream_options.include_usage，上游才会在
      // 最后一个分片回 usage，token 统计才准。客户端自己传了 stream_options 就不动它。
      if (parsed?.stream === true && parsed.stream_options == null) {
        parsed.stream_options = { include_usage: true };
        outBody = new TextEncoder().encode(JSON.stringify(parsed));
      }
    } catch {
      /* 请求体不是合法 JSON，不影响转发 */
    }
  }

  const baseRow = {
    path: "/" + segs.join("/"),
    prompt_tokens: null,
    completion_tokens: null,
    total_tokens: null,
    client_ip: clientIp(req),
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
    after(() =>
      trackCall({
        ...baseRow,
        model,
        status: 502,
        duration_ms: Date.now() - started,
        streamed: false,
      }),
    );
    const err = e as Error & { cause?: { code?: string; message?: string } };
    return Response.json(
      {
        error: "upstream unreachable",
        detail: err.message,
        cause: err.cause?.code ?? err.cause?.message ?? null,
        upstream: upstreamUrl,
      },
      { status: 502 },
    );
  }

  const ctype = res.headers.get("content-type") ?? "";
  const streamed = ctype.includes("text/event-stream");

  if (streamed) {
    const { response, sniffDone } = teeForUsage(res);
    // 流式调用无条件记一行：哪怕上游没回 usage，这次调用也要出现在面板上，
    // 只是 token 留空。写库放在 after() 里，保证响应（含流）结束后还能跑完，
    // 不被 Vercel 在响应结束时提前掐掉。
    after(async () => {
      const u = await sniffDone;
      await trackCall({
        ...baseRow,
        model: u.model ?? model,
        status: res.status,
        prompt_tokens: u.prompt_tokens ?? null,
        completion_tokens: u.completion_tokens ?? null,
        total_tokens: u.total_tokens ?? null,
        duration_ms: Date.now() - started,
        streamed: true,
      });
    });
    return response;
  }

  const buf = await res.arrayBuffer();
  let usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null = null;
  if (ctype.includes("json")) {
    try {
      usage = JSON.parse(new TextDecoder().decode(buf))?.usage ?? null;
    } catch {
      /* 非 JSON 响应，不统计 token */
    }
  }

  after(() =>
    trackCall({
      ...baseRow,
      model,
      status: res.status,
      prompt_tokens: usage?.prompt_tokens ?? null,
      completion_tokens: usage?.completion_tokens ?? null,
      total_tokens: usage?.total_tokens ?? null,
      duration_ms: Date.now() - started,
      streamed: false,
    }),
  );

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
