import { adminClient } from "./supabase";
import { statsEnabled } from "./config";

export interface UsageRow {
  path: string;
  model: string | null;
  status: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  duration_ms: number;
  streamed: boolean;
  client_ip: string | null;
}

/**
 * 记录一次调用。永远不要因为写库失败而影响转发本身——
 * 用户请求成功比统计成功重要得多。
 */
export async function recordUsage(row: UsageRow): Promise<void> {
  if (!statsEnabled()) return;
  try {
    const { error } = await adminClient().from("relay_usage").insert(row);
    if (error) console.error("[usage] insert failed:", error.message);
  } catch (e) {
    console.error("[usage] insert threw:", (e as Error).message);
  }
}

export interface StatsSummary {
  total_calls: number;
  total_prompt_tokens: number;
  total_completion_tokens: number;
  avg_duration_ms: number;
  error_calls: number;
  by_model: { model: string; calls: number; total_tokens: number }[];
  by_day: { day: string; calls: number; total_tokens: number }[];
  recent: {
    created_at: string;
    path: string;
    model: string | null;
    status: number;
    total_tokens: number | null;
    duration_ms: number;
  }[];
}

/** 面板用：拉最近的调用记录并在服务端聚合，避免前端拿到全量数据 */
export async function loadStats(limitDays = 7): Promise<StatsSummary> {
  const since = new Date(Date.now() - limitDays * 86400_000).toISOString();
  const { data, error } = await adminClient()
    .from("relay_usage")
    .select("created_at,path,model,status,prompt_tokens,completion_tokens,total_tokens,duration_ms")
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(5000);

  if (error) throw new Error(error.message);
  const rows = data ?? [];

  const byModel = new Map<string, { calls: number; total_tokens: number }>();
  const byDay = new Map<string, { calls: number; total_tokens: number }>();
  let prompt = 0, completion = 0, dur = 0, errors = 0;

  for (const r of rows) {
    const model = r.model ?? "(未知)";
    const tokens = r.total_tokens ?? 0;
    prompt += r.prompt_tokens ?? 0;
    completion += r.completion_tokens ?? 0;
    dur += r.duration_ms ?? 0;
    if ((r.status ?? 200) >= 400) errors++;
    const m = byModel.get(model) ?? { calls: 0, total_tokens: 0 };
    m.calls++; m.total_tokens += tokens; byModel.set(model, m);
    const day = (r.created_at ?? "").slice(0, 10);
    if (day) {
      const d = byDay.get(day) ?? { calls: 0, total_tokens: 0 };
      d.calls++; d.total_tokens += tokens; byDay.set(day, d);
    }
  }

  return {
    total_calls: rows.length,
    total_prompt_tokens: prompt,
    total_completion_tokens: completion,
    avg_duration_ms: rows.length ? Math.round(dur / rows.length) : 0,
    error_calls: errors,
    by_model: [...byModel].map(([model, v]) => ({ model, ...v }))
      .sort((a, b) => b.calls - a.calls),
    by_day: [...byDay].map(([day, v]) => ({ day, ...v }))
      .sort((a, b) => a.day.localeCompare(b.day)),
    recent: rows.slice(0, 50),
  };
}
