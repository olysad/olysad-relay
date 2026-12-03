import { adminClient } from "./supabase";
import { statsEnabled } from "./config";

/**
 * 用户用量限额。
 *
 * 业务规则（2026-12 定，2026-12-01 收紧一次）：
 *   - 限额是**账号级**的，按这个账号**所有调用加起来花了多少**算；
 *   - 单位是美元，管理员在 /admin「用户管理」里逐个设；
 *   - **没有「不限」了**：留空 = 0，也就是一律拦。新账号默认也是 0（见 users.adminCreateUser）。
 *     以前 null 表示「不限」，那等于「忘了设 = 无限花」，容易出事故，已经取消；
 *   - **允许最后一笔超额**：调用前检查「已花的 >= 限额」才拦，
 *     所以 4.9 / 5 时下一笔照常放行（可能到 5.1），从再下一笔起暂停；
 *   - 累计口径**不按时间窗口、不自动清零**，管理员改限额就是唯一的重置手段。
 *
 * 钱跟着账号走（2026-12-02 改）：直接按 relay_usage.user_id 求和，**不再经过密钥**。
 * 以前是「先查这个人名下现存的密钥 id，再按 key_id in (...) 求和」——
 * 但 relay_usage.key_id 是 on delete set null，用户删掉密钥后那些历史金额就脱离了，
 * 已花直接归零，删一把建一把就能无限刷。现在记录上带 user_id，删 key 不影响累计。
 *
 * 金额口径：cost_usd 优先，没有就取 estimated_usd，都没有按 0。
 * estimated_usd 是「没有 usage 时的临时估算」，**只用于限额**，不代表正式金额；
 * 等 meter 结算出真实 cost_usd 会清掉它。这样无 token 的成功调用也不会在限额上白嫖。
 * 注意 cost_usd 为 0 是合法值（免费模型 / 正好抵扣到 0），必须用 null 判断而不是真值判断。
 *
 * **读失败按 0（一律拦）**：以前是「读不到就当不限」，那等于一查库出错全站放开。
 * 现在反过来——查不到限额就不给花。代价是 Supabase 抽风的那段时间全站 402，
 * 这个取舍是明示接受的（见 README「读不到限额就一律拦」）。
 * 注意「没配 Supabase」是另一回事：那时整个统计功能没开，转发按 statsEnabled() 走老路。
 *
 * 依赖方向：quota → supabase / config，单向，不成环（不 import 账单/计量模块）。
 * 也不再 import keys：限额只认账号，不需要知道这个人现在还有没有密钥。
 */

/**
 * 分页拉全调用记录，按页回调。
 *
 * 为什么必须分页：PostgREST 单次查询有行数上限（Supabase 默认 max-rows 1000，
 * 低档项目还可能更小），不翻页就会**静默截断**——少读的那些记录金额直接不算。
 * 在「限额」这种拿钱做判断的地方，截断 = 让人超支，比报错危险得多。
 * 这个坑 pricing.ts 也踩过（单价表 500+ 条只读到前 500）。
 *
 * 结束条件用「这一页是空」而不是「这页不满 1000」：前者不依赖 max-rows 的具体值。
 * 如果哪天 Supabase 把 max-rows 调到比 1000 更小，`rows.length < PAGE_SIZE` 会在第一页
 * 就误判「读完了」，剩下的金额全部漏掉；空页判定只多查一次，结果一定完整。
 *
 * userId 可选：给了就只算这个账号（单账号限额）；不给就是全表（管理页批量统计）。
 * 硬上限只是防御：真到了说明数据量异常，记一行日志而不是静默给个错数。
 */
const PAGE_SIZE = 1000;
const HARD_CAP = 2_000_000;

interface CostRow {
  id: number;
  user_id: number | string | null;
  cost_usd: number | string | null;
  estimated_usd: number | string | null;
}

/**
 * 一条记录参与限额的金额。
 *
 * 顺序：cost_usd → estimated_usd → 0。
 * 两个字段都要用 `!= null` 判断：0 是合法金额（免费模型、精确抵扣到 0），
 * 用 `||` 会把它当空值、错误地落到下一档，限额就被少算了。
 */
function rowCost(r: CostRow): number {
  if (r.cost_usd != null) return Number(r.cost_usd);
  if (r.estimated_usd != null) return Number(r.estimated_usd);
  return 0;
}

async function sumCostPages(
  userId: number | null,
  onRow?: (userId: number, cost: number) => void,
): Promise<number> {
  let total = 0;
  let from = 0;
  while (from < HARD_CAP) {
    let q = adminClient()
      .from("relay_usage")
      .select("id,user_id,cost_usd,estimated_usd")
      // 两个金额都空的记录贡献是 0，取回来也没用；过滤掉能少扫很多行，
      // 也正好匹配迁移里建的 relay_usage_user_cost_idx 部分索引（谓词就是这个 or）。
      .or("cost_usd.not.is.null,estimated_usd.not.is.null")
      .order("id", { ascending: true })
      // range 是闭区间 [from, to]，所以减 1；order 固定成 id 才能保证翻页不重不漏
      .range(from, from + PAGE_SIZE - 1);
    if (userId != null) q = q.eq("user_id", userId);

    const { data, error } = await q;
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as CostRow[];
    for (const r of rows) {
      const cost = rowCost(r);
      total += cost;
      if (onRow) {
        // user_id 为 null 的老记录（全局令牌时代）没法归属到人，批量统计里跳过
        if (r.user_id == null) continue;
        const uid = Number(r.user_id);
        if (Number.isFinite(uid)) onRow(uid, cost);
      }
    }
    if (rows.length === 0) return total;
    // 前进量按**实际拿到的行数**走：PostgREST 的 max-rows 可能比 PAGE_SIZE 小，
    // 写死 `from += PAGE_SIZE` 会把中间那一段（501..1000）直接跳过——静默漏钱。
    from += rows.length;
  }
  console.error(`[quota] relay_usage 超过 ${HARD_CAP} 行，统计可能不准`);
  return total;
}

/**
 * 已经花掉多少（美元），算这个账号。
 *
 * 直接按 user_id 分页求和，**不经过密钥表**：删掉密钥后历史记录仍带着 user_id，
 * 金额继续算在这个账号头上，不会因为「一把密钥都没有」而清零。
 *
 * **结果缓存 2 秒（2026-12-01 加）**：这个函数在**每次转发前**都要跑一遍，
 * 要分页扫整个账号的记录，是全站最贵的查询之一。被脚本高频调用时会把 Supabase
 * 拖垮（也就拖垮所有调用方的转发）。限额判定对 2 秒的延迟不敏感——
 * 「允许最后一笔超额」本来就是调用前查、调用后记账，允许的余量远大于 2 秒内花掉的钱。
 *
 * 缓存键是 userId；放进全局 Map（同一实例内的请求共享）。容量有上限，
 * 超了整表清空（简单可靠，账不会算错，只是多查几次）。
 * 失败**不**写缓存：查库失败必须下一次重新查，不能把「读失败」固化 2 秒。
 * 0 也照常缓存：现在 0 是「这个账号真没花过」，不再有「刚建号还没密钥」那种要绕开的情况。
 */
const SPENT_TTL_MS = 2000;
const SPENT_CACHE_MAX = 5000;
const spentCache = new Map<number, { at: number; usd: number }>();

export async function spentByUser(userId: number): Promise<number> {
  if (!statsEnabled()) return 0;
  const hit = spentCache.get(userId);
  if (hit && Date.now() - hit.at < SPENT_TTL_MS) return hit.usd;

  const usd = round2(await sumCostPages(userId));
  if (spentCache.size >= SPENT_CACHE_MAX) spentCache.clear();
  spentCache.set(userId, { at: Date.now(), usd });
  return usd;
}

/**
 * 清掉某个账号的「已花」缓存。
 *
 * 改限额后要调一次：管理页改完限额会立刻显示「已花 / 余额」，
 * 如果拿到的是 2 秒前那份缓存，数字会和刚改的动作对不上，看起来像没生效。
 */
export function invalidateSpent(userId: number): void {
  spentCache.delete(userId);
}

/** 没设限额时用的值：0 表示一律拦。全库只有这一处定义这个数字 */
export const DEFAULT_LIMIT_USD = 0;

/**
 * 限额（美元）。**永远返回数字**，没有「不限」这一档了。
 *
 * null / 读不到 / 出错一律当 0（一律拦）：
 *   - null 是历史数据（老账号、迁移前建的行）和「列被清空」的兜底；
 *   - 出错是故意的取舍——一查库出错就全站放开，比「全站暂停」危险得多，
 *     钱是实打实的，可用性可以等管理员修。见文件头。
 *
 * 注意：这条只在这个函数里成立。**管理页展示**不要用它（会把「读失败」误报成「限额 0」），
 * 那边用 limitsOfAllUsers 的 Map，读不到时宁可显示「未知」。
 */
export async function limitOfUser(userId: number): Promise<number> {
  if (!statsEnabled()) return DEFAULT_LIMIT_USD;
  try {
    const { data, error } = await adminClient()
      .from("relay_users")
      .select("credit_limit_usd")
      .eq("id", userId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data || data.credit_limit_usd == null) return DEFAULT_LIMIT_USD;
    const n = Number(data.credit_limit_usd);
    return Number.isFinite(n) && n >= 0 ? round2(n) : DEFAULT_LIMIT_USD;
  } catch (e) {
    // 列还没加（迁移没跑）也会走到这：**按 0 处理，也就是拦**。
    // 以前这里是「按不限继续」，现在反过来——迁移没跑的话所有人都会被 402，
    // 一眼就能发现漏了迁移，这比静默放行好。
    console.error("[quota] 读限额失败（按 0 处理，该账号会被拦）:", (e as Error).message);
    return DEFAULT_LIMIT_USD;
  }
}

/**
 * 「已花 >= 限额」就算到顶。**判定只写这一处**：转发拦截、后台列表标红、
 * dashboard 进度条都调它，避免哪天有人把某处的 `>=` 写成 `>`，两边说法不一致。
 * 限额 0 时只要花过一分钱就是 blocked；一笔没花（spent = 0）也 blocked——0 就是「不给用」。
 */
export function isOverLimit(limit: number, spent: number): boolean {
  return spent >= limit;
}

export interface QuotaState {
  /** 限额（美元）；永远是数字，0 = 不给用 */
  limit: number;
  /** 已花（美元） */
  spent: number;
  /** true = 已经到/超上限，应该暂停服务 */
  blocked: boolean;
}

/**
 * 一个账号现在的限额状态。
 * 注意判断用的是 `spent >= limit`——等于也拦，这样「刚好花完」之后就不给再花了，
 * 而允许最后一笔超额的效果由「调用前检查、调用后才记账」这个顺序自然实现。
 */
export async function quotaState(userId: number): Promise<QuotaState> {
  const limit = await limitOfUser(userId);
  const spent = await spentByUser(userId);
  return { limit, spent, blocked: isOverLimit(limit, spent) };
}

/**
 * 管理员改限额。**只收数字**（null / 空串 = 0）。
 *
 * 以前 null 表示「取消限额 = 不限」，现在那一档没了：留空就是 0（一律拦）。
 * 调用方（接口层）负责把「没传字段」和「传了空」区分开，这里只管写入。
 */
export async function setUserLimit(userId: number, limit: number | null): Promise<void> {
  if (!statsEnabled()) throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 未配置");
  const value = limit === null ? DEFAULT_LIMIT_USD : round2(limit);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("限额必须是非负数字");
  }
  const { error } = await adminClient()
    .from("relay_users")
    .update({ credit_limit_usd: value })
    .eq("id", userId);
  if (error) throw new Error(error.message);
  // 改完立刻让下一次查询重新算，管理页回显的「已花」不会撞上旧缓存
  invalidateSpent(userId);
}

/** 加额度允许的最小粒度（美元）。DB 的 credit_limit_usd 是 numeric(12,4) */
const MIN_LIMIT_STEP = 0.0001;

/**
 * 在现有额度上**原子地**加一笔（充值入账用），返回加完的新限额。
 *
 * 为什么不让调用方「先读限额、加完再写回」：入账是并发点击 / 重复查单 /
 * 后续对账可能同时发生的操作，read-modify-write 会丢更新——两笔钱只到账一笔。
 * 真原子性只能交给数据库：迁移里的 relay_credit_limit_add 是
 * `set credit_limit_usd = credit_limit_usd + p_delta`，在行锁下天然并发安全。
 *
 * delta 必须 > 0：0 / 负数不用报错地静默通过（那更像调用方的 bug），
 * 直接抛出来，免得「入账成功但额度没变」这种更难查的情况。
 * 本函数**不**清 spent 缓存：加的是限额，不改「已花」的统计口径。
 */
export async function addUserLimit(userId: number, delta: number): Promise<number> {
  if (!statsEnabled()) throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 未配置");
  if (!Number.isFinite(userId) || userId <= 0) throw new Error("用户 ID 不合法");
  if (!Number.isFinite(delta) || delta <= 0) throw new Error("充值额度必须大于 0");
  if (delta < MIN_LIMIT_STEP) throw new Error(`充值额度太小（不足 ${MIN_LIMIT_STEP} 美元）`);

  let data: unknown;
  let error: { message: string } | null = null;
  try {
    const res = await adminClient().rpc("relay_credit_limit_add", { p_user_id: userId, p_delta: delta });
    data = res.data;
    error = res.error;
  } catch (e) {
    // 网络层异常（连接失败 / 超时）也走这里：不能只判断 res.error
    throw new Error(`加额度失败：${(e as Error).message}`);
  }
  if (error) throw new Error(`加额度失败：${error.message}`);

  const limit = Number(data);
  if (!Number.isFinite(limit)) {
    // RPC 约定返回新限额；拿到 null / undefined 说明函数没按预期返回，不能假装成功
    throw new Error("加额度失败：relay_credit_limit_add 没有返回新限额");
  }
  return limit;
}

/**
 * 批量取所有人的限额（管理页列表用，避免 N+1）。
 *
 * 返回值里可能有 null：那是「这一行读不到 / 库里的值不合法」，
 * 和「限额就是 0」是两回事，所以**不在这里兜成 0**——管理页要把这两种显示成不同的样子
 * （0 显示「0（不给用）」，null 显示「未知」）。真正判定在 limitOfUser，那边才兜成 0。
 */
export async function limitsOfAllUsers(): Promise<Map<number, number | null>> {
  const out = new Map<number, number | null>();
  if (!statsEnabled()) return out;
  try {
    const { data, error } = await adminClient()
      .from("relay_users")
      .select("id,credit_limit_usd");
    if (error) throw new Error(error.message);
    for (const r of data ?? []) {
      const id = Number(r.id);
      const raw = r.credit_limit_usd;
      out.set(id, raw == null ? null : round2(Number(raw)));
    }
  } catch (e) {
    console.error("[quota] 批量读限额失败:", (e as Error).message);
  }
  return out;
}

/**
 * 全站已经分配出去的限额总和（美元）。
 *
 * 用途：管理员改限额时要保证「所有人的限额加起来」不超过上游剩余余额，
 * 否则超出的部分就是我们自己在垫钱。
 *
 * excludeId：改某个人限额时把他自己排除掉再算——他是要「改成」新值，
 * 不是在他的旧值上叠加，不排除就会把旧值重复算一次。
 */
export async function totalAllocatedLimit(excludeId?: number): Promise<number> {
  if (!statsEnabled()) return 0;
  const { data, error } = await adminClient()
    .from("relay_users")
    .select("id,credit_limit_usd");
  if (error) throw new Error(error.message);
  let total = 0;
  for (const r of data ?? []) {
    if (excludeId != null && Number(r.id) === excludeId) continue;
    // null（没设过限额的老账号）按 0 算，和 limitOfUser 的口径一致：
    // 它实际能花的额度就是 0，不占任何余额。
    if (r.credit_limit_usd == null) continue;
    total += Number(r.credit_limit_usd);
  }
  return round2(total);
}

/**
 * 批量取所有人的已花金额（管理页列表用）。
 *
 * 和 spentByUser 同一口径：直接按记录上的 user_id 累加，**不再查密钥表做 key → 账号映射**。
 * 以前那个映射在用户删 key 后同样会丢历史金额，管理页会和实际限额对不上。
 */
export async function spentByAllUsers(): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (!statsEnabled()) return out;
  try {
    // 金额分页拉全，边读边按账号累加（不一次性堆在内存里）
    await sumCostPages(null, (uid, cost) => {
      out.set(uid, (out.get(uid) ?? 0) + cost);
    });
    for (const [uid, v] of out) out.set(uid, round2(v));
  } catch (e) {
    console.error("[quota] 批量读已花金额失败:", (e as Error).message);
  }
  return out;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
