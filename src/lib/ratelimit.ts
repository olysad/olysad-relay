/**
 * 限流：默认走数据库（多实例共享），内存实现用于攻击面路径和故障降级。
 *
 * 三个入口：
 *   - `hitRateLimitShared`：**默认后端**。计数存在 Supabase 的
 *     `relay_rate_limits` 表里，靠 RPC `relay_rate_limit_hit` 原子自增，
 *     多实例（Vercel 多个 lambda / 多台服务器）看到的是同一份计数。
 *     用于「已验证密钥的转发」和 `/api/balance`。
 *   - `hitRateLimit`：进程内 Map 计数。**登录**和**无效密钥**两条路径继续用它，
 *     原因见下；另外 `hitRateLimitShared` 在数据库故障时也退回它。
 *   - `resetRateLimits`：只清内存里的桶，测试 / 运维用。
 *
 * ## 为什么不是所有路径都用共享计数
 *
 * 无效密钥（拿假 key 狂刷）和登录（暴力破解）是攻击者最容易打的入口。
 * 每一次请求都去写一行数据库，等于帮攻击者把压力放大到数据库上——
 * 限流本来是为了挡住这类流量，不能反过来成为放大器。
 * 这两条路径的精度要求也低（防的是量级，不是配额），进程内足够；
 * 代价是多实例时实际放行量接近「实例数 × 阈值」，这个取舍认了。
 *
 * ## 数据库故障时宁可少拦，不能让转发挂掉
 *
 * RPC 报错或返回空时，`hitRateLimitShared` 记一条日志后退回进程内计数。
 * 限流是保护层，不是业务本身：Supabase 抖一下就把所有转发打成 5xx，
 * 损失远大于「这几十秒里少拦了一些请求」。日志做了 60 秒一次的节流，
 * 避免数据库一直失败时每个请求刷一行。
 *
 * ## 键的选择规则（2026-12-01 定，安全相关，别改歪）
 *
 * **一律按攻击者改不了的东西做键：密钥 id、用户名、固定的桶名。**
 * 不要按客户端 IP 做键：`x-forwarded-for` / `x-real-ip` 都是请求头，
 * 调用方可以随便填，拿它当键等于告诉对方「换个假 IP 就能绕过去」，
 * 限流就变成了一道装饰。取 IP 只用于记日志（见 clientIp.ts）。
 *
 * 上限和窗口也**不做成环境变量可调**：防护闸门不该有旋钮，
 * 否则一次误配置就能把线上限流悄悄关掉。唯一的环境变量是
 * `RATE_LIMIT_BACKEND=memory`，用途是强制回内存后端（本地调试 / 应急）。
 */

import { statsEnabled } from "./config";
import { adminClient } from "./supabase";

export interface RateLimitResult {
  allowed: boolean;
  /** 本窗口内已用次数（含这一次） */
  count: number;
  limit: number;
  /** 距离窗口重置还有多少秒，给 Retry-After 用 */
  resetInSeconds: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

/** key → 当前窗口计数 */
const buckets = new Map<string, Bucket>();

const WINDOW_MS = 60_000;

/**
 * 清掉已经过期的桶。
 *
 * 不清理的话 Map 会随着「历史上用过的 key」一直涨，长期跑下去是内存泄漏。
 * 只在写入时顺手扫一遍，扫描量受桶数量限制（同名 key 共用桶，数量≈活跃 key 数）。
 */
function sweep(now: number): void {
  for (const [k, b] of buckets) {
    if (b.resetAt <= now) buckets.delete(k);
  }
}

/**
 * 进程内计数（原实现，行为保持不变）。
 * 超出时**不**继续累加计数（避免长时间被打时数字越来越大），只返回拒绝。
 */
function hitRateLimitMemory(id: string, limit = 60, windowMs = WINDOW_MS): RateLimitResult {
  const now = Date.now();
  // 桶多了才扫，避免每个请求都遍历整个 Map
  if (buckets.size > 5000) sweep(now);

  const existing = buckets.get(id);
  if (!existing || existing.resetAt <= now) {
    const resetAt = now + windowMs;
    buckets.set(id, { count: 1, resetAt });
    return { allowed: true, count: 1, limit, resetInSeconds: Math.ceil(windowMs / 1000) };
  }

  const resetInSeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
  if (existing.count >= limit) {
    return { allowed: false, count: existing.count, limit, resetInSeconds };
  }

  existing.count++;
  return { allowed: true, count: existing.count, limit, resetInSeconds };
}

/**
 * 进程内限流（同步）。登录、无效密钥这些「不想为限流写库」的路径继续用它。
 * 语义与以前完全一致，调用方不必改。
 */
export function hitRateLimit(id: string, limit = 60, windowMs = WINDOW_MS): RateLimitResult {
  return hitRateLimitMemory(id, limit, windowMs);
}

/** RPC 返回的一行（见 supabase/migrations/20261209_rate_limits.sql） */
interface SharedHitRow {
  allowed: boolean;
  current_count: number;
  reset_in: number;
}

/** 上次打降级日志的时间 / 被节流掉的次数，避免数据库故障时刷屏 */
let lastFallbackLogAt = 0;
let suppressedFallbackLogs = 0;

function logSharedFailure(e: unknown): void {
  const now = Date.now();
  if (now - lastFallbackLogAt < 60_000) {
    suppressedFallbackLogs++;
    return;
  }
  const extra =
    suppressedFallbackLogs > 0 ? `（过去 60 秒还有 ${suppressedFallbackLogs} 次同类错误未记录）` : "";
  console.error(
    "[ratelimit] 共享限流 RPC 失败，退回进程内计数:",
    (e as Error)?.message ?? String(e),
    extra,
  );
  lastFallbackLogAt = now;
  suppressedFallbackLogs = 0;
}

/**
 * 跨实例限流：计数在数据库里，多实例共享。
 *
 * 后端选择：
 *   - `RATE_LIMIT_BACKEND === "memory"` → 强制内存（本地调试 / 应急）；
 *   - 没配 Supabase（`statsEnabled()` 为 false）→ 内存，因为压根没有可用的库；
 *   - 其它情况（含未设）→ 数据库。
 *
 * 故障降级：RPC 报错 / 返回空 → 记日志（60 秒节流）→ 退回内存计数。
 * **不因为限流故障把请求拒掉**：宁可少拦，也不能让转发挂掉。
 */
export async function hitRateLimitShared(
  id: string,
  limit = 60,
  windowMs = WINDOW_MS,
): Promise<RateLimitResult> {
  if (process.env.RATE_LIMIT_BACKEND === "memory" || !statsEnabled()) {
    return hitRateLimitMemory(id, limit, windowMs);
  }

  try {
    const { data, error } = await adminClient().rpc("relay_rate_limit_hit", {
      p_bucket: id,
      p_limit: limit,
      p_window_ms: windowMs,
    });
    if (error) throw new Error(error.message);

    // 返回的是 table 类型，PostgREST 一般给数组；单行时也可能直接给对象。
    const row = (Array.isArray(data) ? data[0] : data) as SharedHitRow | null | undefined;
    if (!row) throw new Error("RPC 返回空结果");

    return {
      allowed: row.allowed === true,
      count: Number(row.current_count),
      limit,
      resetInSeconds: Number(row.reset_in),
    };
  } catch (e) {
    // 限流故障时宁可少拦，也不能让转发挂掉：退回进程内计数，只记日志
    logSharedFailure(e);
    return hitRateLimitMemory(id, limit, windowMs);
  }
}

/** 测试 / 运维用：清空所有内存计数（数据库里的桶由迁移里的清理语句负责） */
export function resetRateLimits(): void {
  buckets.clear();
}
