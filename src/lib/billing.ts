import { adminClient } from "./supabase";
import { statsEnabled } from "./config";

/**
 * 充值额记账。
 *
 * 设计：不直接存一个「当前充值额」数字，而是存一条条调整流水（ledger），
 * 当前充值额 = 所有流水之和。这样控制台上「加 20 / 减 5 / 改成 30」都有记录可查，
 * 也能在控制台里撤回。上游接口给的 total_usage 才是权威的「花掉多少」。
 */

export interface ChargeRow {
  id: number;
  created_at: string;
  amount: number; // 正数=充值，负数=扣减/修正
  note: string | null;
}

export interface BillingSummary {
  used_usd: number | null; // 上游 total_usage / 100
  charged_usd: number; // 流水求和
  remaining_usd: number | null; // charged - used
  usage_source: "upstream" | "unavailable";
  usage_error?: string;
  ledger: ChargeRow[];
}

const TABLE = "relay_charge_ledger";

/**
 * 最近 N 条流水，按时间正序返回。
 *
 * **只给页面展示，金额合计请用 sumAllCharges。**
 * 以前这里写「读全部流水」但只 limit(100) 升序取，第 101 笔充值和之后的全被截掉，
 * 拿它求和会把充值额算少（剩余余额、总额校核、账单页一起错）。
 * 现在查询倒序取最新 N 条，再反过来还原成时间正序，前端现有的 .slice().reverse() 不用改。
 */
export async function loadLedger(limit = 100): Promise<ChargeRow[]> {
  if (!statsEnabled()) return [];
  const { data, error } = await adminClient()
    .from(TABLE)
    .select("id,created_at,amount,note")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  const rows: ChargeRow[] = (data ?? []).map((r) => ({
    id: Number(r.id),
    created_at: String(r.created_at),
    amount: Number(r.amount),
    note: r.note ?? null,
  }));
  return rows.reverse();
}

/**
 * 全部流水金额求和（按 id 升序分页，一页 1000 条）。
 *
 * 为什么必须分页：PostgREST 单次查询有行数上限（低档项目 500 行），
 * 不翻页就会**静默截断**——少读的那些充值直接不算，余额就偏小。
 * 在钱的事上截断比报错危险，所以这里一直翻到空页为止；和 quota.ts 的分页同一个道理。
 * 硬上限只是防御：真到了说明流水行数异常，记一行日志，不静默给个错数。
 */
const CHARGE_PAGE_SIZE = 1000;
const CHARGE_HARD_CAP = 200_000;

export async function sumAllCharges(): Promise<number> {
  if (!statsEnabled()) return 0;
  let total = 0;
  let from = 0;
  while (from < CHARGE_HARD_CAP) {
    const { data, error } = await adminClient()
      .from(TABLE)
      .select("id,amount")
      .order("id", { ascending: true })
      // range 是闭区间 [from, to]，所以减 1；order 固定成 id 才能保证翻页不重不漏
      .range(from, from + CHARGE_PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    const rows = data ?? [];
    for (const r of rows) total += Number(r.amount);
    // 取到空页 = 已经到底了（最后一页刚好整页时，下一轮也会读到空页再停）
    if (rows.length === 0) return Math.round(total * 10000) / 10000;
    // 前进量按实际行数走，server 的 max-rows 比一页小时也不会跳过中间段
    from += rows.length;
  }
  console.error(`[billing] relay_charge_ledger 超过 ${CHARGE_HARD_CAP} 行，充值额合计可能不准`);
  return Math.round(total * 10000) / 10000;
}

export function sumCharged(rows: ChargeRow[]): number {
  return Math.round(rows.reduce((a, r) => a + r.amount, 0) * 10000) / 10000;
}

/**
 * 当前充值额 = 所有流水之和。
 *
 * 以前一条流水都没有时会拿一个「初始充值额」（库里的设置或环境变量）兜底，
 * 2026-12 那个设置去掉了：它只会让账单显示一个没人记过账的数字，和真实发出去的流水对不上。
 * 现在没流水就是 0，页面上会提示「还没有任何充值记录，先记一笔」。
 *
 * 注意：只对传进来的这些行求和。要有「全部流水」的合计请用 sumAllCharges()，
 * 别拿 loadLedger() 的最近 100 条去算（会被截断）。
 */
export function currentCharged(rows: ChargeRow[]): number {
  return sumCharged(rows);
}

/** 追加一条调整流水 */
export async function addCharge(amount: number, note: string | null): Promise<ChargeRow> {
  const { data, error } = await adminClient()
    .from(TABLE)
    .insert({ amount, note })
    .select("id,created_at,amount,note")
    .single();
  if (error) throw new Error(error.message);
  return {
    id: Number(data.id),
    created_at: String(data.created_at),
    amount: Number(data.amount),
    note: data.note ?? null,
  };
}

/** 删除一条流水（控制台上「撤回」用） */
export async function deleteCharge(id: number): Promise<void> {
  const { error } = await adminClient().from(TABLE).delete().eq("id", id);
  if (error) throw new Error(error.message);
}

// 查上游已用金额不在本文件：实现在 upstream.ts，账单接口和金额统计（meter.ts）
// 都直接调那里，互不 import，改坏一边不影响另一边。
