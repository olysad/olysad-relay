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
 * **默认按攻击者改不了的东西做键：密钥 id、用户名、固定的桶名。**
 * 不要随手拿客户端 IP 做键：`x-forwarded-for` / `x-real-ip` 都是请求头，
 * 自建服务器上调用方可以随便填，拿它当键等于告诉对方「换个假 IP 就能绕过去」。
 *
 * **例外：登录的 IP 桶**（`hitLoginRateLimit`，2026-12-03 加）。
 * 本项目的实际部署是 Vercel，实测它会**覆盖** `x-forwarded-for`，客户端自带的值不生效，
 * 所以那里的 IP 是可信的。背景和前提条件见 `hitLoginRateLimit` 的注释——
 * **换部署方式时那条前提要重新确认**。除它之外，别处仍然不要按 IP 做键。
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

/** 两个桶的结果：任一超限就算整体拒绝，但**两个桶都要计数**（见下面的说明） */
export interface DualRateLimitResult {
  allowed: boolean;
  /** 哪个桶先超了；都放行时为 null */
  blockedBy: "username" | "ip" | null;
  resetInSeconds: number;
}

/**
 * **双桶判定**（纯函数）：只看两个桶的结果决定放不放行，不碰任何存储。
 *
 * 抽出来是为了可测——存储层（内存 / 数据库）换哪个都不影响判定规则，
 * 测试也能不连库地把「哪个桶先超、Retry-After 取谁」这些边角钉住。
 *
 * 判定顺序固定：**先看用户名桶，再看 IP 桶**。两个都超时返回 "username"，
 * 这不是随便定的——日志里看到 blockedBy=username 说明「有人在盯某个账号」，
 * 看到 ip 说明「有人在扫」，两种处置方式不一样。
 */
export function classifyDualBuckets(
  byName: RateLimitResult | null,
  byIp: RateLimitResult | null,
): DualRateLimitResult {
  if (byName && !byName.allowed) {
    return { allowed: false, blockedBy: "username", resetInSeconds: byName.resetInSeconds };
  }
  if (byIp && !byIp.allowed) {
    return { allowed: false, blockedBy: "ip", resetInSeconds: byIp.resetInSeconds };
  }
  const resetInSeconds = Math.max(byName?.resetInSeconds ?? 0, byIp?.resetInSeconds ?? 0);
  return { allowed: true, blockedBy: null, resetInSeconds };
}

/**
 * **双桶限流（登录用）**：用户名 + IP 各一份额度，任一超限就拒绝。
 *
 * 为什么需要它（2026-12-03 真实被刷）：
 *   登录原来只按**用户名**限流（20 次 / 5 分钟）。一个 IP（42.48.78.159）用
 *   admin / root / olysad / test / demo / relay / administrator 这些通用名轮着刷，
 *   **每个用户名都没到 20 次，限流一次都没触发**。按用户名限流挡的是「盯住一个人猛打」，
 *   挡不住「一个人换着名字扫」。加 IP 桶补这个缺口。
 *
 * ## 为什么计数器必须放数据库（2026-12-03 第二轮，第一版做错了）
 *
 * 第一版用的是进程内内存计数（`hitRateLimitMemory`）。上线后实测攻击**没有被拦住**，
 * 原因是 Vercel 的请求会被**分散到很多实例**上——连发 6 个请求，`x-vercel-id`
 * 显示落到了 6 个不同的 lambda（vjlr9 / 88dsv / wmrgd / dns2m / wnxxm…）。
 * 每个实例各有一份 Map，于是实际放行量 ≈ 20 × 实例数，攻击者被摊薄之后
 * 每个实例都「还没到 20 次」，限流形同虚设。
 *
 * 所以现在改用**数据库共享计数**（`relay_rate_limit_hit`，和已验证密钥的转发、
 * `/api/balance` 同一套），多实例看到同一份数。
 *
 * **代价认清楚**：每次登录尝试多 1~2 次数据库 RPC。这和本文件开头「登录路径不写库、
 * 免得帮攻击者放大压力」的旧判断相反——但那条判断的前提是「限流真的能拦住」，
 * 实测拦不住，那就没有意义了。登录本身还有一次查用户 + scrypt（50~100ms CPU），
 * 多两次 RPC 放在一起**感知不到**；而且登录是低频操作（用户一天几次），
 * 不像转发那样每个请求都要。**转发路径没有改，仍是进程内 + 已验证密钥走共享**。
 *
 * 降级：RPC 全部失败时退回进程内计数（`hitRateLimitMemory`），
 * 打日志但**不拒绝请求**——限流故障不能把所有人锁在门外。
 * 这时会退化成第一版的行为（多实例摊薄），但至少还有一层。
 */
export async function hitLoginRateLimit(
  username: string,
  ip: string | null,
  limit: number,
  windowMs = WINDOW_MS,
): Promise<DualRateLimitResult> {
  // 两个桶**都要计数**（不因为先超就跳过后面那个）：
  // 若命中用户名桶就直接 return、不给 IP 桶计数，攻击者每个名字打满就能让 IP 桶永远是 0，
  // 又回到「换名字绕过」。所以两个计数并行发出去，回来之后一起判。
  const [byName, byIp] = await Promise.all([
    username
      ? hitRateLimitShared(`login:${username.toLowerCase()}`, limit, windowMs)
      : Promise.resolve(null),
    // IP 拿不到就只按用户名限流，不因此拒绝——不能因为取不到 IP 就把所有人锁死
    ip ? hitRateLimitShared(`login-ip:${ip}`, limit, windowMs) : Promise.resolve(null),
  ]);

  return classifyDualBuckets(byName, byIp);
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

// ---------------------------------------------------------------------------
// 登录 IP 采样 + 单 IP 占比告警（自检旁路，2026-12-04）
// ---------------------------------------------------------------------------

/**
 * 为什么要这块东西（2026-12-04 真实事故）：
 *   站点前置 Cloudflare 之后，取 IP 的逻辑还取 `x-forwarded-for` 的首段，
 *   拿到的是 **CF 节点 IP**（同一台机器的两次请求甚至会是两个不同节点）。
 *   结果是登录的 IP 桶按 CF 节点 IP 计数——等于没按真实 IP 限流，
 *   **静默失效，没有任何报错**，最后靠人工排查才发现。
 *
 * 所以除了修根因（clientIp.ts 按配置声明信任哪个头），这里再加一道**自检**：
 * 如果 5 分钟内某个 IP 占到登录请求的 50% 以上，说明 IP 来源大概率坏了
 * （要么取的是代理节点 IP，要么大量请求取不到 IP），打一条告警日志。
 * 它是**事后发现**机制，不参与任何判断。
 *
 * ## 设计约束（都很硬）
 *
 * - **纯旁路**：同步、无 I/O、绝不抛。登录路径在限流之后调一下就行，
 *   这里出任何问题都不许影响登录。所以整个 body 包在 try/catch 里，
 *   告警走 `console.warn`（不带堆栈、不抛）。
 * - **不刷屏**：一个窗口只告警一次。
 * - **内存有上限**：采样数组最多 `LOGIN_IP_MAX_SAMPLES` 条，超出丢最老的；
 *   比对前按窗口过期清理（做法同上面的 `sweep`），别让它无限涨。
 * - **可测**：时间用 `now` 参数注入（默认 `Date.now()`），测试不用 sleep；
 *   告警次数记在内部状态里，用 `getLoginIpSkewWarnings()` 读，测试不用抓日志。
 */

/** 采样窗口：5 分钟。和登录限流的窗口一致——看的就是「这一轮的登录请求」。 */
export const LOGIN_IP_SAMPLE_WINDOW_MS = 5 * 60_000;

/**
 * 单 IP 占比阈值：超过 50% 就告警。
 * 正常用户分布的登录 IP 天然是散的（每个 IP 占比个位数），50% 已经是
 * 「要么全是同一台机器（CF 节点 / 代理），要么取不到 IP」的量级，
 * 阈值再放宽会漏掉「一半请求坏掉」的情形。
 */
export const LOGIN_IP_SKEW_RATIO = 0.5;

/**
 * 最少样本数：少于这个数不告警，避免误报。
 * 20 是登录限流本身的额度：一个正常用户 5 分钟不可能登录 20 次，
 * 所以样本够 20 时「100% 占比」基本只能来自机器流量或 IP 来源坏掉。
 * 反过来样本只有 2 条时「占比 100%」太正常了（一个人试了两次密码），不值得告警。
 */
export const LOGIN_IP_SKEW_MIN_SAMPLES = 20;

/**
 * 采样数组的硬上限。窗口内正常登录量远低于这个数（登录是低频操作），
 * 真被打到上限说明有人在猛刷——这时**丢最老的**，保留最近的样本：
 * 告警要反映的是「现在还在发生的事」，旧样本被攻击流量挤掉不算损失。
 */
const LOGIN_IP_MAX_SAMPLES = 512;

/** null 在采样里的内部表示（Map 的键不能是 null，用这个哨兵，统计时再还原） */
const NULL_IP_KEY = "\u0000null";

interface LoginIpSample {
  /** 客户端 IP；拿不到时是 null（本身也是异常信号，照样采样） */
  ip: string | null;
  at: number;
}

/** 采样队列（按时间递增，队头最老） */
let ipSamples: LoginIpSample[] = [];

/**
 * 节流：上次告警的时间点。窗口是滚动的（`now` 往前 5 分钟），所以「同一窗口」
 * 按「距上次告警不足一个窗口」判定——这样集中度一直在时，最多每 5 分钟吼一声，
 * 既不会刷屏，也不会因为一点点新样本就又告一遍。
 */
let lastWarnAt = Number.NEGATIVE_INFINITY;
/** 累计告警次数（测试读它，生产运维也能据此看出告警频率；只增不减，直到 reset） */
let ipSkewWarnings = 0;

/** 窗口起点：现在是 `now` 时，采样窗口覆盖 (now - WINDOW, now] */
function windowStart(now: number): number {
  return now - LOGIN_IP_SAMPLE_WINDOW_MS;
}

/** 丢掉窗口外的旧样本。采样量很小，直接重建数组即可，语义比原地 splice 清楚。 */
function dropExpiredSamples(now: number): void {
  const start = windowStart(now);
  // 队头最老，从头丢到第一个还在窗口里的
  let i = 0;
  while (i < ipSamples.length && ipSamples[i].at <= start) i++;
  if (i > 0) ipSamples = ipSamples.slice(i);
}

/**
 * 记一条登录 IP 采样，并顺手判断要不要告警。**同步、无 I/O、绝不抛**，
 * 由登录路由在限流之后调用（一行，不用另外再调检查函数）。
 *
 * `ip === null` 也记：拿不到可信 IP 本身可能就是「IP 来源坏了」的信号
 * （比如前置代理没写头）。null 在统计里当成同一个「IP」参与占比，
 * 所以「拿不到 IP 的比例过高」也会触发告警。
 *
 * @param ip  客户端 IP（`clientIp()` / `resolveClientIp()` 的结果）
 * @param now 注入当前时间（毫秒），默认 `Date.now()`；测试用
 */
export function recordLoginIpSample(ip: string | null, now: number = Date.now()): void {
  let at: number;
  try {
    at = Number.isFinite(now) ? now : Date.now();
    // 正常情况 ip 是 "1.2.3.4" 这种；不合类型的一律按 null 记，绝不因为脏输入抛错
    const value = typeof ip === "string" && ip.length > 0 ? ip : null;

    dropExpiredSamples(at);
    ipSamples.push({ ip: value, at });

    // 内存上限：超出丢最老的（登录是低频，正常到不了这里）
    if (ipSamples.length > LOGIN_IP_MAX_SAMPLES) {
      ipSamples = ipSamples.slice(ipSamples.length - LOGIN_IP_MAX_SAMPLES);
    }
  } catch {
    // 采样失败就放弃这一次：旁路永远不许影响登录
    return;
  }

  try {
    const hit = shouldWarnSkew(at);
    if (hit) warnSkew(hit, at);
  } catch {
    // 告警失败同样吞掉
  }
}

/**
 * 算窗口内出现最多的 IP 及其占比；样本不足 `LOGIN_IP_SKEW_MIN_SAMPLES` 时返回 null（不告警）。
 *
 * **纯计算 + 只读**，不起告警——告警由 `recordLoginIpSample` 决定，
 * 这样测试能直接断言统计结果，不用去拽日志。
 *
 * `mostCommon` 为 `null`：样本里 null 最多（「拿不到 IP」占了大头）。
 * 这与「函数整体返回 null（样本不足）」是两回事，且 null 占大头**照样要告警**。
 */
export function checkLoginIpConcentration(
  now: number = Date.now(),
): { mostCommon: string | null; ratio: number; total: number } | null {
  try {
    const at = Number.isFinite(now) ? now : Date.now();
    const start = windowStart(at);

    const counts = new Map<string, number>();
    let total = 0;
    for (const s of ipSamples) {
      if (s.at <= start) continue; // 窗口外的旧样本不参与
      total++;
      const key = s.ip === null ? NULL_IP_KEY : s.ip;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    if (total < LOGIN_IP_SKEW_MIN_SAMPLES) return null;

    let bestKey = NULL_IP_KEY;
    let bestCount = 0;
    for (const [key, count] of counts) {
      // 平手时保持先出现的那个（Map 保序），结果稳定、可复现
      if (count > bestCount) {
        bestKey = key;
        bestCount = count;
      }
    }

    return {
      mostCommon: bestKey === NULL_IP_KEY ? null : bestKey,
      ratio: bestCount / total,
      total,
    };
  } catch {
    return null;
  }
}

/**
 * 判断当前是否该告警（纯计算，不产生副作用）。
 * 告警条件：样本够 + 占比 > 阈值 + 本窗口没告过。
 */
function shouldWarnSkew(at: number): { ip: string | null; ratio: number; total: number } | null {
  const c = checkLoginIpConcentration(at);
  if (!c) return null;
  if (!(c.ratio > LOGIN_IP_SKEW_RATIO)) return null;
  // 同一窗口只告一次：距上次告警不足一个窗口就压掉
  if (at - lastWarnAt < LOGIN_IP_SAMPLE_WINDOW_MS) return null;
  return { ip: c.mostCommon, ratio: c.ratio, total: c.total };
}

/**
 * 实际打日志的地方。所有分支都走 `warnSink`（默认 = `console.warn`），
 * 生产行为不变，测试里换成收集器即可断言，不必去抓 process.stdout。
 *
 * 为什么要可注入：测试断言「告警了没有、内容对不对」时不能真往 stdout 打，
 * 那会污染 `pnpm test` 的输出、也抓不准。可注入不改变生产行为（默认仍是 console.warn）。
 * 不做成公开 API 的第二个参数，是为了让 `recordLoginIpSample(ip, now?)` 的签名
 * 和生产调用点保持干净——测试用下面的 `setLoginIpSkewWarnSink`。
 */
let warnSink: (message: string) => void = (message) => {
  console.warn(message);
};

/**
 * 测试 / 运维用：替换告警输出。只接受函数或 null（null = 恢复默认 stdout 告警）。
 * 生产代码不调用它。
 */
export function setLoginIpSkewWarnSink(sink: ((message: string) => void) | null): void {
  warnSink =
    typeof sink === "function"
      ? sink
      : (message) => {
          console.warn(message);
        };
}

/** 发告警并记账。`warnSink` 理论上也可能被环境弄坏，所以整体包 try/catch。 */
function warnSkew(hit: { ip: string | null; ratio: number; total: number }, at: number): void {
  // 先记账再打日志：日志通道炸了也不至于同一个窗口反复重试
  lastWarnAt = at;
  ipSkewWarnings++;
  try {
    const total = hit.total;
    const who = hit.ip === null ? "（取不到 IP）" : hit.ip;
    const pct = (hit.ratio * 100).toFixed(0);
    // 拼成一行再吐，避免 console.warn 的多参数在不同环境里被截断或打乱顺序
    warnSink(
      `[ratelimit] 登录 IP 集中度异常：窗口内 ${total} 次登录中「${who}」占 ${pct}%` +
        " —— IP 来源大概率有问题（前置代理 / CF 头未正确解析），登录 IP 限流可能已失效，请检查 ip_trust_mode。",
    );
  } catch {
    // 告警通道坏了不影响任何业务
  }
}

/**
 * 测试 / 运维用：清空采样与告警状态。
 * 不碰 `buckets`（限流桶由 `resetRateLimits` 负责），也不重置 `warnSink`。
 */
export function resetLoginIpSamples(): void {
  ipSamples = [];
  lastWarnAt = Number.NEGATIVE_INFINITY;
  ipSkewWarnings = 0;
}

/** 测试 / 运维用：读累计告警次数（只读，不暴露内部采样数组）。 */
export function getLoginIpSkewWarnings(): number {
  return ipSkewWarnings;
}
