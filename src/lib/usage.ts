import { adminClient } from "./supabase";
import { statsEnabled } from "./config";

/**
 * 面板只统计对话请求。
 * 像 /v1/models 这种辅助请求也会落库，但它们没有 model、没有 usage，
 * 混进来会在「按模型」里多出一根「未知」柱子，所以从页面数据里排掉。
 * 数据库里的原始记录保留，只是不往面板送。
 */
export const CHAT_PATH = "/v1/chat/completions";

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
    client_ip: string | null;
    model: string | null;
    status: number;
    total_tokens: number | null;
    duration_ms: number;
  }[];
}

/** 按天分桶用的时区偏移（分钟，东八区 = 480）。
 *  以前直接切 created_at 字符串前 10 位，那是 UTC 日期，
 *  国内早上 8 点前的调用会被算到「昨天」，柱状图就错位了。 */
const TZ_OFFSET_MIN = 8 * 60;

/** 把 ISO 时间换成指定时区的 YYYY-MM-DD */
export function dayKey(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  return new Date(t + TZ_OFFSET_MIN * 60_000).toISOString().slice(0, 10);
}

/** 从 N 天前（含今天）到今天，按日期升序的所有日期，用于把空白天补 0 */
function recentDays(limitDays: number): string[] {
  const days: string[] = [];
  const today = Date.now() + TZ_OFFSET_MIN * 60_000;
  for (let i = limitDays - 1; i >= 0; i--) {
    days.push(new Date(today - i * 86400_000).toISOString().slice(0, 10));
  }
  return days;
}

/** 面板用：拉最近的调用记录并在服务端聚合，避免前端拿到全量数据 */
export async function loadStats(limitDays = 7): Promise<StatsSummary> {
  const days = Math.min(Math.max(Math.round(limitDays) || 7, 1), 90);
  // 多拉一天，避免时区偏移把窗口边缘的记录漏掉
  const since = new Date(Date.now() - (days + 1) * 86400_000).toISOString();
  const { data, error } = await adminClient()
    .from("relay_usage")
    .select("created_at,path,model,status,prompt_tokens,completion_tokens,total_tokens,duration_ms,client_ip")
    .eq("path", CHAT_PATH)
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(5000);

  if (error) throw new Error(error.message);
  const rows = data ?? [];

  const byModel = new Map<string, { calls: number; total_tokens: number }>();
  const byDay = new Map<string, { calls: number; total_tokens: number }>();
  // 先把窗口内每一天都放进去（0 次），这样没有调用的日子也会画成空柱，
  // 不会因为缺日子把整体挤在一坨
  for (const d of recentDays(days)) byDay.set(d, { calls: 0, total_tokens: 0 });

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
    const day = dayKey(r.created_at ?? "");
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
