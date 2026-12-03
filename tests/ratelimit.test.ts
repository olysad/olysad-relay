/**
 * src/lib/ratelimit.ts → hitLoginRateLimit 的双桶限流测试。
 *
 * 为什么补这份测试（2026-12-03 真实事故）：
 *   那天一个 IP（42.48.78.159）用 admin / root / olysad / test / demo / relay /
 *   administrator 这些通用名轮着刷了 250+ 次登录，**每一个用户名都没到 20 次/5 分钟**，
 *   所以原来「只按用户名」的限流一次都没触发——攻击持续了 8 分钟以上。
 *   那时整个 tests/ 目录里**没有任何限流测试**，这个缺口就是没被发现的原因之一。
 *
 * 这里钉住的正是那个缺口：**换用户名不能绕过 IP 桶**。
 * 谁要是把 hitLoginRateLimit 改回「先超用户名就 return、不给 IP 桶计数」，
 * 下面「轮着名字刷 30 次」那条会立刻失败。
 *
 * 导入链说明：ratelimit.ts 顶层 import 了 ./config 和 ./supabase，两者顶层都没有副作用
 * （adminClient() 懒创建），导入不会连数据库。本测试只调进程内计数的 hitLoginRateLimit，
 * 不触发任何网络请求。
 *
 * 每个用例前都 resetRateLimits()，避免桶串味——限流的桶是模块级全局状态。
 */
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import { hitLoginRateLimit, resetRateLimits } from "../src/lib/ratelimit";

const LIMIT = 5;
const WINDOW = 60_000;

beforeEach(() => {
  resetRateLimits();
});

describe("hitLoginRateLimit：正常放行", () => {
  it("同一用户名 + 同一 IP，在额度内一直放行", () => {
    for (let i = 0; i < LIMIT; i++) {
      const r = hitLoginRateLimit("alice", "1.1.1.1", LIMIT, WINDOW);
      assert.equal(r.allowed, true, `第 ${i + 1} 次应该放行`);
      assert.equal(r.blockedBy, null);
      assert.ok(r.resetInSeconds > 0, "窗口还有剩余时间");
    }
  });

  it("不同用户名、不同 IP 各算各的额度", () => {
    for (let i = 0; i < LIMIT; i++) {
      assert.equal(hitLoginRateLimit("alice", "1.1.1.1", LIMIT, WINDOW).allowed, true);
    }
    // alice@1.1.1.1 已经打满，但 bob@2.2.2.2 是全新的两条桶
    assert.equal(hitLoginRateLimit("bob", "2.2.2.2", LIMIT, WINDOW).allowed, true);
  });
});

describe("hitLoginRateLimit：用户名桶超限", () => {
  it("同一用户名被同一个 IP 打满后拒绝，blockedBy=username", () => {
    for (let i = 0; i < LIMIT; i++) hitLoginRateLimit("alice", "1.1.1.1", LIMIT, WINDOW);
    const r = hitLoginRateLimit("alice", "1.1.1.1", LIMIT, WINDOW);
    assert.equal(r.allowed, false);
    // 两个桶同时到顶时先报用户名桶（判定顺序固定，便于日志定位）
    assert.equal(r.blockedBy, "username");
    assert.ok(r.resetInSeconds >= 1, "Retry-After 至少 1 秒");
  });

  it("大小写变体算同一个用户名桶（调用方已归一化后传进来）", () => {
    for (let i = 0; i < LIMIT; i++) hitLoginRateLimit("alice", "1.1.1.1", LIMIT, WINDOW);
    // 函数内部对 username 做 toLowerCase，所以传 "Alice" 也命中 alice 的桶
    const r = hitLoginRateLimit("Alice", "2.2.2.2", LIMIT, WINDOW);
    assert.equal(r.allowed, false);
    assert.equal(r.blockedBy, "username");
  });
});

describe("hitLoginRateLimit：IP 桶（本次修补的核心）", () => {
  it("★同一个 IP 换着用户名刷，必须在 IP 桶被拦", () => {
    // 模拟 2026-12-03 那次攻击：一个 IP，每个用户名只打 1 次，共打 LIMIT+5 个名字。
    // 只按用户名限流的话这里**永远不会被拦**（每个名字才 1 次）。
    const ip = "42.48.78.159";
    let blockedAt = -1;
    for (let i = 0; i < LIMIT + 5; i++) {
      const r = hitLoginRateLimit(`user${i}`, ip, LIMIT, WINDOW);
      if (!r.allowed) {
        blockedAt = i;
        assert.equal(r.blockedBy, "ip", "应该被 IP 桶拦下，而不是用户名桶");
        break;
      }
    }
    // 前 LIMIT 次放行，第 LIMIT+1 次（下标 LIMIT）被拦
    assert.equal(blockedAt, LIMIT, "换名字不能绕过 IP 桶：第 6 次就必须被拒");
  });

  it("★不同 IP 打同一个用户名，用户名桶仍然生效（IP 桶不能替代用户名桶）", () => {
    for (let i = 0; i < LIMIT; i++) {
      // 每次都换 IP，所以 IP 桶各自都是 1，只有用户名桶在累加
      const r = hitLoginRateLimit("admin", `10.0.0.${i}`, LIMIT, WINDOW);
      assert.equal(r.allowed, true, `第 ${i + 1} 次不同 IP 应该放行`);
    }
    const r = hitLoginRateLimit("admin", "10.0.0.99", LIMIT, WINDOW);
    assert.equal(r.allowed, false, "同一用户名即便换 IP 也要被拦");
    assert.equal(r.blockedBy, "username");
  });

  it("★用户名的空名字轮换不能绕过 IP 桶（复现 2026-12-03 的真实攻击）", () => {
    const ip = "42.48.78.159";
    // 真实攻击长这样：一个 IP，每个用户名只试 1~2 次，轮着换通用名，
    // 靠「每个名字都不到 20 次」把只按用户名限流的旧实现完全绕过。
    // 这里用 LIMIT=5：前 5 个名字放行，第 6 个新名字必须被 IP 桶拦下。
    const blocked = [];
    for (let i = 0; i < LIMIT + 3; i++) {
      const r = hitLoginRateLimit(`common-name-${i}`, ip, LIMIT, WINDOW);
      if (!r.allowed) blocked.push({ i, blockedBy: r.blockedBy });
    }
    assert.ok(blocked.length >= 3, "换名字必须被拦住，不能一路放行");
    assert.equal(blocked[0]!.i, LIMIT, `第 ${LIMIT + 1} 次就该被拒`);
    // 拦它的必须解释成 IP 桶（每个名字都是新的，用户名桶不可能超）
    assert.ok(
      blocked.every((b) => b.blockedBy === "ip"),
      "新用户名只能被 IP 桶拦，blockedBy 必须是 ip",
    );
  });

  it("★被用户名桶拒绝时，IP 桶照样计数（先计数后判断的硬证据）", () => {
    // 这是全套测试里**唯一**能区分「先计数后判断」和「先超就 return」的用例。
    //
    // 为什么别的写法区分不出来：hitRateLimitMemory 超限后**不再累加**
    // （count >= limit 就直接 return false，不 ++），所以一旦某个桶到顶，
    // 后续无论计不计数，看到的都是「一直超限」——两种实现表现一致。
    //
    // 真正的差别出现在「用户名桶已超、但 IP 桶还没满」的那一刻：
    // 若此时提前 return、不给 IP 桶计数，攻击者就找到了一个**永不计数的 IP**，
    // 从这场比赛的第 LIMIT 次之后，每换一个名字都能多白打 LIMIT 次。
    //
    // 构造：limit=3。先用 3 个不同 IP 各打 1 次把 victim 的用户名桶打满
    // （此时任何 IP 的 IP 桶都只有 1 次，远未到顶）。
    const L = 3;
    for (let i = 0; i < L; i++) {
      hitLoginRateLimit("victim", `seed-ip-${i}`, L, WINDOW);
    }
    // 从一次都没用过的 fresh-ip 来试 victim：被用户名桶拒（IP 桶是空的）
    const first = hitLoginRateLimit("victim", "fresh-ip", L, WINDOW);
    assert.equal(first.allowed, false);
    assert.equal(first.blockedBy, "username");

    // 这次被拒的请求**必须**给 fresh-ip 的 IP 桶计 1 次。
    // 于是换名字再打，只有前 L-1 次能过（IP 桶从 1 涨到 L），第 L 次被 IP 桶拦。
    // 若实现提前 return（不计数），这里会白白多放 1 次——下面断言就会失败。
    const outcomes = [];
    for (let i = 0; i < L; i++) {
      outcomes.push(hitLoginRateLimit(`fresh-name-${i}`, "fresh-ip", L, WINDOW).allowed);
    }
    assert.deepEqual(
      outcomes,
      [true, true, false],
      "fresh-ip 已因 victim 那次被计 1 次：换名字只该放 L-1=2 次，第 3 次被 IP 桶拦",
    );
  });
});

describe("hitLoginRateLimit：边界情况", () => {
  it("IP 为 null 时只按用户名限流，不因取不到 IP 就锁死所有人", () => {
    for (let i = 0; i < LIMIT; i++) {
      assert.equal(hitLoginRateLimit("alice", null, LIMIT, WINDOW).allowed, true);
    }
    const r = hitLoginRateLimit("alice", null, LIMIT, WINDOW);
    assert.equal(r.allowed, false);
    assert.equal(r.blockedBy, "username");
  });

  it("空用户名不进用户名桶，但 IP 桶照常计数", () => {
    const ip = "42.48.78.159";
    for (let i = 0; i < LIMIT; i++) {
      assert.equal(hitLoginRateLimit("", ip, LIMIT, WINDOW).allowed, true);
    }
    // 空用户名没有用户名桶，所以是 IP 桶先到顶
    const r = hitLoginRateLimit("", ip, LIMIT, WINDOW);
    assert.equal(r.allowed, false);
    assert.equal(r.blockedBy, "ip");
  });

  it("用户名和 IP 都为空：用户名桶不存在、IP 桶也不存在 → 永远放行", () => {
    // 这是防御性行为：两个键都拿不到时不拒绝，避免「取不到 IP 就全站锁死」。
    // 真实路由里 username 为空会直接走登录失败的 401，不会到这里空转。
    for (let i = 0; i < LIMIT + 3; i++) {
      const r = hitLoginRateLimit("", null, LIMIT, WINDOW);
      assert.equal(r.allowed, true);
      assert.equal(r.blockedBy, null);
    }
  });

  it("被拒时 resetInSeconds 是正数，能直接放进 Retry-After", () => {
    const ip = "42.48.78.159";
    for (let i = 0; i < LIMIT; i++) hitLoginRateLimit(`u${i}`, ip, LIMIT, WINDOW);
    const r = hitLoginRateLimit("another", ip, LIMIT, WINDOW);
    assert.equal(r.allowed, false);
    assert.ok(Number.isFinite(r.resetInSeconds) && r.resetInSeconds >= 1);
  });
});
