import { adminClient } from "./supabase";
import { statsEnabled } from "./config";

/**
 * 充值额记账。
 *
 * 设计：不直接存一个「当前充值额」数字，而是存一条条调整流水（ledger），
 * 当前充值额 = 所有流水之和。这样面板上「加 20 / 减 5 / 改成 30」都有记录可查，
 * 也能在面板里撤回。上游接口给的 total_usage 才是权威的「花掉多少」。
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

/** 读全部流水（按时间正序，方便前端自己算增量） */
export async function loadLedger(limit = 100): Promise<ChargeRow[]> {
  if (!statsEnabled()) return [];
  const { data, error } = await adminClient()
    .from(TABLE)
    .select("id,created_at,amount,note")
    .order("created_at", { ascending: true })
    .limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => ({
    id: Number(r.id),
    created_at: String(r.created_at),
    amount: Number(r.amount),
    note: r.note ?? null,
  }));
}

export function sumCharged(rows: ChargeRow[]): number {
  return Math.round(rows.reduce((a, r) => a + r.amount, 0) * 10000) / 10000;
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

/** 删除一条流水（面板上「撤回」用） */
export async function deleteCharge(id: number): Promise<void> {
  const { error } = await adminClient().from(TABLE).delete().eq("id", id);
  if (error) throw new Error(error.message);
}

/* ---------------- 查上游已用金额 ---------------- */

/**
 * 账单面板查上游已用金额。
 * 实现在 upstream.ts —— 调用金额统计（meter.ts）也要用同一个上游接口，
 * 两边都只依赖 upstream.ts，互不 import，改坏一边不影响另一边。
 */
export { fetchUpstreamUsage as fetchBillingUsage, type UpstreamUsage } from "./upstream";
