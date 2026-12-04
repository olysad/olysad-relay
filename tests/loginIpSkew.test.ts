/**
 * src/lib/ratelimit.ts → 登录 IP 采样 / 单 IP 占比告警的自检测试。
 *
 * 为什么有这个文件（2026-12-04 真实事故）：
 *   站点前置 Cloudflare 后，取 IP 的逻辑仍取 `x-forwarded-for` 首段，
 *   结果所有登录都被记成 CF 节点 IP（同一台机器两次请求还是两个不同节点）。
 *   登录 IP 限流**静默失效，没有任何报错**，靠人工排查才发现。
 *   所以除修根因外，加了一个「单 IP 占比过高就告警」的旁路自检，这个文件测的就是它。
 *
 * ## 怎么测的
 *
 * - **时间注入**：每个 API 都有可选的 `now` 参数，窗口过期直接用大数字跳过去，
 *   不 sleep、不依赖真实时钟。
 * - **不污染输出**：`beforeEach` 把告警输出换成收集数组（`setLoginIpSkewWarnSink`），
 *   断言「告了没、告了几次、内容对不对」，`afterEach` 恢复默认 `console.warn`。
 *   生产行为不变——默认可注入通道就是 console.warn。
 * - **不连库**：本文件不碰 `hitLoginRateLimit` / 共享计数，只测采样与统计。
 *
 * 谁要是把阈值调松、把最小样本数调小、或者让窗口过期失效，下面立刻红。
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  checkLoginIpConcentration,
  getLoginIpSkewWarnings,
  LOGIN_IP_SAMPLE_WINDOW_MS,
  LOGIN_IP_SKEW_MIN_SAMPLES,
  LOGIN_IP_SKEW_RATIO,
  recordLoginIpSample,
  resetLoginIpSamples,
  setLoginIpSkewWarnSink,
} from "../src/lib/ratelimit";

/** 固定的基准时间，避免真实时钟参与断言 */
const T0 = 1_800_000_000_000;

/** 本用例期间收集到的告警文本 */
let warned: string[] = [];

/** 按指定 IP 循环记 n 条采样（都在同一时刻，窗口内） */
function recordMany(ips: (string | null)[], count: number, now = T0): void {
  for (let i = 0; i < count; i++) {
    recordLoginIpSample(ips[i % ips.length], now);
  }
}

beforeEach(() => {
  resetLoginIpSamples();
  warned = [];
  setLoginIpSkewWarnSink((msg) => {
    warned.push(msg);
  });
});

afterEach(() => {
  // 恢复默认 console.warn，别把注入的收集器漏到别的测试文件里去
  setLoginIpSkewWarnSink(null);
  resetLoginIpSamples();
});

describe("常量：契约值不许随手改", () => {
  it("窗口 5 分钟、阈值 50%、最小样本 20", () => {
    assert.equal(LOGIN_IP_SAMPLE_WINDOW_MS, 5 * 60_000);
    assert.equal(LOGIN_IP_SKEW_RATIO, 0.5);
    assert.equal(LOGIN_IP_SKEW_MIN_SAMPLES, 20);
  });
});

describe("正常分布不告警", () => {
  it("每个 IP 各登录一次（全不同）→ 不告警，占比 1/20", () => {
    recordMany(Array.from({ length: 20 }, (_, i) => `10.0.0.${i}`), 20);
    assert.equal(getLoginIpSkewWarnings(), 0);
    assert.deepEqual(warned, []);

    const c = checkLoginIpConcentration(T0);
    assert.ok(c);
    assert.equal(c.total, 20);
    assert.equal(c.ratio, 1 / 20);
  });

  it("两个 IP 均匀分布（各 50%，恰好不超阈值）→ 不告警（阈值是「超过」50%）", () => {
    recordMany(["10.0.0.1", "10.0.0.2"], 20);
    assert.equal(getLoginIpSkewWarnings(), 0);

    const c = checkLoginIpConcentration(T0);
    assert.ok(c);
    assert.equal(c.ratio, LOGIN_IP_SKEW_RATIO);
    assert.equal(c.total, 20);
  });
});

describe("单 IP 占比 100% 且样本够 → 告警", () => {
  it("20 次同一个 IP → 告警一次，内容带 IP、次数、百分比", () => {
    recordMany(["203.0.113.7"], 20);

    assert.equal(getLoginIpSkewWarnings(), 1, "样本刚够 20 就该告警");
    assert.equal(warned.length, 1);
    assert.match(warned[0], /203\.0\.113\.7/);
    assert.match(warned[0], /20 次登录/);
    assert.match(warned[0], /100%/);
    // 日志前缀固定，方便运维 grep
    assert.match(warned[0], /^\[ratelimit\] 登录 IP 集中度异常/);
  });

  it("占比只过一点点（11/20 = 55%）也告警", () => {
    // 11 条同一个 IP + 9 条各不相同的 IP
    recordMany(["203.0.113.7"], 11);
    recordMany(Array.from({ length: 9 }, (_, i) => `10.9.9.${i}`), 9);

    assert.equal(getLoginIpSkewWarnings(), 1);

    const c = checkLoginIpConcentration(T0);
    assert.ok(c);
    assert.equal(c.total, 20);
    assert.equal(c.ratio, 11 / 20);
  });
});

describe("样本不足 20 不告警", () => {
  it("19 次全同一 IP → 不告警，统计返回 null", () => {
    recordMany(["203.0.113.7"], LOGIN_IP_SKEW_MIN_SAMPLES - 1);

    assert.equal(getLoginIpSkewWarnings(), 0);
    assert.deepEqual(warned, []);
    assert.equal(checkLoginIpConcentration(T0), null, "样本不足时统计应返回 null");
  });

  it("第 20 条补上之后才告警", () => {
    recordMany(["203.0.113.7"], LOGIN_IP_SKEW_MIN_SAMPLES - 1);
    assert.equal(getLoginIpSkewWarnings(), 0);

    recordLoginIpSample("203.0.113.7", T0);
    assert.equal(getLoginIpSkewWarnings(), 1);
  });

  it("完全没有样本 → 返回 null，不告警", () => {
    assert.equal(checkLoginIpConcentration(T0), null);
    assert.equal(getLoginIpSkewWarnings(), 0);
  });
});

describe("窗口过期：旧样本不再参与统计", () => {
  it("19 条旧样本 + 1 条新样本，若旧样本不参与则样本不足 → 不告警", () => {
    // 19 条集中在窗口起点之前的旧样本
    recordMany(["203.0.113.7"], LOGIN_IP_SKEW_MIN_SAMPLES - 1, T0);
    // 窗口过期后只剩 1 条新样本
    const later = T0 + LOGIN_IP_SAMPLE_WINDOW_MS + 1;
    recordLoginIpSample("203.0.113.7", later);

    assert.equal(getLoginIpSkewWarnings(), 0, "旧样本过期后样本不足 20，不能告警");

    // 窗口内只剩 1 条，够不上最小样本数 → 统计返回 null（不告警）
    assert.equal(checkLoginIpConcentration(later), null);
  });

  it("正好踩在窗口边界上（at === now - WINDOW）的样本算过期", () => {
    const edge = T0 - LOGIN_IP_SAMPLE_WINDOW_MS;
    recordMany(["203.0.113.7"], 30, edge);
    // 当前时刻 T0：这些样本的时间正好是窗口起点，属于「之外」
    assert.equal(checkLoginIpConcentration(T0), null);
  });

  it("窗口过期后统计清零，但新窗口可以再次告警（不是永久静默）", () => {
    recordMany(["203.0.113.7"], 20, T0);
    assert.equal(getLoginIpSkewWarnings(), 1);

    const later = T0 + LOGIN_IP_SAMPLE_WINDOW_MS + 1;
    recordMany(["198.51.100.9"], 20, later);
    assert.equal(getLoginIpSkewWarnings(), 2, "过了窗口再出事必须还能告警");

    const c = checkLoginIpConcentration(later);
    assert.ok(c);
    assert.equal(c.mostCommon, "198.51.100.9");
    assert.equal(c.total, 20, "旧窗口的样本不能混进来");
  });
});

describe("同一窗口内不重复告警", () => {
  it("同一 IP 连打 100 次 → 只告警 1 次", () => {
    recordMany(["203.0.113.7"], 100);
    assert.equal(getLoginIpSkewWarnings(), 1);
    assert.equal(warned.length, 1);
  });

  it("告警后继续在窗口内追加更多集中请求，仍不再告", () => {
    recordMany(["203.0.113.7"], 20, T0);
    assert.equal(getLoginIpSkewWarnings(), 1);

    // 之后一分钟内继续刷同一个 IP
    recordMany(["203.0.113.7"], 50, T0 + 60_000);
    assert.equal(getLoginIpSkewWarnings(), 1, "窗口内不刷屏");

    // 换个 IP 也照样压住（同一窗口只吼一声，不是「每个 IP 各吼一声」）
    recordMany(["198.51.100.1"], 50, T0 + 120_000);
    assert.equal(getLoginIpSkewWarnings(), 1);
  });
});

describe("null 占比高也算异常（拿不到可信 IP 本身是信号）", () => {
  it("20 次全部拿不到 IP → 告警，内容写明取不到 IP", () => {
    recordMany([null], 20);

    assert.equal(getLoginIpSkewWarnings(), 1);
    assert.equal(warned.length, 1);
    assert.match(warned[0], /取不到 IP/);
    assert.match(warned[0], /100%/);
  });

  it("null 和某个 IP 混在一起：null 占多数时 mostCommon 为 null", () => {
    recordMany([null], 15);
    recordMany(["10.0.0.1"], 5);
    // null 15/20 = 75%
    const c = checkLoginIpConcentration(T0);
    assert.ok(c);
    assert.equal(c.mostCommon, null);
    assert.equal(c.total, 20);
    assert.equal(c.ratio, 15 / 20);
    assert.equal(getLoginIpSkewWarnings(), 1);
  });

  it("null 与真实 IP 正常混合（各半）→ 不告警", () => {
    recordMany([null, "10.0.0.1"], 20);
    assert.equal(getLoginIpSkewWarnings(), 0);
  });
});

describe("纯旁路：不抛、能扛脏输入", () => {
  it("脏输入按「取不到 IP」记：空串 / 非字符串不抛，且不占一个假的 IP 桶", () => {
    resetLoginIpSamples();
    warned = [];
    // 空串和非字符串一律归为 null——否则 "" 和 undefined 会各自成为独立的「IP」，
    // 把本该合并的「拿不到 IP」拆散，稀释掉占比
    recordLoginIpSample("", T0);
    recordLoginIpSample(123 as unknown as string, T0);
    recordLoginIpSample(null, T0);

    // 再看 100% 集中时是否被识别成「拿不到 IP」
    recordMany([null], 20, T0);
    assert.equal(getLoginIpSkewWarnings(), 1);
    const c = checkLoginIpConcentration(T0);
    assert.ok(c);
    assert.equal(c.mostCommon, null);
    assert.equal(c.total, 23, "23 条样本全部算作 null 桶");
  });

  it("告警通道本身抛错也不影响调用方", () => {
    setLoginIpSkewWarnSink(() => {
      throw new Error("日志炸了");
    });
    assert.doesNotThrow(() => recordMany(["203.0.113.7"], 20));
    // 记账发生在打日志之前，所以次数仍然 +1，且不会因为通道坏了反复重试
    assert.equal(getLoginIpSkewWarnings(), 1);
  });
});

describe("内存有上限：采样量被打爆也不会无限涨", () => {
  it("同窗口打 5000 次，统计的 total 被硬上限截住而不是 5000", () => {
    recordMany(["203.0.113.7"], 2500);
    recordMany(["198.51.100.1"], 2500);

    const c = checkLoginIpConcentration(T0);
    assert.ok(c);
    // 上限是内部实现，具体数字不该写死在测试里；断言的是「有上限且依然可用」
    assert.ok(c.total < 5000, `采样必须被上限截断，实际 total=${c.total}`);
    assert.ok(c.total >= LOGIN_IP_SKEW_MIN_SAMPLES, "截断后仍要有足够样本做判断");
    // 丢的是最老的样本 → 保留的都是后一半（198.51.100.1），它占满窗口
    assert.equal(c.mostCommon, "198.51.100.1");
    assert.equal(c.ratio, 1);
    assert.equal(getLoginIpSkewWarnings(), 1);
  });
});
