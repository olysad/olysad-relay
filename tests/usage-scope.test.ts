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
 * 导入说明：usage.ts 顶层 import 了 ./supabase 和 ./config，两者都没有副作用
 * （adminClient() 懒创建、statsEnabled() 只读环境变量），导入不会连库。
 * 但 scopeFilterIds 里的 keyIdsOfUser 会查库，所以这里只用它在
 * 「不需要查库的分支」（管理员 / 指定 key_id）+ 用 mock 覆盖需要查库的分支。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { applyUsageScope, scopeFilterIds, type Scope } from "../src/lib/usage";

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
});
