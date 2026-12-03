/**
 * src/lib/ratelimit.ts → 登录双桶限流的测试。
 *
 * 为什么有这个文件（2026-12-03 真实事故）：
 *   一个 IP（42.48.78.159）用 admin / root / olysad / test / demo / relay /
 *   administrator 这些通用名轮着刷登录，**每一个用户名都没到 20 次/5 分钟**，
 *   所以原来「只按用户名」的限流一次都没触发。那时 tests/ 里**没有任何限流测试**。
 *
 * ## 这份测试测什么、不测什么
 *
 * 生产实现 `hitLoginRateLimit` 走**数据库共享计数**（Vercel 多实例，进程内 Map 会被
 * 实例数摊薄——第一版就是这么翻车的）。这里不连库，只测**判定规则**
 * `classifyDualBuckets`：两个桶的结果怎么合成一个放行/拒绝的决定。
 *
 * 「哪个桶在涨、涨到多少」属于 `hitRateLimitMemory` / 共享 RPC 的行为，另有实现；
 * 这里用假的 RateLimitResult 直接喂进去，覆盖各种组合。
 *
 * 谁要是把判定改成「只看用户名」或把优先级调反，下面立刻红。
 */
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  classifyDualBuckets,
  hitLoginRateLimit,
  resetRateLimits,
  type RateLimitResult,
} from "../src/lib/ratelimit";

/** 造一个「放行」的桶结果 */
function ok(resetInSeconds = 300): RateLimitResult {
  return { allowed: true, count: 1, limit: 20, resetInSeconds };
}

/** 造一个「超限」的桶结果 */
function over(resetInSeconds = 123): RateLimitResult {
  return { allowed: false, count: 20, limit: 20, resetInSeconds };
}

beforeEach(() => {
  resetRateLimits();
});

describe("classifyDualBuckets：两个桶都放行", () => {
  it("都放行 → 放行，blockedBy=null", () => {
    const r = classifyDualBuckets(ok(300), ok(200));
    assert.equal(r.allowed, true);
    assert.equal(r.blockedBy, null);
  });

  it("放行时的 resetInSeconds 取两个桶里较大的（给客户端的等待时间取保守值）", () => {
    const r = classifyDualBuckets(ok(100), ok(250));
    assert.equal(r.resetInSeconds, 250);
  });
});

describe("classifyDualBuckets：单桶超限", () => {
  it("只有用户名桶超 → 拒绝，blockedBy=username", () => {
    const r = classifyDualBuckets(over(90), ok());
    assert.equal(r.allowed, false);
    assert.equal(r.blockedBy, "username");
    assert.equal(r.resetInSeconds, 90, "Retry-After 取触发拒绝那个桶的剩余时间");
  });

  it("★只有 IP 桶超 → 拒绝，blockedBy=ip（这是补上的那个缺口）", () => {
    const r = classifyDualBuckets(ok(), over(60));
    assert.equal(r.allowed, false);
    assert.equal(r.blockedBy, "ip");
    assert.equal(r.resetInSeconds, 60);
  });

  it("两个都超 → 报 username（判定顺序固定：先盯账号，再判扫描）", () => {
    const r = classifyDualBuckets(over(200), over(50));
    assert.equal(r.allowed, false);
    assert.equal(r.blockedBy, "username");
    assert.equal(r.resetInSeconds, 200, "取得是 username 桶的剩余时间");
  });
});

describe("classifyDualBuckets：桶缺失（取不到用户名 / 取不到 IP）", () => {
  it("两个桶都没有（空用户名 + 无 IP）→ 放行，不因取不到键就锁死所有人", () => {
    const r = classifyDualBuckets(null, null);
    assert.equal(r.allowed, true);
    assert.equal(r.blockedBy, null);
    assert.equal(r.resetInSeconds, 0);
  });

  it("只有 IP 桶（空用户名）→ 看 IP 桶决定", () => {
    assert.equal(classifyDualBuckets(null, ok()).allowed, true);
    const blocked = classifyDualBuckets(null, over(77));
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.blockedBy, "ip");
    assert.equal(blocked.resetInSeconds, 77);
  });

  it("只有用户名桶（拿不到 IP）→ 看用户名桶决定，不因缺 IP 就放行", () => {
    assert.equal(classifyDualBuckets(ok(), null).allowed, true);
    const blocked = classifyDualBuckets(over(55), null);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.blockedBy, "username");
    assert.equal(blocked.resetInSeconds, 55);
  });
});

describe("classifyDualBuckets：Retry-After 必须是正整数", () => {
  it("被拒时 resetInSeconds >= 1，能直接放进 HTTP 头", () => {
    for (const reset of [1, 5, 300]) {
      const r = classifyDualBuckets(ok(), over(reset));
      assert.ok(Number.isInteger(r.resetInSeconds) && r.resetInSeconds >= 1);
      assert.equal(String(r.resetInSeconds), String(reset));
    }
  });
});

describe("hitLoginRateLimit：端到端（不连库时降级到进程内计数）", () => {
  // 测试环境没有 SUPABASE_URL，statsEnabled() 为 false，hitRateLimitShared 会直接
  // 退回进程内计数。所以这里能真实跑通调用链，同时验证「降级仍然能拦住」。
  it("同一 IP 换名字连打，超出 limit 后必须被拒（复现本次攻击的路子）", async () => {
    const ip = "42.48.78.159";
    const limit = 5;
    const outcomes: boolean[] = [];
    for (let i = 0; i < limit + 3; i++) {
      const r = await hitLoginRateLimit(`common-${i}`, ip, limit);
      outcomes.push(r.allowed);
    }
    // 前 limit 次放行，之后全部拒绝
    assert.deepEqual(outcomes, [true, true, true, true, true, false, false, false]);
  });

  it("同一用户名换 IP 连打，超出 limit 后也必须被拒", async () => {
    const limit = 3;
    const outcomes: boolean[] = [];
    for (let i = 0; i < limit + 2; i++) {
      const r = await hitLoginRateLimit("admin", `10.0.0.${i}`, limit);
      outcomes.push(r.allowed);
    }
    assert.deepEqual(outcomes, [true, true, true, false, false]);
  });

  it("没有 IP 时只按用户名限流", async () => {
    const limit = 2;
    assert.equal((await hitLoginRateLimit("solo", null, limit)).allowed, true);
    assert.equal((await hitLoginRateLimit("solo", null, limit)).allowed, true);
    const third = await hitLoginRateLimit("solo", null, limit);
    assert.equal(third.allowed, false);
    assert.equal(third.blockedBy, "username");
  });
});
