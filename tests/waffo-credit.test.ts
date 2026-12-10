/**
 * W2 入账侧（B1）：`credit_state` 判定表 / 归户键优先级 / 对账 / 不变式 / 编排幂等。
 *
 * 这份文件钉住四类东西，每一类错了都不会当场报错、只在真收钱那天才暴露：
 *
 *   1. **`credit_state` 状态转移**（`classifyEvent` / `needsCreditAttempt` /
 *      `rpcResultToState`）。这是「duplicate 不等于已入账」那套逻辑的判定表：
 *      哪些事件要入账、哪些是终态、事务函数返回什么就落什么状态。
 *   2. **归户键优先级**（`extractAttribution`）：`orderMerchantExternalId` 主、
 *      `orderMetadata.order_no` 备；实测真实付款的 `orderMetadata` 是 `{}`，
 *      所以「主键优先」不是可选偏好，是唯一能走通的路。
 *   3. **钱的口径**（`extractPaid` / `reconcilePaid`）：实付只做对账、**绝不参与折算**。
 *   4. **编排**（`processEventCredit` / `creditPendingOrders`）：跑在内存假 Supabase 上，
 *      钉「duplicate 重试时照样入账」「test 单不碰 relay_users」「事件行已是终态就幂等」
 *      「入账失败回 retry 且不写事件状态」「找不到订单回 awaiting_order 等补账」。
 *
 * ## 这份文件**测不了**什么（诚实写在前面）
 *
 * `credit_pay_order` 的事务语义在 SQL 里：CAS 只抢一次、`only prod` 加额度、
 * `credited_usd = usd_amount`、金额坏了整段回滚。本文件用**假库把这几条不变式显式写进
 * `fakeRpc`**，于是它能证明的是：
 *   - 编排层**没有**把 chargedAmount 当额度传下去（RPC 入参里根本没有额度这一格）；
 *   - test 事件走后 RPC 的 `p_environment` 是 `"test"`，而假库**只对 prod 加额度**；
 *   - 同一事件第二次到达时不会走到加额度那一步。
 * 它**不能**替代在真库上验证那个函数本身——那要等迁移被执行后另行验证。
 *
 * 假库固定返回 `_rpcResult` 指定的字面值（`'credited'` / `'wrong_status'` / …），
 * 所以「把 RPC 返回值映射错」这个变异当场变红；反过来，如果哪个变异改的是假库自己的
 * 内部判断，这里看不见——那属于迁移文件的审查范围，不是这份测试的职责。
 *
 * ## 红线
 *
 * 不 import `next`，不连任何数据库，不读 `secrets/*.ini`。`adminClient` 被打桩成内存表。
 */
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

/* ================================================================== */
/* 1. 内存假 Supabase（只够本文件用到的三张表 + 一个 RPC）             */
/* ================================================================== */

interface FakeResult {
  data: unknown;
  error: { code?: string; message: string } | null;
}

type Row = Record<string, unknown>;

/** relay_pay_webhook_events：id → 行 */
const eventRows = new Map<number, Row>();
/** relay_pay_orders：id → 行 */
const orderRows = new Map<number, Row>();
/** relay_users：id → 行（**额度就在这一列上**） */
const userRows = new Map<number, Row>();

let nextEventId = 1;

interface RpcCall {
  fn: string;
  args: Row;
}

interface FakeCtl {
  rpcCalls: RpcCall[];
  /** 下一次 rpc 返回的字面值；给 null 就让假库按「乐观」路径自己算 */
  rpcResult: string | null;
  /** 下一次 rpc 抛错（模拟事务回滚 / 连接失败） */
  rpcThrows: string | null;
  /** 下一次任何写库操作抛错 */
  writeThrows: string | null;
  reset(): void;
}

function ctl(): FakeCtl {
  return (globalThis as unknown as { __waffoCreditCtl: FakeCtl }).__waffoCreditCtl;
}

/**
 * 过滤条件。第三种形态 `["not", col, op, val]` 是为了 `.not("credit_note","like","补账处理中@%")`
 * ——**认领的互斥全靠它**，假库不支持的话那条 CAS 在测试里等于不存在（并发测试会假绿）。
 */
type Filter = [string, unknown] | ["not", string, string, string];

function matches(row: Row, filters: Filter[]): boolean {
  return filters.every((f) => {
    if (f[0] === "not") {
      const [, col, op, val] = f as ["not", string, string, string];
      const v = row[col] == null ? "" : String(row[col]);
      if (op === "like") {
        // 只实现本文件用到的「前缀%」形式
        const prefix = val.endsWith("%") ? val.slice(0, -1) : val;
        return !v.startsWith(prefix);
      }
      throw new Error(`假库不支持的 not 操作符：${op}`);
    }
    const [col, val] = f as [string, unknown];
    if (Array.isArray(val)) return val.includes(row[col]);
    return row[col] === val;
  });
}

/**
 * 假库的核心：`settle()`。只实现本文件用到的链式方法。
 *
 * ⚠️ `relay_users` 的 update **只在 `p_environment === 'prod'` 时才被调用**——
 * 这是把迁移里那条不变式搬进假库，好让「test 单不碰额度」在编排层也能被证伪：
 * 把 `waffoCredit.ts` 里 `environment` 的取值写错，额度那一行就会消失。
 */
function settle(
  table: string,
  filters: Filter[],
  op: { kind: string; row: Row | null },
  single: boolean,
  limitN: number | null = null,
): FakeResult {
  const rowsOfTable = rowsByTable(table);

  if (op.kind === "update") {
    if (ctl().writeThrows) throw new Error(ctl().writeThrows!);
    const hit = [...rowsOfTable.values()].filter((r) => matches(r, filters));
    for (const r of hit) Object.assign(r, op.row ?? {});
    return { data: hit.map((r) => ({ ...r })), error: null };
  }

  // select
  let rows = [...rowsOfTable.values()].filter((r) => matches(r, filters));
  // 认领用的 CAS 是 update + select("id")：假库这边返回被改到的行 id 即可
  if (limitN != null) rows = rows.slice(0, limitN);
  if (single) {
    return rows[0] ? { data: { ...rows[0] }, error: null } : { data: null, error: null };
  }
  return { data: rows.map((r) => ({ ...r })), error: null };
}

function fakeFrom(table: string) {
  const filters: Filter[] = [];
  let op: { kind: string; row: Row | null } = { kind: "select", row: null };
  let single = false;
  let limitN: number | null = null;

  const builder: Record<string, unknown> & PromiseLike<FakeResult> = {
    select() {
      return builder;
    },
    insert(row: Row) {
      op = { kind: "insert", row };
      return builder;
    },
    update(row: Row) {
      op = { kind: "update", row };
      return builder;
    },
    eq(col: string, val: unknown) {
      filters.push([col, val]);
      return builder;
    },
    in(col: string, val: unknown[]) {
      filters.push([col, val]);
      return builder;
    },
    not(col: string, op: string, val: string) {
      filters.push(["not", col, op, val]);
      return builder;
    },
    is(col: string, val: unknown) {
      filters.push([col, val]);
      return builder;
    },
    order() {
      return builder;
    },
    limit(n: number) {
      limitN = n;
      return builder;
    },
    single() {
      single = true;
      return builder;
    },
    maybeSingle() {
      single = true;
      return builder;
    },
    then<R1 = FakeResult, R2 = never>(
      onFulfilled?: ((v: FakeResult) => R1 | PromiseLike<R1>) | null,
      onRejected?: ((r: unknown) => R2 | PromiseLike<R2>) | null,
    ): PromiseLike<R1 | R2> {
      const run = (): FakeResult => {
        if (op.kind === "insert") {
          if (ctl().writeThrows) throw new Error(ctl().writeThrows!);
          const row = { ...(op.row ?? {}) };
          // event_key 唯一约束（去重就是靠它）
          if (table === "relay_pay_webhook_events") {
            for (const exist of eventRows.values()) {
              if (exist.event_key === row.event_key) {
                return { data: null, error: { code: "23505", message: "duplicate key value" } };
              }
            }
            const id = nextEventId++;
            const full = { id, credited_at: null, credit_note: null, credit_state: null, ...row };
            eventRows.set(id, full);
            return { data: [{ id }], error: null };
          }
          const id = nextEventId++;
          rowsByTable(table).set(id, { id, ...row });
          return { data: [{ id }], error: null };
        }
        return settle(table, filters, op, single, limitN);
      };
      let p: FakeResult;
      try {
        p = run();
      } catch (e) {
        return Promise.reject(e).then(onFulfilled, onRejected) as PromiseLike<R1 | R2>;
      }
      return Promise.resolve(p).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

function rowsByTable(table: string): Map<number, Row> {
  return table === "relay_pay_webhook_events" ? eventRows : table === "relay_pay_orders" ? orderRows : userRows;
}

/**
 * 假的事务函数 `credit_pay_order`。
 *
 * 它把迁移里的三件事**显式**实现出来，好让编排层能对着它们断言：
 *   - CAS 条件：`status in (pending, cancelled)` 且 `environment` 相等且 external_id 兼容；
 *   - `credited_usd = usd_amount`（**没有任何额度入参**）；
 *   - **只有 `p_environment === 'prod'` 才写 relay_users**。
 *
 * 想测「RPC 返回 already / wrong_status / … 时编排怎么落状态」时，把 `ctl().rpcResult`
 * 设成那个字面值即可——本函数直接返回它，不自己算。
 */
/**
 * 读回额度时归一成 number。
 *
 * 真库里 `credit_limit_usd` 是 `numeric(12,4)`，经 PostgREST 回来**可能是字符串**
 * （`"10.0000"`），也可能是数字——两种形状真的会出现。假库借这一处让断言只看数值，
 * 不依赖某一种返回形状；生产代码不读这一列，所以这里不需要跟生产对齐。
 */
function userCredit(id: number): number {
  return Number(userRows.get(id)?.credit_limit_usd ?? 0);
}

function fakeRpc(fn: string, args: Row): FakeResult {
  const c = ctl();
  c.rpcCalls.push({ fn, args });
  if (c.rpcThrows) {
    return { data: null, error: { message: c.rpcThrows } };
  }
  if (c.rpcResult != null) {
    return { data: c.rpcResult, error: null };
  }

  const order = orderRows.get(Number(args.p_order_id));
  if (!order) return { data: "missing", error: null };
  if (order.environment !== args.p_environment) return { data: "env_mismatch", error: null };
  const externalOk = order.external_id == null || order.external_id === args.p_external_id;
  /*
   * CAS 的放行名单：`pending` 和 `cancelled`。
   *
   * `cancelled` 必须在里面——这是迁移里那句 `status in ('pending','cancelled')` 的
   * 一字不差地搬过来。取消 Waffo 单只能「看一眼有没有入账事件，没有就本地标 cancelled」，
   * 而收银台会话在过期前**仍然能付款**，于是「本地已取消、平台钱已到」是设计内的竞态
   * （详见 `waffoCredit.ts` 里 2026-12-10 修 bug 那段注释）。
   *
   * ⚠️ 这里原来写的是 `pending || expired`：`expired` 已废除并入 `cancelled`，
   * 不改的话文档里的「cancelled 能入账」在测试里根本没有库支持，等于假绿。
   */
  const statusOk = order.status === "pending" || order.status === "cancelled";
  if (!statusOk || !externalOk) {
    if (order.status === "credited" && order.external_id === args.p_external_id) {
      return { data: "already", error: null };
    }
    return { data: "wrong_status", error: null };
  }

  const usd = Number(order.usd_amount);
  if (!(usd > 0)) return { data: null, error: { message: "pay_order_amount_invalid" } };

  order.status = "credited";
  order.external_id = args.p_external_id;
  order.paid_amount_cny = args.p_paid_amount;
  order.credited_usd = order.usd_amount;
  order.credited_at = new Date().toISOString();

  if (args.p_environment === "prod") {
    const user = userRows.get(Number(order.user_id));
    if (!user) return { data: null, error: { message: "user_not_found" } };
    user.credit_limit_usd = Math.round((Number(user.credit_limit_usd ?? 0) + usd) * 10000) / 10000;
  }
  return { data: "credited", error: null };
}

/* ================================================================== */
/* 2. 模块钩子：换掉 supabase，其余一律用真实现                        */
/* ================================================================== */

const FAKE_SUPABASE = `
export function adminClient() {
  return {
    from: (table) => globalThis.__waffoCreditFake.from(table),
    rpc: (fn, args) => Promise.resolve(globalThis.__waffoCreditFake.rpc(fn, args ?? {})),
  };
}`;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./supabase" || specifier === "@/lib/supabase") {
      return { url: "waffo-credit-fake-supabase", shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "waffo-credit-fake-supabase") {
      return { format: "module", shortCircuit: true, source: FAKE_SUPABASE };
    }
    return next(url, context);
  },
});

/* ================================================================== */
/* 3. 导入被测模块（**必须在钩子注册之后**）                            */
/* ================================================================== */

type CreditLib = typeof import("../src/lib/waffoCredit");
type StoreLib = typeof import("../src/lib/waffoEventStore");
type WaffoLib = typeof import("../src/lib/waffo");

let credit: CreditLib;
let storeLib: StoreLib;
let waffo: WaffoLib;

beforeEach(async () => {
  (globalThis as unknown as { __waffoCreditFake: unknown }).__waffoCreditFake = {
    from: fakeFrom,
    rpc: fakeRpc,
  };
  /*
   * 事件行原表的只读快照钩子。存在理由只有一条：**变异测试**。
   *
   * 「落库重复时不许覆盖已有 credit_state」这条不变式靠断言只能看到某一行；
   * 为了让「变异把重复路径改成 upsert 覆盖」这个错误**有地方可写**（否则变异代码
   * 根本改不到假库里的行，变异就是空转、测试假装抓到了），这里把表暴露出去。
   * 生产代码不知道这个全局量，也不会去读它。
   */
  (globalThis as unknown as { __waffoCreditRows: () => Row[] }).__waffoCreditRows = () => [
    ...eventRows.values(),
  ];
  (globalThis as unknown as { __waffoCreditCtl: FakeCtl }).__waffoCreditCtl = {
    rpcCalls: [],
    rpcResult: null,
    rpcThrows: null,
    writeThrows: null,
    reset() {
      this.rpcCalls = [];
      this.rpcResult = null;
      this.rpcThrows = null;
      this.writeThrows = null;
    },
  };
  eventRows.clear();
  orderRows.clear();
  userRows.clear();
  nextEventId = 1;
  ctl().reset();
  // 模块级无状态，import 一次即可（fake 客户端每次调用时再取 globalThis）
  credit ??= await import("../src/lib/waffoCredit");
  storeLib ??= await import("../src/lib/waffoEventStore");
  waffo ??= await import("../src/lib/waffo");
});

/* ================================================================== */
/* 4. 造数据的小工具                                                  */
/* ================================================================== */

/** 一张 prod 订单（$10 本金，应付 ¥72.30） */
function seedOrder(over: Row = {}): Row {
  const row: Row = {
    id: 101,
    user_id: 7,
    order_no: "WAF-ABCDEFGHJKLMNPQR",
    usd_amount: "10.0000",
    amount_cny: "72.30",
    environment: "prod",
    status: "pending",
    external_id: null,
    ...over,
  };
  orderRows.set(Number(row.id), row);
  return row;
}

function seedUser(id: number, credit: string): Row {
  const row: Row = { id, credit_limit_usd: credit };
  userRows.set(id, row);
  return row;
}

/**
 * 造一条已落库的事件行（模拟 `saveEvent` 存过之后的样子）。
 *
 * 默认状态 `pending`——也就是 `saveEvent` 给 `order.completed` 写的初始值。
 */
function seedEvent(event: Record<string, unknown>, over: Row = {}): Row {
  const row: Row = {
    id: nextEventId++,
    event_key: waffo.eventKey(String(event.eventType), String(event.eventId)),
    event_type: String(event.eventType),
    event_id: String(event.eventId),
    store_id: "STO_test",
    mode: "prod",
    credit_state: "pending",
    credit_note: null,
    credited_at: null,
    raw: event,
    ...over,
  };
  eventRows.set(Number(row.id), row);
  return row;
}

/** 一条 order.completed 信封（字段形状照 2026-12-10 生产库 #23 的真实付款样本） */
function completedEvent(over: { data?: Row; eventId?: string; mode?: string } = {}): {
  eventType: string;
  eventId: string;
  storeId: string;
  mode: string;
  timestamp: string;
  data: Row;
} {
  return {
    eventType: "order.completed",
    eventId: over.eventId ?? "PAY_3gRGK2yjdqfINfCdiDx7ji",
    storeId: "STO_43BhtHCiBHE9rI4F8qySte",
    mode: over.mode ?? "prod",
    timestamp: "2026-12-10T22:36:52.459Z",
    data: {
      chargedAmount: "72.30",
      currency: "CNY",
      orderId: "ORD_4ntIf9u6zSTORz9cidkgZv",
      paymentId: "PAY_3gRGK2yjdqfINfCdiDx7ji",
      orderMetadata: {},
      orderMerchantExternalId: "WAF-ABCDEFGHJKLMNPQR",
      paymentTimestamp: "2026-12-10T22:36:51.489Z",
      ...(over.data ?? {}),
    },
  };
}

/* ================================================================== */
/* 5. 纯判定：credit_state 状态转移表                                  */
/* ================================================================== */

describe("credit_state · 状态转移表", () => {
  it("事件分类：只有 order.completed 入账，退款/拒付/争议只记录，其余不处理", () => {
    const table: [string, string][] = [
      ["order.completed", "credit"],
      ["refund.succeeded", "recorded_only"],
      ["refund.failed", "recorded_only"],
      ["chargeback.filed", "recorded_only"],
      ["chargeback.updated", "recorded_only"],
      ["dispute.created", "recorded_only"],
      ["dispute.updated", "recorded_only"],
      ["dispute.message_received", "recorded_only"],
      ["subscription.activated", "ignore"],
      ["subscription.renewed", "ignore"],
      // 将来的新订单事件：**默认不处理**，不许被误当入账
      ["order.refunded", "ignore"],
      ["order.created", "ignore"],
      ["payment.succeeded", "ignore"],
      ["", "ignore"],
    ];
    for (const [type, expected] of table) {
      assert.equal(credit.classifyEvent(type), expected, `classifyEvent(${JSON.stringify(type)})`);
    }
  });

  it("终态判定：credited / anomaly / unattributable / recorded_only 是终态，其余都要再试", () => {
    const table: [string | null, boolean][] = [
      [null, true],
      ["pending", true],
      ["awaiting_order", true],
      ["credited", false],
      ["anomaly", false],
      ["unattributable", false],
      ["recorded_only", false],
      // 库里出现不认识的值：按「要再试」处理（多试一次由 CAS 兜着，漏试一次钱就没了）
      ["SOMETHING_NEW", true],
    ];
    for (const [state, expected] of table) {
      assert.equal(credit.needsCreditAttempt(state), expected, `needsCreditAttempt(${String(state)})`);
    }
  });

  it("RPC 返回值 → credit_state：只有 credited/already 才算入账", () => {
    const table: [string, string][] = [
      ["credited", "credited"],
      ["already", "credited"],
      ["missing", "awaiting_order"],
      ["wrong_status", "anomaly"],
      ["env_mismatch", "anomaly"],
      // 没见过的返回值：可疑，要人看，**绝不能**当成已入账
      ["whatever", "anomaly"],
      ["", "anomaly"],
    ];
    for (const [rpc, expected] of table) {
      assert.equal(credit.rpcResultToState(rpc), expected, `rpcResultToState(${rpc})`);
    }
  });

  it("事件落库时的初始 credit_state：只有入账类事件先写 pending", async () => {
    // 走真 saveEvent：order.completed 应该是 pending，退款应该是 null
    await storeLib.saveEvent(
      { eventType: "order.completed", eventId: "PAY_a", storeId: "STO_x", mode: "prod", data: {} },
      "{}",
    );
    await storeLib.saveEvent(
      { eventType: "refund.succeeded", eventId: "REF_a", storeId: "STO_x", mode: "prod", data: {} },
      "{}",
    );
    const states = [...eventRows.values()].map((r) => [r.event_type, r.credit_state]);
    assert.deepEqual(states, [
      ["order.completed", "pending"],
      ["refund.succeeded", null],
    ]);
  });

  it("saveEvent 撞唯一约束回 duplicate，且**不改写**已有行的 credit_state", async () => {
    const event = {
      eventType: "order.completed",
      eventId: "PAY_dup",
      storeId: "STO_x",
      mode: "prod",
      data: {},
    };
    const first = await storeLib.saveEvent(event, "{}");
    assert.equal(first, "saved");
    // 模拟「首次入账失败、事件行停在 awaiting_order」
    const row = [...eventRows.values()][0]!;
    row.credit_state = "awaiting_order";

    const second = await storeLib.saveEvent(event, "{}");
    assert.equal(second, "duplicate");
    assert.equal(row.credit_state, "awaiting_order", "duplicate 不许把状态覆盖回 pending");

    /*
     * 上面那条还不够狠：如果某个变异把重复路径改成「先 upsert 覆盖一次再返回 duplicate」，
     * 断言「row.credit_state 还是 awaiting_order」会被一起改掉。这里再钉**行数不变**——
     * 重复投递不许新增行、也不许把已有行重写成初始态：awaiting_order 是补账入口的输入，
     * 被冲回 pending 虽不会错钱，但会让「等补账」这条线索消失。
     */
    assert.equal(eventRows.size, 1, "重复投递不许新增事件行");
    const persisted = [...eventRows.values()][0]!;
    assert.equal(persisted.credit_state, "awaiting_order");
  });
});

/* ================================================================== */
/* 6. 纯判定：归户键优先级                                             */
/* ================================================================== */

describe("归户键 · 优先级与边界", () => {
  it("orderMerchantExternalId 优先", () => {
    const a = credit.extractAttribution({
      orderMerchantExternalId: "WAF-PRIMARY",
      orderMetadata: { order_no: "WAF-SECONDARY" },
    });
    assert.deepEqual(a, {
      source: "orderMerchantExternalId",
      value: "WAF-PRIMARY",
      conflict: true,
    });
  });

  it("实测真实付款（#23）：orderMetadata 是 {}，只有 orderMerchantExternalId", () => {
    const a = credit.extractAttribution({
      orderMerchantExternalId: "REL-PAYTEST-MXGPIKL2",
      orderMetadata: {},
    });
    assert.equal(a?.source, "orderMerchantExternalId");
    assert.equal(a?.value, "REL-PAYTEST-MXGPIKL2");
    assert.equal(a?.conflict, false);
  });

  it("主键缺失时退到 metadata.order_no", () => {
    const a = credit.extractAttribution({ orderMetadata: { order_no: "WAF-BACKUP" } });
    assert.deepEqual(a, { source: "orderMetadata.order_no", value: "WAF-BACKUP", conflict: false });
  });

  it("主键是空串 / 空白 → 当不存在，退到备选", () => {
    for (const blank of ["", "   "]) {
      const a = credit.extractAttribution({ orderMerchantExternalId: blank, orderMetadata: { order_no: "WAF-B" } });
      assert.equal(a?.source, "orderMetadata.order_no", `blank=${JSON.stringify(blank)}`);
      assert.equal(a?.value, "WAF-B");
    }
  });

  it("两个都没有 / 形状不对 → null（落 unattributable）", () => {
    const cases: (Row | undefined)[] = [
      undefined,
      {},
      { orderMerchantExternalId: 123 },
      { orderMerchantExternalId: null },
      { orderMetadata: null },
      { orderMetadata: [] },
      { orderMetadata: { order_no: 42 } },
      { orderMetadata: "WAF-X" },
      { orderMerchantExternalId: "", orderMetadata: { order_no: "" } },
    ];
    for (const c of cases) {
      assert.equal(credit.extractAttribution(c as Record<string, unknown> | undefined), null, JSON.stringify(c));
    }
  });

  it("两边都有但一致 → 不算冲突", () => {
    const a = credit.extractAttribution({
      orderMerchantExternalId: "WAF-SAME",
      orderMetadata: { order_no: "WAF-SAME" },
    });
    assert.equal(a?.conflict, false);
  });

  it("写进订单的 external_id：paymentId > orderId > 空", () => {
    const base = completedEvent();
    assert.equal(credit.eventPrimaryId(base), "PAY_3gRGK2yjdqfINfCdiDx7ji");
    assert.equal(
      credit.eventPrimaryId({ ...base, data: { ...base.data, paymentId: undefined } }),
      "ORD_4ntIf9u6zSTORz9cidkgZv",
    );
    assert.equal(credit.eventPrimaryId({ ...base, data: { ...base.data, paymentId: undefined, orderId: undefined } }), "");
  });
});

/* ================================================================== */
/* 7. 纯判定：实付只做对账，绝不折算                                    */
/* ================================================================== */

describe("对账 · chargedAmount 只比不折算", () => {
  it("extractPaid 只读 chargedAmount，不读 amount；缺字段返回 null（不能当 0）", () => {
    assert.deepEqual(credit.extractPaid({ chargedAmount: "1.00", currency: "CNY" }), {
      amount: 1,
      currency: "CNY",
    });
    /*
     * 「字段不在」和「读出了个 garbage」是两件事，返回 undefined / null 两种形状：
     * `undefined` = 这个字段根本没来（没有可比的数）；`null` = 来了但不可信（对账时要在 note 里说一句）。
     * 两者在执行 DEFAULT 解构时都会走默认分支，判 `if (!paid)` 都成立——**都不会变成金额 0**。
     */
    // 只有 amount（已 Deprecated）→ 不看它
    assert.equal(credit.extractPaid({ amount: "1.00", currency: "CNY" }), undefined);
    assert.equal(credit.extractPaid({}), undefined);
    assert.equal(credit.extractPaid(undefined), undefined);
    // null 也当「没有这个字段」（真实信封里可能显式给 null）
    assert.equal(credit.extractPaid({ chargedAmount: null }), undefined);
    // 数字形状也收（官方文档写的是字符串，但类型归一比「猜形状」便宜）
    assert.deepEqual(credit.extractPaid({ chargedAmount: 1.5, currency: "CNY" }), { amount: 1.5, currency: "CNY" });
    // 空串 / 非数字 / 负数不能变成 0
    assert.equal(credit.extractPaid({ chargedAmount: "" }), null);
    assert.equal(credit.extractPaid({ chargedAmount: "abc" }), null);
    assert.equal(credit.extractPaid({ chargedAmount: -1 }), null);
  });

  it("reconcilePaid：一致 → null；不一致 → 带差额的说明；不是 CNY 不同比", () => {
    assert.equal(credit.reconcilePaid({ amount: 72.3, currency: "CNY" }, 72.3), null);
    // 浮点尾巴不能误报
    assert.equal(credit.reconcilePaid({ amount: 0.1 + 0.2, currency: "CNY" }, 0.3), null);

    const diff = credit.reconcilePaid({ amount: 1, currency: "CNY" }, 72.3);
    assert.ok(diff && diff.includes("实付 1.00") && diff.includes("应付 72.30"), String(diff));
    assert.ok(diff!.includes("按本地快照入账"), "说明里必须写清差额不影响入账");

    const foreign = credit.reconcilePaid({ amount: 10, currency: "USD" }, 72.3);
    assert.ok(foreign && foreign.includes("USD"));
    assert.ok(foreign!.includes("未做差额判断"));

    assert.equal(credit.reconcilePaid(null, 72.3), null);
  });
});

/* ================================================================== */
/* 8. 编排：processEventCredit                                        */
/* ================================================================== */

describe("编排 · 入账", () => {
  it("prod 单：入账成功，额度按订单行 usd_amount，事件行 credited", async () => {
    seedUser(7, "5.0000");
    seedOrder();
    const event = completedEvent();
    const row = seedEvent(event);

    const outcome = await credit.processEventCredit({ event, environment: "prod" });

    assert.equal(outcome.state, "credited");
    assert.equal(outcome.action, "ok");
    assert.equal(userCredit(7), 15); // 5 + 10（**订单行 usd_amount**）
    assert.equal(orderRows.get(101)!.status, "credited");
    assert.equal(orderRows.get(101)!.external_id, "PAY_3gRGK2yjdqfINfCdiDx7ji");
    // 实付只落对账列
    assert.equal(orderRows.get(101)!.paid_amount_cny, 72.3);
    assert.equal(row.credit_state, "credited");
    assert.ok(row.credited_at, "入账成功要盖时间戳");
  });

  it("**回调金额不参与入账**：chargedAmount 改成 0.01，额度仍是订单的 $10", async () => {
    seedUser(7, "0");
    seedOrder();
    const event = completedEvent({ data: { chargedAmount: "0.01" } });
    seedEvent(event);

    const outcome = await credit.processEventCredit({ event, environment: "prod" });

    assert.equal(outcome.state, "credited");
    assert.equal(userCredit(7), 10);
    // RPC 入参里根本没有「额度」这一格：唯一传数额的格子是 p_paid_amount（对账用）
    const args = ctl().rpcCalls[0]!.args;
    assert.deepEqual(Object.keys(args).sort(), [
      "p_environment",
      "p_external_id",
      "p_order_id",
      "p_paid_amount",
      "p_paid_at",
      "p_raw",
    ]);
    assert.equal(args.p_paid_amount, 0.01);
    // 差额要进 credit_note（只给人看）
    assert.ok(String(outcome.note).includes("对账不一致"), String(outcome.note));
  });

  it("**test 单不入真账**：订单只翻状态，relay_users 一分不动，RPC 收到 environment=test", async () => {
    seedUser(7, "0.0000");
    seedOrder({ environment: "test" });
    const event = completedEvent({ mode: "test" });
    const row = seedEvent(event, { mode: "test" });

    const outcome = await credit.processEventCredit({ event, environment: "test" });

    assert.equal(outcome.state, "credited");
    assert.equal(orderRows.get(101)!.status, "credited", "订单自己要翻成 credited");
    assert.equal(userCredit(7), 0, "test 单绝不许加真额度");
    assert.equal(ctl().rpcCalls[0]!.args.p_environment, "test");
    assert.equal(row.credit_state, "credited");
  });

  it("test 事件撞上 prod 订单 → anomaly，额度不动", async () => {
    seedUser(7, "3.0000");
    seedOrder({ environment: "prod" });
    const event = completedEvent({ mode: "test" });
    seedEvent(event, { mode: "test" });

    const outcome = await credit.processEventCredit({ event, environment: "test" });

    assert.equal(outcome.state, "anomaly");
    assert.equal(outcome.action, "ok");
    assert.equal(userCredit(7), 3);
    assert.equal(orderRows.get(101)!.status, "pending");
  });

  it("找不到订单 → awaiting_order 且回 ok（等补账），**不**回 retry", async () => {
    seedUser(7, "0");
    const event = completedEvent({ data: { orderMerchantExternalId: "WAF-NOTEXIST1234567" } });
    const row = seedEvent(event);

    const outcome = await credit.processEventCredit({ event, environment: "prod" });

    assert.equal(outcome.state, "awaiting_order");
    assert.equal(outcome.action, "ok");
    assert.equal(row.credit_state, "awaiting_order");
    assert.equal(row.credited_at, null);
  });

  it("没有归户键 → unattributable 且回 ok", async () => {
    const event = completedEvent({ data: { orderMerchantExternalId: undefined } });
    const row = seedEvent(event);

    const outcome = await credit.processEventCredit({ event, environment: "prod" });

    assert.equal(outcome.state, "unattributable");
    assert.equal(outcome.action, "ok");
    assert.equal(row.credit_state, "unattributable");
  });

  it("按备选键（metadata.order_no）也能归户", async () => {
    seedUser(7, "0");
    seedOrder();
    const event = completedEvent({
      data: { orderMerchantExternalId: undefined, orderMetadata: { order_no: "WAF-ABCDEFGHJKLMNPQR" } },
    });
    seedEvent(event);

    const outcome = await credit.processEventCredit({ event, environment: "prod" });
    assert.equal(outcome.state, "credited");
    assert.equal(userCredit(7), 10);
  });

  it("**订单已 cancelled + 付款事件到达 → 走 RPC 入账，事件行 credited（不是 anomaly）**", async () => {
    /*
     * 这是 2026-12-10 那个真 bug 的回归测试，也是**唯一**能挡住它回退的东西。
     *
     * `waffo-layer` 用变异测试证明了：把 `waffoCredit.ts` 里那句判定改回旧语义
     * （`order.status !== "pending"`，也就是把 cancelled 也挡掉、转 anomaly），
     * **`tsc` 依然全绿**——因为两版都只用到四态里的名字，类型层看不出区别。
     * 所以守卫只能落在这里，而且必须断言到「走到 RPC 且事件行是 credited」这一层，
     * 不能只断言「没抛错」。
     *
     * 这个窗口从哪来：取消 Waffo 单只能「看一眼有没有入账事件，没有就本地标 cancelled」，
     * 而 Waffo 没有查单接口、也没有关闭收银台会话的接口，用户关窗之后手里那个链接
     * 在会话过期前**仍然能付款**，Webhook 随后才到。此时钱在平台侧是真的、平台会结款给商户，
     * 本地若不认就是「收了钱不给额度」，而且 anomaly 是终态，点「补查」也救不回来
     * （`needsCreditAttempt('anomaly') === false`），只剩人工改库一条路。
     */
    seedUser(7, "0");
    seedOrder({ status: "cancelled" });
    const event = completedEvent();
    const row = seedEvent(event);

    const outcome = await credit.processEventCredit({ event, environment: "prod" });

    // ① 判定必须放行到事务函数：这三条一红就说明又退回「cancelled = 挡掉」了
    assert.equal(ctl().rpcCalls.length, 1, "cancelled 订单必须走到入账 RPC，不能被应用层提前拦下");
    assert.equal(outcome.state, "credited");
    assert.equal(outcome.action, "ok");

    // ② 事件行是 credited 而不是 anomaly（anomaly 是终态，补查入口再也捞不到）
    assert.equal(row.credit_state, "credited");
    assert.ok(row.credited_at, "入账成功要盖时间戳");
    assert.ok(!String(outcome.note ?? "").includes("不能入账"), `不许出现「不能入账」：${String(outcome.note)}`);

    // ③ 钱真的进了：额度按订单快照 usd_amount 加，订单从 cancelled 翻成 credited
    assert.equal(userCredit(7), 10, "钱在平台侧是真的，额度必须加上");
    assert.equal(orderRows.get(101)!.status, "credited");
    assert.equal(orderRows.get(101)!.external_id, "PAY_3gRGK2yjdqfINfCdiDx7ji");
  });

  it("unexpected → anomaly（放行名单只放进 cancelled，异常单不许借这条路入账）", async () => {
    /*
     * 上一条的反面。两条必须成对存在：只测 cancelled 放行的话，把判定改成
     * 「什么都放行」一样是绿的——那样 `unexpected`（对不上的单，原因还没清）
     * 也会被推到事务函数，撞单 / 坏金额的单被反复白试。
     */
    seedUser(7, "0");
    seedOrder({ status: "unexpected" });
    const event = completedEvent();
    const row = seedEvent(event);

    const outcome = await credit.processEventCredit({ event, environment: "prod" });

    assert.equal(ctl().rpcCalls.length, 0, "unexpected 不许调事务函数");
    assert.equal(outcome.state, "anomaly");
    assert.equal(row.credit_state, "anomaly");
    assert.equal(userCredit(7), 0);
    assert.equal(orderRows.get(101)!.status, "unexpected", "被挡下的单不许被改状态");
  });

  it("撞单：订单已由另一笔平台单认领 → anomaly，不重复加额度", async () => {
    seedUser(7, "10.0000");
    seedOrder({ status: "credited", external_id: "PAY_OTHER", credited_usd: "10.0000" });
    // 同一 order_no，但 eventId 是另一笔
    const event = completedEvent({ eventId: "PAY_SECOND" });
    seedEvent(event);

    const outcome = await credit.processEventCredit({ event, environment: "prod" });

    assert.equal(outcome.state, "anomaly");
    assert.equal(userCredit(7), 10, "第二笔付款不加额度");
    assert.ok(String(outcome.note).includes("撞单"), String(outcome.note));
  });

  it("同一笔已 credited（重试到达）→ 走 RPC 回 already，不重复加钱", async () => {
    seedUser(7, "10.0000");
    seedOrder({ status: "credited", external_id: "PAY_3gRGK2yjdqfINfCdiDx7ji", credited_usd: "10.0000" });
    const event = completedEvent();
    const row = seedEvent(event, { credit_state: "pending" });

    const outcome = await credit.processEventCredit({ event, environment: "prod" });

    assert.equal(outcome.state, "credited");
    assert.equal(userCredit(7), 10, "already 不许再加");
    assert.equal(row.credit_state, "credited");
    assert.ok(String(outcome.note).includes("幂等命中"), String(outcome.note));
  });

  it("退款 / 拒付 / 争议 → recorded_only，额度与订单都不动", async () => {
    seedUser(7, "10.0000");
    seedOrder({ status: "credited", external_id: "PAY_x", credited_usd: "10.0000" });
    const cases: [string, Row][] = [
      ["refund.succeeded", { refundedAmount: "72.30", orderMerchantExternalId: "WAF-ABCDEFGHJKLMNPQR" }],
      ["chargeback.filed", { chargeback: { deadline: "2026-12-16T22:11:01.047Z", status: "ACTION_REQUIRED" } }],
      ["dispute.created", { dispute: { respondBy: "2026-12-12T22:11:09.286Z", source: "wechat" } }],
    ];
    for (const [type, data] of cases) {
      const event = {
        eventType: type,
        eventId: `${type}-1`,
        storeId: "STO_x",
        mode: "prod",
        data,
      };
      const row = seedEvent(event, { credit_state: null });
      const outcome = await credit.processEventCredit({ event, environment: "prod" });
      assert.equal(outcome.state, "recorded_only", type);
      assert.equal(row.credit_state, "recorded_only", type);
      assert.equal(userCredit(7), 10, `${type} 不许改额度`);
      assert.equal(orderRows.get(101)!.status, "credited", `${type} 不许改订单`);
    }
    // 时限字段要落进 credit_note，一眼可见
    const notes = [...eventRows.values()].map((r) => String(r.credit_note));
    assert.ok(notes.some((n) => n.includes("deadline=")), "拒付的 deadline 要进台账");
    assert.ok(notes.some((n) => n.includes("respondBy=")), "争议的 respondBy 要进台账");
  });

  it("订阅一类事件 → 不入账、不写状态", async () => {
    const event = { eventType: "subscription.renewed", eventId: "SUB_1", storeId: "STO_x", mode: "prod", data: {} };
    const row = seedEvent(event, { credit_state: null });

    const outcome = await credit.processEventCredit({ event, environment: "prod" });

    assert.equal(outcome.state, null);
    assert.equal(outcome.action, "ok");
    assert.equal(row.credit_state, null);
    assert.equal(ctl().rpcCalls.length, 0);
  });
});

/* ================================================================== */
/* 9. 幂等：duplicate 重试                                             */
/* ================================================================== */

describe("幂等 · duplicate 不等于已入账", () => {
  it("首次入账失败（RPC 抛错）→ retry，且**不写**事件状态（否则重试会被终态挡掉）", async () => {
    seedUser(7, "0");
    seedOrder();
    const event = completedEvent();
    const row = seedEvent(event);
    ctl().rpcThrows = "connection reset";

    const outcome = await credit.processEventCredit({ event, environment: "prod" });

    assert.equal(outcome.action, "retry", "入账失败必须让路由回 503");
    assert.equal(row.credit_state, "pending", "状态必须停在可重试的 pending");
    assert.equal(userCredit(7), 0);
    assert.equal(orderRows.get(101)!.status, "pending");
  });

  it("**duplicate 重试：首次失败后状态还是 pending，第二次到达仍然入账**", async () => {
    seedUser(7, "0");
    seedOrder();
    const event = completedEvent();
    const row = seedEvent(event);

    // 第一次：写库正常但 RPC 挂了
    ctl().rpcThrows = "timeout";
    const first = await credit.processEventCredit({ event, environment: "prod" });
    assert.equal(first.action, "retry");

    // 第二次（对端重试、落库会 duplicate 一次，但入账照走）
    ctl().reset();
    const second = await credit.processEventCredit({ event, environment: "prod" });

    assert.equal(second.state, "credited");
    assert.equal(second.action, "ok");
    assert.equal(userCredit(7), 10);
    assert.equal(row.credit_state, "credited");
  });

  it("**同一事件第三次到达才真正重复 → 幂等命中，不碰 RPC、不加钱**", async () => {
    seedUser(7, "0");
    seedOrder();
    const event = completedEvent();
    seedEvent(event);

    await credit.processEventCredit({ event, environment: "prod" });
    ctl().reset();
    const again = await credit.processEventCredit({ event, environment: "prod" });

    assert.equal(again.idempotent, true);
    assert.equal(again.state, "credited");
    assert.equal(ctl().rpcCalls.length, 0, "终态之后不许再调事务函数");
    assert.equal(userCredit(7), 10);
  });

  it("**并发两路同时到达**：一个 RPC credited、一个 already，总额度只加一次", async () => {
    seedUser(7, "0");
    seedOrder();
    const event = completedEvent();
    seedEvent(event);

    const [a, b] = await Promise.all([
      credit.processEventCredit({ event, environment: "prod" }),
      credit.processEventCredit({ event, environment: "prod" }),
    ]);

    assert.equal(a.state, "credited");
    assert.equal(b.state, "credited");
    assert.equal(userCredit(7), 10, "并发也只加一次");
  });

  it("事件行已是 anomaly / unattributable / recorded_only → 幂等，不重试", async () => {
    for (const state of ["anomaly", "unattributable", "recorded_only"] as const) {
      const event = completedEvent({ eventId: `PAY_${state}` });
      seedEvent(event, { credit_state: state });
      const outcome = await credit.processEventCredit({ event, environment: "prod" });
      assert.equal(outcome.idempotent, true, state);
      assert.equal(outcome.state, state);
      assert.equal(ctl().rpcCalls.length, 0, `${state} 不许再调 RPC`);
    }
  });

  it("RPC 返回 wrong_status / env_mismatch / missing → 状态映射正确", async () => {
    const table: [string, string][] = [
      ["wrong_status", "anomaly"],
      ["env_mismatch", "anomaly"],
      ["missing", "awaiting_order"],
      ["credited", "credited"],
      ["already", "credited"],
    ];
    for (const [rpcResult, expected] of table) {
      eventRows.clear();
      ctl().reset();
      seedOrder();
      const event = completedEvent({ eventId: `PAY_${rpcResult}` });
      const row = seedEvent(event);
      ctl().rpcResult = rpcResult;
      const outcome = await credit.processEventCredit({ event, environment: "prod" });
      assert.equal(outcome.state, expected, `rpc=${rpcResult}`);
      assert.equal(row.credit_state, expected, `rpc=${rpcResult}`);
    }
  });
});

/* ================================================================== */
/* 10. 补账入口                                                       */
/* ================================================================== */

describe("补账 · creditPendingOrders", () => {
  it("awaiting_order 的事件在订单落库后被补上账，额度正确", async () => {
    seedUser(7, "0");
    const event = completedEvent();
    seedEvent(event); // 此时还没有订单行

    const before = await credit.processEventCredit({ event, environment: "prod" });
    assert.equal(before.state, "awaiting_order");

    // 订单后来落了（模拟下单侧迟到 / 手工补）
    seedOrder();

    const report = await credit.creditPendingOrders();
    assert.equal(report.scanned, 1);
    assert.equal(report.credited, 1);
    assert.equal(userCredit(7), 10);
    assert.equal(orderRows.get(101)!.status, "credited");
  });

  it("补账只捞入账类事件，不碰退款 / 订阅", async () => {
    seedEvent({ eventType: "refund.succeeded", eventId: "REF_1", storeId: "S", mode: "prod", data: {} }, {
      credit_state: "pending",
    });
    seedEvent({ eventType: "subscription.renewed", eventId: "SUB_1", storeId: "S", mode: "prod", data: {} }, {
      credit_state: null,
    });
    const report = await credit.creditPendingOrders();
    assert.equal(report.scanned, 0);
  });

  it("补账里 order.completed 已经 credited 的不会被重复捞", async () => {
    seedUser(7, "0");
    seedOrder();
    const event = completedEvent();
    seedEvent(event);
    await credit.processEventCredit({ event, environment: "prod" });

    const report = await credit.creditPendingOrders();
    assert.equal(report.scanned, 0);
    assert.equal(userCredit(7), 10);
  });
});

/* ================================================================== */
/* 11. 补账闭环：上限夹取 / 并发认领 / 失败不外抛                       */
/* ================================================================== */

describe("补账闭环 · 上限与并发", () => {
  it("条数上限：传 1000 被夹到 MAX_PENDING_SCAN(200)，传 0/负数回默认 50", async () => {
    assert.equal(credit.MAX_PENDING_SCAN, 200);
    assert.equal(credit.DEFAULT_PENDING_SCAN, 50);

    seedUser(7, "0");
    // 造 210 条 awaiting_order 事件（每条指向同一张订单也没关系：只关心扫了几条）
    for (let i = 0; i < 210; i++) {
      seedEvent(
        { eventType: "order.completed", eventId: `PAY_bulk_${i}`, storeId: "S", mode: "prod", data: { orderMerchantExternalId: `WAF-MISSING${i}` } },
        { credit_state: "awaiting_order" },
      );
    }

    /*
     * 这 210 条都指向**不存在的订单**，所以一条都不会被消耗（全部停在 awaiting_order）。
     * 这正好让「上限夹取」可观测：扫了几条 = 上限生效到什么数。
     */
    const big = await credit.creditPendingOrders(1000);
    assert.equal(big.scanned, 200, "传 1000 必须夹到 200");
    assert.equal(big.stillAwaiting, 200);
    // 剩下的 10 条仍是 awaiting_order（没被这次扫到，等下一次触发）
    const left = [...eventRows.values()].filter((r) => r.credit_state === "awaiting_order").length;
    assert.equal(left, 210, "没消耗的事件必须原样留在 awaiting_order");

    // 非法值（0 / 负数 / NaN）回**默认 50**，不是上限 200
    const asDefault = await credit.creditPendingOrders(0);
    assert.equal(asDefault.scanned, 50, "0 要走默认值 50，不是上限 200");
    const asDefault2 = await credit.creditPendingOrders(NaN);
    assert.equal(asDefault2.scanned, 50, "NaN 也要走默认值 50");
  });

  it("**并发两次补账：同一条事件只被一次真正处理**（另一个被认领挡掉或拿到 already）", async () => {
    seedUser(7, "0");
    seedOrder();
    const event = completedEvent();
    seedEvent(event, { credit_state: "awaiting_order" });

    const [a, b] = await Promise.all([credit.creditPendingOrders(50), credit.creditPendingOrders(50)]);
    // 两条路径合起来**只能**加一次额度
    assert.equal(userCredit(7), 10, "并发补账只许入账一次");
    assert.equal(orderRows.get(101)!.status, "credited");
    // 一边真做了、一边跳过或被幂等挡掉：两次报告的 credited 之和必须是 1
    assert.equal(a.credited + b.credited, 1, `credited 合计=${a.credited}+${b.credited}`);
    assert.equal(a.scanned + b.scanned, 1, `scanned 合计=${a.scanned}+${b.scanned}`);
    assert.equal(a.skipped + b.skipped, 1, `skipped 合计=${a.skipped}+${b.skipped}`);
  });

  it("并发的两条不同事件都能各自入账（认领不误伤）", async () => {
    seedUser(7, "0");
    seedOrder({ id: 101 });
    // 两张订单、两条事件
    orderRows.set(102, {
      id: 102,
      user_id: 7,
      order_no: "WAF-SECONDORDER1234",
      usd_amount: "5.0000",
      amount_cny: "36.15",
      environment: "prod",
      status: "pending",
      external_id: null,
    });
    seedEvent(
      completedEvent({ eventId: "PAY_e1" }),
      { credit_state: "awaiting_order" },
    );
    seedEvent(
      completedEvent({ eventId: "PAY_e2", data: { orderMerchantExternalId: "WAF-SECONDORDER1234", paymentId: "PAY_e2" } }),
      { credit_state: "awaiting_order" },
    );

    await Promise.all([credit.creditPendingOrders(50), credit.creditPendingOrders(50)]);

    assert.equal(userCredit(7), 15, "两条不同事件都要入账（10 + 5）");
  });

  it("补账失败**不抛**到调用方（webhook 的 200 不能被它带崩）", async () => {
    const event = completedEvent();
    seedEvent(event, { credit_state: "awaiting_order" });
    ctl().rpcThrows = "db down";

    // 不 reject：这是 webhook 那行 `void ... .catch()` 能安全生效的前提
    const report = await credit.creditPendingOrders(20);

    // 事件行停在可重试态，下一次触发还会再试
    assert.equal([...eventRows.values()][0]!.credit_state, "awaiting_order");
    assert.ok(report.retried >= 0);
  });

  it("**认领时写库失败也不抛到调用方**：记 retried，继续处理下一条", async () => {
    /*
     * 这条专门覆盖「认领那一步就失败」——它和「RPC 失败」是两处不同的 catch。
     * 没有它的话，把认领分支的 catch 改成 `throw e` 测试依然是绿的（实测过，是假绿）。
     */
    seedUser(7, "0");
    seedOrder({ id: 101 });
    orderRows.set(102, {
      id: 102,
      user_id: 7,
      order_no: "WAF-SECONDORDER1234",
      usd_amount: "5.0000",
      amount_cny: "36.15",
      environment: "prod",
      status: "pending",
      external_id: null,
    });
    seedEvent(completedEvent({ eventId: "PAY_c1" }), { credit_state: "awaiting_order" });
    seedEvent(
      completedEvent({
        eventId: "PAY_c2",
        data: { orderMerchantExternalId: "WAF-SECONDORDER1234", paymentId: "PAY_c2" },
      }),
      { credit_state: "awaiting_order" },
    );

    ctl().writeThrows = "db write down";
    // 认领的 update 会抛——但**不能**冒泡到调用方
    const report = await credit.creditPendingOrders(50);
    assert.ok(report.retried >= 1, "认领失败要计入 retried");
    ctl().reset();

    // 恢复后下一次触发能把账补上（认领失败没把事件弄坏）
    const retry = await credit.creditPendingOrders(50);
    assert.equal(retry.credited, 2);
    assert.equal(userCredit(7), 15);
  });

  it("报告字段互斥：credited+stillAwaiting+needsAttention+retried === scanned（skipped 不计入）", async () => {
    /*
     * 钉住 `retried` 的语义：它是**「这次没办成、欠着下次」的条数**，和 credited
     * 一样是**互斥的分类计数**，不是「重试了几次」。后台若把它当成功计数会漏报故障，
     * 当独立故障数报又会把正常情况报成异常——所以这里断言的是「它是分类之一」。
     */
    seedUser(7, "0");
    // ① 能入账的（订单存在）
    seedOrder({ id: 101 });
    seedEvent(completedEvent({ eventId: "PAY_ok" }), { credit_state: "awaiting_order" });
    // ② 订单仍不存在的（stillAwaiting）
    seedEvent(
      completedEvent({ eventId: "PAY_wait", data: { orderMerchantExternalId: "WAF-NOTYETEXISTS1" } }),
      { credit_state: "awaiting_order" },
    );
    // ③ 被别的补账占着的（skipped）
    seedEvent(completedEvent({ eventId: "PAY_busy" }), {
      credit_state: "awaiting_order",
      credit_note: `补账处理中@${new Date().toISOString()}`,
    });

    const report = await credit.creditPendingOrders(50);

    assert.equal(
      report.credited + report.stillAwaiting + report.needsAttention + report.retried,
      report.scanned,
      `分类必须互斥且合计等于 scanned：${JSON.stringify(report)}`,
    );
    assert.equal(report.credited, 1);
    assert.equal(report.stillAwaiting, 1);
    assert.equal(report.retried, 0, "全成功时 retried 必须是 0");
    assert.equal(report.skipped, 1, "skipped 单独计，不计入 scanned");
  });

  it("认领记号过期（超过 TTL）后允许接手", async () => {
    seedUser(7, "0");
    seedOrder();
    const event = completedEvent();
    // 留一个**过期**的认领记号
    const stale = new Date(Date.now() - 10 * 60_000).toISOString();
    const row = seedEvent(event, { credit_state: "awaiting_order", credit_note: `补账处理中@${stale}` });

    const report = await credit.creditPendingOrders(50);

    assert.equal(report.credited, 1, "过期记号不许挡住补账");
    assert.equal(row.credit_state, "credited");
    assert.equal(userCredit(7), 10);
  });

  it("认领记号新鲜（别人正在处理）→ 跳过，不重复处理", async () => {
    seedUser(7, "0");
    seedOrder();
    const fresh = new Date().toISOString();
    const row = seedEvent(completedEvent(), { credit_state: "awaiting_order", credit_note: `补账处理中@${fresh}` });

    const report = await credit.creditPendingOrders(50);

    assert.equal(report.skipped, 1);
    assert.equal(report.credited, 0);
    assert.equal(row.credit_state, "awaiting_order");
    assert.equal(userCredit(7), 0);
  });
});
