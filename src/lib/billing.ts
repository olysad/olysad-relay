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

interface UsageResult {
  used_usd: number | null;
  error?: string;
}

/**
 * 上游 /dashboard/billing/usage 返回 {"total_usage": <美分>}。
 * 这个请求必须在服务端发：手机 / 部分网络直连不上 aihubmix。
 */
export async function fetchUpstreamUsage(
  base: string,
  key: string,
  extraHeader: string,
): Promise<UsageResult> {
  if (!key) return { used_usd: null, error: "AIHUBMIX_API_KEY 未配置" };

  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
  // 历史中转要求额外带一个头，格式 "Header-Name: value"
  if (extraHeader) {
    const i = extraHeader.indexOf(":");
    if (i > 0) headers[extraHeader.slice(0, i).trim()] = extraHeader.slice(i + 1).trim();
  }

  try {
    const res = await fetch(`${base.replace(/\/+$/, "")}/dashboard/billing/usage`, {
      headers,
      signal: AbortSignal.timeout(20000),
      cache: "no-store",
    });
    if (!res.ok) {
      const t = (await res.text()).slice(0, 200);
      return { used_usd: null, error: `上游 HTTP ${res.status}：${t}` };
    }
    const j = (await res.json()) as { total_usage?: number };
    if (typeof j.total_usage !== "number") {
      return { used_usd: null, error: "上游返回里没有 total_usage" };
    }
    // total_usage 单位是美分
    return { used_usd: Math.round((j.total_usage / 100) * 10000) / 10000 };
  } catch (e) {
    return { used_usd: null, error: `请求上游失败：${(e as Error).message}` };
  }
}
