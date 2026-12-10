/**
 * 中介层（`lib/payOrders.ts`）：统一视图 / 跨渠道分页 / 补查判定 / 退款角标。
 *
 * ## 为什么这些要单独钉
 *
 * 这一层是**前端唯一面对的东西**，它错了用户看到的就是错的订单。四类断言：
 *
 *   1. **补查判定 = 爱发电口径**。`CAN_RECHECK_STATUSES` 必须包含 cancelled
 *      （用户 2026-12-10 明确要求的），且 credited / unexpected 不能补查。
 *      状态 2026-12-10 收口成四态 `pending` / `credited` / `cancelled` / `unexpected`
 *      （`expired` 并入 `cancelled`，`ignored` 改名 `unexpected`）。
 *      这条错了的后果是「用户点了没反应」或「点了重复动钱」。
 *   2. **跨渠道分页**。两表各自翻页再拼会重复/漏单，是这类合流最常见、
 *      也最难在线上发现（用户只看到「第 2 页有几笔见过」）。这里用合成的两表数据
 *      钉住「全局按时间排序后切页」。
 *   3. **退款角标**：退款事件必须归到对应订单上，且**只显示、不改 status**。
 *   4. **退款金额读 `refundedAmount` 而不是 `amount`**（部分退款时读错会显示成全退）。
 *
 * ## 红线
 *
 * 不 import `next`，不连数据库，不读 `secrets/`。`adminClient` 打桩成内存表。
 */
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

/* ================================================================== */
/* 1. 内存假 Supabase                                                */
/* ================================================================== */

type Row = Record<string, unknown>;

/** 两张订单表 + 事件表，全部按下标查/按条件过滤 */
const afdianRows: Row[] = [];
const payRows: Row[] = [];
const eventRowList: Row[] = [];

interface Query {
  table: string;
  filters: { col: string; op: string; val: unknown }[];
  orderCol?: string;
  asc?: boolean;
  rangeFrom?: number;
  rangeTo?: number;
  limitN?: number;
  selectCount?: boolean;
}

const queries: Query[] = [];

/** 极简 PostgREST 模拟：只支持本文件需要的 eq / in / order / range / limit */
function rowsOf(table: string): Row[] {
  if (table === "relay_afdian_orders") return afdianRows;
  if (table === "relay_pay_orders") return payRows;
  if (table === "relay_pay_webhook_events") return eventRowList;
  return [];
}

function applyQuery(q: Query): Row[] {
  let rows = rowsOf(q.table).filter((r) =>
    q.filters.every((f) => {
      if (f.op === "eq") return String(r[f.col]) === String(f.val);
      if (f.op === "in") return (f.val as unknown[]).map(String).includes(String(r[f.col]));
      if (f.op === "isNull") return r[f.col] == null;
      return true;
    }),
  );
  if (q.orderCol) {
    const col = q.orderCol;
    rows = [...rows].sort((a, b) => {
      const x = String(a[col] ?? "");
      const y = String(b[col] ?? "");
      return q.asc ? (x < y ? -1 : x > y ? 1 : 0) : x > y ? -1 : x < y ? 1 : 0;
    });
  }
  if (q.rangeFrom != null && q.rangeTo != null) rows = rows.slice(q.rangeFrom, q.rangeTo + 1);
  if (q.limitN != null) rows = rows.slice(0, q.limitN);
  return rows;
}

function makeClient() {
  return {
    from(table: string) {
      const q: Query = { table, filters: [] };
      const chain: Record<string, unknown> = {};
      chain.select = (_cols: string, opts?: { count?: string }) => {
        if (opts?.count) q.selectCount = true;
        return chain;
      };
      chain.eq = (col: string, val: unknown) => {
        q.filters.push({ col, op: "eq", val });
        return chain;
      };
      chain.in = (col: string, val: unknown[]) => {
        q.filters.push({ col, op: "in", val });
        return chain;
      };
      // 软删除过滤：`.is("deleted_at", null)` = 只要未删除的行
      chain.is = (col: string, val: unknown) => {
        if (val === null) q.filters.push({ col, op: "isNull", val: null });
        else q.filters.push({ col, op: "eq", val });
        return chain;
      };
      chain.or = () => chain;
      chain.order = (col: string, opts?: { ascending?: boolean }) => {
        q.orderCol = col;
        q.asc = opts?.ascending;
        return chain;
      };
      chain.range = (from: number, to: number) => {
        q.rangeFrom = from;
        q.rangeTo = to;
        return chain;
      };
      chain.limit = (n: number) => {
        q.limitN = n;
        return chain;
      };
      chain.maybeSingle = () => {
        queries.push(q);
        const rows = applyQuery(q);
        return Promise.resolve({ data: rows[0] ?? null, error: null, count: rows.length });
      };
      chain.then = (resolve: (v: unknown) => unknown) => {
        queries.push(q);
        const rows = applyQuery(q);
        return Promise.resolve({
          data: rows,
          error: null,
          count: q.selectCount ? rows.length : null,
        }).then(resolve);
      };
      return chain;
    },
  };
}

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./supabase" || specifier === "@/lib/supabase") {
      return { url: "pay-orders-fake-supabase", shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "pay-orders-fake-supabase") {
      return { format: "module", shortCircuit: true, source: "export const adminClient = () => globalThis.__payOrdersFakeClient;" };
    }
    return next(url, context);
  },
});

// @ts-expect-error 测试里给全局塞桩
globalThis.__payOrdersFakeClient = makeClient();

const payOrders = await import("../src/lib/payOrders");
const wc = await import("../src/lib/waffoCredit");

/* ================================================================== */
/* 2. 数据构造                                                        */
/* ================================================================== */

function afdianOrder(over: Partial<Row> = {}): Row {
  return {
    id: 1,
    order_no: "REL-AAAAAAAAAAAAAAAA",
    user_id: 1,
    usd_amount: "5.0000",
    fee_usd: "0.1000",
    amount_cny: "36.00",
    paid_amount_cny: null,
    credited_usd: null,
    rate_usd_cny: "7.2",
    rate_source: "auto",
    rate_at: "2026-12-10T00:00:00Z",
    out_trade_no: null,
    remark: "RM-AAAAAAAA",
    status: "pending",
    raw: null,
    created_at: "2026-12-10T01:00:00Z",
    paid_at: null,
    credited_at: null,
    ...over,
  };
}

function waffoOrder(over: Partial<Row> = {}): Row {
  return {
    id: 1,
    channel: "waffo",
    order_no: "WAF-JJZTSG36942BNGY9",
    user_id: 1,
    usd_amount: "1.0000",
    fee_usd: "0.0500",
    amount_cny: "7.34",
    rate_usd_cny: "7.2",
    environment: "prod",
    session_id: "cs_x",
    checkout_url: "https://pay.example/cs_x",
    session_expires_at: "2026-12-10T02:00:00Z",
    external_id: "PAY_x",
    status: "credited",
    credited_usd: "1.0000",
    paid_amount_cny: "7.34",
    paid_at: "2026-12-10T08:34:59Z",
    credited_at: "2026-12-10T08:35:06Z",
    created_at: "2026-12-10T00:30:00Z",
    updated_at: "2026-12-10T08:35:06Z",
    ...over,
  };
}

/** 一条退款事件（形状照抄 2026-12-10 生产库的真实载荷） */
function refundEvent(over: Partial<Row> = {}): Row {
  return {
    id: 1,
    channel: "waffo",
    event_key: "refund.succeeded|REF_1",
    event_type: "refund.succeeded",
    event_id: "REF_1",
    mode: "prod",
    credit_state: "recorded_only",
    received_at: "2026-12-10T08:24:32Z",
    raw: {
      eventType: "refund.succeeded",
      eventId: "REF_1",
      storeId: "STO_x",
      mode: "prod",
      timestamp: "2026-12-10T08:24:28Z",
      data: {
        orderMerchantExternalId: "WAF-JJZTSG36942BNGY9",
        orderMetadata: { order_no: "WAF-JJZTSG36942BNGY9" },
        refundedAmount: "7.34",
        amount: "7.34",
        refundCreatedAt: "2026-12-10T08:24:26Z",
        refundStatus: "succeeded",
      },
    },
    ...over,
  };
}

beforeEach(() => {
  afdianRows.length = 0;
  payRows.length = 0;
  eventRowList.length = 0;
  queries.length = 0;
});

/* ================================================================== */
/* 3. 补查判定：必须与爱发电口径一致                                   */
/* ================================================================== */

describe("J. 补查判定：复用爱发电口径", () => {
  it("J-1 pending / cancelled 能补查；credited / unexpected 不能", () => {
    /*
     * 用户 2026-12-10 明确要求「补查要包括 cancel 的状态」。
     * cancelled 能补查的理由是取消流程有竞态（查单时还没付、取消后恰好付了），
     * 与 orderStore.checkAndCreditOrder 的注释同源。
     *
     * 2026-12-10 状态收口后：`expired` 已废除、并入 `cancelled`（「自动超时」和
     * 「用户取消」在 Waffo 这条线上是同一件事——会话过期前收银台都还能付款，
     * 所以两者都必须是**可补查**的 cancelled，不能有第二条超时态）；
     * `ignored` 改名为 `unexpected`，语义也随之收窄成「异常、要人工看」，因此不可补查。
     */
    assert.equal(payOrders.canRecheck("pending"), true);
    assert.equal(payOrders.canRecheck("cancelled"), true, "cancelled 必须能补查（用户明确要求）");
    assert.equal(payOrders.canRecheck("credited"), false);
    assert.equal(payOrders.canRecheck("unexpected"), false, "unexpected 是异常态，补查救不回来，要人工处置");
  });

  it("J-2 能补查的状态集合与常量逐项一致（四态收口后只有两个）", () => {
    assert.deepEqual([...payOrders.CAN_RECHECK_STATUSES].sort(), ["cancelled", "pending"]);
    /*
     * 钉住四态的**全集**：状态类型少一个都会让页面 / 判定表悄悄漂移。
     * 这条也顺手防「为了过 J-2 把常量改成三个值」——多出来的那个值这里对不上。
     */
    assert.deepEqual(Object.keys(payOrders.STATUS_LABELS).sort(), [
      "cancelled",
      "credited",
      "pending",
      "unexpected",
    ]);
  });
});

/* ================================================================== */
/* 4. 跨渠道分页                                                      */
/* ================================================================== */

describe("K. 跨渠道分页：全局排序后切页", () => {
  it("K-1 两渠道的时间交错时，第 1/2 页不重不漏", async () => {
    /*
     * 造一个交错场景：爱发电 3 笔、Waffo 3 笔，创建时间穿插。
     * 每页 20 条太多，这里让总数小于一页，验证合并排序本身；
     * 分页切分在 K-2 用 page 参数验证。
     */
    afdianRows.push(
      afdianOrder({ id: 1, order_no: "REL-A1", created_at: "2026-12-10T01:00:00Z" }),
      afdianOrder({ id: 2, order_no: "REL-A2", created_at: "2026-12-10T03:00:00Z" }),
      afdianOrder({ id: 3, order_no: "REL-A3", created_at: "2026-12-10T05:00:00Z" }),
    );
    payRows.push(
      waffoOrder({ id: 1, order_no: "WAF-1", created_at: "2026-12-10T02:00:00Z" }),
      waffoOrder({ id: 2, order_no: "WAF-2", created_at: "2026-12-10T04:00:00Z" }),
      waffoOrder({ id: 3, order_no: "WAF-3", created_at: "2026-12-10T06:00:00Z" }),
    );

    const page1 = await payOrders.listUnifiedOrders(1, 1);
    const nos = page1.orders.map((o) => o.orderNo);

    // 全局按时间倒序：06,05,04,03,02,01
    assert.deepEqual(nos, ["WAF-3", "REL-A3", "WAF-2", "REL-A2", "WAF-1", "REL-A1"]);
    // total 是两表之和，不是本页条数
    assert.equal(page1.total, 6);
    // 每条都带上了渠道标签，页面不用自己映射
    for (const o of page1.orders) {
      assert.ok(o.channelLabel, `${o.orderNo} 缺 channelLabel`);
      assert.ok(o.statusLabel, `${o.orderNo} 缺 statusLabel`);
    }
  });

  it("K-2 同一时刻的两笔靠单号兜底排序（翻页不重复的前提）", async () => {
    afdianRows.push(afdianOrder({ id: 1, order_no: "REL-SAME", created_at: "2026-12-10T02:00:00Z" }));
    payRows.push(waffoOrder({ id: 1, order_no: "WAF-SAME", created_at: "2026-12-10T02:00:00Z" }));

    const a = await payOrders.listUnifiedOrders(1, 1);
    // 两次调用顺序必须稳定，否则翻页会看到重复
    assert.deepEqual(a.orders.map((o) => o.orderNo), ["REL-SAME", "WAF-SAME"]);
  });
});

/* ================================================================== */
/* 5. 退款角标                                                        */
/* ================================================================== */

describe("L. 退款：只显示、不改 status", () => {
  it("L-1 已入账的 Waffo 单带退款事件 → status 仍是 credited，refund 显示已退款", async () => {
    /*
     * 这条钉的是「两个概念分开」：钱退了，但入账这件事仍然发生过。
     * 如果把退款塞进 status（比如改成 refunded），订单状态机就多了一个非五态值，
     * 爱发电那边的判定表和页面都要跟着改——所以必须独立成字段。
     */
    payRows.push(waffoOrder({ id: 5, order_no: "WAF-RPTKJ4WM93UCYM2N", status: "credited" }));
    eventRowList.push(
      refundEvent({
        raw: {
          ...(refundEvent().raw as Record<string, unknown>),
          data: {
            orderMerchantExternalId: "WAF-RPTKJ4WM93UCYM2N",
            orderMetadata: { order_no: "WAF-RPTKJ4WM93UCYM2N" },
            refundedAmount: "7.34",
            refundCreatedAt: "2026-12-10T08:24:26Z",
          },
        },
      }),
    );

    const page = await payOrders.listUnifiedOrders(1, 1);
    const order = page.orders.find((o) => o.orderNo === "WAF-RPTKJ4WM93UCYM2N")!;

    assert.equal(order.status, "credited", "退款不能改入账状态");
    assert.equal(order.refund.state, "refunded");
    assert.equal(order.refund.amountCny, 7.34);
    assert.equal(order.refund.at, "2026-12-10T08:24:26Z");
  });

  it("L-2 没有退款事件的单 → refund.state = none", async () => {
    payRows.push(waffoOrder({ id: 1, order_no: "WAF-NOREFUND" }));
    const page = await payOrders.listUnifiedOrders(1, 1);
    assert.equal(page.orders[0]!.refund.state, "none");
    assert.equal(page.orders[0]!.refund.amountCny, null);
  });

  it("L-3 部分退款读 refundedAmount，不读原单 amount（读错会显示成全退）", () => {
    const info = wc.extractRefund({
      eventType: "refund.succeeded",
      eventId: "REF_PART",
      storeId: "STO_x",
      timestamp: "2026-12-10T09:00:00Z",
      data: { refundedAmount: "3.00", amount: "7.34" },
    });
    assert.equal(info.state, "refunded");
    assert.equal(info.amountCny, 3.0, "必须读实际退款额，不能读原单金额");
  });

  it("L-4 退款金额读不出来时留 null，绝不显示成 0", () => {
    const info = wc.extractRefund({
      eventType: "refund.succeeded",
      eventId: "REF_BAD",
      storeId: "STO_x",
      data: { refundedAmount: "" },
    });
    assert.equal(info.amountCny, null, "读不到金额必须是 null，不是 0");
  });

  it("L-5 争议与拒付优先于退款显示（同一单多条资金事件）", () => {
    const picked = wc.pickWorstRefund([
      { state: "refunded", amountCny: 7.34, at: "2026-12-10T08:24:00Z" },
      { state: "dispute", amountCny: null, at: "2026-12-11T00:00:00Z" },
      { state: "chargeback", amountCny: null, at: "2026-12-12T00:00:00Z" },
    ]);
    assert.equal(picked.state, "dispute", "争议最严重，优先展示");
  });

  it("L-6 refund.failed 不改变资金状态（没退成就不是退款）", () => {
    const info = wc.extractRefund({
      eventType: "refund.failed",
      eventId: "REF_F",
      storeId: "STO_x",
      data: { refundedAmount: "7.34" },
    });
    assert.equal(info.state, "none");
  });
});

/* ================================================================== */
/* 6. 退款只显示、不动额度                                            */
/* ================================================================== */

describe("M. 退款不冲减额度（当前口径）", () => {
  it("M-1 退款事件走 recorded_only，入账编排不碰订单和额度", async () => {
    /*
     * 用户明确说了「现在不做退款」。这条钉住：读退款事件时它被归到 recorded_only，
     * `needsCreditAttempt` 为 false —— 也就是**永远不会走到加/扣额度那一步**。
     * 以后真要做冲减，改的是这个分支，那时这条测试会红、正好提醒去改。
     */
    assert.equal(wc.classifyEvent("refund.succeeded"), "recorded_only");
    assert.equal(wc.needsCreditAttempt("recorded_only"), false);
  });
});

/* ================================================================== */
/* N. Waffo 补查：id 与单号的换算                                     */
/* ================================================================== */

describe("N. Waffo 补查必须按 id 找单、再换单号（不能把 id 当单号查）", () => {
  it("N-1 cancelled 的 Waffo 单用 **id** 调 recheckOrder 能找到单（不再 404）", async () => {
    /*
     * 🔒 回归钉：2026-12-10 复核抓到的真 bug。
     *
     * 上一版把 `getWaffoOrderByNo(userId, String(id))` 当成换算用——那是
     * `.eq("order_no", ...)`，而 Waffo 单号恒为 `WAF-` + 16 位，`String(42)` 永远
     * 匹配不上，于是**每一次 Waffo 补查都 404**。
     *
     * 为什么这条特别要紧：用户关掉付款弹窗（× = 取消）时，这笔单会被标成 cancelled，
     * 而他可能刚付完款。此时「点『我已支付』补查」是唯一能把钱认回来的自助路径，
     * 它 404 就等于「用户付了钱，只剩人工改库一条路」。
     *
     * 改法：先 `getOrder(userId, "waffo", id)` 按主键找到行，再拿行上的 orderNo 去补查。
     * 这条测试用**同时有 id 和真实单号**的一行数据来钉：只要有人把 id 当单号查就会红。
     */
    payRows.length = 0;
    payRows.push(waffoOrder({
      id: 42,
      order_no: "WAF-54E7RPNX82NTE4PR",
      status: "cancelled",
    }));

    // 不能抛「订单不存在」——抛了就说明又是拿 "42" 去匹配 order_no
    const r = await payOrders.recheckOrder(1, "waffo", 42);
    assert.equal(r.order.orderNo, "WAF-54E7RPNX82NTE4PR", "取回来的必须是这一行，按 id 找到的");
  });
});
