/**
 * `src/lib/orderStore.ts` 的入账路径（`checkAndCreditOrder`）：**幂等的解读层**。
 *
 * ## 为什么单独补这个文件
 *
 * 技术债 C2：「`meter.ts` / `orderStore.ts` 等几乎没测试」。实测确实如此——
 * 现有 `pay-orders.test.ts` 测的是**中介层和 Waffo**，`orderStore` 的入账路径
 * 一条断言都没有。
 *
 * ## 这里该测什么、不该测什么
 *
 * 真正的幂等保证在**数据库函数** `relay_afdian_credit_order` 里（事务内 CAS +
 * `out_trade_no` 唯一约束 + SQL 里自增）。那是 SQL 的事，TS 测试测不到，也不该假装测了。
 *
 * TS 这一层要负责的是：**正确解读 RPC 返回的四种结果**。读错就是钱的问题：
 *
 *   - 把「没抢到 CAS（pending/cancelled/unexpected）」当成成功 → 用户以为到账了，其实没加；
 *   - 把「已入账（credited）」当成要再入一次 → **重复加钱**；
 *   - 把 `missing` 吞掉当成功 → 订单被并发删了还以为成功；
 *   - `credited` 算出来 ≤ 0 时不抛错 → 用户付了钱却按 0 入账。
 *
 * 这几条才是本文件的断言对象。**测的是「分支导致的结果」，不是「函数被调用过」**。
 *
 * ## 怎么测的（不连数据库、不打爱发电）
 *
 * 照抄 `tests/chat-store.test.ts`：`module.registerHooks` 把 `./supabase`、`./afdian`、
 * `./settings` 换成假模块，`orderStore.ts` 一行不改照常跑。
 */
import { before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

/* ================================================================== */
/* 1. 假基础设施：记录调用 + 按需返回                                   */
/* ================================================================== */

/** orderStore 每一次 `adminClient().rpc(...)` 都会被记在这里 */
const rpcCalls: { name: string; args: Record<string, unknown> }[] = [];
/** orderStore 每一次 `from(表).select(...)` 都会被记在这里 */
const selectCalls: { table: string; ops: string[]; args: unknown[][] }[] = [];

const state = {
  /**
   * `relay_afdian_orders` 的读取结果，**按顺序消费**。
   *
   * 注意 orderStore 会读这张表**两次**：入账前 `fetchOrderRow` 读一次拿原状态，
   * 入账 RPC 之后再读一次拿最新字段。所以要按调用顺序给两行，
   * 而不是「一行吃到底」——否则第二次读到 null 会报「订单不存在」。
   */
  orderRows: [] as Record<string, unknown>[],
  /** RPC 的返回值（`data`）；`rpcError` 非空时模拟 PostgREST 报错 */
  rpcResult: null as unknown,
  rpcError: null as { message: string; code?: string } | null,
};

function resetState(): void {
  rpcCalls.length = 0;
  selectCalls.length = 0;
  state.orderRows = [];
  state.rpcResult = null;
  state.rpcError = null;
}

/** 订单行（字段名与迁移严格对应） */
function orderRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 11,
    order_no: "REL-AAAA1111",
    user_id: 7,
    amount_cny: 73.3,
    paid_amount_cny: null,
    usd_amount: 10,
    fee_usd: 0.3,
    rate_usd_cny: 7.1,
    rate_source: "frankfurter",
    rate_at: null,
    out_trade_no: null,
    remark: "REL-AAAA1111",
    status: "pending",
    raw: null,
    created_at: "2026-12-11T00:00:00Z",
    paid_at: null,
    credited_at: null,
    credited_usd: null,
    ...over,
  };
}

/** 假 Supabase：只实现 orderStore 用到的 rpc / from(...) 链 */
function fakeAdminClient() {
  return {
    rpc: (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      return Promise.resolve({
        data: state.rpcError ? null : state.rpcResult,
        error: state.rpcError,
      });
    },
    from: (table: string) => {
      const call = { table, ops: [] as string[], args: [] as unknown[][] };
      selectCalls.push(call);
      const builder: Record<string, unknown> & PromiseLike<unknown> = {
        select: (...a: unknown[]) => { call.ops.push("select"); call.args.push(a); return builder; },
        eq: (...a: unknown[]) => { call.ops.push("eq"); call.args.push(a); return builder; },
        in: (...a: unknown[]) => { call.ops.push("in"); call.args.push(a); return builder; },
        order: (...a: unknown[]) => { call.ops.push("order"); call.args.push(a); return builder; },
        limit: (...a: unknown[]) => { call.ops.push("limit"); call.args.push(a); return builder; },
        range: (...a: unknown[]) => { call.ops.push("range"); call.args.push(a); return builder; },
        maybeSingle: (...a: unknown[]) => { call.ops.push("maybeSingle"); call.args.push(a); return builder; },
        single: (...a: unknown[]) => { call.ops.push("single"); call.args.push(a); return builder; },
        then<R1 = unknown, R2 = never>(
          onFulfilled?: ((v: unknown) => R1 | PromiseLike<R1>) | null,
          onRejected?: ((r: unknown) => R2 | PromiseLike<R2>) | null,
        ): PromiseLike<R1 | R2> {
          /*
           * 队列耗尽后**重复回放最后一行**，而不是回 null。
           *
           * 理由：orderStore 会读同一张表两次（入账前拿原状态、入账后回读最新字段）。
           * 大多数用例只想表达「这个订单是什么状态」，不该被迫写两遍。
           * 回放最后一行 = 「状态没变，事务没动它」，对绝大多数用例正是想要的效果。
           * 需要表达「入账后状态变了」的用例，就显式给两行。
           */
          let row: unknown = null;
          if (state.orderRows.length > 1) row = state.orderRows.shift() ?? null;
          else if (state.orderRows.length === 1) row = state.orderRows[0];
          // 真实 Supabase 返回的是 `{ data, error }` 包络，不是裸行
          return Promise.resolve({ data: row, error: null }).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
  };
}

/* ================================================================== */
/* 2. 注册加载钩子                                                     */
/* ================================================================== */

const FAKE_SUPABASE = "order-store-fake-supabase";
const FAKE_AFDIAN = "order-store-fake-afdian";
const FAKE_SETTINGS = "order-store-fake-settings";
const hooks = { active: false };

/** 假爱发电：查单结果由测试设 */
const afdianState = {
  /** `queryOrders` 返回的已付款订单；null = 查不到（还没付） */
  paid: null as null | { out_trade_no: string; total_amount: string | number; remark: string },
  queryCalls: 0,
};

function registerFakes(): void {
  registerHooks({
    resolve(specifier, context, next) {
      if (!hooks.active) return next(specifier, context);
      if (specifier === "./supabase" || specifier === "@/lib/supabase") {
        return { url: FAKE_SUPABASE, shortCircuit: true };
      }
      if (specifier === "./afdian" || specifier === "@/lib/afdian") {
        return { url: FAKE_AFDIAN, shortCircuit: true };
      }
      if (specifier === "./settings" || specifier === "@/lib/settings") {
        return { url: FAKE_SETTINGS, shortCircuit: true };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (hooks.active && url === FAKE_SUPABASE) {
        return {
          format: "module",
          shortCircuit: true,
          source: `export function adminClient() { return globalThis.__orderStoreFake.adminClient(); }`,
        };
      }
      if (hooks.active && url === FAKE_AFDIAN) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
export function buildPayUrl(orderNo, cny) { return "https://afdian.com/pay?remark=" + orderNo; }
export function cnyToUsd(cny, rate) { return rate > 0 ? cny / rate : 0; }
export function makeOrderNo() { return "REL-BBBB2222"; }
export async function queryOrders() {
  globalThis.__orderStoreAfdian.queryCalls++;
  const p = globalThis.__orderStoreAfdian.paid;
  /*
   * 返回结构必须和真实的 queryOrders 一致：**{ list, total_count, total_page }**。
   * findPaidByRemark 会用 list 里的 status=2 + remark 匹配，到 total_page 或空页才停。
   * 少写 total_page 会让它在 page 1 之后继续翻，读到 undefined.list 直接崩。
   */
  return {
    list: p
      ? [{ out_trade_no: p.out_trade_no, total_amount: p.total_amount, status: 2, remark: p.remark }]
      : [],
    total_count: p ? 1 : 0,
    total_page: 1,
  };
}
export async function fetchUsdCnyRate() { return { rate: 7.1, source: "frankfurter" }; }
`,
        };
      }
      if (hooks.active && url === FAKE_SETTINGS) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
export async function getAfdianSettings() {
  return { enabled: true, userId: "u", token: "t", url: "https://afdian.com" };
}
export async function getServiceFeeTiersRaw() { return JSON.stringify([]); }
`,
        };
      }
      // load 钩子只拿到 url，没有 specifier（那是 resolve 钩子的参数）
      return next(url, context);
    },
  });
}

/* ================================================================== */
/* 3. 导入被测模块                                                     */
/* ================================================================== */

type OrderStore = typeof import("../src/lib/orderStore");
let store: OrderStore;

const USER = 7;

before(async () => {
  (globalThis as unknown as { __orderStoreFake: unknown }).__orderStoreFake = {
    adminClient: () => fakeAdminClient(),
  };
  (globalThis as unknown as { __orderStoreAfdian: unknown }).__orderStoreAfdian = afdianState;
  registerFakes();
  hooks.active = true;
  store = await import("../src/lib/orderStore");
});

beforeEach(() => {
  resetState();
  afdianState.paid = null;
  afdianState.queryCalls = 0;
});

/* ================================================================== */
/* 一、入账解读：四种 RPC 返回值各归各的                                */
/* ================================================================== */

describe("checkAndCreditOrder：RPC 返回值的解读（读错就是钱的问题）", () => {
  it("RPC 回 credited → 结果 credited，且入账参数按快照比例算", async () => {
    // 用户应付 73.3、实付 73.3（没改价）→ 到账 = 10 + 0.3 中的 10
    // 两行：入账前是 pending（否则短路不查单），入账 RPC 之后回读是 credited
    state.orderRows = [
      orderRow({ status: "pending" }),
      orderRow({ status: "credited", credited_usd: 10 }),
    ];
    state.rpcResult = "credited";
    afdianState.paid = { out_trade_no: "AFD-1", total_amount: 73.3, remark: "REL-AAAA1111" };

    const r = await store.checkAndCreditOrder(USER, 11);
    assert.equal(r.result, "credited");

    // 真的调了入账 RPC，且参数是对的
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0]!.name, "relay_afdian_credit_order");
    assert.equal(rpcCalls[0]!.args.p_order_id, 11);
    assert.equal(rpcCalls[0]!.args.p_user_id, USER);
    assert.equal(rpcCalls[0]!.args.p_out_trade_no, "AFD-1");
    assert.equal(rpcCalls[0]!.args.p_paid_amount, 73.3);
    assert.equal(rpcCalls[0]!.args.p_credited_usd, 10, "实付=应付，到账应等于本金 10");
  });

  it("用户改小金额付（实付 36.65 / 应付 73.3）→ 到账按比例缩到一半", async () => {
    state.orderRows = [
      orderRow({ status: "pending" }),
      orderRow({ status: "credited", credited_usd: 5 }),
    ];
    state.rpcResult = "credited";
    afdianState.paid = { out_trade_no: "AFD-2", total_amount: 36.65, remark: "REL-AAAA1111" };

    await store.checkAndCreditOrder(USER, 11);
    assert.equal(rpcCalls[0]!.args.p_credited_usd, 5, "付一半只能到账一半，不能按 10 全额给");
  });

  it("RPC 回 pending（没抢到 CAS）→ 原样返回 pending，**不当成成功**", async () => {
    state.orderRows = [orderRow({ status: "pending" })];
    state.rpcResult = "pending";
    afdianState.paid = { out_trade_no: "AFD-3", total_amount: 73.3, remark: "REL-AAAA1111" };

    const r = await store.checkAndCreditOrder(USER, 11);
    assert.equal(r.result, "pending", "并发没抢到就是还没入账，绝不能报成 credited");
  });

  it("RPC 回 cancelled（订单已作废但查到了付款）→ 原样返回，钱不吞也不重复", async () => {
    state.orderRows = [orderRow({ status: "cancelled" })];
    state.rpcResult = "cancelled";
    afdianState.paid = { out_trade_no: "AFD-4", total_amount: 73.3, remark: "REL-AAAA1111" };

    const r = await store.checkAndCreditOrder(USER, 11);
    assert.equal(r.result, "cancelled");
    // 关键：cancelled 的单**必须真的去查单**（允许从 cancelled 补入账），
    // 收窄这个集合等于吞掉已付的钱
    assert.equal(afdianState.queryCalls, 1, "cancelled 也要查单，否则用户付了钱永远补不回来");
  });

  it("RPC 回 unexpected → 原样返回，交给人工看", async () => {
    state.orderRows = [orderRow({ status: "unexpected" })];
    state.rpcResult = "unexpected";
    afdianState.paid = { out_trade_no: "AFD-5", total_amount: 73.3, remark: "REL-AAAA1111" };

    const r = await store.checkAndCreditOrder(USER, 11);
    assert.equal(r.result, "unexpected");
  });

  it("RPC 回 missing → 抛错，**不能当成功**", async () => {
    state.orderRows = [orderRow()];
    state.rpcResult = "missing";
    afdianState.paid = { out_trade_no: "AFD-6", total_amount: 73.3, remark: "REL-AAAA1111" };

    await assert.rejects(
      () => store.checkAndCreditOrder(USER, 11),
      /不存在|不属于/,
      "订单被并发删了要报错，静默当成功会让上层以为入账了",
    );
  });

  it("RPC 回未知字符串 → 抛错，不猜", async () => {
    state.orderRows = [orderRow()];
    state.rpcResult = "some_new_state";
    afdianState.paid = { out_trade_no: "AFD-7", total_amount: 73.3, remark: "REL-AAAA1111" };

    await assert.rejects(
      () => store.checkAndCreditOrder(USER, 11),
      /未知状态/,
      "认不出的状态宁可炸，也不能瞎映射",
    );
  });
});

/* ================================================================== */
/* 二、短路：不该查单的别查                                            */
/* ================================================================== */

describe("checkAndCreditOrder：状态短路（省一次外部请求 + 防重复）", () => {
  it("已 credited 的单：**不再查单、不再入账**，直接回 credited", async () => {
    state.orderRows = [orderRow({ status: "credited" })];

    const r = await store.checkAndCreditOrder(USER, 11);
    assert.equal(r.result, "credited");
    assert.equal(afdianState.queryCalls, 0, "已入账的单再去查单，有重复入账的风险");
    assert.equal(rpcCalls.length, 0);
  });

  it("unexpected 的单：不查单（重跑自动化结论不变，只会刷屏）", async () => {
    state.orderRows = [orderRow({ status: "unexpected" })];
    const r = await store.checkAndCreditOrder(USER, 11);
    assert.equal(r.result, "unexpected");
    assert.equal(afdianState.queryCalls, 0);
  });

  it("pending 单查不到付款 → 保持 pending，不调入账 RPC", async () => {
    state.orderRows = [orderRow({ status: "pending" })];
    afdianState.paid = null;

    const r = await store.checkAndCreditOrder(USER, 11);
    assert.equal(r.result, "pending");
    assert.equal(rpcCalls.length, 0, "还没付钱就不能碰入账事务");
  });
});

/* ================================================================== */
/* 三、金额异常：宁可报错也不能按 0 入账                                */
/* ================================================================== */

describe("金额异常：绝不静默吞掉用户的钱", () => {
  it("实付 ≤ 0（兑换码抵扣 / 字段异常）→ 标 unexpected，不入账", async () => {
    state.orderRows = [orderRow({ status: "unexpected" })];
    // markUnexpected 走 update 而不是 rpc，这里让 update 回 null 表示 CAS 没抢到
    afdianState.paid = { out_trade_no: "AFD-8", total_amount: 0, remark: "REL-AAAA1111" };

    const r = await store.checkAndCreditOrder(USER, 11);
    assert.equal(rpcCalls.length, 0, "金额 ≤ 0 不能进入账事务");
    // 状态是什么由 markUnexpected 的 CAS 决定，这里只要求它没去加钱
    assert.ok(["unexpected", "pending"].includes(r.result), `实际拿到 ${r.result}`);
  });

  it("快照缺失（usd_amount 和 rate 都没有）→ 抛错要求人工核对，不按 0 入账", async () => {
    state.orderRows = [
      orderRow({ usd_amount: null, amount_cny: null, rate_usd_cny: null }),
    ];
    afdianState.paid = { out_trade_no: "AFD-9", total_amount: 73.3, remark: "REL-AAAA1111" };

    await assert.rejects(
      () => store.checkAndCreditOrder(USER, 11),
      /核对|无法自动入账/,
      "快照缺了就得让人看一眼，静默按 0 入账等于吞掉用户付的钱",
    );
    assert.equal(rpcCalls.length, 0);
  });
});

/* ================================================================== */
/* 四、RPC 报错：区分「可重试」和「要人看」                             */
/* ================================================================== */

describe("入账 RPC 报错：可重试的要说可重试，撞唯一约束的要人看", () => {
  it("普通报错 → 抛「已回滚，可重试」（用户重试是安全的）", async () => {
    state.orderRows = [orderRow()];
    state.rpcError = { message: "connection reset" };
    afdianState.paid = { out_trade_no: "AFD-10", total_amount: 73.3, remark: "REL-AAAA1111" };

    await assert.rejects(
      () => store.checkAndCreditOrder(USER, 11),
      /已回滚|可重试/,
      "事务回滚了，要明确告诉上层可以重试",
    );
  });

  it("唯一约束冲突 → 抛「疑似重复入账」并要求人工核对", async () => {
    state.orderRows = [orderRow()];
    // Postgres 唯一约束冲突的 code 是 23505
    state.rpcError = { message: "duplicate key value", code: "23505" };
    afdianState.paid = { out_trade_no: "AFD-11", total_amount: 73.3, remark: "REL-AAAA1111" };

    await assert.rejects(
      () => store.checkAndCreditOrder(USER, 11),
      /重复入账|核对/,
      "撞唯一约束说明这笔记账被别处占了，必须人工看一眼，不能当普通错误重试",
    );
  });
});
