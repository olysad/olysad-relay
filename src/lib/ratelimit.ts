/**
 * 极简进程内限流：按 key 计数，每分钟一个窗口。
 *
 * 为什么用内存 Map 而不是 Redis / 数据库：
 * 这个限制防的是「手上这把 key 被脚本刷爆上游额度」这类误用和初级滥用，
 * 不是计费级的精确配额。内存方案零依赖、零延迟、不碰数据库，
 * 一次请求不用为限流多付出一次 IO。够用就行。
 *
 * **已知局限**：多实例部署（Vercel 多个 lambda / 多台服务器）时，
 * 每个实例各数各的，实际放行量会接近「实例数 × 60」。
 * 真要精确到全局，得换成共享存储（Redis / 主库一张计数表），
 * 那时再来换这一层实现；在这之前，这个精度对「防止一把 key 被刷爆」已经足够。
 * 另外实例重启会清零计数，同样不影响这道限制的目的。
 *
 * ## 键的选择规则（2026-12-01 定，安全相关，别改歪）
 *
 * **一律按攻击者改不了的东西做键：密钥 id、用户名、固定的桶名。**
 * 不要按客户端 IP 做键：`x-forwarded-for` / `x-real-ip` 都是请求头，
 * 调用方可以随便填，拿它当键等于告诉对方「换个假 IP 就能绕过去」，
 * 限流就变成了一道装饰。取 IP 只用于记日志（见 clientIp.ts）。
 *
 * 上限也**不做成环境变量可调**：防护闸门不该有旋钮，
 * 否则一次误配置就能把线上限流悄悄关掉。
 */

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
 * 记一次访问并判断是否超限。
 * 超出时**不**继续累加计数（避免长时间被打时数字越来越大），只返回拒绝。
 */
export function hitRateLimit(id: string, limit = 60, windowMs = WINDOW_MS): RateLimitResult {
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

/** 测试 / 运维用：清空所有计数 */
export function resetRateLimits(): void {
  buckets.clear();
}
