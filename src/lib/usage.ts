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
 *
 * 返回新记录的 id（拿不到就是 null）。
 */
export async function recordUsage(row: UsageRow): Promise<number | null> {
  if (!statsEnabled()) return null;
  try {
    const { data, error } = await adminClient()
      .from("relay_usage")
      .insert(row)
      .select("id")
      .maybeSingle();
    if (error) {
      console.error("[usage] insert failed:", error.message);
      return null;
    }
    return data?.id != null ? Number(data.id) : null;
  } catch (e) {
    console.error("[usage] insert threw:", (e as Error).message);
    return null;
  }
}

/**
 * 转发路由用的唯一入口：记一条调用，然后（如果是对话请求）异步结算金额。
 *
 * 路由只调这一个函数，不直接碰 meter.ts。三层各管各的：
 *   - recordUsage：写库，失败只丢统计
 *   - settleUsageCost：结算金额，内部 try/catch，失败只丢金额
 * 转发的正确性不依赖其中任何一个。
 */
export async function trackCall(row: UsageRow): Promise<void> {
  const id = await recordUsage(row);
  if (id == null) return;
  // 只有对话请求参与金额分摊（辅助请求没有 token）
  if (!row.path.startsWith(CHAT_PATH)) return;
  if (row.prompt_tokens == null && row.completion_tokens == null) return;

  const { settleAfterCall } = await import("./meter");
  await settleAfterCall().catch((e) => {
    console.error("[usage] 金额结算失败（不影响调用记录）:", (e as Error).message);
  });
}

export interface StatsSummary {
  total_calls: number;
  total_prompt_tokens: number;
  total_completion_tokens: number;
  avg_duration_ms: number;
  error_calls: number;
  /** 周期内已结清金额之和（美元）；有些调用还没结清，见 cost_pending。
   *  面板上的「花费（估算）」卡片就是用这个值，跟着 1/7/30 天周期走，
   *  口径和同一排的调用次数、tokens 完全一致。 */
  total_cost_usd: number;
  /** 周期内还没结清（金额待定）的调用数 */
  cost_pending: number;
  by_model: { model: string; calls: number; total_tokens: number }[];
  by_day: { day: string; calls: number; total_tokens: number }[];
  /** 面板首屏只给最近几条，全量明细走 loadCallsPage 的分页接口 */
  recent: {
    created_at: string;
    path: string;
    client_ip: string | null;
    model: string | null;
    status: number;
    total_tokens: number | null;
    duration_ms: number;
    cost_usd: number | null;
    cost_kind: string | null;
    cost_pending: boolean;
  }[];
}

/** 面板「最近调用」显示多少条。再多就进记录页翻页看 */
export const RECENT_LIMIT = 10;

/** 记录页每页条数 */
export const CALLS_PAGE_SIZE = 30;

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
    .select("created_at,path,model,status,prompt_tokens,completion_tokens,total_tokens,duration_ms,client_ip,cost_usd,cost_kind,settled_at")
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

  // 周期窗口的起止日（东八区）。下面多拉了一天是为了防时区把边缘记录漏掉，
  // 所以这里要再按天卡一次：夜里多拉的「前一天」不能混进本周期的金额和待定里。
  const windowDays = new Set(recentDays(days));

  let prompt = 0, completion = 0, dur = 0, errors = 0;
  let cost = 0, costPending = 0;

  for (const r of rows) {
    const model = r.model ?? "(未知)";
    const tokens = r.total_tokens ?? 0;
    prompt += r.prompt_tokens ?? 0;
    completion += r.completion_tokens ?? 0;
    dur += r.duration_ms ?? 0;
    if ((r.status ?? 200) >= 400) errors++;
    const day = dayKey(r.created_at ?? "");
    const inWindow = windowDays.has(day);
    // 金额：有数字就累加；成功但还没结清的算「待定」（失败请求不算，它没消耗）。
    // 只算落在窗口内的，跟同一排的调用次数「最近 N 天」口径一致。
    if (inWindow) {
      if (r.cost_usd != null) cost += Number(r.cost_usd);
      else if (!r.settled_at && (r.status ?? 200) < 400) costPending++;
    }
    const m = byModel.get(model) ?? { calls: 0, total_tokens: 0 };
    m.calls++; m.total_tokens += tokens; byModel.set(model, m);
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
    total_cost_usd: Math.round(cost * 1_000_000) / 1_000_000,
    cost_pending: costPending,
    by_model: [...byModel].map(([model, v]) => ({ model, ...v }))
      .sort((a, b) => b.calls - a.calls),
    by_day: [...byDay].map(([day, v]) => ({ day, ...v }))
      .sort((a, b) => a.day.localeCompare(b.day)),
    recent: rows.slice(0, RECENT_LIMIT).map((r) => ({
      created_at: r.created_at,
      path: r.path,
      client_ip: r.client_ip,
      model: r.model,
      status: r.status,
      total_tokens: r.total_tokens,
      duration_ms: r.duration_ms,
      cost_usd: r.cost_usd == null ? null : Number(r.cost_usd),
      cost_kind: r.cost_kind ?? null,
      // 「待定」只用于成功但金额还没结清的调用（上游计费延迟）。
      // 失败请求（>= 400）不产生消耗，直接按无金额处理，不显示待定。
      cost_pending: r.cost_usd == null && !r.settled_at && (r.status ?? 200) < 400,
    })),
  };
}

/* ---------------- 记录页：按页取明细 ---------------- */

export interface CallRow {
  id: number;
  created_at: string;
  path: string;
  model: string | null;
  status: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  duration_ms: number;
  client_ip: string | null;
  cost_usd: number | null;
  cost_kind: string | null;
  /** 金额还在等上游计费（面板显示「待定」） */
  cost_pending: boolean;
}

export interface CallsPage {
  rows: CallRow[];
  total: number;
  page: number;
  pages: number;
  limit: number;
}

/** 记录页筛选：按路径分「全部 / 对话 / 辅助」，按状态分「全部 / 只看失败」 */
export type CallPathFilter = "all" | "chat" | "aux";
export type CallStatusFilter = "all" | "failed";

export interface CallsQuery {
  page?: number;
  limit?: number;
  path?: CallPathFilter;
  status?: CallStatusFilter;
}

const CALL_COLUMNS =
  "id,created_at,path,model,status,prompt_tokens,completion_tokens,total_tokens,duration_ms,client_ip,cost_usd,cost_kind,settled_at";

/**
 * 记录页：按时间倒序一页一页取调用明细，只返回当前页。
 * 面板和记录页看的东西不一样——面板只算对话请求，这里默认所有路径都列，
 * 想只看对话 / 只看失败的再筛。
 * 页码越界时自动落到最后一页，前端不用自己纠偏。
 */
export async function loadCallsPage(opts: CallsQuery = {}): Promise<CallsPage> {
  const lim = Math.min(Math.max(Math.round(Number(opts.limit)) || CALLS_PAGE_SIZE, 1), 100);
  const pathFilter: CallPathFilter = opts.path ?? "all";
  const statusFilter: CallStatusFilter = opts.status ?? "all";
  let p = Math.max(Math.round(Number(opts.page)) || 1, 1);

  // 先数总数：Supabase 的 range 越界会直接回 416（range not satisfiable），
  // 所以页码要先按总数夹住，再取那一页。
  const head = () => {
    let q = adminClient()
      .from("relay_usage")
      .select("id", { count: "exact", head: true });
    if (pathFilter === "chat") q = q.eq("path", CHAT_PATH);
    else if (pathFilter === "aux") q = q.neq("path", CHAT_PATH);
    if (statusFilter === "failed") q = q.gte("status", 400);
    return q;
  };

  const { count, error: countError } = await head();
  if (countError) throw new Error(countError.message);

  const total = count ?? 0;
  const pages = Math.max(Math.ceil(total / lim), 1);
  p = Math.min(p, pages);

  let q = adminClient()
    .from("relay_usage")
    .select(CALL_COLUMNS);
  if (pathFilter === "chat") q = q.eq("path", CHAT_PATH);
  else if (pathFilter === "aux") q = q.neq("path", CHAT_PATH);
  if (statusFilter === "failed") q = q.gte("status", 400);
  const { data, error } = await q
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .range((p - 1) * lim, p * lim - 1);
  if (error) throw new Error(error.message);

  return {
    rows: (data ?? []).map((r) => {
      const row = r as Record<string, unknown>;
      const cost = row.cost_usd == null ? null : Number(row.cost_usd);
      return {
        id: Number(row.id),
        created_at: String(row.created_at),
        path: String(row.path),
        model: (row.model as string | null) ?? null,
        status: Number(row.status),
        prompt_tokens: row.prompt_tokens == null ? null : Number(row.prompt_tokens),
        completion_tokens: row.completion_tokens == null ? null : Number(row.completion_tokens),
        total_tokens: row.total_tokens == null ? null : Number(row.total_tokens),
        duration_ms: Number(row.duration_ms),
        client_ip: (row.client_ip as string | null) ?? null,
        cost_usd: cost,
        cost_kind: (row.cost_kind as string | null) ?? null,
        // 失败请求不算待定：没产生消耗，显示「—」
        cost_pending: cost == null && !row.settled_at && Number(row.status) < 400,
      } satisfies CallRow;
    }),
    total,
    page: p,
    pages,
    limit: lim,
  };
}
