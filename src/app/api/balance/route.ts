import { NextRequest } from "next/server";
import { statsEnabled } from "@/lib/config";
import { findKeyByToken, looksLikeKey, readRelayKey } from "@/lib/keys";
import { hitRateLimitShared } from "@/lib/ratelimit";
import { loadKeyUsage, KeyUsageDays } from "@/lib/usage";
import { balanceOfKey } from "@/lib/balance";
import { findUserById, isBanned } from "@/lib/users";

export const dynamic = "force-dynamic";

/**
 * GET /api/balance?days=1|7|30
 *
 * 免登录：凭 `Authorization: Bearer sk-oly-*` 查**这把 key 所属账号**的余额 + 这把 key 自己的用量。
 *
 * 一句话：**出示账号下任意一把 key，就能查这个账号的余额**。
 * 限额本来就是账号级的（账号下几把 key 花的是同一个池子，见 quota.ts 文件头），
 * 所以同一账号的几把 key 问到的余额完全相同；用量部分则只算这一把 key 自己的。
 *
 * 这个接口由原来的 `/api/usage/by-key` 改名而来（"balance" 是更标准的叫法），
 * 用量部分原样保留，另外加上了 `balance` 字段。
 *
 * 几条刻意为之的取舍（别改歪）：
 *   - **只认标准 Authorization**：和转发路由用同一个头（keys.ts 的 readRelayKey），
 *     调用方不必记第二个名字。旧的自定义头 `X-Relay-Key` 已取消，不再认。
 *   - 不存在 / 已停用 / 没带 / 格式不对 → **一律 401 同一句文案**，
 *     不给探测者区分「有没有这把」「是不是被禁了」。
 *   - **余额只给额度这一件事**：limit / spent / remaining / percent / blocked。
 *     全站账单、充值流水、上游地址、同账号其它 key 明细一概不出现。
 *     用量部分（usage）也只含这一把 key 自己的调用，不含账号级合计。
 *   - 本路由**不 import** requireApiUser / requireApiAdmin：它没有用户身份，
 *     硬塞登录校验只会让人误以为这是登录态接口。
 */

/**
 * 每把 key 每分钟最多查 60 次。
 *
 * 用 `hitRateLimitShared`：计数存在数据库里，多实例共享同一份额度，
 * 不会再出现「实例数 × 60」的放行量。RPC 故障时它会自动退回进程内计数，
 * 不因为这个接口把查询打成 5xx（见 ratelimit.ts）。
 *
 * 故意**不做成环境变量可调**（2026-12-01 决定）：这是一道公开接口的防护闸门，
 * 做成开关就等于给「不经意配错 / 被误改」留了一个把线上限流关掉的口子——
 * 防护不应该有旋钮。要测多轮就换测试密钥或等窗口过去。
 */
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

  const token = (readRelayKey(req.headers) ?? "").trim();
  if (!token || !looksLikeKey(token)) return unauthorized();

  let key: Awaited<ReturnType<typeof findKeyByToken>>;
  try {
    key = await findKeyByToken(token);
  } catch (e) {
    // 查库失败也走 401 的文案但记日志：对外不泄露内部状态
    console.error("[balance] 校验密钥失败:", (e as Error).message);
    return unauthorized();
  }
  // 不存在、或已被停用，一律 401（停用等于「这把不带路了」）
  if (!key || key.status !== "active") return unauthorized();

  // 账号是否被封：`relay_keys` 在封禁时**不会**被改，失效靠鉴权时多查这一道。
  // 转发路由（keys.ts）已经这样做了，balance 以前漏了——被封的人还能拿 key
  // 查余额和用量。查询失败按 401 处理，和「查库失败一律拒」同一套保守取舍。
  try {
    const owner = await findUserById(key.user_id);
    if (!owner || isBanned(owner)) return unauthorized();
  } catch (e) {
    console.error("[balance] 校验账号状态失败:", (e as Error).message);
    return unauthorized();
  }

  // 到这一步 key 是有效的，才开始计数：
  // 拿乱码来刷的人连一个计数桶都占不到，也就刷不了别人的额度
  const limit = await hitRateLimitShared(`balance:${key.id}`, LIMIT_PER_MINUTE);
  if (!limit.allowed) {
    return Response.json(
      { error: "too many requests", detail: `每分钟最多 ${LIMIT_PER_MINUTE} 次，${limit.resetInSeconds} 秒后再试` },
      { status: 429, headers: { "Retry-After": String(limit.resetInSeconds) } },
    );
  }

  // days 只认 1/7/30：免登录接口不给任意窗口，避免有人拿它当全量导出用
  const rawDays = req.nextUrl.searchParams.get("days");
  const days =
    rawDays == null || rawDays === ""
      ? 7
      : (KeyUsageDays as readonly number[]).includes(Number(rawDays))
        ? Number(rawDays)
        : null;
  if (days === null) {
    return Response.json({ error: "days 只能是 1、7、30" }, { status: 400 });
  }

  try {
    // 余额和用量互不依赖，并发发出
    const [balance, usage] = await Promise.all([balanceOfKey(key), loadKeyUsage(key, days)]);
    const res = Response.json({ balance, usage });
    // 余额随时会变（一次调用就少一点），短缓存即可，别让监控狂刷数据库
    res.headers.set("Cache-Control", "private, max-age=15");
    return res;
  } catch (e) {
    return Response.json({ error: "查询失败", detail: (e as Error).message }, { status: 500 });
  }
}
