import { adminClient } from "./supabase";
import { statsEnabled } from "./config";
import { getKeyById } from "./keys";

/**
 * 控制台只统计对话请求。
 * 像 /v1/models 这种辅助请求也会落库，但它们没有 model、没有 usage，
 * 混进来会在「按模型」里多出一根「未知」柱子，所以从页面数据里排掉。
 * 数据库里的原始记录保留，只是不往控制台送。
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
  /** 这次调用用的密钥；没带密钥（旧全局令牌时代）就是 null */
  key_id?: number | null;
  /** 这次调用属于哪个账号：限额按它求和，删密钥不影响。null = 老记录 / 全局令牌 */
  user_id?: number | null;
  /**
   * 没有 usage 时的临时估算金额（美元），只用于限额，不算正式金额。
   * 结算出真实 cost_usd 后要清空，见 meter.ts。
   */
  estimated_usd?: number | null;
  /**
   * 上游 4xx/5xx 的响应正文快照（已截断到 2048 字节），**只有错误调用才有**。
   *
   * 2026-12-05 新增（migrations/20261216）。存在的唯一理由：让「下一次再出 400
   * 到底为什么」查得动——上一轮就是因为没存正文，一个错误结论被写进了 5 份文档。
   *
   * ⚠️ **只给管理员排查用**：不得进任何响应体、不得展示给普通用户、
   * 导出前必须先过 `maskSecretsInErrorBody()`（见 upstreamError.ts）。
   * 截断与脱敏都在 `src/lib/upstreamError.ts`，调用点不要自己写一份。
   */
  error_body?: string | null;
}

/**
 * 用量查询的可见范围。
 *
 * 所有用量接口都必须经过 buildScope：普通用户只能看自己的密钥产生的调用，
 * 管理员看全部。范围判断只写这一处——以前每处各写一遍 uid 过滤，
 * 漏一处就是别人的用量被看见。
 */
export interface Scope {
  role: "admin" | "user";
  userId: number;
  /** 只看这把密钥；null = 范围内全部 */
  keyId: number | null;
  /**
   * 只看「网页版」（没带密钥的调用，`key_id is null`）。与 keyId 互斥。
   *
   * 为什么要有这一维（2026-12-05 修的真实漏洞）：网页版记录 key_id 恒为 null，
   * 用户选了某把密钥后按 `key_id = N` 筛，网页版用量一条都不显示，
   * 而用户以为看到的就是全部。现在多给一个「网页版」选项，翻译成 `is null`。
   * **不能**用假 key_id（0 / -1）表达它：那会把筛选语义搞脏，还可能撞上真 key。
   */
  source?: "web" | null;
}

export type ScopeResult = { ok: true; scope: Scope } | { ok: false; status: 400 | 404 };

/**
 * 把「登录用户 + 可选的 ?key_id= / ?source=web」翻译成查询范围。
 *   - key_id 与 source=web 同时出现 → 400（互斥：一把具体的 key 不可能是「网页版」）
 *   - key_id 不是自己的 → 404（不告诉对方「存在但不是你的」）
 *   - key_id 不合法 → 调用方已经用 parseKeyId 挡掉，这里兜底 400
 */
export async function buildScope(
  user: { id: number; role: "admin" | "user" },
  keyId: number | null,
  source: string | null = null,
): Promise<ScopeResult> {
  if (source != null && source !== "web") return { ok: false, status: 400 };
  if (keyId != null && source === "web") return { ok: false, status: 400 };
  if (source === "web") {
    return { ok: true, scope: { role: user.role, userId: user.id, keyId: null, source: "web" } };
  }
  if (keyId == null) return { ok: true, scope: { role: user.role, userId: user.id, keyId: null } };
  if (!Number.isInteger(keyId) || keyId <= 0) return { ok: false, status: 400 };
  const key = await getKeyById(keyId);
  if (!key) return { ok: false, status: 404 };
  if (user.role !== "admin" && key.user_id !== user.id) return { ok: false, status: 404 };
  return { ok: true, scope: { role: user.role, userId: user.id, keyId } };
}

/**
 * 用量查询的可见范围（**由 `scopeFilterIds` 翻译出来的筛选条件**）。
 *
 * 为什么不再是「密钥 id 数组」：2026-12-04 修的一个漏洞——
 * 普通用户以前按「他现存的所有密钥 id」筛，而 `relay_usage.key_id` 是
 * `on delete set null`。用户删掉一把用过的 key，那批记录 `key_id` 变 null，
 * **从此在控制台和记录页里消失**；额度照常累计、照常 402，但用户核对不了账。
 *
 * 现在普通用户按 `relay_usage.user_id` 筛（那一列每笔调用都写，删 key 不影响）。
 * 几种形态，语义各不相同，别混：
 *   - `"all"`：不加条件（管理员）
 *   - `{ column: "key_id", value }`：只看这一把密钥（带 ?key_id= 时）
 *   - `{ column: "key_id", value: null }`：只看网页版（带 ?source=web 时，翻成 `is null`）
 *     + `andUser`：再 AND 一个 `user_id = andUser`（普通用户才有，见 scopeFilterIds）
 *   - `{ column: "user_id", value }`：只看这个账号（普通用户的默认范围）
 *   - `number[]`：**旧形态**，仅保留给还没迁移的调用方；空数组 = 恒假
 */
export type UsageScopeFilter =
  | "all"
  | number[]
  | {
      /** 主筛选列 */
      column: "key_id" | "user_id";
      value: number | null;
      /**
       * 额外叠加的 AND 条件。目前只有「普通用户 + source=web」用到：
       * 只按 `key_id is null` 筛会把**别人的**老记录（全局令牌时代，key_id 与
       * user_id 双 null 的那批）也带出来，属于越权。见 scopeFilterIds。
       */
      andUser?: number | null;
    };

/**
 * 把范围翻译成查询条件。
 *
 * **普通用户按 `user_id` 筛，不按密钥 id 筛**（2026-12-04 修）。
 * 以前返回 `keyIdsOfUser(userId)`——「他名下现存的密钥」，
 * 删掉的 key 不在这个列表里，那批记录就永久看不到了。
 * `user_id` 是每笔调用当场写下的一列，跟密钥还在不在无关，
 * 语义上也正好对得上「这是他花的钱」。
 *
 * 顺带消掉一个旧行为：以前「一把密钥都没有 → 空数组 → 一条都看不到」，
 * 现在不看密钥表，新账号 / 删光密钥的账号照样能看自己的记录。
 *
 * 注意：`user_id` 为 null 的老记录（全局令牌时代）普通用户**仍然看不到**——
 * 那些记录确实分不清是谁的，只有管理员「全部」能看到。
 */
export async function scopeFilterIds(scope: Scope): Promise<UsageScopeFilter> {
  // 网页版优先判断：它和 keyId 互斥，buildScope 已经拦住并存的情况。
  // 语义：`key_id is null` 的那批调用。
  //
  // **普通用户必须再 AND 一个 user_id**（2026-12-05 修，线上实测得到的教训）：
  // 线上 `relay_usage` 里 `key_id is null` 的行有 76 条，其中 64 条是
  // 全局令牌时代的老记录（`key_id` 和 `user_id` 都是 null）。只按 `key_id is null`
  // 筛，普通用户会看到这 64 条**不属于他的**记录——这是新引入的越权。
  //
  // 为什么不能干脆改成按 user_id 筛：那样「网页版」就等于「全部」（该账号所有记录
  // 都有 user_id），筛选器形同虚设。所以是「主条件 is null + AND user_id」的复合。
  // 管理员不加 andUser：他本来就该看全部，包括那些分不清是谁的老记录。
  if (scope.source === "web") {
    return scope.role === "admin"
      ? { column: "key_id", value: null }
      : { column: "key_id", value: null, andUser: scope.userId };
  }
  if (scope.keyId != null) return { column: "key_id", value: scope.keyId };
  if (scope.role === "admin") return "all";
  return { column: "user_id", value: scope.userId };
}

/**
 * 把范围套到查询上。
 *
 * 老记录没有 key_id（全局令牌时代的调用）。管理员看「全部」时要算进去；
 * 普通用户按 user_id 筛，自然只命中自己的（那些老记录 user_id 也是 null）。
 * 按某把具体密钥筛选时，自然只剩 key_id 匹配的。
 *
 * 用最小结构描述查询构造器：只要它提供 eq / in / lt / is 并且原样返回自己就够了，
 * 这样 Supabase 的完整链式类型能一路带到调用点（.order / .range / .limit 都还在）。
 *
 * **链式调用不可变的前提**：Supabase 的这些构造器每次都返回自身（同一个 PostgrestFilterBuilder），
 * 所以 `return q.is(...)` 之后再没有机会补第二个条件——叠加条件必须**按顺序都挂上**
 * 再返回。这也是下面写成 q1 → q2 → q3 逐步赋值的原因（每条都基于上一条的返回值）。
 */
export function applyUsageScope<
  Q extends {
    eq(column: never, value: never): Q;
    in(column: "key_id", values: number[]): Q;
    lt(column: "id", value: number): Q;
    is(column: never, value: null): Q;
  },
>(q: Q, ids: UsageScopeFilter): Q {
  if (ids === "all") return q;
  // 旧形态：密钥 id 数组。一把都没有时用恒假条件（id < 0）让查询返回空，
  // 而不是不加条件就放行——否则普通用户会看到全站记录。
  if (Array.isArray(ids)) {
    if (!ids.length) return q.lt("id", 0);
    return q.in("key_id", ids);
  }

  let out = q;
  if (ids.value == null) {
    // value = null → 网页版记录。PostgREST 里「等于 null」必须写成 `is null`，
    // 写成 `eq("key_id", null)` 生成的是 `key_id=eq.null`，一条都匹配不上（静默空结果）。
    out = (out as unknown as { is(column: "key_id" | "user_id", value: null): Q }).is(ids.column, null);
  } else {
    // eq 的形参是 never，这里一次具体化交给 Supabase 的链式类型。
    out = (out as unknown as { eq(column: "key_id" | "user_id", value: number): Q }).eq(ids.column, ids.value);
  }

  // 复合条件：再 AND 一个 user_id（目前只有「普通用户 + 网页版」会用到）。
  // 必须在上面的主条件**之后**挂到同一个构造器上——两个条件是链式 AND 关系，
  // 少挂任何一个都会变成越权（只 user_id = 网页版筛选失效；
  // 只 key_id is null = 看到别人的老记录）。
  if (ids.andUser != null) {
    out = (out as unknown as { eq(column: "user_id", value: number): Q }).eq("user_id", ids.andUser);
  }
  return out;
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
 * 转发路由用的唯一入口：记一条调用，然后（如果这次调用可能有金额）异步结算金额。
 *
 * 路由只调这一个函数，不直接碰 meter.ts。三层各管各的：
 *   - recordUsage：写库，失败只丢统计
 *   - settleUsageCost：结算金额，内部 try/catch，失败只丢金额
 * 转发的正确性不依赖其中任何一个。
 */
export async function trackCall(row: UsageRow): Promise<void> {
  const id = await recordUsage(row);
  if (id == null) return;
  // 触发面（2026-12-04 复核后放宽）：**不按路径筛**。只要这次调用可能有金额来源
  // （状态成功 + 有 token 或有估算）就触发一次结算，让「匹配不上单价」的记录
  // 当场拿到金额。以前只对 /v1/chat/completions 触发，/v1/messages、/v1/responses
  // 这些有 token 的非 chat 调用只能等管理员刷新——与「不用干等刷新」的设计不符。
  // /v1/models 这类辅助请求既没 token 也没估算，仍然不进金额结算（记录照写）。
  if (row.status >= 400) return;
  const hasToken = row.prompt_tokens != null || row.completion_tokens != null;
  if (!hasToken && row.estimated_usd == null) return;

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
   *  控制台上的「花费（估算）」卡片就是用这个值，跟着 1/7/30 天周期走，
   *  口径和同一排的调用次数、tokens 完全一致。 */
  total_cost_usd: number;
  /** 周期内还没结清（金额待定）的调用数 */
  cost_pending: number;
  by_model: { model: string; calls: number; total_tokens: number }[];
  by_day: { day: string; calls: number; total_tokens: number }[];
  /** 控制台首屏只给最近几条，全量明细走 loadCallsPage 的分页接口 */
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
    /** 这次调用用的密钥；null = 没带密钥（网页版） */
    key_id: number | null;
    /** 密钥展示前缀（sk-oly-xxxx）。**为空不等于网页版**，两种空要分开看：
     *  密钥被删了也查不到前缀。记录页的注释里也有同一说法。 */
    key_prefix: string | null;
  }[];
}

/** 控制台「最近调用」显示多少条。再多就进记录页翻页看 */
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

/** 空结果：用户一把密钥都没有 / 筛选范围为空时用，避免为了一个空结果再查库 */
function emptyStats(days: number): StatsSummary {
  return {
    total_calls: 0,
    total_prompt_tokens: 0,
    total_completion_tokens: 0,
    avg_duration_ms: 0,
    error_calls: 0,
    total_cost_usd: 0,
    cost_pending: 0,
    by_model: [],
    by_day: recentDays(days).map((day) => ({ day, calls: 0, total_tokens: 0 })),
    recent: [],
  };
}

/**
 * 统计窗口里的一行调用记录（聚合只需要这几个字段）。
 * 明写成结构而不是 `Record<string, unknown>`：select 字符串太长，Supabase 推不出准确类型，
 * 不收窄的话下面每个字段都变成 unknown，还得满屏 as。
 * Supabase 推出来的可能是非 null 的 string，所以这边一律写成宽类型再统一 Number()/?? 收窄。
 */
interface StatsRow {
  created_at: string | null;
  path: string | null;
  model: string | null;
  status: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  duration_ms: number | null;
  client_ip: string | null;
  cost_usd: number | string | null;
  cost_kind: string | null;
  settled_at: string | null;
  /** 这次调用用的密钥；null = 网页版。统计聚合本身不按密钥拆，
   *  但控制台的「最近调用」要显示是哪把密钥调的，所以必须带上。 */
  key_id: number | null;
}

/**
 * 统计要拉的行数上限（防御用）。
 * 翻页到底本来不设限，但一个 90 天窗口里
 * 真有百万级调用时，一次统计请求扫全表会把 Supabase 拖垮，也会把这个函数
 * 的耗时顶到超时。到了上限记一行日志（**不静默**给个错数）。
 */
const STATS_HARD_CAP = 200_000;
/** 翻页步长。刻意用 1000：正好等于 Supabase 默认 max-rows，不浪费请求也不会被截断 */
const STATS_PAGE_SIZE = 1000;

/**
 * 拉窗口内的调用明细，**翻页到底**。
 *
 * 为什么不能再写 `.limit(5000)`（2026-12-05 修，审查 A1）：
 * Supabase/PostgREST 的 `max-rows` 默认 1000，`.limit(5000)` 只让服务端「最多给 5000」，
 * 实际仍被 max-rows 砍到 1000 行，**超出部分静默丢弃**——调用次数 / token / 金额全部偏小，
 * 而且一点报错都没有。网页版上线后单个账号 7 天超过 1000 次并不难，这个坑会变成日常。
 *
 * 写法照 `quota.ts:sumCostPages`（那边是拿钱做判断，早就翻页了），要点有两条：
 *   1. 结束条件用「这一页是空」而不是「这页不满 PAGE_SIZE」——不依赖 max-rows 的具体值，
 *      max-rows 哪天调小也不会在第一页就误判「读完了」；
 *   2. 前进量按**实际拿到的行数**走，不能写死 `from += PAGE_SIZE`，否则 max-rows 比
 *      PAGE_SIZE 小时会直接跳过中间一段。
 * 排序固定成 `created_at desc, id desc`（id 兜底保证同秒记录有稳定顺序），翻页不重不漏。
 */
async function fetchStatsRows(ids: UsageScopeFilter, since: string): Promise<StatsRow[]> {
  const out: StatsRow[] = [];
  let from = 0;
  while (from < STATS_HARD_CAP) {
    const q = adminClient()
      .from("relay_usage")
      .select("created_at,path,model,status,prompt_tokens,completion_tokens,total_tokens,duration_ms,client_ip,cost_usd,cost_kind,settled_at,key_id")
      .eq("path", CHAT_PATH)
      .gte("created_at", since);
    // range 是闭区间 [from, to]，所以减 1
    const { data, error } = await applyUsageScope(q, ids)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(from, from + STATS_PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    // select 里带了 key_id，但 StatsRow 不需要它（统计不按密钥拆），
    // 多的字段对结构化类型无害，这里直接当 StatsRow 用。
    const rows = (data ?? []) as unknown as StatsRow[];
    out.push(...rows);
    if (rows.length === 0) return out;
    from += rows.length;
  }
  console.error(`[usage] 统计窗口内记录超过 ${STATS_HARD_CAP} 行，统计数字可能偏小`);
  return out;
}

export async function loadStats(scope: Scope, limitDays = 7): Promise<StatsSummary> {
  const days = Math.min(Math.max(Math.round(limitDays) || 7, 1), 90);
  const ids = await scopeFilterIds(scope);

  // 多拉一天，避免时区偏移把窗口边缘的记录漏掉
  const since = new Date(Date.now() - (days + 1) * 86400_000).toISOString();
  const rows = await fetchStatsRows(ids, since);

  /*
   * 「最近调用」要显示是哪把密钥调的，这里把 key_id 翻成前缀。
   *
   * **只查首屏要显示的那几条**（`RECENT_LIMIT`），不查整个窗口——
   * 统计可能扫几万行，为了 10 行显示去翻几万个 key_id 是浪费。
   * 和记录页 `loadCallsPage` 的做法一致：那边也是拿当前页的 key_id 批量查一次。
   *
   * 这段以前**漏了**：`fetchStatsRows` 的 select 里明明带了 `key_id`，
   * 但 recent 映射没把它取出来，前端拿到 `key_prefix: undefined`，
   * 就一律渲染成「网页版」。症状是「控制台全是网页版，记录页却正常」。
   */
  const recentRows = rows.slice(0, RECENT_LIMIT);
  const prefixes = await keyPrefixes(recentRows.map((r) => r.key_id));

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
    recent: recentRows.map((r) => ({
      // 这几列在 DB 里都是 not null；类型写宽是为了 select 字符串推不出准确类型，
      // 这里统一兜一下，语义不变（以前是 as 过去的，等于信了 Supabase 的类型）。
      created_at: r.created_at ?? "",
      path: r.path ?? "",
      client_ip: r.client_ip,
      model: r.model,
      status: r.status ?? 200,
      total_tokens: r.total_tokens,
      duration_ms: r.duration_ms ?? 0,
      cost_usd: r.cost_usd == null ? null : Number(r.cost_usd),
      cost_kind: r.cost_kind ?? null,
      // 「待定」只用于成功但金额还没结清的调用（上游计费延迟）。
      // 失败请求（>= 400）不产生消耗，直接按无金额处理，不显示待定。
      cost_pending: r.cost_usd == null && !r.settled_at && (r.status ?? 200) < 400,
      key_id: r.key_id == null ? null : Number(r.key_id),
      // 查不到（密钥已删）就是 null，前端照样显示「网页版」——
      // 和记录页同一取舍：那 30 行里也分不清「没带密钥」和「密钥没了」。
      key_prefix: prefixes.get(Number(r.key_id)) ?? null,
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
  /** 金额还在等上游计费（控制台显示「待定」） */
  cost_pending: boolean;
  /** 这次调用用的密钥；null = 没带密钥的老记录 */
  key_id: number | null;
  /** 密钥展示前缀（sk-oly-xxxx），便于记录页直接看出是哪把 */
  key_prefix: string | null;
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
  scope: Scope;
  page?: number;
  limit?: number;
  path?: CallPathFilter;
  status?: CallStatusFilter;
}

const CALL_COLUMNS =
  "id,created_at,path,model,status,prompt_tokens,completion_tokens,total_tokens,duration_ms,client_ip,cost_usd,cost_kind,settled_at,key_id";

/**
 * 记录页：按时间倒序一页一页取调用明细，只返回当前页。
 * 控制台和记录页看的东西不一样——控制台只算对话请求，这里默认所有路径都列，
 * 想只看对话 / 只看失败的再筛。
 * 页码越界时自动落到最后一页，前端不用自己纠偏。
 */
export async function loadCallsPage(opts: CallsQuery): Promise<CallsPage> {
  const lim = Math.min(Math.max(Math.round(Number(opts.limit)) || CALLS_PAGE_SIZE, 1), 100);
  const pathFilter: CallPathFilter = opts.path ?? "all";
  const statusFilter: CallStatusFilter = opts.status ?? "all";
  let p = Math.max(Math.round(Number(opts.page)) || 1, 1);

  const ids = await scopeFilterIds(opts.scope);

  // 先数总数：Supabase 的 range 越界会直接回 416（range not satisfiable），
  // 所以页码要先按总数夹住，再取那一页。
  const countQ = adminClient()
    .from("relay_usage")
    .select("id", { count: "exact", head: true });
  const { count, error: countError } = await applyUsageScope(countQ, ids);
  if (countError) throw new Error(countError.message);

  const total = count ?? 0;
  const pages = Math.max(Math.ceil(total / lim), 1);
  p = Math.min(p, pages);

  const listQ = adminClient().from("relay_usage").select(CALL_COLUMNS);
  let q = applyUsageScope(listQ, ids);
  if (pathFilter === "chat") q = q.eq("path", CHAT_PATH);
  else if (pathFilter === "aux") q = q.neq("path", CHAT_PATH);
  if (statusFilter === "failed") q = q.gte("status", 400);
  const { data, error } = await q
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .range((p - 1) * lim, p * lim - 1);
  if (error) throw new Error(error.message);

  const rawRows = data ?? [];
  // 密钥前缀一次性查出来：一页最多 100 行，通常只有几把不同的 key
  const prefixes = await keyPrefixes(rawRows.map((r) => r.key_id));

  return {
    rows: rawRows.map((r) => {
      const row = r as unknown as Record<string, unknown>;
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
        key_id: row.key_id == null ? null : Number(row.key_id),
        key_prefix: prefixes.get(Number(row.key_id)) ?? null,
      } satisfies CallRow;
    }),
    total,
    page: p,
    pages,
    limit: lim,
  };
}

/**
 * 一批 key_id → 前缀。查不到（密钥删了）就返回空表，
 * 记录页上显示成「已删除的密钥」，不影响其它列。
 */
async function keyPrefixes(keyIds: (number | null)[]): Promise<Map<number, string>> {
  const ids = [...new Set(keyIds.filter((v): v is number => v != null))];
  if (!ids.length) return new Map();
  const { data, error } = await adminClient().from("relay_keys").select("id,key_prefix").in("id", ids);
  if (error) {
    console.error("[usage] 查密钥前缀失败:", error.message);
    return new Map();
  }
  return new Map((data ?? []).map((r) => [Number(r.id), String(r.key_prefix)]));
}

/* ---------------- 免登录：单把 key 的用量 ---------------- */

/**
 * 按一把密钥看用量（给 /api/balance 用）。
 *
 * 这里**没有用户身份**——调用方只拿着一把 sk-oly-* key，不登录、没有会话。
 * 所以不存在「可见范围」这回事，唯一范围就是**这一把 key 本身**：
 * 查询里硬写 key_id = <这把>，不碰账号级的数据，也不做任何账号归属判断。
 * 这也是为什么它不复用 buildScope：buildScope 是「登录用户能看什么」的概念，
 * 硬套过来会让人误以为这里也有账号级视野。
 *
 * 这个函数**只管用量**，不碰余额。余额是账号级的另一件事，在 balance.ts 里
 * （`/api/balance` 会把两者并起来返回，但两块数据各自独立计算、互不依赖）。
 *
 * 明确不返回的东西：同账号其它 key 的调用明细、充值流水、上游地址、全站账单。
 * 拿着 key 的人只该知道自己这把用了多少、这个账号还剩多少。
 */
export interface KeyUsageDay {
  day: string;
  calls: number;
  total_tokens: number;
}

export interface KeyUsageModel {
  model: string;
  calls: number;
  total_tokens: number;
}

export interface KeyUsage {
  key: { id: number; name: string | null; masked: string };
  days: number;
  total_calls: number;
  total_prompt_tokens: number;
  total_completion_tokens: number;
  total_tokens: number;
  total_cost_usd: number;
  by_day: KeyUsageDay[];
  by_model: KeyUsageModel[];
}

/** 按 key 查用量的窗口允许的天数。太大就得扫太多行，对免登录接口不合适 */
export const KeyUsageDays = [1, 7, 30] as const;

/**
 * 只查这一把 key 的对话用量。
 *
 * 口径跟控制台一致：只统计对话请求（CHAT_PATH），按东八区切天，
 * 所以同一个模型在这里和在控制台上看到的数字是一样的。
 */
export async function loadKeyUsage(
  // 用 ApiKey 的形状：masked 已经算好了，这里不需要（也不该）碰明文尾数
  key: { id: number; name: string | null; masked: string },
  limitDays = 7,
): Promise<KeyUsage> {
  const days = Math.min(Math.max(Math.round(limitDays) || 7, 1), 90);
  // 先填满窗口内每一天（0 次），没有调用的日子也画成空柱
  const byDay = new Map<string, KeyUsageDay>();
  for (const d of recentDays(days)) byDay.set(d, { day: d, calls: 0, total_tokens: 0 });
  const windowDays = new Set(recentDays(days));

  // 多拉一天防时区把窗口边缘漏掉。
  // 注意：这里必须再按 key_id 卡一次——**范围就只有这一把 key**，
  // 不能因为调用方手里有 key 就让它看到同账号其它 key 的调用。
  const since = new Date(Date.now() - (days + 1) * 86400_000).toISOString();
  const { data, error } = await adminClient()
    .from("relay_usage")
    .select("created_at,model,prompt_tokens,completion_tokens,total_tokens,cost_usd,cost_kind,settled_at,status,key_id")
    .eq("path", CHAT_PATH)
    .eq("key_id", key.id)
    .gte("created_at", since)
    .order("created_at", { ascending: true })
    .limit(20_000);
  if (error) throw new Error(error.message);

  const byModel = new Map<string, KeyUsageModel>();
  let calls = 0, prompt = 0, completion = 0, tokens = 0, cost = 0;

  for (const r of data ?? []) {
    const day = dayKey(r.created_at ?? "");
    // 多拉的那一天不属于本窗口，丢弃（跟 total_* 口径保持一致）
    if (!windowDays.has(day)) continue;

    calls++;
    prompt += r.prompt_tokens ?? 0;
    completion += r.completion_tokens ?? 0;
    tokens += r.total_tokens ?? 0;
    // 只累加已结清的金额。余额分摊（delta）那部分是按全站算的，
    // 没法拆到单把 key，所以这里只认「按单价算」和已结清的钱，
    // 宁可少算也不给一把 key 编一个不属于它的数字。
    if (r.cost_usd != null) cost += Number(r.cost_usd);

    const model = r.model ?? "(未知)";
    const m = byModel.get(model) ?? { model, calls: 0, total_tokens: 0 };
    m.calls++;
    m.total_tokens += r.total_tokens ?? 0;
    byModel.set(model, m);

    const d = byDay.get(day);
    if (d) {
      d.calls++;
      d.total_tokens += r.total_tokens ?? 0;
    }
  }

  return {
    key: { id: key.id, name: key.name, masked: key.masked },
    days,
    total_calls: calls,
    total_prompt_tokens: prompt,
    total_completion_tokens: completion,
    total_tokens: tokens,
    // 上游计价精度到 $0.000001，统一 6 位
    total_cost_usd: Math.round(cost * 1_000_000) / 1_000_000,
    by_day: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
    by_model: [...byModel.values()].sort((a, b) => b.calls - a.calls),
  };
}
