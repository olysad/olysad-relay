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
 * 解法：在快照上记**一对基线**（2026-12-04 改，以前只记一个绝对值）——
 *   used_usd      上次对齐时上游的整站累计花费
 *   allocated_usd 上次对齐时本地已经登记到各条调用记录上的金额总和
 * 结算时算「两边的增量差」：
 *   budget（这次能登记的额度）
 *     = (used_now − snap.used_usd) − (allocated_now − snap.allocated_usd)
 * 即「上游自上次对齐以来涨了多少」减去「本地自上次对齐以来自己登记了多少」。
 *
 * **为什么不能再用 `used_usd − sumAllocated()`**：上游累计从开号那一刻就在涨，
 * 本地 relay_usage 只从开始记账那天（2026-12-01）才有记录。两个不同起点的绝对数
 * 直接相减，上游的历史花费（本地根本没有对应记录的那一段）永远落在 budget 里。
 * 实测（2026-12-04）4 条真实合计约 $0.1 的调用被均分成每条 $3.782098、
 * 合计 $15.128392——多出来的正是上游历史花费。换成增量基线后，历史花费在基线里
 * 被扣掉，不会再被分配。
 *
 * 单条金额的优先级：
 *   price —— 配了单价：按 token 直接算，最准，并发也不串
 *   delta —— 没单价：把 budget 按 token 占比分给这些记录（上游有延迟，属于估算；
 *            单条有 DELTA_MAX_PER_ROW_USD 上限兜底，防止异常 budget 全塞给一条）
 *
 * 没有 usage（无 token）的成功调用也走 delta：route.ts 先写一个 estimated_usd
 * 占住限额，结算时按差值分到正式 cost_usd 并清掉估算。
 * 这类记录**不再**被 settleFailed 提前标成已结清，否则永远拿不到那笔金额。
 *
 * **触发时机（2026-12-04 再改）**：
 *   - 管理员打开账单（/api/billing）→ settleOnce() 全量结算，查上游用默认超时；
 *   - 每次调用结束（after() 里）→ settleAfterCall()：先按单价结；**只有本轮确实
 *     存在「匹配不上单价」的 pending 记录时**才去问上游（短超时 5 秒，查不到就当
 *     本轮不结），这样有单价的正常调用不会每次都白打一次上游，而没配单价的也不用
 *     干等管理员刷新账单才能拿到钱（以前就是只等管理员，记录一直「待定」）。
 */

const SNAP_TABLE = "relay_usage_snapshot";
const MIN = 0.000_001;

/**
 * 降级结算（调用结束后在 Next `after()` 里跑）查上游的超时。
 * 那种场合不能拖住事件循环太久，查不到就按「本轮不结」处理，下一轮再来。
 */
const DEGRADED_FETCH_TIMEOUT_MS = 5_000;

/**
 * 降级结算查上游的**最小间隔**（进程内冷却，2026-12-04 复核后加）。
 *
 * 背景：一条「匹配不上单价」的记录如果因为上游计费延迟一直分不到钱（budget 为负），
 * 它会一直 pending；加上每笔调用结束都会结算一次，就会变成「每一笔调用都打一次上游」，
 * 高频时等于放大上游压力。有单价、正常结算的调用本来不该受影响。
 * 冷却只作用于**调用结束后的那条降级路径**；管理员打开账单 / 主动刷新不受限制。
 *
 * 注意：这是进程内计数，Vercel 多实例下每个实例各冷却各的——它只是减压阀，
 * 不承担精确性（精确性靠快照基线 + seq CAS）。
 */
const DEGRADED_FETCH_MIN_INTERVAL_MS = 30_000;

/** 上一次降级结算真的去查上游的时刻（ms）；多实例下不共享，仅用于本实例冷却 */
let lastDegradedFetchAt = 0;

/**
 * 单条 delta 分配上限（美元）。
 *
 * 防御「异常 budget 把钱塞给单条」：2026-12-04 那次事故里，上游历史花费全落进
 * budget，4 条记录被均分成每条 $3.782098。有了上限，单条最多记 $2，剩下的钱
 * 宁可不写进任何一条，也不制造一个离谱的金额。
 */
const DELTA_MAX_PER_ROW_USD = 2;

/** 拉已登记金额时的分页大小；口径和 quota.ts 的金额扫描一致 */
const ALLOC_PAGE_SIZE = 1000;
/** 防御上限：真到了这个行数说明数据量异常，记日志而不是静默少算 */
const ALLOC_HARD_CAP = 2_000_000;

export interface Snapshot {
  seq: number;
  /** 基线一：上次对齐时上游的整站累计花费 */
  used_usd: number;
  /** 基线二：上次对齐时本地已登记金额之和 */
  allocated_usd: number;
  /** 基线是否已经对齐过；null = 还没，需要先对齐一次（本轮不分配） */
  baseline_initialized_at: string | null;
  sampled_at: string;
}

/**
 * 读快照（一对基线 + seq）。
 *
 * 这里故意**不**在 allocated_usd 列不存在时静默降级成 0：那等于回到旧公式，
 * 会把上游历史花费全分给待结算记录。迁移没跑就让 settleOnce 报错、本轮不结算，
 * 错误信息里能看出是哪一列。
 */
export async function readSnapshot(): Promise<Snapshot> {
  const { data, error } = await adminClient()
    .from(SNAP_TABLE)
    .select("seq,used_usd,allocated_usd,baseline_initialized_at,sampled_at")
    .eq("id", 1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data
    ? {
        seq: Number(data.seq),
        used_usd: Number(data.used_usd),
        allocated_usd: Number(data.allocated_usd ?? 0),
        baseline_initialized_at:
          data.baseline_initialized_at == null ? null : String(data.baseline_initialized_at),
        sampled_at: String(data.sampled_at),
      }
    : {
        seq: 0,
        used_usd: 0,
        allocated_usd: 0,
        baseline_initialized_at: null,
        sampled_at: new Date(0).toISOString(),
      };
}

/**
 * 所有已经登记到记录上的金额总和（以数据库为准，不信任内存）。
 *
 * 必须分页（2026-12-02 改）：以前一次 `.limit(50_000)` 取回，但 PostgREST 单次查询
 * 有行数上限（Supabase 默认 max-rows 1000），超出的部分会**静默截断**。
 * 后果不是少一个零头：allocated 偏小 → 本地「自上次对齐以来的增量」偏小 →
 * budget（两边的增量差）偏大 → 同一笔上游花费被重复分给「没单价」的记录，账越结越高。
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
 * 现在这类记录由 route.ts 带 estimated_usd 先占住限额，等 settleOnce 的
 * delta 分配合并成正式 cost_usd（见 loadPending / settlePriced）——
 * 管理员刷新账单、或调用结束后发现「有无单价的待结算记录」时都会触发。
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
 * @param knownUsedUsd 复用调用方刚查到的上游数字（省一次请求）；undefined = 自己去查；
 *                     null = 调用方明确「查不到」，本轮不分配。
 * @param opts.includeDelta 是否允许走「差值估算」。默认 true；调用结束后的降级结算
 *                     也传 true，但只在本轮确实有「没单价」的 pending 记录时才真的
 *                     去查上游（见函数内 shouldFetch）。
 * @param opts.fetchTimeoutMs 查上游的超时（毫秒），不传用 upstream.ts 的默认 20 秒。
 *                     调用结束后的那次传 5 秒：查不到就当本轮不结，不抛错。
 * @param opts.deltaCooldownMs 降级路径的查上游冷却（毫秒）。只在「调用结束后的
 *                     降级结算」传（默认 30 秒）；管理员账单 / 主动刷新不传，永远实时查。
 */
export async function settleOnce(
  knownUsedUsd?: number | null,
  opts: { includeDelta?: boolean; fetchTimeoutMs?: number; deltaCooldownMs?: number } = {},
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
    const { pricedSettled, pricedUsd, unpriced } = await settlePriced(pending);
    // 已经转正的过期估算也算进本轮结算结果（金额和条数都要如实返回）
    const settledBase = pricedSettled + stale.ids.size;
    const settledUsdBase = round6(pricedUsd + stale.usd);
    const base: SettleResult = { budget: 0, settled: settledBase, settledUsd: settledUsdBase };

    // 第二步：差值结算要问上游，但**只在有必要时问**：
    //   - 调用方明确不要差值 → 直接到此为止；
    //   - 调用方已经把上游数字查好了（knownUsedUsd !== undefined）→ 用现成的；
    //   - 本轮确实有「匹配不上单价」的 pending 记录 —— 否则问了也没地方分配，
    //     还会让每一笔正常调用都白打一次上游。
    const wantDelta = opts.includeDelta !== false;
    if (!wantDelta) return base;
    // 只有「真能参与分配」的记录（权重 > 0）才值得为它查上游：
    // 一条无 token、无估算的记录不参与分配，却会让之后每一笔调用都白打一次上游。
    // 再加一道冷却：调用结束后的降级路径最多每 30 秒查一次上游（见常量注释），
    // 避免「一条一直分不到钱的记录」让每笔调用都打上游。管理员账单不传冷却，永远实时查。
    const cooledDown =
      opts.deltaCooldownMs == null || Date.now() - lastDegradedFetchAt >= opts.deltaCooldownMs;
    const shouldFetch =
      knownUsedUsd !== undefined || (unpriced.some((r) => r.weight > 0) && cooledDown);
    if (!shouldFetch) return base;

    // 记下这次真的要去查上游的时刻（放在查询前：并发请求也按「最近一次尝试」冷却，
    // 否则查询耗时的窗口里会挤进更多请求）。
    if (opts.deltaCooldownMs != null) lastDegradedFetchAt = Date.now();

    const used = await fetchUsed(knownUsedUsd, opts.fetchTimeoutMs);
    if (used === null) {
      // 查不到 / 超时：本轮不分配、不抛错，记录留到下一轮
      return base;
    }

    const snap = await readSnapshot();

    // 快照基线未初始化兜底（2026-12-04 加）：
    //   - `baseline_initialized_at` 为 null：迁移 20261212 刚加列没初始化、
    //     或者是全新部署 seed 出来的行——还从没对齐过，不能拿它算增量。
    // 只对齐基线、**本轮不分配任何 budget**。
    //
    // 为什么用 initialized 标记而不是「allocated_usd = 0」：上游账号本来就有历史花费、
    // 而本地一笔金额都没记过时（新站接手旧账号），allocated_usd 就是 0。用值判断会
    // 每一轮都判成「没初始化」→ 每轮都只对齐、不分配，永远分不到钱。
    if (snap.baseline_initialized_at === null) {
      const allocatedNow = await sumAllocated();
      // **两条基线必须同一时刻采样**：used 是刚查到的当前上游累计，allocated 是当前
      // 本地已登记金额和。不能沿用快照里旧的 used_usd——那是上一次采样时刻的上游值，
      // 和「现在」的 allocated 配成一对，中间那段时间的上游花费会被算成待分配，
      // 本地已经按单价结过的钱就被重复分配一次（2026-12-04 复核发现的 P0）。
      const usedBase = used;
      const nowIso = new Date().toISOString();
      const { data: aligned, error: alignErr } = await adminClient()
        .from(SNAP_TABLE)
        .update({
          seq: snap.seq + 1,
          used_usd: usedBase,
          allocated_usd: allocatedNow,
          baseline_initialized_at: nowIso,
          sampled_at: nowIso,
        })
        .eq("id", 1)
        .eq("seq", snap.seq)
        .select("seq");
      if (alignErr) {
        console.error("[meter] 快照基线对齐失败（迁移没跑？）:", alignErr.message);
      } else if (!aligned?.length) {
        console.warn(`[meter] 对齐快照时已被并发结算推进（seq ${snap.seq} 已过时），下一轮重来`);
      } else {
        console.warn("[meter] 快照基线未初始化，已同刻对齐（本轮不分配）");
      }
      return base;
    }

    // 上游用量回退（重置或人工调整）：把两条基线都拉回到当前值，已经登记的金额不动。
    // 只拉 used_usd 的话，下一次会拿新基线和旧 allocated_usd 相减，等于凭空多出
    // 一段「本地自己登记过的钱」，又会倒给待结算记录。
    if (used + MIN < snap.used_usd) {
      console.warn(`[meter] 上游用量回退 ${snap.used_usd} → ${used}，已重置记账基准（已有记录金额保留）`);
      const allocatedNow = await sumAllocated();
      // 失败原因 advanceBaseline 内部已经打过日志，这里不继续分配即可
      await advanceBaseline(snap, used, allocatedNow);
      return base;
    }

    const allocatedNow = await sumAllocated();
    // 增量基线：上游自上次对齐涨了多少、本地自上次对齐自己登记了多少，
    // 两者的差额才是这次能分配的钱。上游历史花费在基线里，不会进来。
    const usedGain = round6(used - snap.used_usd);
    const allocatedGain = round6(allocatedNow - snap.allocated_usd);
    const budget = round6(usedGain - allocatedGain);

    // 本地登记的增量比上游同期增量还多（通常是上游计费延迟，或 delta 已经提前估过）：
    // **不能推进基线**。把这段负数抹掉的话，等上游计费追上时那部分会重新出现在
    // budget 里，就会被再分配一次。
    if (budget < -MIN) {
      console.warn(
        `[meter] 本地已登记金额比上游同期增量多 ${round6(-budget)} 美元，本轮不分配、不推进基线（等上游计费追上）`,
      );
      return base;
    }

    // 有 token 的才参与分配：权重 = prompt + completion。
    // 都为 0 的（原来没 token、也没单价）不参与，保持挂起——
    // 它们要么等 estimate 转正（见 settleStaleEstimates），要么等配上单价。
    const weighted = unpriced.filter((r) => r.weight > 0);

    if (budget <= MIN || !weighted.length) {
      // 没有可分配的钱，或者没有可分配的对象：只把基线推进到当前状态，
      // 把这段上游增量「消费掉」，免得它以后被错误地分给别的记录。
      if (budget > MIN) {
        console.warn(
          `[meter] 上游比已登记的多出 ${budget} 美元，但没有可分配的调用（可能别的系统在用同一个账号）`,
        );
      } else if (unpriced.length) {
        console.warn(`[meter] ${unpriced.length} 条待结算记录没有 token，不参与本轮分配`);
      }
      await advanceBaseline(snap, used, allocatedNow);
      return { budget, settled: settledBase, settledUsd: settledUsdBase };
    }

    // 按 token 占比分配（2026-12-04 改）：以前是 budget / 条数 均分，
    // 短请求和长请求拿一样多；现在按 (prompt + completion) 占比，更接近真实开销。
    //
    // 算法本体在 planDeltaAllocation（纯函数，有单测 tests/meter-delta.test.ts）。
    // 这里只负责「准备入参 → 打日志 → 落库」。
    const alloc = planDeltaAllocation(budget, weighted);
    if (alloc.truncatedCount > 0) {
      console.warn(
        `[meter] 本轮有 ${alloc.truncatedCount} 条 delta 分配超过单条上限 $${DELTA_MAX_PER_ROW_USD}，只记上限`,
      );
    }
    const plan = alloc.plan;
    const plannedSum = alloc.plannedSum;
    const rest = alloc.rest;

    // 先抢快照（CAS）：抢不到说明另一路结算已经在分配这同一段上游增量，
    // 本轮直接放弃，否则两边会把同一笔钱重复登记。
    // 基线的两个值一起写：used_usd = used，allocated_usd = 本轮计划分配完之后的
    // 本地累计。先写基线再写记录，避免并发结算看到「预算已扣、本地没涨」的中间态。
    const claimed = await advanceBaseline(snap, used, round6(allocatedNow + plannedSum));
    if (!claimed) return base;

    // 第三步：按计划写金额。0 行 = 并发中被别人先结掉了，不能算进 settled。
    // 那种情况下快照的 allocated_usd 会略大于真实累计：下一轮 allocatedGain 偏小、
    // budget 偏大，差额会重新进入待分配——正常情况下会补回给仍然 pending 的记录
    // （不丢钱）。但若那条记录已被并发的另一条路径以**不同金额**结掉（配了单价 /
    // 7 天估算转正），差额就成了「幻影预算」，会分给别的 unpriced 记录——
    // 窄窗口的小额多记，属已知局限（复核 2026-12-04 指出）。
    let settledN = settledBase;
    let settledUsd = settledUsdBase;
    const now = new Date().toISOString();
    for (const p of plan) {
      const { data, error } = await adminClient()
        .from("relay_usage")
        .update({ cost_usd: p.amt, cost_kind: "delta", settled_at: now, estimated_usd: null })
        .eq("id", p.id)
        .is("settled_at", null)
        .select("id");
      if (error) {
        console.error("[meter] delta 分配写库失败:", error.message);
        continue;
      }
      if (!data?.length) continue;
      settledN++;
      settledUsd = round6(settledUsd + p.amt);
    }

    if (rest > MIN) {
      // 单条上限或浮点余量导致没分完：不写进任何记录，也不留在下一轮 budget 里
      // （基线已经按 used_now 推进）。上限是安全阀，宁可少记也不给单条一个离谱金额。
      console.warn(`[meter] 本轮 delta 有 ${rest} 美元受单条上限限制未分配（不写进任何记录）`);
    }

    return { budget, settled: settledN, settledUsd };
  } catch (e) {
    console.error("[meter] settleOnce failed:", (e as Error).message);
    return empty;
  }
}

/**
 * 推进快照的一对基线（带 seq 乐观锁）。写失败 / 被并发抢先时返回 false，
 * 调用方**不要**继续分配（否则同一段上游增量会被两路结算重复登记）。
 *
 * `.select()` 不能省：Supabase 不 select 时只回 error、拿不到受影响行数，
 * 被并发抢先时看起来和成功一样，等于乐观锁根本没生效。
 */
async function advanceBaseline(
  snap: Snapshot,
  usedUsd: number,
  allocatedUsd: number,
): Promise<boolean> {
  const { data, error } = await adminClient()
    .from(SNAP_TABLE)
    .update({
      seq: snap.seq + 1,
      used_usd: usedUsd,
      allocated_usd: allocatedUsd,
      sampled_at: new Date().toISOString(),
    })
    .eq("id", 1)
    .eq("seq", snap.seq)
    .select("seq");
  if (error) {
    console.error("[meter] 推进快照失败，本轮不分配余额:", error.message);
    return false;
  }
  if (!data?.length) {
    console.warn(`[meter] 快照已被并发结算推进（seq ${snap.seq} 已过时），本轮不分配余额`);
    return false;
  }
  return true;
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
 * 返回：结掉的条数和金额，以及没配单价的记录（带 token 权重，后面按占比分 delta）。
 *
 * 无 token 的记录也会进 pending（见 loadPending），priceCost 对 p=0,c=0 返回 null，
 * 于是它们自然落到 unpriced；但权重为 0，**不参与本轮 delta 分配**（保持挂起，
 * 等 estimate 转正或配上单价），见 settleOnce 里的 weighted 过滤。
 *
 * update 必须 .select("id") 并检查受影响行数：并发结算时同一条记录可能已被别人
 * 先结掉，这次 update 命中 0 行。以前不检查，会把没写进去的记录也算进 settled，
 * 返回的统计虚高。金额本身不会被重复写（有 settled_at 条件兜着），只是数字要准。
 * 写 cost_usd 时同时清掉 estimated_usd：正式金额已到手，估算占位就该退场。
 */
async function settlePriced(pending: PendingRow[]): Promise<{
  pricedSettled: number;
  pricedUsd: number;
  unpriced: UnpricedRow[];
}> {
  const now = new Date().toISOString();
  let pricedSettled = 0;
  let pricedUsd = 0;
  const unpriced: UnpricedRow[] = [];

  for (const r of pending) {
    const cost = await priceCost(r.model, r.prompt_tokens, r.completion_tokens);
    if (!cost) {
      unpriced.push({ id: r.id, weight: tokenWeight(r) });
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

  return { pricedSettled, pricedUsd, unpriced };
}

/** tokenWeight 只看这三个字段（单独声明，便于单测构造，不用造完整 PendingRow） */
export interface WeightInput {
  prompt_tokens: number | null;
  completion_tokens: number | null;
  estimated_usd: number | null;
}

/** delta 分配的权重：这条记录的可比开销大小（负数 / null 按 0 算） */
export function tokenWeight(r: WeightInput): number {
  const tokens = Math.max(0, r.prompt_tokens ?? 0) + Math.max(0, r.completion_tokens ?? 0);
  if (tokens > 0) return tokens;
  // 没有 token、但有估算（route.ts 只给配了单价的模型估）：用「等价 token 数」当权重，
  // 让它也参与 delta 分配。否则上游为它花的钱会在「没有可分配对象」分支被直接消费掉，
  // 永久少记（复核发现的 P1：旧实现是分给它们，新实现一度把它们全过滤掉）。
  return Math.max(0, (r.estimated_usd ?? 0) * 1_000_000);
}

/** delta 分配只需要「id + 权重」（权重由 tokenWeight 预先算好，调用方已过滤 weight > 0） */
export interface DeltaRow {
  id: number;
  weight: number;
}

/** 单条 delta 的资金分配结果 */
export interface DeltaPlan {
  /** 每条要记的金额（金额 <= 0 的不会进来） */
  plan: { id: number; amt: number }[];
  /** 计划分配总额 */
  plannedSum: number;
  /** 整轮分完还剩多少（> MIN 表示这部分被丢弃，只打 warn） */
  rest: number;
  /** 有多少条被单条上限截断过（用于调用方打日志） */
  truncatedCount: number;
}

/**
 * delta 分配算法（纯函数，不查库、不写库）。
 *
 * 从 settleOnce 里抽出来的原因（2026-12-05）：这段是整个计费系统里**最容易算错钱**
 * 的十几行——按 token 占比分配、单条上限、余量顺延、浮点防御全挤在一起，
 * 而它原来埋在 216 行的 settleOnce 中间，**没有任何单测能碰到它**。
 * 抽成纯函数之后 tests/meter-delta.test.ts 可以把每个分支都钉死。
 *
 * 规则（2026-12-04 定，改动前先看 docs/BILLING.md 的「分配规则」）：
 *   1. 按 token 占比分配，权重见 tokenWeight；
 *   2. **`amt` 按原始 `budget` 的比例算，不是按剩下的 `rest`**——所以前面某条被
 *      截断之后，后面几条拿到的仍是它们应有的那份，不会被前一条吃掉；
 *   3. 单条超过 `DELTA_MAX_PER_ROW_USD` 时**这条只记上限**，省下的钱留在 rest 里
 *      继续往后分；只有整轮分完 rest 还有剩（> MIN）才是真的丢弃；
 *   4. **最后一条直接拿走当前 rest**（含前面按比例分配留下的舍入余量）；
 *   5. 防御浮点：任何一条都不会超过当前 rest。
 *
 * @param budget 本轮可分配的美元金额（已扣掉各种不可分配的情况）
 * @param rows   待结算记录，weight > 0，调用方保证已按 id 升序
 */
export function planDeltaAllocation(budget: number, rows: DeltaRow[]): DeltaPlan {
  if (!rows.length || budget <= 0) {
    return { plan: [], plannedSum: 0, rest: Math.max(0, budget), truncatedCount: 0 };
  }

  const totalWeight = rows.reduce((s, r) => s + r.weight, 0);
  // 权重全 0：按条数均分，避免除零。正常路径不会走到（调用方已过滤 weight > 0），留作兜底。
  const useWeight = totalWeight > 0;
  const denominator = useWeight ? totalWeight : rows.length;

  const plan: { id: number; amt: number }[] = [];
  let rest = round6(budget);
  let truncatedCount = 0;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const last = i === rows.length - 1;
    const share = useWeight ? r.weight / denominator : 1 / rows.length;
    let amt = last ? rest : round6(budget * share);

    if (amt > DELTA_MAX_PER_ROW_USD) {
      amt = DELTA_MAX_PER_ROW_USD;
      truncatedCount++;
    }
    // 防御浮点误差：别让任何一条（尤其 last）的额超过还没分出去的 rest
    if (amt > rest) amt = round6(rest);
    if (amt <= 0) continue;

    plan.push({ id: r.id, amt });
    rest = round6(rest - amt);
  }

  return {
    plan,
    plannedSum: round6(plan.reduce((s, p) => s + p.amt, 0)),
    rest,
    truncatedCount,
  };
}

/**
 * 查上游累计花费。
 *
 * @param knownUsedUsd 调用方已经查到的数字；undefined = 自己去查；null = 查不到
 * @param timeoutMs    超时（毫秒）；不传用 upstream.ts 的默认值（20 秒）
 *
 * 查不到 / 超时一律返回 null（不抛）：调用方按「本轮不分配」处理即可。
 * 降级结算（调用结束后那次）传 5 秒，见 DEGRADED_FETCH_TIMEOUT_MS。
 */
async function fetchUsed(
  knownUsedUsd?: number | null,
  timeoutMs?: number,
): Promise<number | null> {
  if (knownUsedUsd !== undefined) return knownUsedUsd === null ? null : round6(knownUsedUsd);
  try {
    const usage = await fetchUsage(timeoutMs);
    if (usage.used_usd === null) {
      // 降级结算（传了短超时）这条路上要留日志：既然不再干等管理员刷新，
      // 失败如果完全静默，就只能看到记录一直「待定」而不知道原因。
      if (timeoutMs !== undefined) {
        console.warn(
          `[meter] 降级结算查上游失败，本轮不分配（超时 ${timeoutMs}ms）: ${usage.error ?? "上游没给 used_usd"}`,
        );
      }
      return null;
    }
    return round6(usage.used_usd);
  } catch (e) {
    console.error("[meter] 查上游用量失败:", (e as Error).message);
    return null;
  }
}

/** 没配上单价、要按差值估算的待结算记录 */
interface UnpricedRow {
  id: number;
  /** 按 token 占比分配时的权重 = prompt + completion（都为 0 的不参与） */
  weight: number;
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
 *     落到 unpriced；但它们权重是 0，**不参与本轮 delta 分配**，
 *     最终靠 settleStaleEstimates 的 7 天估算转正兜底；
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
  // 分两批查（2026-12-04 改，复核 P1）：以前一条件 + `.limit(200)` + id 升序，
  // 「无 token 的旧估算记录」会把 200 条窗口占满 7 天，后面「有 token 但没配单价」的
  // 新记录根本进不来——既不结算、它的上游增量又被「无分配对象」分支消费掉。
  // 现在有 token 的优先拿 200 条，再补最多 100 条「无 token 但有估算」的。
  const pendingBase = () =>
    adminClient()
      .from("relay_usage")
      .select("id,model,prompt_tokens,completion_tokens,estimated_usd,created_at")
      .is("settled_at", null)
      .lt("status", 400);

  const [withTokenRes, onlyEstRes] = await Promise.all([
    pendingBase()
      .or("prompt_tokens.not.is.null,completion_tokens.not.is.null")
      .order("id", { ascending: true })
      .limit(200),
    pendingBase()
      .is("prompt_tokens", null)
      .is("completion_tokens", null)
      .not("estimated_usd", "is", null)
      .order("id", { ascending: true })
      .limit(100),
  ]);
  if (withTokenRes.error) throw new Error(withTokenRes.error.message);
  if (onlyEstRes.error) throw new Error(onlyEstRes.error.message);

  const rows = [...(withTokenRes.data ?? []), ...(onlyEstRes.data ?? [])];
  return rows.map((r) => ({
    id: Number(r.id),
    model: (r.model as string | null) ?? null,
    prompt_tokens: r.prompt_tokens == null ? null : Number(r.prompt_tokens),
    completion_tokens: r.completion_tokens == null ? null : Number(r.completion_tokens),
    estimated_usd: r.estimated_usd == null ? null : Number(r.estimated_usd),
    created_at: String(r.created_at),
  }));
}

/**
 * 调用结束后的入口（在 Next `after()` 里跑）：先按单价结，**只有本轮存在
 * 匹配不上单价的 pending 记录时**才去问上游做差值结算。
 *
 * 为什么这么改（2026-12-04）：以前这里传 includeDelta: false，完全不碰上游，
 * 没配单价的调用只能干等管理员打开账单刷新——账户上一直显示「待定」，
 * 用户也没法核对账。现在：
 *   - 有单价的正常调用：settleOnce 里 unpriced 为空，不会发任何上游请求（行为不变）；
 *   - 真碰上没单价的：当场尝试按 token 占比分配，查上游用 5 秒短超时，
 *     超时/失败按「本轮不结」静默处理（只打日志），不影响调用响应；
 *   - 同一实例内两次查上游至少间隔 `DEGRADED_FETCH_MIN_INTERVAL_MS`（30 秒）：
 *     一条一直分不到钱的记录不会让每笔调用都去打上游。管理员账单不受这个冷却限制。
 * 全程不抛异常，调用方的转发正确性不依赖这里。
 */
export async function settleAfterCall(): Promise<void> {
  await settleOnce(undefined, {
    includeDelta: true,
    fetchTimeoutMs: DEGRADED_FETCH_TIMEOUT_MS,
    deltaCooldownMs: DEGRADED_FETCH_MIN_INTERVAL_MS,
  });
}
