import { NextRequest } from "next/server";
import { statsEnabled } from "@/lib/config";
import { findKeyByToken, looksLikeKey } from "@/lib/keys";
import { hitRateLimit } from "@/lib/ratelimit";
import { BY_KEY_DAYS, loadUsageByKey } from "@/lib/usage";

export const dynamic = "force-dynamic";

/**
 * GET /api/usage/by-key?days=1|7|30
 *
 * 免登录：凭 `x-relay-token: sk-oly-*` 查**这一把 key 自己**的用量。
 * 场景是「把用量接到自己的小监控页 / 命令里」，不想为这个专门开个账号。
 *
 * 几条刻意为之的取舍：
 *   - **只认 x-relay-token 头**，不认 Authorization：那个头在转发路由里留给
 *     上游 AIHubMix 密钥了，两套语义混在一个头里迟早出事。
 *   - 不存在 / 已停用都回同样的 401，不给探测者区分「有没有这把」「是不是被禁了」。
 *   - 只返回这一把 key 的聚合数据：余额、充值流水、同账号其它 key、账号信息
 *     一概不出现（见 usage.ts 的 loadUsageByKey 注释）。
 *   - 本路由**不 import** requireApiUser / requireApiAdmin：它没有用户身份，
 *     硬塞一个登录校验只会让人误以为它是登录态接口。
 */

/** 每把 key 每分钟最多查 60 次；进程内计数，多实例各数各的（原因见 ratelimit.ts） */
const LIMIT_PER_MINUTE = 60;

function unauthorized() {
  // 不存在和已停用共用这一条：别让人靠报错文案猜出哪把 key 还在
  return Response.json({ error: "invalid or missing relay key" }, { status: 401 });
}

export async function GET(req: NextRequest) {
  if (!statsEnabled()) {
    return Response.json(
      { error: "stats disabled", detail: "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 未配置" },
      { status: 503 },
    );
  }

  const token = (req.headers.get("x-relay-token") ?? "").trim();
  if (!token || !looksLikeKey(token)) return unauthorized();

  let key: Awaited<ReturnType<typeof findKeyByToken>>;
  try {
    key = await findKeyByToken(token);
  } catch (e) {
    // 查库失败也走 401 的文案但记日志：对外不泄露内部状态
    console.error("[usage/by-key] 校验密钥失败:", (e as Error).message);
    return Response.json({ error: "invalid or missing relay key" }, { status: 401 });
  }
  // 不存在、或已被停用，一律 401（停用等于「这把不带路了」）
  if (!key || key.status !== "active") return unauthorized();

  // 到这一步 key 是有效的，才开始计数：
  // 拿乱码来刷的人连一个计数桶都占不到，也就刷不了别人的额度
  const limit = hitRateLimit(`by-key:${key.id}`, LIMIT_PER_MINUTE);
  if (!limit.allowed) {
    return Response.json(
      { error: "too many requests", detail: `每分钟最多 ${LIMIT_PER_MINUTE} 次，${limit.resetInSeconds} 秒后再试` },
      { status: 429, headers: { "Retry-After": String(limit.resetInSeconds) } },
    );
  }

  // days 只认 1/7/30：免登录接口不给任意窗口，避免有人拿它当全量导出用
  const rawDays = req.nextUrl.searchParams.get("days");
  const days = rawDays == null || rawDays === ""
    ? 7
    : (BY_KEY_DAYS as readonly number[]).includes(Number(rawDays)) ? Number(rawDays) : null;
  if (days === null) {
    return Response.json(
      { error: "days 只能是 1、7、30" },
      { status: 400 },
    );
  }

  try {
    const usage = await loadUsageByKey(key, days);
    const res = Response.json(usage);
    // 用量是「最近 N 天」的口径，短缓存即可，别让监控狂刷数据库
    res.headers.set("Cache-Control", "private, max-age=30");
    return res;
  } catch (e) {
    return Response.json({ error: "查询失败", detail: (e as Error).message }, { status: 500 });
  }
}
