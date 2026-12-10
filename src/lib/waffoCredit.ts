/**
 * Waffo Webhook 入账编排（W2）：归户 → 事务 RPC → 事件行记结果 → 异常台账。
 *
 * ## 一句话
 *
 *   Webhook 到（已验签、已落库）→ 按 `orderMerchantExternalId` 找回本地订单行
 *   → 读订单行上的 `usd_amount` 决定额度 → 一个事务里 CAS 订单并加额度
 *   → 把结果写回事件行（`credit_state`）→ 回 2xx 或 503。
 *
 * ## 钱：只信本地快照，回调金额只做对账
 *
 * 入账额度是订单行的 `usd_amount`，**由事务函数自己取**，本文件根本没有「传入额度」
 * 这条路径。Webhook 的 `chargedAmount` 只落到 `paid_amount_cny`，与订单的
 * `amount_cny` 对不上就只在 `credit_note` 里留一句差额说明、打一行日志——
 * 不参与任何计算。理由：一旦拿回调金额反推额度，「用户该得多少」就有了两个来源，
 * 而本地快照是下单时锁死的（`priceSnapshot`），它才是唯一可信的那个。
 *
 * ## `duplicate` 不等于已入账（本文件最重要的一条）
 *
 * 现有路由的顺序是「先落库、再回 2xx」，重试到达时落库返回 `duplicate`
 * （`event_key` 唯一约束命中）。**duplicate 只说明这条事件存过了**，
 * 说明不了钱加上了——首次投递的入账完全可能刚失败并回了 503。
 *
 * 所以本文件**从 duplicate 的结果里推断任何事**：每次到达都走同一套流程，
 * 先读事件行的 `credit_state`：
 *
 *   已经是终态（credited / anomaly / unattributable / recorded_only）→ 幂等返回，不再动钱
 *   其余（null / pending / awaiting_order）→ **重新尝试入账**
 *
 * 真正的幂等由下面两层兜住，与「这是第几次到达」无关：
 *   1. 事务函数的 `status in ('pending','cancelled')` CAS —— 同一笔单只可能被翻一次
 *      （**`cancelled` 在列内是有意的**：取消后补入账是竞态自愈，见 `creditOrderEvent` 里
 *      「状态对不上」那一段的说明；`expired` 已废除并入 `cancelled`）；
 *   2. `credit_pay_order` 的返回值：抢不到就是 `already` / `wrong_status`，不加钱。
 *
 * ## 为什么入账失败要回 503
 *
 * 事件**已经落库**，回 503 让 Waffo 重试不会重复落库（会命中 duplicate），
 * 也不会重复入账（上面的 CAS + 事件行的终态判断）。反过来吞掉异常回 200，
 * 就是「对方认为送达、我方钱没加、下次没人再推」——那笔钱会永远悬着。
 * 重试次数用尽（官方 3 次、约 33 分钟）后的兜底是 `creditPendingOrders()`。
 *
 * ## 环境隔离（test 永远不占真额度）
 *
 * `environment` 取自**验签后的 `body.mode`**（路由已经把「验中的公钥环境」和 `mode`
 * 强绑定过一道），不用 `waffo_environment` 这个配置开关：那个开关管的是出站下单用哪套
 * 凭据，而入站这条事件的真实环境，只有签名和 `mode` 说了算。用配置开关判断的话，
 * 管理员一切 prod，历史上一条迟到的 test 事件就会去动真额度。
 *
 * 事务函数里只有 `p_environment = 'prod'` 才写 `relay_users`，test 单只改订单状态。
 *
 * ## 退款 / 拒付 / 争议：只记录，不动额度（用户 2026-12-10 明确）
 *
 * `refund.*` / `chargeback.*` / `dispute.*` 一律标 `credit_state = 'recorded_only'`，
 * 额度一分不冲减。这不是遗漏，是有意的分期：冲减要处理「可退成负」「清算期里退不了」
 * 「拒付要盯 deadline」「微信投诉有 respondBy 监管时限」，是独立的一块。
 * 未做的部分登记在技术债总账里，别把「暂缓」当成「不做」。
 *
 * ## 依赖方向
 *
 * waffoCredit → waffoTypes（纯类型）/ supabase / 调用方传入的 `getEnv`。
 * **不 import settings**：环境从 body.mode 取，配置开关管不着入账；
 * 单测因此不需要打桩 Secret、不需要读任何凭据。
 */

import { adminClient } from "./supabase";
import { buildChargebackAlert, sendAlert } from "./notify";
import type { WaffoEventEnvelope } from "./waffo";

/* ================================================================== */
/* 一、纯判定（无 IO，单测直接对着它断言）                               */
/* ================================================================== */

/**
 * 事件行的入账状态。`null` = 非入账类事件（`subscription.*`），从来没尝试过入账。
 *
 * 取值域**故意不加库级 check 约束**（迁移里写了理由）：这一列只给自己人看、
 * 不参与 SQL 判断，唯一守着它的是这里的联合类型。
 */
export type CreditState =
  /** 已落库、入账还没开始（首次写入事件行时的默认值） */
  | "pending"
  /** 已入账（含「本来就是我这一条入的」的幂等命中） */
  | "credited"
  /** 事件先到、订单行还没落；回 200，等 `creditPendingOrders()` 补账 */
  | "awaiting_order"
  /** 撞单 / 状态对不上，**需要人工**；回 200（重试也没用）并 `console.error` */
  | "anomaly"
  /** 连归户键都没有；回 200（重试也没用） */
  | "unattributable"
  /** 退款 / 拒付 / 争议：按口径只记录、不动额度 */
  | "recorded_only";

/** 终态：到了这几个值，重复到达就不再碰钱 */
const TERMINAL_STATES: ReadonlySet<CreditState> = new Set<CreditState>([
  "credited",
  "anomaly",
  "unattributable",
  "recorded_only",
]);

/**
 * 这一条事件还需不需要尝试入账。
 *
 * 只认**字符串形式**的终态：库里万一被写进一个不认识的值（手工改过 / 将来加了新状态
 * 而代码没跟上），按「需要尝试」处理——多试一次有事务函数的 CAS 兜着，漏试一次钱就永远不到。
 */
export function needsCreditAttempt(state: string | null | undefined): boolean {
  if (state == null) return true;
  return !TERMINAL_STATES.has(state as CreditState);
}

/**
 * 事件分类。
 *
 *   `order.completed`  → 入账（唯一会动钱的）
 *   `refund.*`         → 只记录
 *   `chargeback.*`     → 只记录
 *   `dispute.*`        → 只记录
 *   其余（含全部 `subscription.*` 与将来的新类型）→ 不处理
 *
 * 用**前缀**判；但 `order.` 这一支只认精确的 `order.completed`，
 * 因为 `order.completed` 之外的订单事件（比如将来加 `order.refunded`）
 * 若被误当入账，就是把一笔不该给的钱发出去。**默认不处理**是这个分类的底线。
 */
export type EventCategory = "credit" | "recorded_only" | "ignore";

export function classifyEvent(eventType: string): EventCategory {
  const t = (eventType ?? "").trim();
  if (t === "order.completed") return "credit";
  if (t.startsWith("refund.") || t.startsWith("chargeback.") || t.startsWith("dispute.")) {
    return "recorded_only";
  }
  return "ignore";
}

/**
 * 归户来源：这一条事件是**用哪个键**找到本地订单的。
 *
 * 实测定型（2026-12-10）：真实付款的 `orderMetadata` 是 `{}`，我们下单时才写
 * `{order_no}`，所以 `payload.orderMerchantExternalId` 才是主力；`metadata.order_no`
 * 是备用（我们自己写进去的那一份，万一哪天平台不回 external id 还在）。
 */
export type AttributionSource = "orderMerchantExternalId" | "orderMetadata.order_no";

export interface Attribution {
  source: AttributionSource;
  value: string;
  /** 主键有值但与备选键**不一致**——先按主键走，差额进异常台账（见 R4-7） */
  conflict: boolean;
}

/**
 * 从事件 `data` 里取归户键：**`orderMerchantExternalId` 优先，`orderMetadata.order_no` 备**。
 *
 * 取不出来返回 `null`（调用方落 `unattributable`）。
 *
 * 两条都空 / 都不是非空字符串时才算「取不出来」：
 * `trim()` 之后是空串的值当不存在——空串拿去查库只会得到「找不到订单」，
 * 而那个结果会被误判成 `awaiting_order`，让一条永远补不上的事件一直挂着。
 *
 * **不校验单号格式**（不拿 `WAFFO_ORDER_NO_RE` 卡）：格式是本地下单侧的事，
 * 入账这一侧只认「库里有没有这一行」。用正则卡反而会让 Waffo 哪天改格式时，
 * 一笔已经付款的单被判成 unattributable 永远不补。
 */
export function extractAttribution(data: Record<string, unknown> | undefined): Attribution | null {
  const d = data ?? {};

  const external = typeof d.orderMerchantExternalId === "string" ? d.orderMerchantExternalId.trim() : "";
  const meta = d.orderMetadata;
  const fromMeta =
    meta && typeof meta === "object" && !Array.isArray(meta)
      ? (meta as Record<string, unknown>).order_no
      : undefined;
  const orderNo = typeof fromMeta === "string" ? fromMeta.trim() : "";

  if (external) {
    return { source: "orderMerchantExternalId", value: external, conflict: Boolean(orderNo) && orderNo !== external };
  }
  if (orderNo) return { source: "orderMetadata.order_no", value: orderNo, conflict: false };
  return null;
}

/**
 * 从事件 `data` 里读实付金额（**只做对账**）。
 *
 * 实测（2026-12-10，真实付款 ¥1 / ¥2 两笔）：`chargedAmount` 是实际扣款、形状是字符串；
 * `amount` 官方已标 Deprecated 且与 `chargedAmount` 并存，**一律不读它**。
 * `currency` 必须显式取到——日志和 note 里只写数字、不写币种，对账时没法判断。
 *
 * 三种返回形状，**没有一种会变成 0**：
 *   - `undefined` —— `chargedAmount` 字段根本不在（这类事件没有可比实付，不该进对账）；
 *   - `null` —— 字段在，但读不出可信数字（空串 / 非数字 / 负数），要人看；
 *   - `{amount, currency}` —— 读到的实付。
 *
 * 读不出来**不影响入账**（额度只来自订单快照），只是对账那一行没有可比的数。
 */
export interface PaidInfo {
  amount: number;
  currency: string | null;
}

export function extractPaid(
  data: Record<string, unknown> | undefined,
): PaidInfo | null | undefined {
  const d = data ?? {};
  const raw = d.chargedAmount;
  // 字段本身就不在 / 是 null：没有可比实付。**不能**落到下面的 Number()，
  // 否则 Number(null) === 0、「字段缺失」会被当成「实付 0」，对账日志里就全是假差额
  if (raw == null) return undefined;
  /*
   * 只认**非空**字符串 / 有限数字。
   *
   * `Number("")` 是 0，所以空串必须**单独**拦掉，不能靠「不是数字就 NaN」——
   * `typeof "" === "string"` 那一支会一路走到 `Number("")` 得到 0，
   * 于是「字段来了但是空的」就被当成「实付 0」，对账日志里全是假差额。
   */
  const amount =
    typeof raw === "string" ? (raw.trim() === "" ? NaN : Number(raw)) : typeof raw === "number" ? raw : NaN;
  if (!Number.isFinite(amount) || amount < 0) return null;
  const currency = typeof d.currency === "string" && d.currency.trim() ? d.currency.trim() : null;
  return { amount, currency };
}

/**
 * 对账比较：实付 vs 本地应付。
 *
 * 返回 `null` = 对得上（或没有可比的数）；否则返回一句 **写进 `credit_note` 的说明**。
 *
 * **这条函数的返回永远不参与入账**：它只决定日志里有没有一句话。
 * 差值用「分」比较（`Math.round(x * 100)`）：浮点 `1.00 !== 1` 这种误报会让
 * 每一笔真实付款都刷一条假告警。
 *
 * 币种不是 CNY 时**不判差额**（只提示币种）：CNY 定价下实测都是 CNY，
 * 但真要出现别的币种，两边数字没有可比性，硬比出的差额只会误导排障。
 */
export function reconcilePaid(
  paid: PaidInfo | null | undefined,
  amountCny: number | null | undefined,
): string | null {
  if (!paid) return null;
  if (paid.currency && paid.currency.toUpperCase() !== "CNY") {
    return `实付币种是 ${paid.currency}，与本地应付（CNY）不同，未做差额判断`;
  }
  if (amountCny == null || !Number.isFinite(Number(amountCny))) return null;
  const local = Math.round(Number(amountCny) * 100);
  const remote = Math.round(paid.amount * 100);
  if (local === remote) return null;
  return `对账不一致：实付 ${paid.amount.toFixed(2)} ≠ 应付 ${Number(amountCny).toFixed(2)}（按本地快照入账，不考虑差额）`;
}

/** 事务函数的返回值，照着迁移里的 `returns text` 抄，一个都不能多、不能少 */
export type CreditRpcResult = "credited" | "already" | "missing" | "env_mismatch" | "wrong_status";

/**
 * 事务函数返回值 → 事件行的 `credit_state`。
 *
 * | RPC 返回 | credit_state | 回 2xx？ | 为什么 |
 * | --- | --- | --- | --- |
 * | `credited` | `credited` | 是 | 这次真的入账了 |
 * | `already` | `credited` | 是 | 就是这一条事件之前入的（external_id 相同），幂等命中 |
 * | `wrong_status` | `anomaly` | 是 | 订单是 `unexpected`、或已 credited 但 external_id 是**另一笔**（撞单），重试也改变不了，要人看 |
 * | `env_mismatch` | `anomaly` | 是 | 订单的环境和事件的不一致（例如 test 单收到了 prod 事件），重试无用 |
 * | `missing` | `awaiting_order` | 是 | 订单行还没落（下单先落库再建会话，理论上不该发生），等补账 |
 *
 * ⚠️ 这里的 `anomaly` 是**事件行的**入账状态（`credit_state`），不是订单状态
 * （订单那边叫 `unexpected`）。两者不许混用：订单状态由事务函数写，本文件只写事件行。
 *
 * 没列出来的值（将来 RPC 多返回一个词）→ `anomaly`：宁可疑心要人看，也不要静默当成已入账。
 */
export function rpcResultToState(result: string): CreditState {
  switch (result) {
    case "credited":
    case "already":
      return "credited";
    case "missing":
      return "awaiting_order";
    case "wrong_status":
    case "env_mismatch":
      return "anomaly";
    default:
      return "anomaly";
  }
}

/**
 * 回给 Waffo 的动作。
 *
 *   `ok`      → 200，对方停止重试（事件已经处理到底，或者重试也没用）
 *   `retry`   → 503，让对方重试（入账还没成功，且值得再来一次）
 */
export type CreditAction = "ok" | "retry";

/** 入账编排的结果：给路由决定状态码，也给测试 / 补账入口断言 */
export interface CreditOutcome {
  state: CreditState | null;
  /** 非 2xx 时给外部的短错误串（**不带 detail**，细节只进日志，和路由现有话术一致） */
  action: CreditAction;
  /** 同一次调用里的幂等命中：事件行已经是终态，什么都没做 */
  idempotent: boolean;
  /** 人看的一句话，写进事件行的 `credit_note` */
  note: string | null;
}

/* ================================================================== */
/* 二、落库（事件行 + RPC）——全部需要 IO                              */
/* ================================================================== */

/** 事件行里入账需要的几列 */
interface EventRow {
  id: number;
  event_type: string;
  credit_state: string | null;
}

/** 订单行里入账需要的几列（**够用就好**：额度只取 usd_amount，对账只比 amount_cny） */
interface PayOrderRow {
  id: number;
  user_id: number | string;
  order_no: string;
  usd_amount: number | string | null;
  amount_cny: number | string | null;
  environment: string;
  status: string;
  external_id: string | null;
}

/** 读事件行。事件刚由 `saveEvent` 写入，理论上一定在；查不到返回 null */
async function loadEventRow(event: WaffoEventEnvelope): Promise<EventRow | null> {
  const { data, error } = await adminClient()
    .from("relay_pay_webhook_events")
    .select("id, event_type, credit_state")
    .eq("event_key", eventKeyOf(event))
    .maybeSingle();
  if (error) throw new Error(`读取 Webhook 事件行失败：${error.message}`);
  return (data as EventRow | null) ?? null;
}

/** 按订单号查订单行。**不带 status / environment 条件**：判断留给调用方，好区分原因 */
async function findOrderByNo(orderNo: string): Promise<PayOrderRow | null> {
  const { data, error } = await adminClient()
    .from("relay_pay_orders")
    .select("id, user_id, order_no, usd_amount, amount_cny, environment, status, external_id")
    .eq("order_no", orderNo)
    .maybeSingle();
  if (error) throw new Error(`按单号 ${orderNo} 查订单失败：${error.message}`);
  return (data as PayOrderRow | null) ?? null;
}

/**
 * 写事件行的入账状态。
 *
 * **带 `event_id` 条件**（不是只按 event_key 查一次再 update 无条件的行）：
 * 补账入口可能和 Webhook 重试同时在跑，两处都在写同一行；
 * 条件写在这儿，后到的那个写的就是同一个值（终态之间不会互相覆盖成更坏的值，
 * 因为调用方只写自己算出来的那个结果）。
 */
async function saveEventState(eventRowId: number, patch: {
  credit_state: CreditState;
  credit_note: string | null;
  credited_at?: string | null;
}): Promise<void> {
  const { error } = await adminClient()
    .from("relay_pay_webhook_events")
    .update({
      credit_state: patch.credit_state,
      credit_note: patch.credit_note,
      // 只有真入账才盖时间戳；异常 / 待补账不盖，免得看起来像入过账
      ...(patch.credited_at !== undefined ? { credited_at: patch.credited_at } : {}),
    })
    .eq("id", eventRowId);
  if (error) throw new Error(`写入事件入账状态失败：${error.message}`);
}

/** 调事务函数。**返回原文**，不懂的值交给 `rpcResultToState` 归成 anomaly */
async function callCreditRpc(input: {
  orderId: number;
  environment: string;
  externalId: string;
  paidAmount: number | null;
  paidAt: string | null;
  raw: unknown;
}): Promise<string> {
  const { data, error } = await adminClient().rpc("credit_pay_order", {
    p_order_id: input.orderId,
    p_environment: input.environment,
    // external_id 是去重最后一道闸：真缺了就用订单号兜底（订单号本地唯一），
    // 绝不能让这一列留空——空着的 credited 单没有去重依据，撞单时认不出来
    p_external_id: input.externalId,
    // 实付只做对账：读不出来就落 null，不影响额度
    p_paid_amount: input.paidAmount,
    p_paid_at: input.paidAt,
    p_raw: input.raw as Record<string, unknown>,
  });
  if (error) throw error;
  return String(data ?? "");
}

/** 事件去重键。这里现算是为了不 import waffo.ts 的运行时（它只用到一个字符串拼接） */
function eventKeyOf(event: WaffoEventEnvelope): string {
  return `${event.eventType}|${event.eventId}`;
}

/* ================================================================== */
/* 三、编排主入口                                                     */
/* ================================================================== */

/** 一次入账编排需要的全部上下文（由路由算好传进来） */
export interface CreditContext {
  /** 已验签的事件信封（`mode` 已和验中的公钥强绑定过，可信） */
  event: WaffoEventEnvelope;
  /**
   * 事件所属环境。
   *
   * **默认取 `event.mode`**；参数只是给补账入口用的覆盖口（补账时事件行的 `mode`
   * 才是真相，但调用方已经按它拼好了）。这里不需要 async：环境只来自签名覆盖的 body。
   */
  environment: "test" | "prod";
}

/**
 * 入账编排：一次 Webhook 到达就走一遍。
 *
 * 返回 `CreditOutcome`，**不抛异常**：所有内部异常都翻译成 `action: "retry"`（回 503），
 * 因为这条链路上「不知道成没成」的唯一安全动作就是让对方重试——事件已落库，
 * 重试不会重复落库，真正的幂等在事务函数里。
 */
export async function processEventCredit(input: CreditContext): Promise<CreditOutcome> {
  const { event, environment } = input;
  const category = classifyEvent(event.eventType);

  // 订阅一类的通知：不入账、不写状态。它们的 data 形状和订单不同，硬套入账只会制造噪声
  if (category === "ignore") {
    return { state: null, action: "ok", idempotent: true, note: null };
  }

  let row: EventRow | null;
  try {
    row = await loadEventRow(event);
  } catch (e) {
    console.error(`[waffo] 入账读事件行失败，等对方重试：${(e as Error).message}`);
    return { state: null, action: "retry", idempotent: false, note: null };
  }

  if (!row) {
    /*
     * 刚 saveEvent 过却查不到：可能是读从库的延迟，也可能是事件行被并发删了。
     * 回 503 让重试一次成本极低（对方会重投，落库命中 duplicate 后继续走这条路径），
     * 直接回 200 就等于放弃这条事件。
     */
    console.error(`[waffo] 事件行查不到（${eventKeyOf(event)}），等对方重试`);
    return { state: null, action: "retry", idempotent: false, note: null };
  }

  /*
   * **本任务最关键的一段**：事件行已经是终态就直接幂等返回。
   *
   * 这里不能看「这是第几次到达」（路由给的 saved / duplicate）：duplicate 只说明事件存过了。
   * 真正的判据是事件行自己的 credit_state——它记录了入账到底成没成。
   */
  if (!needsCreditAttempt(row.credit_state)) {
    return {
      state: (row.credit_state as CreditState) ?? null,
      action: "ok",
      idempotent: true,
      note: null,
    };
  }

  // 退款 / 拒付 / 争议：只记录。这一支**绝不碰订单、也不碰额度**
  if (category === "recorded_only") {
    const note = recordedOnlyNote(event);
    try {
      await saveEventState(row.id, { credit_state: "recorded_only", credit_note: note });
    } catch (e) {
      // 记录都写不进去时才让对方重试；事件本身已经落库，重试是安全的
      console.error(`[waffo] 写入 recorded_only 失败：${(e as Error).message}`);
      return { state: "recorded_only", action: "retry", idempotent: false, note };
    }
    /*
     * 状态写成功之后才发告警。
     *
     * 顺序很重要：先落库再发信。反过来的话，发信成功而写库失败 → 对方重试 →
     * 又发一遍，运营者会收到重复告警，还分不清哪次是真的。
     *
     * 只有 `chargeback.*` / `dispute.*` 才发：`refund.*` 是用户主动退款，
     * 钱退回去是预期行为，没有「到期不响应就判输」的时限，不需要叫醒人。
     * 这一支**不 await**，见 lib/notify.ts 文件头。
     */
    if (event.eventType.startsWith("chargeback.") || event.eventType.startsWith("dispute.")) {
      void alertChargeback(event, environment);
    }
    return { state: "recorded_only", action: "ok", idempotent: false, note };
  }

  return await creditOrderEvent(event, environment, row);
}

/**
 * 拒付 / 争议的告警：把「需要人看」的时限类字段摘出来发信。
 *
 * **这个函数不抛异常、不 await**（调用方用 `void`）。发信的失败一律吞掉只打日志——
 * 告警是旁路，绝不能因为「信没发出去」让 Webhook 回非 2xx、触发 Waffo 重推。
 *
 * 为什么要发：`deadline` 一过不响应，平台默认判输并**额外扣一笔拒付费**；
 * `dispute.*` 的 `respondBy` 是监管响应时限，逾期是合规问题。这些时限现在只躺在
 * `credit_note` 字符串里，没有任何人会看到——发信是让它们出现在人眼前的最快办法。
 *
 * 注意：**通知不等于申诉**。真处理还得去 Waffo 后台提交材料，这封信用处是「知道」。
 */
function alertChargeback(event: WaffoEventEnvelope, environment: "test" | "prod"): void {
  try {
    const d = event.data ?? {};
    // 归户键与金额都从事件里取；拿不到照样发信，不能因为缺字段就不告警
    const attribution = extractAttribution(d);
    const orderNo = attribution?.value ?? "（事件里没有归户键）";

    const cb = d.chargeback as Record<string, unknown> | undefined;
    const dp = d.dispute as Record<string, unknown> | undefined;
    const deadline = typeof cb?.deadline === "string" ? cb.deadline : null;
    const respondBy = typeof dp?.respondBy === "string" ? dp.respondBy : null;

    // 金额字段两套事件不一样：拒付用 chargedAmount，争议可能在 dispute.amount
    const rawAmount = d.chargedAmount ?? dp?.amount ?? null;
    const amountCny = (() => {
      if (rawAmount == null) return null;
      const n = typeof rawAmount === "string" ? Number(rawAmount) : Number(rawAmount);
      return Number.isFinite(n) ? n : null;
    })();

    const { subject, text } = buildChargebackAlert({
      eventType: event.eventType,
      eventId: event.eventId,
      orderNo,
      amountCny,
      deadline,
      respondBy,
      environment,
    });

    void sendAlert(subject, text);
  } catch (e) {
    // 拼正文就出错（字段形状不是预期的那样）：记下来，**不影响 Webhook 的响应**
    console.error(`[waffo] 组装拒付告警失败（不影响入账）：${(e as Error).message}`);
  }
}

/** 退款 / 拒付 / 争议的备注：把「需要人看」的时限类字段摘出来，进 credit_note 一眼可见 */
function recordedOnlyNote(event: WaffoEventEnvelope): string {
  const d = event.data ?? {};
  const parts = ["按口径只记录，不改动额度（退款冲减暂缓）"];

  if (event.eventType.startsWith("chargeback.")) {
    const cb = d.chargeback as Record<string, unknown> | undefined;
    if (cb && typeof cb === "object") {
      if (typeof cb.deadline === "string") parts.push(`响应时限 deadline=${cb.deadline}`);
      if (typeof cb.status === "string") parts.push(`状态=${cb.status}`);
    }
  }
  if (event.eventType.startsWith("dispute.")) {
    const dp = d.dispute as Record<string, unknown> | undefined;
    if (dp && typeof dp === "object") {
      if (typeof dp.respondBy === "string") parts.push(`respondBy=${dp.respondBy}`);
      if (typeof dp.source === "string") parts.push(`来源=${dp.source}`);
    }
  }

  return parts.join("；");
}

/** 订单事件入账：归户 → 查单 → 环境对账 → RPC → 写结果 */
async function creditOrderEvent(
  event: WaffoEventEnvelope,
  environment: "test" | "prod",
  eventRow: EventRow,
): Promise<CreditOutcome> {
  const attribution = extractAttribution(event.data);
  if (!attribution) {
    // 连归户键都没有：重试也没用，回 200 + unattributable，要人看
    const note = "事件里没有任何可用的归户键（orderMerchantExternalId / orderMetadata.order_no 都没有）";
    console.error(`[waffo] 无法归户：${event.eventType} eventId=${event.eventId}`);
    return await finish(eventRow.id, "unattributable", note, "ok");
  }

  let order: PayOrderRow | null;
  try {
    order = await findOrderByNo(attribution.value);
  } catch (e) {
    console.error(`[waffo] 入账查订单失败，等对方重试：${(e as Error).message}`);
    return { state: null, action: "retry", idempotent: false, note: null };
  }

  if (!order) {
    /*
     * 订单还没落库：**回 200 等补账**，不回 5xx。
     *
     * 为什么不回 503：这种情况是「我方下单侧的账迟到」，不是「这次的入账没做成」。
     * 让对方重试 3 次（33 分钟）也未必等得到订单行落库，反而把真正的失败和它混在一起。
     * 补账入口 `creditPendingOrders()` 会按 awaiting_order 把这类事件捞起来重试。
     */
    const note = `按 ${attribution.source} 找不到订单 ${attribution.value}，等待补账`;
    console.error(`[waffo] ${note}（eventId=${event.eventId}）`);
    return await finish(eventRow.id, "awaiting_order", note, "ok");
  }

  /*
   * 撞单：同样的 order_no，但订单上挂的 external_id 是**另一笔**平台单。
   * 一笔本地单只应被一笔平台付款认领；第二笔要么是平台重复推送（eventId 不同，
   * 去重表挡不住），要么是有人拿同一个 orderMerchantExternalId 付了两次。
   * 两种都**不退款、不重复加额度**，落 anomaly 要人看。
   */
  if (order.external_id && order.external_id !== attribution.value && order.external_id !== eventPrimaryId(event)) {
    const note =
      `撞单：订单 ${order.order_no} 已由 ${order.external_id} 认领，` +
      `本次事件归户键是 ${attribution.value}（external_id 在订单上取 ${externalIdOf(event)}）`;
    console.error(`[waffo] ${note}；eventId=${event.eventId}，需要人工处置`);
    return await finish(eventRow.id, "anomaly", note, "ok");
  }

  // 环境隔离：订单的环境必须等于事件的环境。不一致就是 anomaly，**不做任何补偿**
  if (order.environment !== environment) {
    const note = `环境不符：订单是 ${order.environment}，事件是 ${environment}（test 单绝不入真额度）`;
    console.error(`[waffo] ${note}；订单 ${order.order_no} eventId=${event.eventId}`);
    return await finish(eventRow.id, "anomaly", note, "ok");
  }

  /*
   * 状态对不上：只有 `unexpected`（以及已 credited 但被上面那段认出来不是同一笔的撞单）
   * 才转 anomaly。**`pending` 和 `cancelled` 都必须放行到入账**。
   *
   * 先看是不是「同一笔已经入过了」——那是重试到达的正常路径，走 RPC 让它回 already，
   * 这样 credited 判定只有事务函数一个来源，代码里不会再出现第二份「算不算入过账」。
   */
  const alreadySame =
    order.status === "credited" &&
    order.external_id != null &&
    (order.external_id === attribution.value || order.external_id === eventPrimaryId(event));

  /*
   * ## 为什么 `cancelled` 在放行名单里（这是 2026-12-10 修掉的那个真 bug）
   *
   * ### 这个窗口是什么
   *
   * 取消 Waffo 订单只能做到「看一眼有没有入账事件，没有就本地标 cancelled」——
   * Waffo 没有查单接口，**也没有「关闭收银台会话」的接口**（见 `cancelWaffoOrder`）。
   * 所以用户点「取消」之后，他手里那个收银台链接在会话过期前**仍然能付款**。
   * 于是存在两笔都合法的操作的交错：
   *
   *   用户关窗 → 我们没查到事件 → 本地标 cancelled → 用户其实之前已经付了（或刚付完），
   *   Webhook 随后才到。
   *
   * 这一步里谁都没做错：用户确实取消了（关窗 / 点取消），钱也确实进了平台。
   * **钱在平台侧是真的，平台会把款结给商户**，本地若不认，就是「收了钱不给额度」。
   *
   * ### 为什么收回到人工判断是错的
   *
   * 旧判定把 cancelled 也一并挡在入账之外、直接 `anomaly` 转人工。三条理由说明它错：
   *
   *   1. **数据库层的 CAS 已经明确允许** ``status in ('pending','cancelled')``。
   *      应用层在调到 RPC 之前就先拦下，等于把一条已经写进事务函数的自愈路径从中间掐断：
   *      能力有、代码不让用。改数据库不改这里，两边会永远对不上。
   *   2. **这不是「异常」，是设计内的竞态**。`cancelWaffoOrder` 的注释、`payOrders.canRecheck()`
   *      都把 cancelled 当成「可以后补入账」的正常态。若这里判 anomaly，
   *      用户点「补查」也救不回来（anomaly 是事件行终态，`needsCreditAttempt` 直接返回 false），
   *      于是同一笔钱**只有人工改库一条路**——本来 0 人工的操作变成必人工。
   *   3. **代价不对称**：放行错了（比如真不该入账）后果可见、可追（事件行有 note、订单有
   *      external_id 可对账）；不放行错了的后果是用户付了钱拿不到额度，还只有人盯着才可能发现。
   *      而这种「转人工」并没有提示用户，等于让用户替我们的状态机缺陷等着。
   *
   * 入账本身**不需要**额外担心：额度只取订单快照 `usd_amount`，真正加钱由事务函数
   * 的 CAS 兜底（一次只能从 pending / cancelled 翻成 credited，翻过就只回 `already`）。
   * 这里只是「允不允许走到事务函数去问一句」，不是「在这里决定加钱」。
   *
   * `unexpected` 仍然转 anomaly：那是「对不上的单」，可能已经被标成异常的原因
   * （金额异常 / 归户冲突）还没清，交给事务函数也只会回 `wrong_status`，白试。
   */
  if (!alreadySame && order.status !== "pending" && order.status !== "cancelled") {
    const note = `订单 ${order.order_no} 状态是 ${order.status}，不能入账（需要人工处置）`;
    console.error(`[waffo] ${note}；eventId=${event.eventId}`);
    return await finish(eventRow.id, "anomaly", note, "ok");
  }

  // 对账：实付只比不折算。DEFAULT 解构把「字段不在」（undefined）和「读不出来」（null）归成 null
  const paid = extractPaid(event.data) ?? null;
  const amountCny = order.amount_cny == null ? null : Number(order.amount_cny);
  const reconNote = reconcilePaid(paid, amountCny);
  if (reconNote) console.error(`[waffo] 订单 ${order.order_no} ${reconNote}；eventId=${event.eventId}`);

  let rpcResult: string;
  try {
    rpcResult = await callCreditRpc({
      orderId: Number(order.id),
      environment: order.environment,
      externalId: eventPrimaryId(event) || attribution.value,
      paidAmount: paid ? paid.amount : null,
      // 平台付款时间优先；没有就用事件时间（信封 timestamp），都没有就让 SQL 用 now()
      paidAt: paymentTime(event),
      raw: event as unknown as Record<string, unknown>,
    });
  } catch (e) {
    /*
     * 事务已经回滚，订单状态没变 —— 回 503 让对方重试是**安全且必要**的。
     * 这里**不写**事件行状态：写了就把「还没入账」冻住，重试会因为读到终态而跳过。
     */
    console.error(`[waffo] 订单 ${order.order_no} 入账失败（事务已回滚，等对方重试）：${(e as Error).message}`);
    return { state: null, action: "retry", idempotent: false, note: null };
  }

  const state = rpcResultToState(rpcResult);
  const note = buildNote(rpcResult, order, attribution, reconNote);

  if (state === "anomaly") {
    console.error(`[waffo] 订单 ${order.order_no} 入账返回 ${rpcResult}（${note}），需要人工处置`);
  }

  return await finish(
    eventRow.id,
    state,
    note,
    "ok",
    state === "credited" ? new Date().toISOString() : null,
  );
}

/** 同一笔已入账时，`already` 的备注要说清是哪条路回来的 */
function buildNote(
  rpcResult: string,
  order: PayOrderRow,
  attribution: Attribution,
  reconNote: string | null,
): string {
  const parts: string[] = [];
  if (rpcResult === "credited") parts.push(`订单 ${order.order_no} 已入账（按快照金额）`);
  else if (rpcResult === "already") parts.push(`订单 ${order.order_no} 之前已由同一笔付款入账（幂等命中）`);
  else if (rpcResult === "missing") parts.push(`订单 ${order.order_no} 在入账事务里不存在（等待补账）`);
  else if (rpcResult === "env_mismatch") parts.push(`订单 ${order.order_no} 的环境与事件不符`);
  else if (rpcResult === "wrong_status") parts.push(`订单 ${order.order_no} 当前状态不能入账`);
  else parts.push(`订单 ${order.order_no} 入账返回了未识别的结果 ${rpcResult}`);

  if (attribution.conflict) parts.push("注意：orderMerchantExternalId 与 metadata.order_no 不一致，按前者归户");
  if (reconNote) parts.push(reconNote);
  return parts.join("；");
}

/** 写事件行结果并收口。写失败时降级为「让对方重试」以外的选择：结果本身已知，不重试也安全 */
async function finish(
  eventRowId: number,
  state: CreditState,
  note: string | null,
  action: CreditAction,
  creditedAt: string | null = null,
): Promise<CreditOutcome> {
  try {
    await saveEventState(eventRowId, { credit_state: state, credit_note: note, credited_at: creditedAt });
  } catch (e) {
    console.error(`[waffo] 写入 credit_state=${state} 失败：${(e as Error).message}`);
    /*
     * 事件行的状态没写进去 = 下次重试还会重新尝试入账。这在**已入账**的情况下也安全
     * （事务函数会回 already），所以这里不把 action 改成 retry：
     * 钱的动作已经发生了，再让对方重试三次没有任何收益。
     * `awaiting_order` 也一样——补账入口会从 `relay_pay_orders` 侧再捞一遍。
     */
  }
  return { state, action, idempotent: false, note };
}

/**
 * 归户用的平台单号，写进订单行的 `external_id`。
 *
 * 优先级：`paymentId` > `orderId` > 归户键。
 *
 * 为什么支付号优先：一笔订单理论上可以有多次支付尝试，**钱是按支付认的**；
 * 同一订单号两次付款（撞单那条要拦的情况）用订单号会看不出区别。
 * 实测两个字段一直是同一个值（`PAY_…`），所以这条优先级目前是「有依据的偏好」，
 * 不是「实测证明的必须」——真出现不一致时，`credit_note` 里会留下归户键的原值可供追溯。
 *
 * 兜底用归户键（= 本地单号）：`external_id` 唯一约束是去重最后一道闸，
 * **绝不能让已入账的单这一列留空**。
 */
export function eventPrimaryId(event: WaffoEventEnvelope): string {
  const d = event.data ?? {};
  const pay = typeof d.paymentId === "string" ? d.paymentId.trim() : "";
  if (pay) return pay;
  const ord = typeof d.orderId === "string" ? d.orderId.trim() : "";
  if (ord) return ord;
  return "";
}

/** 这起事件里「平台侧订单」的 id，撞单判断用它做第二重比对 */
function externalIdOf(event: WaffoEventEnvelope): string {
  return eventPrimaryId(event);
}

/** 付款时间：`paymentTimestamp`（真实付款才有）→ 信封 `timestamp` → null（SQL 用 now()） */
function paymentTime(event: WaffoEventEnvelope): string | null {
  const d = event.data ?? {};
  const ts = typeof d.paymentTimestamp === "string" ? d.paymentTimestamp.trim() : "";
  if (ts && Number.isFinite(Date.parse(ts))) return new Date(Date.parse(ts)).toISOString();
  const envTs = typeof event.timestamp === "string" ? event.timestamp.trim() : "";
  if (envTs && Number.isFinite(Date.parse(envTs))) return new Date(Date.parse(envTs)).toISOString();
  return null;
}

/* ================================================================== */
/* 四、补账入口                                                       */
/* ================================================================== */

/**
 * 一次补账的统计。
 *
 * **各字段互斥**（每条被认领的事件只会落进其中一个计数器）：
 * `credited + stillAwaiting + needsAttention + retried = scanned`。
 * 唯一的例外是 `skipped`——它统计的是**没被认领**的事件，不计入 `scanned`。
 *
 * ⚠️ 字段命名有一处**很容易被读反**，单独钉死：
 *
 *   - `credited`      —— 这次**真的入账成功**了的条数；
 *   - `retried`       —— **失败或没做完**的条数。**不是**「重试了多少次」，
 *                        **更不是**「重试成功了多少条」。
 *
 * `retried` 这个名字起得不好（它说的是「这批里有多少条还欠着下一次」），
 * 但改名的成本比误读更大——所以**后台展示时它必须和 needsAttention 一起归到「待处理」**，
 * 绝不能当成成功计数、也绝不能单独当成故障数报出去：
 * 一次补账里 `retried > 0` 是**正常现象**（比如扫描时正好有订单还没落库），
 * 下一次触发会自动再试。
 *
 * 进入 `retried` 的三种情况（都是「这次没办成，留着下次」）：
 *   1. CAS 认领时写库报错；
 *   2. `processEventCredit` 抛出异常（理论上不抛，它内部都翻译成 retry/ok 了）；
 *   3. 处理结果 `action === "retry"`（入账事务失败 / 读事件行失败）。
 * 这三种情况事件行**都停在可重试态**，所以下一次触发不会漏。
 */
export interface CreditPendingReport {
  /** 这次真正逐条处理过的事件数（= credited + stillAwaiting + needsAttention + retried） */
  scanned: number;
  /** 这次**真的入账成功**的条数 */
  credited: number;
  /** 还是 awaiting_order 的条数（订单行仍不存在，等下次） */
  stillAwaiting: number;
  /** 变成 anomaly / unattributable 的条数，**需要人工** */
  needsAttention: number;
  /** **失败或没做完**的条数（不是「重试成功」，详见类型注释），留着下次触发再试 */
  retried: number;
  /** 正被别的补账占着、这次没碰的事件数（并发保护，不计入 scanned） */
  skipped: number;
}

/* ---------------- 并发保护：认领记号 ---------------- */

/**
 * 「这条事件正被某个补账在处理」的临时记号，写在 `credit_note` 里。
 *
 * ## 为什么需要它（事务函数的 CAS 挡不住库外的这件事）
 *
 * `credit_pay_order` 的 CAS 保证的是**钱不会被加两次**，这一点两条并发路径确实安全。
 * 但那不是全部——补账是「先查一遍待补账事件 → 逐条处理」的两步，两条请求同时进来时：
 *
 *   1. 两边都读到同一条 `awaiting_order` 事件 → 都去调事务函数 → 一个 `credited`、
 *      一个 `already`。**钱对**，但两边都会写事件行的终态，`credited` 计数也会虚高一次；
 *   2. 更糟的一条：如果这条事件的订单**还是不存在**，两边都会把它写回
 *      `awaiting_order` 并盖一次 `credit_note`——两个人在同一条台账上反复涂改，
 *      `stillAwaiting` 计数也失真。
 *
 * 所以这里加一层**最轻的认领**：处理前把 `credit_note` 写成一个带时刻的记号，
 * 读完带上它的那一次处理就跳过。**它不是锁**（没有阻塞、没有等待），也不追求
 * 强一致——漏认领的后果只是「同一条事件被处理两次」，而那已经被事务函数兜住。
 */
const CLAIM_PREFIX = "补账处理中@";

/** 记号有效时长：超过这个时间就当上一位处理者已经挂了，允许接手 */
const CLAIM_TTL_MS = 60_000;

function isClaimed(note: string | null | undefined, now: number): boolean {
  if (typeof note !== "string" || !note.startsWith(CLAIM_PREFIX)) return false;
  const at = Date.parse(note.slice(CLAIM_PREFIX.length));
  if (!Number.isFinite(at)) return false;
  return now - at < CLAIM_TTL_MS;
}

/**
 * 尝试认领一条事件。抢到返回 true，被别人抢先返回 false。
 *
 * 用 **CAS（带上原来的 credit_state 再写）** 而不是无条件 update：
 * 两条请求同时到的，只有一条能把 `awaiting_order` 改掉，另一条影响 0 行 → false。
 * 这是真正的互斥点，不是「先读后写」。
 */
async function claimEvent(eventRowId: number, now: number, seenNote: string | null): Promise<boolean> {
  const note = `${CLAIM_PREFIX}${new Date(now).toISOString()}`;
  /*
   * CAS 条件有三个：
   *   1. `id` —— 就是这一行；
   *   2. `credit_state in ('pending','awaiting_order')` —— 不认领已经终结的事件；
   *   3. **`credit_note` 必须还是我读到的那个值** —— 这才是真正的互斥点。
   *
   * 为什么第 3 条不能写成 `not.like('补账处理中@%')`：**过期记号也以这个前缀开头**。
   * 那样写会把「上一任处理者挂了、记号已经过期」的事件永远挡在门外，
   * 积压就再也消化不掉了（这是真发生过的一次错判，被过期接手那条测试抓出来）。
   *
   * 换成「等于读到的值」之后：
   *   - 两个请求同时读到同一个 note → 只有先执行的 update 命中，后到的影响 0 行 → false；
   *   - 过期记号：我读到的就是那个过期 note，`eq` 命中，正常接手；
   *   - 中间被别人改过：`eq` 不命中 → 让给对方，下次触发再来。
   *
   * 注意 `credit_note` 可能是 null，PostgREST 的 `eq` 对 null 不生效（生成的是 `= null`，
   * 恒不命中），所以 null 要走 `is`。这两种情况分开写，不能图省事混成一个分支。
   */
  let query = adminClient()
    .from("relay_pay_webhook_events")
    .update({ credit_note: note })
    .eq("id", eventRowId)
    .in("credit_state", ["pending", "awaiting_order"]);
  query = seenNote == null ? query.is("credit_note", null) : query.eq("credit_note", seenNote);

  const { data, error } = await query.select("id");
  if (error) throw new Error(`认领补账事件失败：${error.message}`);
  return ((data ?? []) as unknown[]).length > 0;
}

/**
 * 补账：把 `awaiting_order` / `pending` 的入账类事件重新走一遍入账。
 *
 * 什么时候用：Webhook 先到、订单行后落（下单侧异常），或者入账失败把重试次数耗尽了。
 * Webhook 那条路回的是 200（事件已收下），所以对方不会再推——**这条是唯一的兜底**。
 *
 * ## 为什么要有 `limit`（而且必须小）
 *
 * 这是**顺手触发**的补账，不是后台批处理：Webhook 处理完一条、用户刷新一次订单列表、
 * 管理员打开账单页，都会调它。所以：
 *   - 默认 50 条，**有硬上限**（见 `MAX_PENDING_SCAN`），传多大都不会变成全表扫描；
 *   - 只处理 `order.completed` 且 `credit_state in ('pending','awaiting_order')`
 *     （走 `(event_type, credit_state)` 那个索引）；
 *   - **失败不重试循环**：一条事件这一次没处理完，就让调用方下一次再来——绝不在这里
 *     for 循环重试，那会把一次 HTTP 请求拖成定时炸弹。
 *
 * 失败的单条事件**不阻断整批**：记一行日志继续下一条，并计入 `retried`
 * （含义见 `CreditPendingReport` 的注释：**它是「欠着下次」的条数，不是成功数**）。
 */
export async function creditPendingOrders(limit = DEFAULT_PENDING_SCAN): Promise<CreditPendingReport> {
  return await creditPending(limit);
}

/**
 * 硬上限。传超过这个值按这个值算——调用方（Admin / Webhook）传什么都不能让它变成
 * 「一次扫全表」。默认值 50 是**顺手触发**的量（Webhook / 用户刷订单列表），
 * 上限 200 留给管理员手工补账那种「一次多扫一点」的场景。
 */
export const MAX_PENDING_SCAN = 200;

/** 默认扫描条数：顺手触发的量，别把一次 HTTP 请求拖长 */
export const DEFAULT_PENDING_SCAN = 50;

async function creditPending(limitIn: number): Promise<CreditPendingReport> {
  const requested = Number.isFinite(limitIn) && limitIn > 0 ? Math.floor(limitIn) : DEFAULT_PENDING_SCAN;
  const n = Math.min(requested, MAX_PENDING_SCAN);

  const { data, error } = await adminClient()
    .from("relay_pay_webhook_events")
    .select("id, event_type, event_id, store_id, mode, event_time, raw, credit_state, credit_note")
    .in("credit_state", ["pending", "awaiting_order"])
    .in("event_type", ["order.completed"])
    .order("id", { ascending: true })
    .limit(n);
  if (error) throw new Error(`读取待补账事件失败：${error.message}`);

  const rows = (data ?? []) as {
    id: number;
    event_type: string;
    raw: Record<string, unknown> | null;
    credit_note: string | null;
  }[];

  const report: CreditPendingReport = {
    scanned: 0,
    credited: 0,
    stillAwaiting: 0,
    needsAttention: 0,
    retried: 0,
    skipped: 0,
  };

  for (const row of rows) {
    /*
     * 别人正在处理这条（记号还新鲜）→ 跳过。
     *
     * 备注：查询结果里手上的 `credit_note` 可能比真实值旧一点，但判错的方向是安全的：
     * 误判「有人在处理」只会让这次少处理一条，下一次触发照样能补；
     * 反过来误判「没人在处理」也只是重复处理一次，钱由事务函数兜住。
     */
    if (isClaimed(row.credit_note, Date.now())) {
      report.skipped += 1;
      continue;
    }

    // CAS 认领：抢不到说明另一个请求刚刚接手了这条
    try {
      if (!(await claimEvent(row.id, Date.now(), row.credit_note))) {
        report.skipped += 1;
        continue;
      }
    } catch (e) {
      console.error(`[waffo] 补账认领事件 ${row.id} 失败：${(e as Error).message}`);
      report.retried += 1;
      continue;
    }

    const raw = row.raw ?? {};
    const event: WaffoEventEnvelope = {
      eventType: row.event_type,
      eventId: typeof raw.eventId === "string" ? raw.eventId : "",
      storeId: typeof raw.storeId === "string" ? raw.storeId : "",
      mode: typeof raw.mode === "string" ? raw.mode : undefined,
      data: raw.data && typeof raw.data === "object" ? (raw.data as Record<string, unknown>) : {},
    };
    // 环境只认事件行里存的 mode（那是验签时和公钥绑定过的那个值）
    const environment = event.mode === "prod" ? "prod" : "test";
    report.scanned += 1;

    let outcome: CreditOutcome;
    try {
      outcome = await processEventCredit({ event, environment });
    } catch (e) {
      console.error(`[waffo] 补账事件 ${event.eventType}|${event.eventId} 异常：${(e as Error).message}`);
      report.retried += 1;
      continue;
    }
    switch (outcome.state) {
      case "credited":
        report.credited += 1;
        break;
      case "awaiting_order":
        report.stillAwaiting += 1;
        break;
      case "anomaly":
      case "unattributable":
        report.needsAttention += 1;
        break;
      default:
        if (outcome.action === "retry") report.retried += 1;
        break;
    }
  }

  return report;
}

/* ================================================================== */
/* 五、按订单补查（用户侧「补查」按钮的唯一实现）                       */
/* ================================================================== */

/** 按订单号补查的结果。`notified` = 平台还没推事件（不是错误，只是还没到） */
export type OrderRecheckResult = "credited" | "already" | "notified" | "unattributable";

/**
 * 给**用户侧补查按钮**用：拿一笔订单重跑一次入账。
 *
 * ## 为什么不是另写一套入账
 *
 * Webhook 走的是「事件 → `processEventCredit`」。补查手上只有订单号，
 * 但它对应的**事件行原文就存在 `relay_pay_webhook_events.raw` 里**
 * （`saveEvent` 存的就是完整信封）。所以这里的做法是：
 *
 *   找订单 → 找出归户到它的 `order.completed` 事件行 → **把信封重放给 `processEventCredit`**
 *
 * 入账逻辑仍然只有一份，补查不会变成第二条能加钱的路。幂等由事务函数的 CAS 保证：
 * 已入账的单再点一次只会拿到 `already`，不会重复加钱。
 *
 * ## 什么时候可以补查
 *
 * **状态判定不在这里做**——`payOrders.ts` 的 `canRecheck()` 统一决定
 * （pending / cancelled 可以；`expired` 已废除并入 cancelled；`unexpected` / credited 不可以）。
 * 本函数只管「去把这个动作执行了」，不管「这个单该不该被允许查」。
 * 路由层负责先判 `canRecheck`，再调这里。
 *
 * ⚠️ 注意这条约束和 `cancelWaffoOrder` 的互相依赖：那边会**绕过** `canRecheck`
 * 直接调本函数来「查单」。所以「cancelled 能不能补入账」这件事最终落在
 * `creditOrderEvent` 的状态放行判定上，不只是 `canRecheck` 一行。
 */
export async function creditOrderByNo(orderNo: string): Promise<OrderRecheckResult> {
  const no = (orderNo ?? "").trim();
  if (!no) throw new Error("订单号不能为空");

  /*
   * 1) 找出归户到这笔订单的入账类事件。
   *
   * **不用 jsonb 路径过滤**（`raw->data->>...`）：项目里没有先例，语法对了也难测。
   * 改成用 `extractAttribution` **在内存里判定归户**——那是 Webhook 入账时用的
   * 同一个函数，判定口径天然一致，不会出现「SQL 筛的和入账认的不是同一套」。
   *
   * **候选集不能只取「还没入账的」**：那样已入账的单永远查不到自己的事件，
   * `already` 分支就成了死代码。所以这里取该单号最近的 `order.completed` 事件。
   * 补查是单用户低频动作，扫描量有硬上限（`MAX_PENDING_SCAN`），不会变成全表扫。
   */
  const { data: rows, error } = await adminClient()
    .from("relay_pay_webhook_events")
    .select("raw, mode, credit_state")
    .eq("event_type", "order.completed")
    .order("received_at", { ascending: false })
    .limit(MAX_PENDING_SCAN);
  if (error) throw new Error(`按订单号 ${no} 查事件失败：${error.message}`);

  const candidates = (rows ?? []) as {
    raw: WaffoEventEnvelope;
    mode: string | null;
    credit_state: string | null;
  }[];
  // 归户键必须等于单号（与 Webhook 用同一个函数判定，见 extractAttribution）
  const hit = candidates.find((r) => {
    const attr = extractAttribution(r.raw?.data);
    return attr !== null && attr.value === no;
  });

  // 平台还没推这条事件：这是「还没到」，不是失败。调用方据此提示「过一会儿再试」
  if (!hit) return "notified";

  // 已经是终态（已入账 / 需人工）就不必再跑一遍，直接如实告诉调用方
  if (!needsCreditAttempt(hit.credit_state)) {
    return hit.credit_state === "credited" ? "already" : "unattributable";
  }

  // 2) 重放：信封原文 → 和 Webhook 完全同一条入账路径
  const event = hit.raw;
  const mode = hit.mode;
  const outcome = await processEventCredit({
    event,
    environment: mode === "prod" ? "prod" : "test",
  });

  if (outcome.state === "credited") return "credited";
  if (outcome.action === "retry") return "notified"; // 事务没跑成，当「下次再试」
  return "unattributable";
}

/* ================================================================== */
/* 六、退款 / 拒付 / 争议：**只读展示**（订单页角标用）                 */
/* ================================================================== */

/**
 * 一笔订单的资金侧状态，给订单页显示角标用。
 *
 * **和订单的 `status` 完全独立**：`status` 回答「入没入账」，
 * 这个回答「这笔钱还在不在」。两件事不能挤进一个字段——
 * 「付了也入了账，后来退了」和「没付款」必须分得开。
 *
 * 现在**只显示、不冲减**（用户 2026-12-10 定的暂缓口径）：
 * 退款事件照收、照记，额度不动。等以后做冲减时，改的是 `recorded_only` 那个分支，
 * **订单视图和页面一行都不用动**——字段已经在这里了。
 */
export type RefundState =
  /** 没有退款 / 拒付 / 争议事件 */
  | "none"
  /** `refund.succeeded`：平台已退款 */
  | "refunded"
  /** `chargeback.*`：拒付 */
  | "chargeback"
  /** `dispute.*`：投诉 / 争议（微信投诉有监管响应时限） */
  | "dispute";

export interface RefundInfo {
  state: RefundState;
  /** 已退金额（平台原币种，CNY 实付就是元）；取不到为 null */
  amountCny: number | null;
  /** 事件发生时间 */
  at: string | null;
}

/** 「没有退款」的常量值，避免各调用点各造一个对象 */
export const NO_REFUND: RefundInfo = { state: "none", amountCny: null, at: null };

/**
 * 从一条退款 / 拒付 / 争议事件的原始信封里读出入账展示需要的信息。
 *
 * 字段出处（2026-12-10 从生产库真实事件核对，不是照文档猜）：
 *
 *   - `refund.succeeded`：金额在 `data.refundedAmount`（**不是** `data.amount`——
 *     那个是原单金额，部分退款时会读错），时间在 `data.refundCreatedAt`；
 *   - `chargeback.*`：字段在 `data.chargeback` 块里，没有统一金额字段，金额留 null；
 *   - `dispute.*`：字段在 `data.dispute` 里，同样不取金额。
 *
 * 取不到金额就返回 null，**绝不编一个 0**——「显示 ¥0.00」比不显示更误导。
 */
export function extractRefund(event: WaffoEventEnvelope): RefundInfo {
  const t = event.eventType ?? "";
  const d = event.data ?? {};

  if (t === "refund.succeeded") {
    // 部分退款也走这条：金额读实际退的那一个，不读原单金额
    const raw = d.refundedAmount;
    const n = typeof raw === "string" ? (raw.trim() === "" ? NaN : Number(raw)) : typeof raw === "number" ? raw : NaN;
    const at =
      typeof d.refundCreatedAt === "string" && d.refundCreatedAt.trim()
        ? d.refundCreatedAt.trim()
        : (event.timestamp ?? null);
    return { state: "refunded", amountCny: Number.isFinite(n) && n >= 0 ? n : null, at };
  }

  if (t.startsWith("chargeback.")) {
    return { state: "chargeback", amountCny: null, at: event.timestamp ?? null };
  }

  if (t.startsWith("dispute.")) {
    return { state: "dispute", amountCny: null, at: event.timestamp ?? null };
  }

  // `refund.failed` 之类不改变资金状态的：当作没有退款
  return NO_REFUND;
}

/**
 * 同一笔订单有多条资金事件时，**取最严重的那条**。
 *
 * 严重度：争议 > 拒付 > 退款。为什么不是「取最新的」：一笔单先退款、
 * 后来又出现争议时，用户该看到的是「争议」，那是还需要人处理的；
 * 反过来只看时间的话，最后一条 `dispute.message_received` 恰好也是争议，
 * 但消息类事件的语义弱于 `dispute.created`，单靠时间排序判断不了轻重。
 *
 * 同级之间取**先发生**的那条（首次进入该状态的时间更有意义）。
 */
const REFUND_RANK: Record<RefundState, number> = {
  none: 0,
  refunded: 1,
  chargeback: 2,
  dispute: 3,
};

export function pickWorstRefund(list: readonly RefundInfo[]): RefundInfo {
  let best: RefundInfo = NO_REFUND;
  for (const r of list) {
    if (r.state === "none") continue;
    if (REFUND_RANK[r.state] > REFUND_RANK[best.state]) {
      best = r;
    }
  }
  return best;
}
