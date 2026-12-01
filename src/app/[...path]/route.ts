import { NextRequest, after } from "next/server";
import { RELAY_TOKEN, relayTarget, statsEnabled } from "@/lib/config";
import { trackCall } from "@/lib/usage";
import { teeForUsage } from "@/lib/stream";
import { authenticateRelayToken, looksLikeKey, readRelayKey, touchKey } from "@/lib/keys";
import { getUpstreamKey } from "@/lib/settings";
import { getCustomHeaders } from "@/lib/headers";
import { isOverLimit, limitOfUser, spentByUser } from "@/lib/quota";

// Vercel Hobby 上限 5 分钟
export const maxDuration = 300;
export const dynamic = "force-dynamic";

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailers", "transfer-encoding", "upgrade", "host", "content-length",
]);

// 不该给上游看的 header。
//   - x-relay-key：本服务自己的密钥，上游拿到没用，还会跟着日志散到别处；
//   - authorization：**一律不转发**。上游密钥由服务端从数据库读并现场拼（见下文），
//     调用方带来的 Authorization 无论是不是 relay 密钥都扣掉——
//     留着只会让上游把一把不该出现的密钥当成自己的。
// 按原样拼小写比较，来源是 req.headers.forEach 给出的（它已经统一小写）。
const REQUEST_HEADER_DENY = new Set(["x-relay-key", "authorization"]);

/** 鉴权结果：keyId / userId 是命中库里的哪把密钥、属于谁（全局令牌时为 null） */
interface Authz {
  ok: boolean;
  segs: string[];
  keyId: number | null;
  userId: number | null;
}

/**
 * 找调用方的 relay 密钥，来源只有两个，优先级从上到下：
 *   1. `X-Relay-Key` 头 —— 推荐写法（大小写不限，见 keys.ts 的 readRelayKey）
 *   2. URL 首段 `sk-oly-xxx/v1/...` —— 老 curl 用法，转发时把这段扣掉
 *
 * 明确**不看** `Authorization`：那个头是上游密钥的位置，
 * 由服务端自己配（见 resolveUpstreamAuth），调用方不用带、带了也不转发。
 * 早先版本还会从 Authorization 里猜 relay 令牌，两个语义挤在一个头里，
 * 写错地方就报「no key provided」，很难查——已经去掉了。
 *
 * 令牌分两种：
 *   - sk-oly-* 密钥：查 relay_keys，只有 active 才放行，并记下 key_id 用于记账
 *   - RELAY_TOKEN（全局令牌）：环境变量里配了才认；线上这个变量会被删掉，
 *     空串时这里直接跳过，绝不能因此放行任何人
 */
async function extractToken(req: NextRequest, segs: string[]): Promise<Authz> {
  const headerToken = (readRelayKey(req.headers) ?? "").trim();
  const pathToken = segs[0]?.trim() ?? "";

  const candidates: { token: string; fromPath: boolean }[] = [];
  if (headerToken) candidates.push({ token: headerToken, fromPath: false });
  // 首段只有当它确实是 sk-oly-* 密钥（或正好是配了的全局令牌）时才当令牌看，
  // 否则 /v1/models 里的 "v1" 也会被误当成令牌
  const pathIsKey = pathToken.startsWith("sk-oly-");
  const pathIsGlobal = RELAY_TOKEN !== "" && pathToken === RELAY_TOKEN;
  if (pathIsKey || pathIsGlobal) candidates.push({ token: pathToken, fromPath: true });

  for (const { token, fromPath } of candidates) {
    const cleaned = fromPath ? segs.slice(1) : segs;

    // 全局令牌优先判断：它只认环境变量里的那一把
    if (RELAY_TOKEN && token === RELAY_TOKEN) {
      return { ok: true, segs: cleaned, keyId: null, userId: null };
    }

    // 用户密钥：长得像才查库，省掉一次无谓的请求
    if (looksLikeKey(token) && statsEnabled()) {
      try {
        const hit = await authenticateRelayToken(token);
        if (hit) {
          // last_used_at 不阻塞转发：写失败只是少个时间戳
          touchKey(hit.keyId);
          return { ok: true, segs: cleaned, keyId: hit.keyId, userId: hit.userId };
        }
      } catch (e) {
        // 查库失败按「鉴权不通过」处理：宁可拒绝，也不能让一个没验证过的令牌过闸
        console.error("[relay] 校验密钥失败:", (e as Error).message);
      }
    }
  }

  return { ok: false, segs, keyId: null, userId: null };
}

/**
 * 这次转发要用哪把上游密钥。
 *
 * 两种来源，优先级从上到下：
 *   1. 站点配置：管理员在后台存的那把（数据库，AES-256-GCM 加密）。这是默认做法，
 *      调用方只要带 X-Relay-Key，上游密钥由服务端补上。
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
  const { ok: authorized, segs, keyId, userId } = await extractToken(req, path ?? []);

  if (!authorized) {
    // 浏览器的 CORS 预检故意不带鉴权头（也不该带）。这里直接回空的 204，
    // 让预检通过；不转发上游、不写库。
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204 });
    }
    return Response.json({ error: "invalid or missing relay key" }, { status: 401 });
  }

  // 额度闸门：这个账号所有密钥累计花掉的钱 >= 管理员设的限额，就暂停服务。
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
  const [limit, configuredKey, customHeaders] = await Promise.all([
    userId != null ? limitOfUser(userId) : Promise.resolve(null),
    getUpstreamKey(),
    getCustomHeaders(),
  ]);
  if (userId != null && limit !== null) {
    const spent = await spentByUser(userId);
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
  // 路径里带了上游密钥那一段：转发时扣掉，上游只该看到 /v1/...
  const upstreamUrl = `${relayTarget()}/${finalSegs.join("/")}${req.nextUrl.search}`;

  // 调用方自带的 header 原样转发，除了两类：
  //   - 逐跳头（HOP_BY_HOP）；
  //   - 本服务自己的密钥和调用方的 Authorization（REQUEST_HEADER_DENY）。
  //     Authorization 由下面现场拼一把新的，调用方带什么都不继承。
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
    path: "/" + finalSegs.join("/"),
    prompt_tokens: null,
    completion_tokens: null,
    total_tokens: null,
    client_ip: clientIp(req),
    // 记账关联到密钥：用量页按密钥筛选靠这一列
    key_id: keyId,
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
    // 流式调用无条件记一行：哪怕上游没回 usage，这次调用也要出现在控制台上，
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
