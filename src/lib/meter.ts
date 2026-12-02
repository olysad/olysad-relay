import { adminClient } from "./supabase";
import { statsEnabled } from "./config";
import { fetchUsage } from "./upstream";
import { priceCost, round6 } from "./pricing";

/**
 * 每次调用的金额统计。
 *
 * 难点：上游只给「整站累计花费」一个数，拿不到单次金额，而且计费有延迟
 * （调用结束那一刻查，往往还查不到这一笔）。
 *
 * 解法：在快照上记两个数——
 *   used_usd     上游累计花费（唯一权威的总数）
 *   allocated_usd 我们已经登记到各条调用记录上的金额总和
 * 结算时，把「所有已登记金额加起来」和「上游真实花费」对齐：
 *   budget（这次能登记的额度）= used_usd − 所有已登记金额
 * 这个定义是幂等、可收敛的：无论上游晚多久，只要下次一查，差额就会被算进来，
 * 而且永远不会超过上游真实花费、也不会重复登记。
 *
 * 单条金额的优先级：
 *   price —— 配了单价：按 token 直接算，最准，并发也不串
 *   delta —— 没单价：从 budget 里均摊（上游有延迟的会被下一条先领走，属于估算）
 *
 * 没有 usage（无 token）的成功调用也走 delta：route.ts 先写一个 estimated_usd
 * 占住限额，结算时按差值分到正式 cost_usd 并清掉估算。
 * 这类记录**不再**被 settleFailed 提前标成已结清，否则永远拿不到那笔金额。
 *
 * **触发时机（2026-12 改）**：以前每次调用结束都会顺带查一次上游账单，
 * 现在只有管理员打开账单（/api/billing）时才查。原因有两个：
 *   1. 上游密钥从「调用方带」改成了「只有站点后台配的那把」，而配没配是调用方管不着的
 *      ——没配的用户每次调用都会白白失败一次网络请求；
 *   2. 调用结束后立刻查本来也查不到这一笔（上游计费有延迟），等于白跑。
 * 单价模式完全不需要上游（本地单价 × 自己的 token），所以调用后照样能精确结算，
 * 只有「没配单价的模型」要等管理员下次看账单时才按差值补上。
 */

const SNAP_TABLE = "relay_usage_snapshot";
const MIN = 0.000_001;

/** 拉已登记金额时的分页大小；口径和 quota.ts 的金额扫描一致 */
const ALLOC_PAGE_SIZE = 1000;
/** 防御上限：真到了这个行数说明数据量异常，记日志而不是静默少算 */
const ALLOC_HARD_CAP = 2_000_000;

export interface Snapshot {
  seq: number;
  used_usd: number;
  sampled_at: string;
}

export async function readSnapshot(): Promise<Snapshot> {
  const { data, error } = await adminClient()
    .from(SNAP_TABLE)
    .select("seq,used_usd,sampled_at")
    .eq("id", 1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data
    ? { seq: Number(data.seq), used_usd: Number(data.used_usd), sampled_at: String(data.sampled_at) }
    : { seq: 0, used_usd: 0, sampled_at: new Date(0).toISOString() };
}

/**
 * 所有已经登记到记录上的金额总和（以数据库为准，不信任内存）。
 *
 * 必须分页（2026-12-02 改）：以前一次 `.limit(50_000)` 取回，但 PostgREST 单次查询
 * 有行数上限（Supabase 默认 max-rows 1000），超出的部分会**静默截断**。
 * 后果不是少一个零头：allocated 偏小 → budget = used − allocated 偏大 →
 * 同一笔上游花费被重复分给「没单价」的记录，账越结越高。
 *
 * 顺序按 id 升序，结束条件是「这一页为空」——不看 max-rows 具体值，
 * 即使它被调小也不会提前收工。range 是闭区间，所以终点是 from + 999。
 */
async function sumAllocated(): Promise<number> {
  let total = 0;
  let from = 0;
  while (from < ALLOC_HARD_CAP) {
    const { data, error } = await adminClient()
      .from("relay_usage")
      .select("id,cost_usd")
      .not("cost_usd", "is", null)
      .order("id", { ascending: true })
      .range(from, from + ALLOC_PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as { id: number; cost_usd: number | string | null }[];
    for (const r of rows) total += Number(r.cost_usd);
    if (rows.length === 0) return round6(total);
    // 前进量按实际行数走，server 的 max-rows 比 PAGE_SIZE 小时也不会跳过中间段
    from += rows.length;
  }
  console.error(`[meter] 已登记金额分页超过 ${ALLOC_HARD_CAP} 行，budget 可能不准`);
  return round6(total);
}

export interface SettleResult {
  budget: number;
  settled: number;
  settledUsd: number;
}

/**
 * 把**不可能有金额**的记录标成「已结清、无金额」：只剩失败请求（HTTP >= 400）。
 *
 * 成功但没有 token 的请求**不再在这里提前结清**（2026-12-02 改）。
 * 以前是「超过 5 分钟还没 token 就认定算不出钱、直接标结清」，但那样它们
 * 再也不会进 loadPending，永远拿不到 delta 分配的那笔钱。
 * 现在这类记录由 route.ts 带 estimated_usd 先占住限额，等管理员刷新账单时
 * 由 settleOnce 的 delta 分配合并成正式 cost_usd（见 loadPending / settlePriced）。
 *
 * 失败记录结清时顺手把 estimated_usd 清掉：失败请求不产生消耗，
 * 留着估算会让它继续占限额，属于脏数据。
 */
export async function settleFailed(): Promise<number> {
  if (!statsEnabled()) return 0;
  try {
    const now = new Date().toISOString();

    // 失败请求：没有产出，直接结清
    const failed = await adminClient()
      .from("relay_usage")
      .update({ settled_at: now, estimated_usd: null })
      .is("settled_at", null)
      .gte("status", 400)
      .select("id");
    if (failed.error) {
      console.error("[meter] 结算失败请求出错:", failed.error.message);
    }

    return failed.data?.length ?? 0;
  } catch (e) {
    console.error("[meter] settleFailed 出错:", (e as Error).message);
    return 0;
  }
}

/**
 * 结算一次。
 *
 * @param knownUsedUsd 复用调用方刚查到的上游数字（省一次请求）；undefined = 不查上游
 * @param includeDelta 是否允许走「差值估算」。默认 true（管理员刷新账单时）。
 *                     调用结束后的那次结算传 false，只结按单价的，不碰上游。
 */
export async function settleOnce(
  knownUsedUsd?: number | null,
  opts: { includeDelta?: boolean } = {},
): Promise<SettleResult> {
  const empty: SettleResult = { budget: 0, settled: 0, settledUsd: 0 };
  if (!statsEnabled()) return empty;

  try {
    // 第零步：失败请求直接结清、不给金额，不参与后面的分配
    await settleFailed();

    // 第一步：有单价的记录按 token 结掉。这一步完全不碰上游——
    // 单价是本地配置 + 上游返回的 token 数，上游账单接口挂了也照结。
    const pendingAll = await loadPending();
    // 估算过期的先转正：无 token 的粗估不能无限期占着限额（尤其带图请求的字节很大），
    // 超过 7 天还等不到上游差额，就以估算为准结掉。见 settleStaleEstimates。
    const stale = await settleStaleEstimates(pendingAll);
    const pending = stale.ids.size
      ? pendingAll.filter((r) => !stale.ids.has(r.id))
      : pendingAll;
    const { pricedSettled, pricedUsd, unpricedIds } = await settlePriced(pending);
    // 已经转正的过期估算也算进本轮结算结果（金额和条数都要如实返回）
    const settledBase = pricedSettled + stale.ids.size;
    const settledUsdBase = round6(pricedUsd + stale.usd);

    // 第二步：没单价的才需要「上游累计花费 − 已登记」的余额，上游查不到就到此为止。
    // includeDelta = false（调用结束后那次）直接跳过：不查上游、不动快照，
    // 没单价的那些留给管理员下次打开账单时结算。
    const wantDelta = opts.includeDelta !== false;
    const used = !wantDelta
      ? null
      : unpricedIds.length || knownUsedUsd !== undefined
        ? await fetchUsed(knownUsedUsd)
        : null;
    if (used === null) {
      return { budget: 0, settled: settledBase, settledUsd: settledUsdBase };
    }

    const snap = await readSnapshot();

    // 上游用量回退（重置或人工调整）：把基准拉回到上游的值，已经登记的金额不动
    if (used + MIN < snap.used_usd) {
      console.warn(`[meter] 上游用量回退 ${snap.used_usd} → ${used}，已重置记账基准（已有记录金额保留）`);
      // 跟下面推进快照一样要检查结果：并发时 seq 已被别人推进的话这里是 0 行，
      // 静默吞掉会让人误以为基准已经拉回去了。
      const { data: reset, error: resetErr } = await adminClient()
        .from(SNAP_TABLE)
        .update({ seq: snap.seq + 1, used_usd: used, sampled_at: new Date().toISOString() })
        .eq("id", 1)
        .eq("seq", snap.seq)
        .select("seq");
      if (resetErr) {
        console.error("[meter] 回退时更新快照失败:", resetErr.message);
      } else if (!reset?.length) {
        console.warn(`[meter] 回退时快照已被并发结算推进（seq ${snap.seq} 已过时），下一轮会重新判定`);
      }
      return { budget: 0, settled: settledBase, settledUsd: settledUsdBase };
    }

    const allocated = await sumAllocated();
    // 余额 = 上游真实花费 − 已经登记过的金额。只给「没单价」的调用估算用。
    const budget = round6(used - allocated);

    // 推进快照带乐观锁（seq）：并发时如果别人已经推进过，这次受影响 0 行，
    // 说明我们手里这份快照已经过时，本轮算出的 budget 是拿旧基准算的，
    // 再按它分配就会和另一路结算把同一笔余额重复登记上去 —— 这一轮只交出
    // 按单价结掉的结果，余额留给下一次（快照是幂等的，下次读新值会自然收敛）。
    //
    // .select() 不能省：Supabase 不 select 时只回 error、拿不到受影响行数，
    // 被并发抢先时看起来和成功一样，等于乐观锁根本没生效。
    const { data: advanced, error: advanceErr } = await adminClient()
      .from(SNAP_TABLE)
      .update({ seq: snap.seq + 1, used_usd: used, sampled_at: new Date().toISOString() })
      .eq("id", 1)
      .eq("seq", snap.seq)
      .select("seq");
    if (advanceErr) {
      // 写失败（网络 / 权限等）：快照没推进，也不分配，下次重来
      console.error("[meter] 推进快照失败，本轮不分配余额:", advanceErr.message);
      return { budget: 0, settled: settledBase, settledUsd: settledUsdBase };
    }
    if (!advanced?.length) {
      console.warn(`[meter] 快照已被并发结算推进（seq ${snap.seq} 已过时），本轮不分配余额`);
      return { budget: 0, settled: settledBase, settledUsd: settledUsdBase };
    }

    let settledN = settledBase;
    let settledUsd = settledUsdBase;

    // 第三步：把余额分给没单价的（含无 token 的；均分，只有一条时给全额）
    if (unpricedIds.length && budget > MIN) {
      const each = round6(budget / unpricedIds.length);
      const now = new Date().toISOString();
      let rest = budget;
      for (let i = 0; i < unpricedIds.length; i++) {
        const amt = i === unpricedIds.length - 1 ? round6(rest) : each;
        if (amt <= 0) break;
        const { data, error } = await adminClient()
          .from("relay_usage")
          .update({ cost_usd: amt, cost_kind: "delta", settled_at: now, estimated_usd: null })
          .eq("id", unpricedIds[i]!)
          .is("settled_at", null)
          .select("id");
        // 0 行 = 并发中被别人先结掉了，不能算进 settled、也不能从 rest 里扣
        if (error || !data?.length) continue;
        settledN++;
        settledUsd = round6(settledUsd + amt);
        rest = round6(rest - amt);
      }
    } else if (budget > MIN && !unpricedIds.length) {
      console.warn(`[meter] 上游比已登记的多出 ${budget} 美元，但没有待结算的调用（可能是别的系统在用同一个账号）`);
    }

    return { budget, settled: settledN, settledUsd };
  } catch (e) {
    console.error("[meter] settleOnce failed:", (e as Error).message);
    return empty;
  }
}

/**
 * 把**过期仍未结算**的估算金额转成正式金额。
 *
 * 为什么需要：`estimated_usd` 只是占位，正常情况下刷新账单时会被 delta 换成真实
 * `cost_usd`。但如果上游一直查不到、或者上游本身根本没计这笔（差额为 0），
 * 这条记录就会永远 pending、估算永远占着限额，用户可能一直卡在 402。
 * 尤其带图请求的 body 很大，按字节估出来的金额会明显偏高。
 *
 * 规则：无 token、有估算、插入超过 **7 天**、仍未结算 → 以估算为准转正
 * （`cost_kind = 'estimate'`），并清掉 `estimated_usd`。7 天给了管理员足够的
 * 刷新窗口；转正后金额不再变，但至少账不丢、限额不永久卡死。
 */
const STALE_ESTIMATE_MS = 7 * 24 * 60 * 60 * 1000;

async function settleStaleEstimates(
  rows: PendingRow[],
): Promise<{ ids: Set<number>; usd: number }> {
  const result = { ids: new Set<number>(), usd: 0 };
  const cutoff = Date.now() - STALE_ESTIMATE_MS;
  const now = new Date().toISOString();

  for (const r of rows) {
    if (r.estimated_usd == null) continue;
    if (r.prompt_tokens != null || r.completion_tokens != null) continue;
    const created = Date.parse(r.created_at);
    if (!Number.isFinite(created) || created >= cutoff) continue;

    const { data, error } = await adminClient()
      .from("relay_usage")
      .update({
        cost_usd: r.estimated_usd,
        cost_kind: "estimate",
        settled_at: now,
        estimated_usd: null,
      })
      .eq("id", r.id)
      .is("settled_at", null)
      .select("id");
    if (error) {
      console.error("[meter] 估算转正失败:", error.message);
      continue;
    }
    if (!data?.length) continue;
    result.ids.add(r.id);
    result.usd += r.estimated_usd;
  }

  result.usd = round6(result.usd);
  return result;
}

/**
 * 按单价把有单价、还没结清的记录结掉。不依赖上游账单，查不到单价就跳过。
 * 返回：结掉的条数和金额，以及没配单价的记录 id（后面要用余额估算）。
 *
 * 无 token 的记录也会进 pending（见 loadPending），priceCost 对 p=0,c=0 返回 null，
 * 于是它们自然落到 unpricedIds，和没单价的一起参与 delta 分配。
 *
 * update 必须 .select("id") 并检查受影响行数：并发结算时同一条记录可能已被别人
 * 先结掉，这次 update 命中 0 行。以前不检查，会把没写进去的记录也算进 settled，
 * 返回的统计虚高。金额本身不会被重复写（有 settled_at 条件兜着），只是数字要准。
 * 写 cost_usd 时同时清掉 estimated_usd：正式金额已到手，估算占位就该退场。
 */
async function settlePriced(pending: PendingRow[]): Promise<{
  pricedSettled: number;
  pricedUsd: number;
  unpricedIds: number[];
}> {
  const now = new Date().toISOString();
  let pricedSettled = 0;
  let pricedUsd = 0;
  const unpricedIds: number[] = [];

  for (const r of pending) {
    const cost = await priceCost(r.model, r.prompt_tokens, r.completion_tokens);
    if (!cost) {
      unpricedIds.push(r.id);
      continue;
    }
    const { data, error } = await adminClient()
      .from("relay_usage")
      .update({ cost_usd: cost.usd, cost_kind: "price", settled_at: now, estimated_usd: null })
      .eq("id", r.id)
      .is("settled_at", null)
      .select("id");
    if (error) {
      console.error("[meter] 单价结算失败:", error.message);
      continue;
    }
    // 0 行 = 并发中被别人结掉了，不算进本轮统计
    if (!data?.length) continue;
    pricedSettled++;
    pricedUsd = round6(pricedUsd + cost.usd);
  }

  return { pricedSettled, pricedUsd, unpricedIds };
}

async function fetchUsed(knownUsedUsd?: number | null): Promise<number | null> {
  if (knownUsedUsd !== undefined) return knownUsedUsd === null ? null : round6(knownUsedUsd);
  try {
    const usage = await fetchUsage();
    return usage.used_usd === null ? null : round6(usage.used_usd);
  } catch (e) {
    console.error("[meter] 查上游用量失败:", (e as Error).message);
    return null;
  }
}

interface PendingRow {
  id: number;
  model: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  /** 无 usage 时的临时估算金额；结算时要换成正式 cost_usd 或过期转正 */
  estimated_usd: number | null;
  created_at: string;
}

/**
 * 还没结清的成功调用，按落库顺序。
 *
 * 只挑「有 token」「有 estimated_usd」两类（2026-12-02 改）：
 *   - 有 token 的（任意路径）由 settlePriced 按单价结；
 *   - 没 token 但有 estimated（route 只给对话接口写）的，priceCost 返回 null，
 *     落到 unpricedIds 参与 delta 分配，把 estimated_usd 换成正式金额；
 *   - 辅助请求（/v1/models 等）既没 token 也没 estimated，不混进来白分 delta。
 *
 * 以前的条件是「有 token」，漏掉了无 token 的对话记录；后来一度加过
 * `.eq("path", CHAT_PATH)`，但那样会把 `/v1/messages`、`/v1/completions`、
 * `/v1/responses` 这些**有 token 的非 chat 路径**也排除掉——它们会永远不结算。
 * 正确口径是「按有没有可结算的金额来源筛」，不是按路径筛。
 *
 * 失败请求（HTTP >= 400）仍然排除：它们没有正常产出，由 settleFailed 直接结清。
 * limit 200 保留——一次结算处理太多会让请求变慢，剩下的下一轮继续。
 */
async function loadPending(): Promise<PendingRow[]> {
  const { data, error } = await adminClient()
    .from("relay_usage")
    .select("id,model,prompt_tokens,completion_tokens,estimated_usd,created_at")
    .is("settled_at", null)
    .lt("status", 400)
    .or("prompt_tokens.not.is.null,completion_tokens.not.is.null,estimated_usd.not.is.null")
    .order("id", { ascending: true })
    .limit(200);
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => ({
    id: Number(r.id),
    model: (r.model as string | null) ?? null,
    prompt_tokens: r.prompt_tokens == null ? null : Number(r.prompt_tokens),
    completion_tokens: r.completion_tokens == null ? null : Number(r.completion_tokens),
    estimated_usd: r.estimated_usd == null ? null : Number(r.estimated_usd),
    created_at: String(r.created_at),
  }));
}

/**
 * 调用结束后的入口：只按单价结算，全程不抛异常、不发起任何上游请求。
 *
 * 为什么不带差值：见文件头「触发时机」。没配单价的调用会一直是「待定」，
 * 等管理员打开 /api/billing（或记录页看到后手动刷新账单）时再按差值补上。
 */
export async function settleAfterCall(): Promise<void> {
  await settleOnce(undefined, { includeDelta: false });
}
