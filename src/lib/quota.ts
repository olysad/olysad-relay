import { adminClient } from "./supabase";
import { statsEnabled } from "./config";
import { keyIdsOfUser } from "./keys";

/**
 * 用户用量限额。
 *
 * 业务规则（2026-12 定）：
 *   - 限额是**账号级**的，按这个账号**所有密钥加起来花了多少**算；
 *   - 单位是美元，管理员在 /admin「用户管理」里逐个设；
 *   - **允许最后一笔超额**：调用前检查「已花的 >= 限额」才拦，
 *     所以 4.9 / 5 时下一笔照常放行（可能到 5.1），从再下一笔起暂停；
 *   - 累计口径**不按时间窗口、不自动清零**，管理员改限额就是唯一的重置手段；
 *   - null = 不限。
 *
 * 钱从哪里来：只算 relay_usage 里 **已经登记了金额** 的记录（cost_usd not null）。
 * 没配单价的调用在管理员刷新账单前一直是「待定」，这时它还没贡献花费——
 * 于是限额判断会宽松一点，但不会误伤（宁可晚拦，不乱拦）。
 *
 * 依赖方向：quota → keys / supabase / config，单向，不成环（不 import 账单/计量模块）。
 * 「这个人名下有哪些密钥」交给 keys.keyIdsOfUser：relay_keys 表只有 keys.ts 该知道怎么查。
 */

/**
 * 分页拉全「有金额的调用记录」，按页回调。
 *
 * 为什么必须分页：PostgREST 单次查询有行数上限（低档项目 500 行），
 * 不翻页就会**静默截断**——少读的那些记录金额直接不算。
 * 在「限额」这种拿钱做判断的地方，截断 = 让人超支，比报错危险得多。
 * 这个坑 pricing.ts 也踩过（单价表 500+ 条只读到前 500）。
 *
 * filter 可选，用来收窄到某个账号名下的密钥；不给就是全部记录（批量统计用）。
 * 硬上限只是防御：真到了说明数据量异常，记一行日志而不是静默给个错数。
 */
const PAGE_SIZE = 1000;
const HARD_CAP = 2_000_000;

async function sumCostPages(
  filter: { keyIds: number[] } | null,
  onRow?: (keyId: number, cost: number) => void,
): Promise<number> {
  let total = 0;
  for (let from = 0; from < HARD_CAP; from += PAGE_SIZE) {
    let q = adminClient()
      .from("relay_usage")
      .select("id,key_id,cost_usd")
      .not("cost_usd", "is", null)
      .order("id", { ascending: true })
      // range 是闭区间 [from, to]，所以减 1；order 固定成 id 才能保证翻页不重不漏
      .range(from, from + PAGE_SIZE - 1);
    if (filter) q = q.in("key_id", filter.keyIds);

    const { data, error } = await q;
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as { id: number; key_id: number | string | null; cost_usd: number | string | null }[];
    for (const r of rows) {
      const cost = Number(r.cost_usd ?? 0);
      total += cost;
      if (onRow) onRow(Number(r.key_id), cost);
    }
    if (rows.length < PAGE_SIZE) return total;
  }
  console.error(`[quota] relay_usage 超过 ${HARD_CAP} 行，统计可能不准`);
  return total;
}

/**
 * 已经花掉多少（美元），算这个账号所有密钥。
 *
 * 两步查：先拿密钥 id 列表（每人最多 5 把），再按 in 分页取金额求和。
 * 一把密钥都没有直接返回 0——`.in("key_id", [])` 在有的 PostgREST 版本上
 * 会变成「不过滤」，那样就把全站的花费算到这个人头上了，必须提前返回。
 */
export async function spentByUser(userId: number): Promise<number> {
  if (!statsEnabled()) return 0;
  const ids = await keyIdsOfUser(userId);
  if (!ids.length) return 0;
  return round2(await sumCostPages({ keyIds: ids }));
}

/** 限额：null = 不限；读不到 / 出错当不限（宁可放行，不能因为查不到限额把全站停了） */
export async function limitOfUser(userId: number): Promise<number | null> {
  if (!statsEnabled()) return null;
  try {
    const { data, error } = await adminClient()
      .from("relay_users")
      .select("credit_limit_usd")
      .eq("id", userId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data || data.credit_limit_usd == null) return null;
    const n = Number(data.credit_limit_usd);
    return Number.isFinite(n) && n >= 0 ? round2(n) : null;
  } catch (e) {
    // 列还没加（迁移没跑）也会走到这：打一行日志，然后按「不限」继续，
    // 不因为一个可选功能把转发全拦掉。
    console.error("[quota] 读限额失败（按不限处理）:", (e as Error).message);
    return null;
  }
}

/**
 * 「已花 >= 限额」就算到顶。**判定只写这一处**：转发拦截、后台列表标红、
 * dashboard 进度条都调它，避免哪天有人把某处的 `>=` 写成 `>`，两边说法不一致。
 * limit 为 null（不限）永远不超。
 */
export function isOverLimit(limit: number | null, spent: number): boolean {
  return limit !== null && spent >= limit;
}

export interface QuotaState {
  /** 限额；null = 不限 */
  limit: number | null;
  /** 已花（仅在有上限时才有意义，但也一并返回，方便展示） */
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
  if (limit === null) return { limit: null, spent: 0, blocked: false };
  const spent = await spentByUser(userId);
  return { limit, spent, blocked: isOverLimit(limit, spent) };
}

/** 管理员改限额。null / 空 = 取消限额，传数字 = 设定（保留 2 位，美元足够） */
export async function setUserLimit(userId: number, limit: number | null): Promise<void> {
  if (!statsEnabled()) throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 未配置");
  const value = limit === null ? null : round2(limit);
  if (value !== null && (!Number.isFinite(value) || value < 0)) {
    throw new Error("限额必须是非负数字");
  }
  const { error } = await adminClient()
    .from("relay_users")
    .update({ credit_limit_usd: value })
    .eq("id", userId);
  if (error) throw new Error(error.message);
}

/** 批量取所有人的限额（管理页列表用，避免 N+1） */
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
      out.set(id, r.credit_limit_usd == null ? null : round2(Number(r.credit_limit_usd)));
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
    if (r.credit_limit_usd == null) continue; // null = 不限，不占额度
    total += Number(r.credit_limit_usd);
  }
  return round2(total);
}

/** 批量取所有人的已花金额（管理页列表用） */
export async function spentByAllUsers(): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (!statsEnabled()) return out;
  try {
    // 密钥 → 账号的映射：一次取回（每人最多 5 把，全站几百行）
    const { data: keys, error: kErr } = await adminClient().from("relay_keys").select("id,user_id");
    if (kErr) throw new Error(kErr.message);
    const keyToUser = new Map<number, number>();
    for (const k of keys ?? []) keyToUser.set(Number(k.id), Number(k.user_id));
    if (!keyToUser.size) return out;

    // 金额分页拉全，边读边按账号累加（不一次性堆在内存里）
    await sumCostPages(null, (keyId, cost) => {
      const uid = keyToUser.get(keyId);
      if (uid == null) return;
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
