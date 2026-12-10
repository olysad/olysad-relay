/**
 * 拒付 / 争议的**待办清单**——把已经躺在库里的时限捞出来摆到明面上。
 *
 * ## 这个模块补的是什么缺口
 *
 * 拒付（`chargeback.*`）和争议（`dispute.*`）事件到达时，`waffoCredit.ts` 会把
 * `deadline` / `respondBy` 摘出来写进 `credit_note` 这个**字符串**字段，然后就结束了。
 * 时限确实存下来了，但**没有任何人会看到它**——那是一条只能靠人想起来才去翻的日志。
 *
 * 告警邮件解决了一半：事件到达那一刻发一封信。但它有两个失效场景：
 *
 *   1. 信进了垃圾箱 / Vercel 连不上 SMTP / 邮件通道压根没配；
 *   2. 事情发生在半夜，第二天早上翻邮件根本想不起来看。
 *
 * 待办清单是**不依赖任何外部服务**的那一层兜底：只要打开 `/admin` 就能看到
 * 「还有哪些单快到期了」。它和告警邮件是两条腿，不是二选一。
 *
 * ## 为什么直接从 `raw` 现读，而不是新建一张表
 *
 * 时限信息本来就在事件正文里，`credit_note` 里也有（但那是一句给人看的中文，
 * 解析它等于把展示格式当数据用）。直接读 `raw` 的 jsonb 字段最准确，
 * 也不需要多一张要同步的表。
 *
 * ## 状态怎么判
 *
 * 只关心**还要人处理**的：
 *   - `chargeback.filed` / `chargeback.updated`：拒付，带 `deadline`；
 *   - `dispute.*`：微信投诉，带 `respondBy`。
 *   `refund.*` 不进来（退款是预期行为，没有要人按时响应的时限）。
 *
 * **已处理的怎么排除**：目前没有「已申诉」这个状态（处置侧还没做），所以清单
 * 按**时限是否还未来**来判——过期的仍然列出来（逾期判输更要让人看见），
 * 只是排序靠后、标成「已逾期」。
 */

import { adminClient } from "./supabase";

/** 一条待办 */
export interface PaybackTask {
  /** 事件行 id，前端拿它做 key */
  id: number;
  eventType: string;
  eventId: string;
  /** 归户键（本地单号） */
  orderNo: string | null;
  /** 金额（人民币）；事件里没有就是 null */
  amountCny: number | null;
  /** 环境：test / prod。**prod 才是真钱** */
  mode: string | null;
  /** 拒付的响应截止时间（ISO）；争议事件没有这个字段 */
  deadline: string | null;
  /** 争议的监管响应截止时间（ISO）；拒付事件没有这个字段 */
  respondBy: string | null;
  /** 取两者里更早的那个，用来排序；都没有就是 null */
  dueAt: string | null;
  /** 距离 dueAt 还有多少小时（负数 = 已逾期）；null = 事件里没有时限 */
  hoursLeft: number | null;
  /** 事件到达时间 */
  receivedAt: string;
}

/** 清单里最多列多少条：待办本来就是低频，几十条足够，多到几百说明有别的毛病 */
const MAX_TASKS = 100;

/** 从 jsonb 的 raw 里取一个嵌套字符串 */
function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** 从 jsonb 的 raw 里取一个数字（可能是字符串形态） */
function num(v: unknown): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? Number(v) : Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * 从一条事件的 `raw` 里抽出待办信息。**纯函数**，单测直接对着它断言。
 *
 * 返回 `null` = 这条事件不需要进待办（不是拒付 / 争议，或者没有时限信息）。
 */
export function extractTask(row: {
  id: number;
  event_type: string;
  event_id: string;
  mode: string | null;
  received_at: string;
  raw: unknown;
  now?: number;
}): PaybackTask | null {
  const type = row.event_type;
  const isChargeback = type.startsWith("chargeback.");
  const isDispute = type.startsWith("dispute.");
  if (!isChargeback && !isDispute) return null;

  const raw = (row.raw ?? {}) as { data?: Record<string, unknown> };
  const d = raw.data ?? {};
  const cb = d.chargeback as Record<string, unknown> | undefined;
  const dp = d.dispute as Record<string, unknown> | undefined;

  /*
   * 两个时限**都取**，不按事件类型二选一。
   *
   * 一开始是按类型取（chargeback 只读 deadline、dispute 只读 respondBy），
   * 单测立刻抓出问题：`chargeback.updated` 事件可能同时带着 dispute 段
   * （拒付演进成争议是真实路径），按类型取会把更早的那个时限漏掉——
   * 而漏掉的恰恰可能是更紧急的那个。
   *
   * 取错的风险很低（多读一个字段），漏读的风险很高（错过时限就判输）。
   */
  const deadline = str(cb?.deadline);
  const respondBy = str(dp?.respondBy);

  /*
   * 两个时限都没有时**仍然收进清单**：事件本身是真的，只是我们读不到时限——
   * 那更需要人去看，而不是因为「没有 deadline 字段」就当没这回事。
   * 但排序时它排在后面（dueAt 为 null → 视为最不紧急）。
   */
  const candidates = [deadline, respondBy].filter((s): s is string => s != null);
  const dueAt = candidates.length
    ? candidates.sort((a, b) => new Date(a).getTime() - new Date(b).getTime())[0]
    : null;

  // 归户键：拒付事件通常带 orderMerchantExternalId
  const attribution = typeof d.orderMerchantExternalId === "string" ? d.orderMerchantExternalId : null;
  const orderNo = str(attribution);

  // 金额：拒付用 chargedAmount；争议可能在 dispute.amount
  const amountCny = num(d.chargedAmount) ?? num(dp?.amount) ?? null;

  // hoursLeft 由调用方传 now（纯函数不读时钟，才好测）
  const now = row.now ?? Date.now();
  const hoursLeft = dueAt ? (new Date(dueAt).getTime() - now) / 3_600_000 : null;

  return {
    id: row.id,
    eventType: type,
    eventId: row.event_id,
    orderNo,
    amountCny,
    mode: row.mode,
    deadline,
    respondBy,
    dueAt,
    hoursLeft,
    receivedAt: row.received_at,
  };
}

/**
 * 排序：**越紧急越靠前**。
 *
 * 规则：
 *   1. 有时限的排在没时限的前面（没时限不是不紧急，只是我们不知道该多急）；
 *   2. 有时限的按剩余小时升序 —— 已逾期的（负数）自然排最前；
 *   3. 都没有时限时，按事件到达时间倒序（新的在前）。
 *
 * 用 UTC 时间戳比较而不是字符串比较：ISO 字符串带不同时区偏移时字面量顺序不等于时间顺序。
 */
export function sortTasks(tasks: PaybackTask[]): PaybackTask[] {
  return [...tasks].sort((a, b) => {
    if (a.dueAt && b.dueAt) {
      return new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime();
    }
    if (a.dueAt) return -1;
    if (b.dueAt) return 1;
    return new Date(b.receivedAt).getTime() - new Date(a.receivedAt).getTime();
  });
}

/**
 * 读全部待办。读库失败**抛异常**（由路由翻译成 500，前端显示错误）。
 *
 * 只取拒付 / 争议事件，按 received_at 倒序取最近 MAX_TASKS 条，
 * 再在内存里排序——排序规则有业务含义（没时限的怎么排），放纯函数里更好测。
 */
export async function listPaybackTasks(now = Date.now()): Promise<PaybackTask[]> {
  const { data, error } = await adminClient()
    .from("relay_pay_webhook_events")
    .select("id,event_type,event_id,mode,received_at,raw")
    .or("event_type.like.chargeback.%,event_type.like.dispute.%")
    .order("received_at", { ascending: false })
    .limit(MAX_TASKS);

  if (error) throw new Error(`读取拒付 / 争议事件失败：${error.message}`);

  const tasks: PaybackTask[] = [];
  for (const row of (data ?? []) as {
    id: number;
    event_type: string;
    event_id: string;
    mode: string | null;
    received_at: string;
    raw: unknown;
  }[]) {
    const t = extractTask({ ...row, now });
    if (t) tasks.push(t);
  }
  return sortTasks(tasks);
}
