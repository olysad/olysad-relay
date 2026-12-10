/**
 * src/lib/payback.ts 的纯函数测试：extractTask / sortTasks。
 *
 * ## 为什么这两块必须被测
 *
 * 待办清单是**不依赖邮件通道**的兜底——告警信进垃圾箱、SMTP 没配时，
 * 它仍是唯一能看到「哪些单快到期」的地方。它算错一档紧急度，
 * 结果就是「本该标红的那条排到最后、没人看」。
 *
 * 而 extractTask 有一堆 jsonb 形状的不确定性：字段可能是字符串、
 * 可能是数字、可能整个缺失。这些分支不测就是猜。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { extractTask, sortTasks, type PaybackTask } from "../src/lib/payback";

/** 固定「现在」，让 hoursLeft 的比较是确定的 */
const NOW = new Date("2026-12-10T12:00:00Z").getTime();

function row(over: Partial<{
  id: number;
  event_type: string;
  event_id: string;
  mode: string | null;
  received_at: string;
  raw: unknown;
}> = {}) {
  return {
    id: 1,
    event_type: "chargeback.filed",
    event_id: "evt_1",
    mode: "prod",
    received_at: "2026-12-10T11:00:00Z",
    raw: {
      data: {
        orderMerchantExternalId: "WAF-ABC",
        chargedAmount: "7.34",
        chargeback: { deadline: "2026-12-13T09:00:00Z", status: "pending" },
      },
    },
    now: NOW,
    ...over,
  };
}

/* ================================================================== */
/* 1. extractTask：只收拒付 / 争议                                      */
/* ================================================================== */

describe("extractTask：哪些事件进待办", () => {
  it("退款不进待办（没有要人按时响应的时限）", () => {
    assert.equal(extractTask(row({ event_type: "refund.succeeded" })), null);
  });

  it("订单完成之类跟钱无关的不进待办", () => {
    assert.equal(extractTask(row({ event_type: "order.completed" })), null);
  });

  it("拒付进待办", () => {
    const t = extractTask(row());
    assert.ok(t);
    assert.equal(t.eventType, "chargeback.filed");
  });

  it("争议进待办", () => {
    const t = extractTask(
      row({
        event_type: "dispute.created",
        raw: { data: { dispute: { respondBy: "2026-12-18T00:00:00Z" } } },
      }),
    );
    assert.ok(t);
    assert.equal(t.respondBy, "2026-12-18T00:00:00Z");
  });
});

/* ================================================================== */
/* 2. extractTask：字段抽取                                            */
/* ================================================================== */

describe("extractTask：字段抽取", () => {
  it("拒付取 chargeback.deadline，不取 respondBy", () => {
    const t = extractTask(row())!;
    assert.equal(t.deadline, "2026-12-13T09:00:00Z");
    assert.equal(t.respondBy, null);
  });

  it("争议取 dispute.respondBy，不取 deadline", () => {
    const t = extractTask(
      row({
        event_type: "dispute.created",
        raw: { data: { dispute: { respondBy: "2026-12-18T00:00:00Z" } } },
      }),
    )!;
    assert.equal(t.deadline, null);
    assert.equal(t.respondBy, "2026-12-18T00:00:00Z");
  });

  it("金额是字符串也能读成数字（jsonb 里的数字常是字符串）", () => {
    assert.equal(extractTask(row())!.amountCny, 7.34);
  });

  it("金额是数字也认", () => {
    const t = extractTask(
      row({ raw: { data: { orderMerchantExternalId: "X", chargedAmount: 12.5, chargeback: {} } } }),
    )!;
    assert.equal(t.amountCny, 12.5);
  });

  it("金额缺失是 null，不是 0（0 会让人以为是零元单）", () => {
    const t = extractTask(
      row({ raw: { data: { orderMerchantExternalId: "X", chargeback: { deadline: "2026-12-13T00:00:00Z" } } } }),
    )!;
    assert.equal(t.amountCny, null);
  });

  it("单号从 orderMerchantExternalId 取", () => {
    assert.equal(extractTask(row())!.orderNo, "WAF-ABC");
  });

  it("没有单号也不丢事件（orderNo 为 null，仍然进清单）", () => {
    const t = extractTask(row({ raw: { data: { chargeback: { deadline: "2026-12-13T00:00:00Z" } } } }));
    assert.ok(t, "缺单号不能导致整条事件被丢掉");
    assert.equal(t!.orderNo, null);
  });
});

/* ================================================================== */
/* 3. extractTask：hoursLeft 的计算                                     */
/* ================================================================== */

describe("extractTask：还剩多少小时", () => {
  it("未来时限算正数", () => {
    const t = extractTask(row())!; // NOW = 12-10 12:00，deadline = 12-13 09:00
    assert.ok(t.hoursLeft != null);
    assert.ok(Math.abs(t.hoursLeft! - 69) < 0.01, `应该是 69 小时，实际 ${t.hoursLeft}`);
  });

  it("已过期算负数（负数是「已逾期」的唯一判据）", () => {
    const t = extractTask(
      row({ raw: { data: { orderMerchantExternalId: "X", chargeback: { deadline: "2026-12-10T06:00:00Z" } } } }),
    )!;
    assert.ok(t.hoursLeft! < 0, `过期应为负数，实际 ${t.hoursLeft}`);
    assert.ok(Math.abs(t.hoursLeft! + 6) < 0.01);
  });

  it("完全没时限时 hoursLeft 是 null，不是 0", () => {
    // 0 会被判成「马上到期」，那是假警报；null 才是「我们不知道」
    const t = extractTask(
      row({ raw: { data: { orderMerchantExternalId: "X", chargeback: {} } } }),
    );
    assert.ok(t, "没时限也要进清单——事件是真的，人更该去看");
    assert.equal(t!.hoursLeft, null);
    assert.equal(t!.dueAt, null);
  });

  it("两个时限都有时，dueAt 取更早的那个", () => {
    const t = extractTask(
      row({
        event_type: "chargeback.updated",
        raw: {
          data: {
            orderMerchantExternalId: "X",
            chargeback: { deadline: "2026-12-20T00:00:00Z" },
            dispute: { respondBy: "2026-12-12T00:00:00Z" },
          },
        },
      }),
    )!;
    // deadline 是 12-20，dispute 的 respondBy 是 12-12，更早 → 取 respondBy
    assert.equal(t.dueAt, "2026-12-12T00:00:00Z");
  });
});

/* ================================================================== */
/* 4. sortTasks：越紧急越靠前                                           */
/* ================================================================== */

describe("sortTasks：排序", () => {
  const mk = (over: Partial<PaybackTask>): PaybackTask => ({
    id: 0,
    eventType: "chargeback.filed",
    eventId: "e",
    orderNo: "W",
    amountCny: 1,
    mode: "prod",
    deadline: null,
    respondBy: null,
    dueAt: null,
    hoursLeft: null,
    receivedAt: "2026-12-10T00:00:00Z",
    ...over,
  });

  it("已逾期的排最前，然后是快到期，最后是还有时间", () => {
    const sorted = sortTasks([
      mk({ id: 1, dueAt: "2026-12-20T00:00:00Z", hoursLeft: 200 }),
      mk({ id: 2, dueAt: "2026-12-10T06:00:00Z", hoursLeft: -6 }),
      mk({ id: 3, dueAt: "2026-12-11T00:00:00Z", hoursLeft: 12 }),
    ]);
    assert.deepEqual(sorted.map((t) => t.id), [2, 3, 1]);
  });

  it("没有时限的排在有时限的后面", () => {
    const sorted = sortTasks([
      mk({ id: 1, dueAt: null, hoursLeft: null }),
      mk({ id: 2, dueAt: "2026-12-20T00:00:00Z", hoursLeft: 200 }),
    ]);
    assert.deepEqual(sorted.map((t) => t.id), [2, 1]);
  });

  it("都没有时限时按到达时间倒序（新的在前）", () => {
    const sorted = sortTasks([
      mk({ id: 1, receivedAt: "2026-12-08T00:00:00Z" }),
      mk({ id: 2, receivedAt: "2026-12-10T00:00:00Z" }),
    ]);
    assert.deepEqual(sorted.map((t) => t.id), [2, 1]);
  });

  it("不同时区的 ISO 串按真实时间排，不按字面量排", () => {
    /*
     * 这两个字符串字面上 "2026-12-10T05:00:00+08:00" 看起来比
     * "2026-12-10T00:00:00Z" 晚（05 比 00 大），但实际是**早一小时**
     * （05:00+08:00 = 21:00Z 前一天）。按字符串排就会排反。
     */
    const sorted = sortTasks([
      mk({ id: 1, dueAt: "2026-12-10T00:00:00Z" }),
      mk({ id: 2, dueAt: "2026-12-10T05:00:00+08:00" }),
    ]);
    assert.deepEqual(sorted.map((t) => t.id), [2, 1]);
  });

  it("不改原数组（返回新数组）", () => {
    const input = [mk({ id: 1 }), mk({ id: 2 })];
    const copy = [...input];
    sortTasks(input);
    assert.deepEqual(input.map((t) => t.id), copy.map((t) => t.id), "原数组不能被就地排序");
  });
});
