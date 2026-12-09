import { adminClient } from "./supabase";
import { eventKey, type WaffoEventEnvelope } from "./waffo";

/**
 * Waffo Webhook 事件落库（表 relay_pay_webhook_events，迁移 20261219）。
 *
 * 为什么要有这张表，而不是「验完签打个日志就完」：
 *
 * 1. **去重必须持久**。同一投递会被重试 3 次、同一 URL 也可能挂多个 webhook 记录，
 *    `(eventType, eventId)` 相同的事件会到多次。进程内 Map 挡不住多实例（Vercel 每个 lambda
 *    一份内存），唯一约束才是可靠的那道闸。而「先查再插」有并发窗口：直接 insert，
 *    冲突（23505）就是「这个事件我处理过了」，把两种正常情况代码合一。
 * 2. **回 2xx 之前事件必须已经落盘**。官方交付契约要求「先持久化、再回 2xx」；
 *    先回 200 再异步写库，写失败就丢事件，而对方已经认为送达成功、不会重试。
 * 3. 现在**还不入账**（方案 V1 第一步只做到「收 + 验 + 存」，见 docs/future/WAFFO.md），
 *    但事件正文必须先留全 —— 等测试推送到齐、字段看清楚了再接入账，
 *    这期间收到的样本就是入账逻辑的输入样本。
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
 * 存一个**已验签**的事件。重复返回 `duplicate`，其余异常向上抛。
 *
 * 记的全是事件本身（eventType / eventId / storeId / mode / 事件时间 / 正文），
 * **不记签名头和公钥** —— 那些是验签过程中的中间物，存下来只是多一份泄露面。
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
