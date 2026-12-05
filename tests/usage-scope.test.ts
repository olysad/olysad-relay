/**
 * src/lib/usage.ts → 用量可见范围（scope）的测试。
 *
 * 为什么值得测：2026-12-04 发现一个已经存在的漏洞——
 * 普通用户的可见范围是按「他**现存**的密钥 id 列表」筛的（`scopeFilterIds`
 * 返回 `keyIdsOfUser()`），而 `relay_usage` 里删掉密钥的记录 `key_id` 被
 * `on delete set null` 置空。后果：用户删掉一把用过的 key，
 * 那批调用记录在控制台和记录页**直接消失**；额度照扣、照常 402，
 * 但用户自己核对不了账。
 *
 * 修法：普通用户改按 `user_id` 过滤（那一列每笔都写，删 key 不影响）。
 * 这里钉住的是「范围怎么算」这一层纯逻辑，不连数据库。
 *
 * 2026-12-05 又补了第二组（`source=web`）：网页版记录的 `key_id` 恒为 null，
 * 用户选了某把密钥后按 `key_id = N` 筛，网页版用量一条都不显示，
 * 而用户以为看到的就是全部。修法是加 `?source=web` → `key_id is null`，
 * 并且和 `key_id` 互斥（同时出现 400）。
 *
 * 导入说明：usage.ts 顶层 import 了 ./supabase 和 ./config，两者都没有副作用
 * （adminClient() 懒创建、statsEnabled() 只读环境变量），导入不会连库。
 * 但 scopeFilterIds 里的 keyIdsOfUser 会查库，所以这里只用它在
 * 「不需要查库的分支」（管理员 / 指定 key_id / source=web）+ 用 mock 覆盖需要查库的分支。
 * buildScope 只在需要 getKeyById 的分支查库，`source=web` 和「互斥 400」两条
 * 都在查库之前就返回了，所以能直接调。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { applyUsageScope, buildScope, scopeFilterIds, type Scope } from "../src/lib/usage";

/** 构造一个普通用户的范围 */
function userScope(overrides: Partial<Scope> = {}): Scope {
  return { role: "user", userId: 42, keyId: null, ...overrides };
}

/** 构造一个管理员的范围 */
function adminScope(overrides: Partial<Scope> = {}): Scope {
  return { role: "admin", userId: 1, keyId: null, ...overrides };
}

describe("scopeFilterIds：普通用户按账号筛，不按密钥", () => {
  it("不带 key_id 时返回 user_id 过滤，而不是密钥 id 列表", async () => {
    // 这是漏洞的修复点：以前这里会返回 keyIdsOfUser(42)（查库），
    // 删掉的 key 查不到，那批记录就被永久隐藏了。
    const ids = await scopeFilterIds(userScope());
    assert.deepEqual(ids, { column: "user_id", value: 42 });
  });

  it("删光所有密钥之后，范围仍然成立（不再依赖有没有 key）", async () => {
    // 关键回归：老实现在一把 key 都没有时返回空数组 → 记录页直接「空」。
    // 新实现不看密钥表，所以照样返回 user_id 条件。
    const ids = await scopeFilterIds(userScope({ userId: 7 }));
    assert.deepEqual(ids, { column: "user_id", value: 7 });
  });

  it("带了 key_id 时仍然只看那一把（保持原有语义）", async () => {
    const ids = await scopeFilterIds(userScope({ keyId: 9 }));
    assert.deepEqual(ids, { column: "key_id", value: 9 });
  });
});

describe("scopeFilterIds：管理员不受影响", () => {
  it("不带 key_id 时看全部", async () => {
    assert.equal(await scopeFilterIds(adminScope()), "all");
  });

  it("带 key_id 时只看那一把", async () => {
    const ids = await scopeFilterIds(adminScope({ keyId: 5 }));
    assert.deepEqual(ids, { column: "key_id", value: 5 });
  });
});

describe("applyUsageScope：把范围套到查询上", () => {
  /** 假的查询构造器：只记录被调用了哪个方法、参数是什么 */
  function fakeQuery() {
    const calls: string[] = [];
    const q = {
      calls,
      eq(col: string, v: unknown) {
        calls.push(`eq(${col},${v})`);
        return q;
      },
      in(col: string, v: unknown) {
        calls.push(`in(${col},${JSON.stringify(v)})`);
        return q;
      },
      lt(col: string, v: unknown) {
        calls.push(`lt(${col},${v})`);
        return q;
      },
      is(col: string, v: unknown) {
        calls.push(`is(${col},${v})`);
        return q;
      },
    };
    return q;
  }

  it("按 user_id 过滤时，条件落在 user_id 上", () => {
    const q = fakeQuery();
    applyUsageScope(q, { column: "user_id", value: 42 });
    assert.deepEqual(q.calls, ["eq(user_id,42)"]);
  });

  it("按 key_id 过滤时，条件落在 key_id 上", () => {
    const q = fakeQuery();
    applyUsageScope(q, { column: "key_id", value: 9 });
    assert.deepEqual(q.calls, ["eq(key_id,9)"]);
  });

  it("旧数组形态（兼容）仍然走 in()", () => {
    const q = fakeQuery();
    applyUsageScope(q, [1, 2, 3]);
    assert.deepEqual(q.calls, ["in(key_id,[1,2,3])"]);
  });

  it("空数组是恒假条件，不是放行", () => {
    // 这条是老实现就有的保护：一把 key 都没有时不能让查询变成「不加条件」，
    // 否则普通用户会看到全站记录。改成 user_id 之后普通用户用不到空数组了，
    // 但管理员 / 其它调用方仍可能传进来，保护不能丢。
    const q = fakeQuery();
    applyUsageScope(q, []);
    assert.deepEqual(q.calls, ["lt(id,0)"]);
  });

  it("all 不加任何条件", () => {
    const q = fakeQuery();
    applyUsageScope(q, "all");
    assert.deepEqual(q.calls, []);
  });

  it("value 为 null（网页版）走 is()，不是 eq()", () => {
    // 这是 null 分支的关键：PostgREST 里 `eq("key_id", null)` 生成的是
    // `key_id=eq.null`，一条都匹配不上（**静默空结果**，比报错更难发现）。
    // 网页版筛选必须走 `key_id is null`。

    const q = fakeQuery();
    applyUsageScope(q, { column: "key_id", value: null });
    assert.deepEqual(q.calls, ["is(key_id,null)"]);
  });

  it("等值 0 的 key_id 不会被当成 null", () => {
    // 用 `if (!ids.value)` 偷懒会把这个分支带进 is(null)。key_id 正常都是正数，
    // 但防御性写法不能被真值判断污染——类型上就是 number | null，判 null 就只判 null。
    const q = fakeQuery();
    applyUsageScope(q, { column: "key_id", value: 0 });
    assert.deepEqual(q.calls, ["eq(key_id,0)"]);
  });

  it("andUser 与主条件同时挂上，两个条件都在（顺序：主条件 → user_id）", () => {
    // 这是越权修复的关键断言：两个条件必须**都**挂到同一个构造器上。
    // 链式构造器每步返回自身，只返回一个条件 = 少挂一个 = 越权（只 key_id is null）
    // 或筛选失效（只 eq user_id）。assert.deepEqual 对数组要求完全一致，多一个少一个都挂。
    const q = fakeQuery();
    applyUsageScope(q, { column: "key_id", value: null, andUser: 42 });
    assert.deepEqual(q.calls, ["is(key_id,null)", "eq(user_id,42)"]);
  });

  it("andUser 与 eq 主条件组合也能同时生效", () => {
    const q = fakeQuery();
    applyUsageScope(q, { column: "user_id", value: 7, andUser: 42 });
    assert.deepEqual(q.calls, ["eq(user_id,7)", "eq(user_id,42)"]);
  });

  it("andUser 为 null / 不传时不额外加条件", () => {
    // 管理员路径和其余分支都走这个形态，不能凭空多一个 `user_id is null`
    // （那会把管理员筛成只剩老记录）。
    const a = fakeQuery();
    applyUsageScope(a, { column: "key_id", value: null, andUser: null });
    assert.deepEqual(a.calls, ["is(key_id,null)"]);
    const b = fakeQuery();
    applyUsageScope(b, { column: "key_id", value: 9, andUser: undefined });
    assert.deepEqual(b.calls, ["eq(key_id,9)"]);
  });
});

describe("scopeFilterIds：source=web 只看网页版（2026-12-05 修的展示漏洞）", () => {
  it("普通用户选「网页版」→ key_id is null **外加** AND user_id（越权修复）", async () => {
    // 2026-12-05 线上实测：`key_id is null` 的行 76 条，其中 64 条是全局令牌时代的
    // 老记录（key_id 与 user_id 双 null）。只按 key_id is null 筛，普通用户会看到
    // 那 64 条**不属于他的**记录——越权。所以普通用户必须再 AND 自己的 user_id。
    const ids = await scopeFilterIds(userScope({ source: "web" }));
    assert.deepEqual(ids, { column: "key_id", value: null, andUser: 42 });
  });

  it("管理员选「网页版」只有 key_id is null，不加 user_id", async () => {
    // 管理员本来就该看全部，包括那些分不清是谁的老记录；给他加 user_id 反而会
    // 把网页版记录筛成空的（网页版记录的 user_id 是本人，但管理员默认没这层概念）。
    const ids = await scopeFilterIds(adminScope({ source: "web" }));
    assert.deepEqual(ids, { column: "key_id", value: null });
    assert.equal("andUser" in (ids as object), false);
  });

  it("普通用户默认（不带 source）仍然按 user_id，网页版筛选不是默认", async () => {
    // 防回归：source 的默认值必须是 null/undefined，不能默认成 web。
    assert.deepEqual(await scopeFilterIds(userScope()), { column: "user_id", value: 42 });
    assert.deepEqual(await scopeFilterIds(userScope({ source: null })), { column: "user_id", value: 42 });
  });

  it("普通用户按具体密钥筛时也不带 andUser（那是另一条分支）", async () => {
    assert.deepEqual(await scopeFilterIds(userScope({ keyId: 9 })), { column: "key_id", value: 9 });
  });
});

describe("真数据语义：普通用户选网页版看不到别人的老记录", () => {
  /**
   * 用线上那批真实形状的行跑一遍筛选，证明越权确实被堵住。
   *
   * 行形状照线上核实过的数据：
   *   - 网页版记录：key_id = null，user_id = 本人
   *   - 全局令牌时代的老记录：key_id = null，user_id = null（线上 64 条）
   *   - API 调用：key_id = 某把，user_id = 本人
   */
  const rows = [
    { id: 1, key_id: null, user_id: 7 },
    { id: 2, key_id: null, user_id: 7 },
    { id: 3, key_id: null, user_id: null },
    { id: 4, key_id: null, user_id: 8 },
    { id: 5, key_id: 11, user_id: 7 },
  ];
  type Row = (typeof rows)[number];
  type Cond = (r: Row) => boolean;

  /** 极简 PostgREST 模拟：applyUsageScope 挂上哪些条件，就按哪些条件逐行判 */
  function query(conds: Cond[]) {
    const q = {
      eq(column: string, value: unknown) {
        conds.push((r) => (r as unknown as Record<string, unknown>)[column] === value);
        return q;
      },
      is(column: string, value: unknown) {
        conds.push((r) => value === null && (r as unknown as Record<string, unknown>)[column] === null);
        return q;
      },
      in(column: string, values: unknown[]) {
        conds.push((r) => values.includes((r as unknown as Record<string, unknown>)[column]));
        return q;
      },
      lt(column: string, value: unknown) {
        conds.push((r) => Number((r as unknown as Record<string, unknown>)[column]) < Number(value));
        return q;
      },
    };
    return q;
  }

  /** 模拟一次 select：返回命中的行 */
  function select(ids: import("../src/lib/usage").UsageScopeFilter): number[] {
    const conds: Cond[] = [];
    applyUsageScope(query(conds), ids);
    return rows.filter((r) => conds.every((c) => c(r))).map((r) => r.id);
  }

  it("普通用户 7 选「网页版」→ 只看到自己的 2 条，看不到 user_id=null 的老记录", async () => {
    const ids = await scopeFilterIds(userScope({ userId: 7, source: "web" }));
    assert.deepEqual(select(ids), [1, 2], "只该命中 user7 自己的网页版记录；id=3（老记录）和 id=4（user8）都不许出现");
  });

  it("越权回归：不加 andUser 时确实会带出老记录（证明这个测试真的能抓到 bug）", () => {
    // 这里故意手写修复前的那种筛选（只有 is key_id null），验证上面的测试不是空转：
    // 少了 andUser 就会命中 id=3，正是 lead 在线上查到的那 64 条越权记录。
    assert.deepEqual(select({ column: "key_id", value: null }), [1, 2, 3, 4]);
  });

  it("管理员选「网页版」→ 看到所有 key_id is null 的记录（含分不清归属的老记录）", async () => {
    const ids = await scopeFilterIds(adminScope({ source: "web" }));
    assert.deepEqual(select(ids), [1, 2, 3, 4]);
  });

  it("普通用户 7 默认视图（不带 source）→ 全部属于他的记录，行为不能变", async () => {
    const ids = await scopeFilterIds(userScope({ userId: 7 }));
    assert.deepEqual(select(ids), [1, 2, 5]);
  });

  it("网页版 + 单密钥 = 默认视图（验收标准：三者之和 = 账号总额）", async () => {
    const all = select(await scopeFilterIds(userScope({ userId: 7 })));
    const web = select(await scopeFilterIds(userScope({ userId: 7, source: "web" })));
    const key = select(await scopeFilterIds(userScope({ userId: 7, keyId: 11 })));
    assert.deepEqual([...web, ...key].sort(), all, "网页版 + 单密钥正好覆盖默认视图，不重不漏");
    assert.equal(all.length, web.length + key.length);
  });
});

describe("buildScope：source=web 的解析与互斥", () => {
  const user = { id: 42, role: "user" as const };

  it("source=web 直接成立，scope 上带 source，keyId 为 null", async () => {
    const r = await buildScope(user, null, "web");
    assert.equal(r.ok, true);
    assert.ok(r.ok);
    assert.equal(r.scope.source, "web");
    assert.equal(r.scope.keyId, null);
    assert.equal(r.scope.userId, 42);
  });

  it("管理员同样可以用 source=web，但角色照旧是 admin", async () => {
    const r = await buildScope({ id: 1, role: "admin" }, null, "web");
    assert.ok(r.ok);
    assert.equal(r.scope.role, "admin");
    assert.equal(r.scope.source, "web");
  });

  it("source=web 与 key_id 同时出现 → 400（互斥）", async () => {
    // 一把具体的密钥不可能是「网页版」，两者语义互斥。这里必须在查询密钥之前就拒绝，
    // 所以传一个不存在的 key_id 也应当是 400 而不是 404（说明根本没去查库）。
    const r = await buildScope(user, 999, "web");
    assert.equal(r.ok, false);
    assert.ok(!r.ok);
    assert.equal(r.status, 400);
  });

  it("认不出来的 source 一律 400，不静默忽略", async () => {
    // 静默忽略比报错更糟：前端以为筛上了，看到的其实是全部记录。
    for (const bad of ["api", "WEB", "key", " "]) {
      const r = await buildScope(user, null, bad);
      assert.equal(r.ok, false, bad);
      assert.ok(!r.ok);
      assert.equal(r.status, 400);
    }
  });

  it("带了 source=web 时顺便传非法 key_id 仍是 400（互斥先判）", async () => {
    const r = await buildScope(user, "not-a-number" as unknown as number, "web");
    assert.ok(!r.ok);
    assert.equal(r.status, 400);
  });

  it("不传 source 时行为和以前一致（keyId=null → 范围内全部）", async () => {
    const r = await buildScope(user, null);
    assert.ok(r.ok);
    assert.equal(r.scope.keyId, null);
    assert.equal(r.scope.source, undefined);
  });
});

/*
 * ---------------- 翻页到底（2026-12-05 修的截断 bug）----------------
 *
 * 背景：Supabase PostgREST 的 max-rows 默认 1000，以前 loadStats 写 `.limit(5000)`，
 * 实际最多拿回 1000 行，**超出的静默丢弃**，调用次数 / token / 金额全部偏小且不报错。
 * 现在改成照 quota.ts 那样翻页到底。
 *
 * 怎么在测试里验证：**起一个子进程**跑真的 loadStats，把 globalThis.fetch 换成假 PostgREST。
 *
 * 为什么必须换成子进程：usage.ts 静态 import 了 ./supabase，./supabase 在**模块求值那一刻**
 * 就把 SUPABASE_URL / SERVICE_KEY 读成常量，而 adminClient() 要求 URL 非空才会建客户端。
 * 在当前进程里已经晚了——本文件顶部的 `import ... from "../src/lib/usage"` 早就把
 * 整条链求值完了（Node 的 --experimental-strip-types 会把静态 import 提前绑定），
 * 测试里再 `process.env.X = ...` 读到的还是空串（实测：createClient 直接抛 supabaseUrl is required）。
 * 子进程里环境变量先设、再 import，就没有这个问题；顺带还能用最简单的
 * 「替换 globalThis.fetch」来假造 PostgREST，不用去动模块解析。
 *
 * Supabase SDK 会把 `.range(from, to)` 翻译成查询串上的 `offset` / `limit`
 * （实测 2.119：URL 里是 ?offset=1000&limit=1000，**不**发 Range 头），
 * 假服务器按这两个参数切页，并按 maxRows 模拟 max-rows 的静默截断——
 * 这一层不模拟，测试就对 bug 无感了。
 */
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 子进程脚本：设假 env → 假 fetch → 跑 loadStats → 打印一行 JSON */
const PAGING_SCRIPT = `
process.env.SUPABASE_URL = "https://fake.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-key";

const [total, maxRows] = process.argv.slice(1).map(Number);
const { loadStats } = await import(${JSON.stringify(PROJECT_ROOT + "/src/lib/usage.ts")});

const row = () => ({
  created_at: new Date().toISOString(), path: "/v1/chat/completions", model: "m", status: 200,
  prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, duration_ms: 10,
  client_ip: "127.0.0.1", cost_usd: 1, cost_kind: "priced",
  settled_at: new Date().toISOString(), key_id: null,
});
const rows = Array.from({ length: total }, row);
const offsets = [];
globalThis.fetch = async (input) => {
  const u = new URL(String(input));
  const from = Number(u.searchParams.get("offset") ?? 0);
  const want = Number(u.searchParams.get("limit") ?? maxRows);
  offsets.push(from);
  const size = Math.min(want, maxRows);
  return new Response(JSON.stringify(rows.slice(from, from + Math.max(size, 0))), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

const s = await loadStats({ role: "admin", userId: 1, keyId: null }, 7);
console.log(JSON.stringify({ calls: s.total_calls, cost: s.total_cost_usd, offsets }));
`;

/** 跑一次子进程，返回 { calls, cost, offsets } */
function runPaging(total: number, maxRows: number): { calls: number; cost: number; offsets: number[] } {
  const r = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--import",
      "./tests/register-ts.mjs",
      "--input-type=module",
      "-e",
      PAGING_SCRIPT,
      String(total),
      String(maxRows),
    ],
    { cwd: PROJECT_ROOT, encoding: "utf8" },
  );
  assert.equal(r.status, 0, `子进程失败：${r.stderr}`);
  const line = r.stdout.trim().split("\n").filter(Boolean).pop() ?? "";
  return JSON.parse(line) as { calls: number; cost: number; offsets: number[] };
}

describe("loadStats：翻页到底，不被 max-rows 静默截断", () => {
  it("1200 条记录全部算进统计（以前只拿到 1000 条）", () => {
    const r = runPaging(1200, 1000);
    assert.equal(r.calls, 1200, "总次数必须是 1200，截断时只有 1000");
    assert.equal(r.cost, 1200, "金额也必须全算上");
    // 翻页轨迹：0 → 1000 → 1200（拿到空页才停）。以前只有一页 0。
    assert.deepEqual(r.offsets, [0, 1000, 1200]);
  });

  it("max-rows 比页大小还小时也不跳行（前进量按实际行数）", () => {
    // 服务端每次只给 300 行、客户端按 1000 去要：
    // 写死 `from += 1000` 会跳过 301..1000 那一段，静默漏数
    const r = runPaging(701, 300);
    assert.equal(r.calls, 701);
    assert.deepEqual(r.offsets, [0, 300, 600, 701]);
  });

  it("结束条件是空页，不是「这页不满」——正好整页时仍要再翻一页确认", () => {
    // 1000 条、max-rows 1000：第一页正好满，必须再查一次空的 1000 才收工。
    // 若改成「rows.length < PAGE_SIZE 就停」，max-rows 哪天比 1000 小就会在第一页误判读完。
    const r = runPaging(1000, 1000);
    assert.equal(r.calls, 1000);
    assert.deepEqual(r.offsets, [0, 1000]);
  });
});
