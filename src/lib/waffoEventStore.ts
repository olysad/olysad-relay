import { adminClient } from "./supabase";
import { classifyEvent, eventPrimaryId, extractAttribution } from "./waffoCredit";
import { eventKey, type WaffoEventEnvelope } from "./waffo";

/**
 * Waffo Webhook 事件落库（表 relay_pay_webhook_events，迁移 20261219 / 20261221）。
 *
 * 为什么要有这张表，而不是「验完签打个日志就完」：
 *
 * 1. **去重必须持久**。同一投递会被重试 3 次、同一 URL 也可能挂多个 webhook 记录，
 *    `(eventType, eventId)` 相同的事件会到多次。进程内 Map 挡不住多实例（Vercel 每个 lambda
 *    一份内存），唯一约束才是可靠的那道闸。而「先查再插」有并发窗口：直接 insert，
 *    冲突（23505）就是「这个事件我处理过了」，把两种正常情况代码合一。
 * 2. **回 2xx 之前事件必须已经落盘**。官方交付契约要求「先持久化、再回 2xx」；
 *    先回 200 再异步写库，写失败就丢事件，而对方已经认为送达成功、不会重试。
 * 3. **入账要能续上**（2026-12-10，W2）。落库去重只证明「事件存过了」，证明不了
 *    「钱加上了」：首次投递的入账可能失败并让路由回 503，重试到达时落库命中 duplicate——
 *    这时唯一的依据是事件行自己的 `credit_state`。所以三条新列
 *    （`credit_state` / `credit_note` / `credited_at`）和事件在同一行、同一次 insert 里
 *    落下去，入账侧再按它决定「要不要重新尝试」。判语义见 `lib/waffoCredit.ts`。
 *
 * 落库失败**不吞**：调用方要回 503 让 Waffo 重试。吞掉变成 200 等于丢事件。
 */

/** insert 结果：`duplicate` 是正常情况（重试到达），不是错误 */
export type SaveResult = "saved" | "duplicate";

/** Postgres 唯一约束冲突（23505）：同一个 (eventType, eventId) 已经存过 */
function isUniqueViolation(e: unknown): boolean {
  const rec = e as { code?: string; message?: string } | null;
  return rec?.code === "23505" || /duplicate key|unique constraint/i.test(rec?.message ?? "");
}

/**
 * 新事件行要不要带 `credit_state = 'pending'`。
 *
 * 只给**入账类**事件（`order.completed`）带，理由是这一列的含义是「入账走到哪一步了」：
 *   - 订阅通知、退款 / 拒付 / 争议的 `recorded_only` 由入账侧另行写入，
 *     落库时先留 null 才诚实（那时确实还没处理）；
 *   - 非入账类事件永远是 null，就是「没入账这回事」。
 *
 * 给 `order.completed` 先写 `pending` 而不是留 null，是为了让补账入口能按
 * `credit_state in ('pending','awaiting_order')` 一次捞全——null 和「非入账类事件」
 * 在 SQL 里分不开，捞一次要把全部订阅通知也翻出来。
 */
function initialCreditState(event: WaffoEventEnvelope): "pending" | null {
  return classifyEvent(event.eventType) === "credit" ? "pending" : null;
}

/**
 * 存一个**已验签**的事件。重复返回 `duplicate`，其余异常向上抛。
 *
 * 记的全是事件本身（eventType / eventId / storeId / mode / 事件时间 / 正文），
 * **不记签名头和公钥** —— 那些是验签过程中的中间物，存下来只是多一份泄露面。
 *
 * 重复时**不改写已有行**：那条行的 `credit_state` 可能是 `awaiting_order`（在等补账），
 * 也可能已经 `credited`，覆盖成 `pending` 会让入账侧重复尝试、也让台账失真。
 */
export async function saveEvent(
  event: WaffoEventEnvelope,
  rawBody: string,
): Promise<SaveResult> {
  const { error } = await adminClient()
    .from("relay_pay_webhook_events")
    .insert({
      channel: "waffo",
      event_key: eventKey(event.eventType, event.eventId),
      event_type: event.eventType,
      event_id: event.eventId,
      store_id: event.storeId,
      mode: event.mode ?? null,
      event_time: event.timestamp ?? null,
      raw: event as unknown as Record<string, unknown>,
      // 原文单独存一份：验签用的是原始字节，排障时想重放验签只能靠它
      raw_body: rawBody,
      // 入账状态从这里开始记（见 initialCreditState 的理由）
      credit_state: initialCreditState(event),
    })
    // 唯一约束撞上时 PostgREST 默认报错，这里**故意不设 ignoreDuplicates**：
    // 要的正是那个 23505 来区分「新事件」和「重试到达」，静默忽略会连真的写失败也一起吞掉
    .select("id");
  if (error) {
    if (isUniqueViolation(error)) return "duplicate";
    throw new Error(`写入 Webhook 事件失败：${error.message}`);
  }
  return "saved";
}

/**
 * 打日志用的一行归户摘要：**纯字符串拼接，不查库、不做判断**。
 *
 * 首次到达时把「这条事件按哪个键归户、平台单是什么」和随后入账返回的结果
 * 并排打在同一行附近，排障时不用翻 `raw` 去对。判定本身在 `waffoCredit.ts`，
 * 这里只负责让日志读得懂，**不参与任何入账决策**。
 */
export async function describeAttribution(event: WaffoEventEnvelope): Promise<string> {
  const attribution = extractAttribution(event.data);
  if (!attribution) return `无法归户（无归户键）eventId=${event.eventId}`;
  return (
    `归户键=${attribution.value}（来源 ${attribution.source}` +
    `，平台单 ${eventPrimaryId(event) || "?"}${attribution.conflict ? "，与 metadata 不一致" : ""}）`
  );
}
