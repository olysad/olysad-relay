import { adminClient } from "./supabase";
import { statsEnabled } from "./config";
import { fetchUsage } from "./upstream";
import { priceCost, round6 } from "./pricing";

/**
 * 每次调用的金额统计。
 *
 * 难点：AIHubMix 只给「整站累计花费」一个数，拿不到单次金额，而且计费有延迟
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
 */

const SNAP_TABLE = "relay_usage_snapshot";
const MIN = 0.000_001;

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

/** 所有已经登记到记录上的金额总和（以数据库为准，不信任内存） */
async function sumAllocated(): Promise<number> {
  const { data, error } = await adminClient()
    .from("relay_usage")
    .select("cost_usd")
    .not("cost_usd", "is", null)
    .limit(50_000);
  if (error) throw new Error(error.message);
  return round6((data ?? []).reduce((a, r) => a + Number(r.cost_usd), 0));
}

export interface SettleResult {
  budget: number;
  settled: number;
  settledUsd: number;
}

/**
 * 把失败请求（HTTP >= 400）标成「已结清、无金额」。
 *
 * 它们没有正常产出，不参与金额分配，也不该一直显示「待定」。
 * 结清后控制台上显示「—」，既不占待结名额，也不会被后面的余额「认领」。
 */
export async function settleFailed(): Promise<number> {
  if (!statsEnabled()) return 0;
  try {
    const { data, error } = await adminClient()
      .from("relay_usage")
      .update({ settled_at: new Date().toISOString() })
      .is("settled_at", null)
      .gte("status", 400)
      .select("id");
    if (error) {
      console.error("[meter] 结算失败请求出错:", error.message);
      return 0;
    }
    return data?.length ?? 0;
  } catch (e) {
    console.error("[meter] settleFailed 出错:", (e as Error).message);
    return 0;
  }
}

/**
 * 结算一次。参数 knownUsedUsd 用来复用调用方刚查到的上游数字（省一次请求）。
 */
export async function settleOnce(knownUsedUsd?: number | null): Promise<SettleResult> {
  const empty: SettleResult = { budget: 0, settled: 0, settledUsd: 0 };
  if (!statsEnabled()) return empty;

  try {
    // 第零步：失败请求直接结清、不给金额，不参与后面的分配
    await settleFailed();

    // 第一步：有单价的记录按 token 结掉。这一步完全不碰上游——
    // 单价是本地配置 + 上游返回的 token 数，上游账单接口挂了也照结。
    const pending = await loadPending();
    const { pricedSettled, pricedUsd, unpricedIds } = await settlePriced(pending);

    // 第二步：没单价的才需要「上游累计花费 − 已登记」的余额，上游查不到就到此为止。
    const used = unpricedIds.length || knownUsedUsd !== undefined ? await fetchUsed(knownUsedUsd) : null;
    if (used === null) {
      return { budget: 0, settled: pricedSettled, settledUsd: pricedUsd };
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
      return { budget: 0, settled: pricedSettled, settledUsd: pricedUsd };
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
      return { budget: 0, settled: pricedSettled, settledUsd: pricedUsd };
    }
    if (!advanced?.length) {
      console.warn(`[meter] 快照已被并发结算推进（seq ${snap.seq} 已过时），本轮不分配余额`);
      return { budget: 0, settled: pricedSettled, settledUsd: pricedUsd };
    }

    let settledN = pricedSettled;
    let settledUsd = pricedUsd;

    // 第三步：把余额分给没单价的（均分，只有一条时给全额）
    if (unpricedIds.length && budget > MIN) {
      const each = round6(budget / unpricedIds.length);
      const now = new Date().toISOString();
      let rest = budget;
      for (let i = 0; i < unpricedIds.length; i++) {
        const amt = i === unpricedIds.length - 1 ? round6(rest) : each;
        if (amt <= 0) break;
        const { error } = await adminClient()
          .from("relay_usage")
          .update({ cost_usd: amt, cost_kind: "delta", settled_at: now })
          .eq("id", unpricedIds[i]!)
          .is("settled_at", null);
        if (error) continue;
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
 * 按单价把有单价、还没结清的记录结掉。不依赖上游账单，查不到单价就跳过。
 * 返回：结掉的条数和金额，以及没配单价的记录 id（后面要用余额估算）。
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
    const { error } = await adminClient()
      .from("relay_usage")
      .update({ cost_usd: cost.usd, cost_kind: "price", settled_at: now })
      .eq("id", r.id)
      .is("settled_at", null);
    if (error) {
      console.error("[meter] 单价结算失败:", error.message);
      continue;
    }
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
}

/**
 * 还没结清、且带 usage 的成功调用，按落库顺序。
 *
 * 失败请求（HTTP >= 400）不算金额：它们没有正常产出，通常也没产生消耗。
 * 这类记录由 settleFailed 直接标成「已结清、无金额」，不参与分配，
 * 免得它们占着待结位置、把余额算到自己头上。
 */
async function loadPending(): Promise<PendingRow[]> {
  const { data, error } = await adminClient()
    .from("relay_usage")
    .select("id,model,prompt_tokens,completion_tokens")
    .is("settled_at", null)
    .lt("status", 400)
    .or("prompt_tokens.not.is.null,completion_tokens.not.is.null")
    .order("id", { ascending: true })
    .limit(200);
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => ({
    id: Number(r.id),
    model: (r.model as string | null) ?? null,
    prompt_tokens: r.prompt_tokens == null ? null : Number(r.prompt_tokens),
    completion_tokens: r.completion_tokens == null ? null : Number(r.completion_tokens),
  }));
}

/** 调用结束后的入口：查快照并结算，全程不抛异常 */
export async function settleAfterCall(): Promise<void> {
  const r = await settleOnce();
  if (r.budget > 0 && r.settledUsd < r.budget) {
    console.warn(`[meter] 本次结 ${r.settledUsd} / 可用 ${r.budget}，剩下的等下次（上游计费延迟）`);
  }
}
