/**
 * `loadStats()` 的 `recent` 必须带出密钥前缀——不然控制台全显示「网页版」。
 *
 * ## 为什么值得单独一个文件
 *
 * 2026-12-11 的真实 bug：控制台「用量信息」下面的调用记录**每一条都显示「网页版」**，
 * 而「全部记录」页却正常显示 `sk-oly-xxxx`。
 *
 * 根因不是数据错、也不是前端判断错：`fetchStatsRows` 的 select 里明明带了 `key_id`，
 * 但 `loadStats()` 构造 `recent` 时**没把它取出来、也没去查 `key_prefix`**，
 * 于是前端拿到 `key_prefix: undefined`，而前端「空前缀 = 网页版」这个判断本身是对的。
 *
 * 前端那条判断（`keyCell`）是对的，漏的是中间这一段。现有 `usage.test.ts` 只测
 * `usageFromJson` 纯函数，`loadStats` 这条路径**一行覆盖都没有**——
 * 所以这个 bug 能一路溜到线上。
 *
 * ## 怎么测的（**不连数据库**）
 *
 * 照抄 `tests/chat-store.test.ts` 的手法：用 `module.registerHooks` 把
 * `src/lib/supabase.ts` 换成一个记录版假客户端，`usage.ts` 一行不改照常跑。
 *
 * 关键断言不是「函数返回了对象」，而是**结果里那两列到底有没有值**：
 * 有密钥的调用必须带着 `key_prefix`，只有真的没带密钥的才是 null。
 */
import { before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

/* ------------------------------------------------------------------ */
/* 1. 记录版假 Supabase 客户端                                         */
/* ------------------------------------------------------------------ */

interface RecordedCall {
  table: string;
  ops: string[];
  args: unknown[][];
}

interface FakeResult {
  data?: unknown;
  error?: { message: string } | null;
  count?: number | null;
}

const state = {
  calls: [] as RecordedCall[],
  /** 按顺序消费：每次链式调用 await 时取走一个结果 */
  results: [] as FakeResult[],
};

function resetState(): void {
  state.calls = [];
  state.results = [];
}

function fakeQuery(table: string) {
  const call: RecordedCall = { table, ops: [], args: [] };
  state.calls.push(call);

  const record = (op: string) => {
    return (...args: unknown[]) => {
      call.ops.push(op);
      call.args.push(args);
      return builder;
    };
  };

  const builder: Record<string, unknown> & PromiseLike<FakeResult> = {
    select: record("select"),
    insert: record("insert"),
    update: record("update"),
    delete: record("delete"),
    eq: record("eq"),
    neq: record("neq"),
    gte: record("gte"),
    in: record("in"),
    order: record("order"),
    range: record("range"),
    limit: record("limit"),
    maybeSingle: record("maybeSingle"),
    single: record("single"),
    then<R1 = FakeResult, R2 = never>(
      onFulfilled?: ((value: FakeResult) => R1 | PromiseLike<R1>) | null,
      onRejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
    ): PromiseLike<R1 | R2> {
      /*
       * **必须尊重 `.range(from, to)`**，不能每次回全量。
       *
       * `fetchStatsRows` 是「翻页直到某页不足 STATS_PAGE_SIZE(1000)」的循环。
       * 假客户端若无视 range 一直回全部行，那个循环永远退不出去（行数不变），
       * 一路撞到 STATS_HARD_CAP 才停——测试会慢到秒级，而且拿到的是重复数据。
       * 第一次写这个文件时就踩了：3 行的用例断言出 10 行。
       */
      const rangeArgs = call.args[call.ops.indexOf("range")];
      const rows = (table === "relay_keys" ? keyRows : usageRows) as unknown[];
      let data: unknown = rows;
      if (call.ops.includes("range") && Array.isArray(rangeArgs)) {
        const from = Number(rangeArgs[0]);
        const to = Number(rangeArgs[1]);
        data = rows.slice(from, to + 1);
      }
      const result: FakeResult = { data, error: null };
      return Promise.resolve(result).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

/* ------------------------------------------------------------------ */
/* 2. 注册加载钩子                                                     */
/* ------------------------------------------------------------------ */

const FAKE_SUPABASE = "stats-key-prefix-fake-supabase";
const hooks = { active: false };

/** 导入要用的结果行（`relay_usage` 的一行，只列被测路径会读到的列） */
let usageRows: Record<string, unknown>[] = [];
/** `relay_keys` 里存在的密钥（id → key_prefix） */
let keyRows: { id: number; key_prefix: string }[] = [];

function registerFakeClient(): void {
  registerHooks({
    resolve(specifier, context, next) {
      if (!hooks.active) return next(specifier, context);
      if (specifier === "./supabase" || specifier === "@/lib/supabase") {
        return { url: FAKE_SUPABASE, shortCircuit: true };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (hooks.active && url === FAKE_SUPABASE) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
export function adminClient() {
  return globalThis.__statsKeyFake.adminClient();
}`,
        };
      }
      return next(url, context);
    },
  });
}

/* ------------------------------------------------------------------ */
/* 3. 导入被测模块                                                     */
/* ------------------------------------------------------------------ */

type Usage = typeof import("../src/lib/usage");
let usage: Usage;

before(async () => {
  (globalThis as unknown as { __statsKeyFake: unknown }).__statsKeyFake = {
    adminClient: () => ({
      from: (table: string) => fakeQuery(table),
    }),
  };
  registerFakeClient();
  hooks.active = true;
  usage = await import("../src/lib/usage");
});

beforeEach(() => {
  resetState();
  usageRows = [];
  keyRows = [];
});

/* ================================================================== */
/* 一、回归：recent 必须带出密钥前缀                                  */
/* ================================================================== */

describe("loadStats().recent：密钥前缀（2026-12-11 bug 的回归）", () => {
  it("带密钥的调用：recent 里有 key_id 和 key_prefix，不是 null", async () => {
    // 一把真实存在、用过的密钥
    const keyId = 42;
    keyRows = [{ id: keyId, key_prefix: "sk-oly-abcd12" }];
    usageRows = [
      {
        created_at: "2026-12-11T01:00:00Z",
        path: "/v1/chat/completions",
        model: "gpt-4o-mini",
        status: 200,
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
        duration_ms: 1200,
        client_ip: "1.2.3.4",
        cost_usd: 0.001,
        cost_kind: "actual",
        settled_at: "2026-12-11T01:00:05Z",
        key_id: keyId,
      },
    ];

    const s = await usage.loadStats({ role: "user", userId: 7 } as never, 7);
    const row = s.recent[0]!;

    // 这条就是 bug 的核心：以前 key_prefix 是 undefined，前端一律渲染成「网页版」
    assert.equal(row.key_id, keyId, "key_id 必须带出来，不能是 null/undefined");
    assert.equal(row.key_prefix, "sk-oly-abcd12", "有密钥的调用必须带上前缀");
  });

  it("没带密钥的调用（网页版）：key_id 与 key_prefix 都是 null", async () => {
    keyRows = [{ id: 42, key_prefix: "sk-oly-abcd12" }];
    usageRows = [
      {
        created_at: "2026-12-11T01:00:00Z",
        path: "/v1/chat/completions",
        model: "gpt-4o-mini",
        status: 200,
        prompt_tokens: 1,
        completion_tokens: 1,
        total_tokens: 2,
        duration_ms: 100,
        client_ip: "1.2.3.4",
        cost_usd: 0.0001,
        cost_kind: "actual",
        settled_at: null,
        key_id: null, // ← 网页版：真的没带密钥
      },
    ];

    const s = await usage.loadStats({ role: "user", userId: 7 } as never, 7);
    const row = s.recent[0]!;
    assert.equal(row.key_id, null);
    assert.equal(row.key_prefix, null);
  });

  it("同一个页面里两种都有：各归各的，不能串", async () => {
    // 这一条防的是「查前缀时拿错了 key_id」——比如把整页所有 id 混在一起后
    // 按位置对应，行数一变就错位。每行必须按自己的 key_id 取前缀。
    keyRows = [
      { id: 1, key_prefix: "sk-oly-one111" },
      { id: 2, key_prefix: "sk-oly-two222" },
    ];
    const base = {
      path: "/v1/chat/completions",
      model: "gpt-4o-mini",
      status: 200,
      prompt_tokens: 1,
      completion_tokens: 1,
      total_tokens: 2,
      duration_ms: 100,
      client_ip: null,
      cost_usd: 0.0001,
      cost_kind: "actual",
      settled_at: null,
    };
    usageRows = [
      { ...base, created_at: "2026-12-11T03:00:00Z", key_id: 1 },
      { ...base, created_at: "2026-12-11T02:00:00Z", key_id: null },
      { ...base, created_at: "2026-12-11T01:00:00Z", key_id: 2 },
    ];

    const s = await usage.loadStats({ role: "user", userId: 7 } as never, 7);
    assert.equal(s.recent.length, 3);
    assert.equal(s.recent[0]!.key_prefix, "sk-oly-one111");
    assert.equal(s.recent[1]!.key_prefix, null, "网页版那条要保持 null");
    assert.equal(s.recent[2]!.key_prefix, "sk-oly-two222");
  });

  it("密钥已被删除：前缀查不到，退化成 null（和记录页同一取舍）", async () => {
    // key_id 指向一把已经不存在的密钥：relay_keys 里查无此 id
    keyRows = [];
    usageRows = [
      {
        created_at: "2026-12-11T01:00:00Z",
        path: "/v1/chat/completions",
        model: "gpt-4o-mini",
        status: 200,
        prompt_tokens: 1,
        completion_tokens: 1,
        total_tokens: 2,
        duration_ms: 100,
        client_ip: null,
        cost_usd: 0.0001,
        cost_kind: "actual",
        settled_at: null,
        key_id: 999,
      },
    ];

    const s = await usage.loadStats({ role: "user", userId: 7 } as never, 7);
    const row = s.recent[0]!;
    // 前端会把这条也显示成「网页版」——这是已知的取舍，不是回归目标
    assert.equal(row.key_id, 999, "key_id 本身要留着，将来想区分「已删除的密钥」时用得上");
    assert.equal(row.key_prefix, null);
  });
});
