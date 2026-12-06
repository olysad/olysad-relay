/**
 * src/lib/afdian.ts 纯函数测试：签名 / 人民币→美元换算 / 订单号 / 付款链接。
 *
 * 为什么只测这几个：它们是入账链路里**错一次就真丢钱/多给钱**的计算，
 * 而且不依赖网络。网络函数（queryOrders / pingAfdian / fetchUsdCnyRate）故意不在
 * 单测里调用——当前测试跑的是 Node 原生 type stripping，没有 mock 框架，
 * 真实调用会把 CI 挂在外网和 Supabase 上。网络路径由上线前的手工验证覆盖。
 *
 * 导入链说明：afdian.ts 顶层只 import node:crypto 和 settings.ts；
 * settings.ts 顶层没有副作用（adminClient 懒创建、读设置失败只返回 null），
 * 所以 import 这个模块不会连数据库、不会发请求。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { ORDER_NO_RE, buildPayUrl, cnyToUsd, makeOrderNo, signRequest } from "../src/lib/afdian";
import { DEFAULT_SERVICE_FEE_TIERS, calcQuote, proRateUsd } from "../src/lib/serviceFee";

describe("signRequest：官方签名示例", () => {
  it("token=123 / params={\"a\":333} / ts=1624339905 / user_id=abc → a4acc28b81598b7e5d84ebdc3e91710c", () => {
    // 官方文档给的示例值；算法一旦被「顺手调整」这一条会立刻红
    assert.equal(
      signRequest("123", '{"a":333}', 1624339905, "abc"),
      "a4acc28b81598b7e5d84ebdc3e91710c",
    );
  });

  it("输出固定 32 位小写十六进制（md5）", () => {
    assert.match(signRequest("tok", '{"page":1}', 1700000000, "u1"), /^[0-9a-f]{32}$/);
  });

  it("token / params / ts / user_id 任何一段变了，签名都必须跟着变", () => {
    const base = signRequest("tok", '{"page":1}', 1700000000, "u1");
    const variants = [
      signRequest("tok2", '{"page":1}', 1700000000, "u1"),
      signRequest("tok", '{"page":2}', 1700000000, "u1"),
      signRequest("tok", '{"page":1}', 1700000001, "u1"),
      signRequest("tok", '{"page":1}', 1700000000, "u2"),
      // 前后空格 / 键序不同也算不同串（签名必须按原样拼，不能 normalize）
      signRequest("tok", '{"page": 1}', 1700000000, "u1"),
      signRequest("tok", '{"page":1,"a":2}', 1700000000, "u1"),
    ];
    for (const v of variants) assert.notEqual(v, base);
    assert.equal(new Set(variants).size, variants.length);
  });
});

describe("cnyToUsd：1 美元 = rate 人民币，向下取整到 4 位", () => {
  it("汇率正好整除时得到整数美元", () => {
    assert.equal(cnyToUsd(7.2, 7.2), 1);
    assert.equal(cnyToUsd(72, 7.2), 10);
  });

  it("除不尽时向下取整，宁少勿多", () => {
    // 1 / 7 = 0.142857… → 0.1428（不是 0.1429）
    assert.equal(cnyToUsd(1, 7), 0.1428);
    // 100 / 7.3 = 13.698630… → 13.6986
    assert.equal(cnyToUsd(100, 7.3), 13.6986);
    // 结果一定不超过精确值
    for (const [cny, rate] of [
      [1, 7],
      [10, 7.123456],
      [99.99, 7.31],
      [1.2345, 7.2],
    ] as const) {
      assert.ok(cnyToUsd(cny, rate) <= cny / rate + 1e-12, `${cny}/${rate} 不能多给`);
    }
  });

  it("不足最小单位（0.0001 美元）时给 0，不会给出正数但极小的额度", () => {
    assert.equal(cnyToUsd(0.0001, 7.2), 0);
    assert.equal(cnyToUsd(0.001, 1000), 0);
  });

  it("金额非法（0 / 负数 / NaN / Infinity）一律 0", () => {
    for (const amount of [0, -1, -0.01, NaN, Infinity, -Infinity]) {
      assert.equal(cnyToUsd(amount, 7.2), 0, `amount=${amount}`);
    }
  });

  it("汇率非法（0 / 负数 / NaN / Infinity）一律 0，调用方据此拒绝入账", () => {
    for (const rate of [0, -7.2, NaN, Infinity, -Infinity]) {
      assert.equal(cnyToUsd(100, rate), 0, `rate=${rate}`);
    }
  });
});

describe("makeOrderNo：REL- + 8 位无易混字符", () => {
  it("匹配 ORDER_NO_RE", () => {
    for (let i = 0; i < 200; i++) {
      const no = makeOrderNo();
      assert.match(no, ORDER_NO_RE, `生成的 ${no} 不符合格式`);
    }
  });

  it("200 个基本不重复（随机源是 crypto，撞号概率极低）", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) seen.add(makeOrderNo());
    assert.equal(seen.size, 200);
  });

  it("ORDER_NO_RE 本身拦住小写、长度不对、易混字符（0/O/1/I）", () => {
    assert.equal(ORDER_NO_RE.test("REL-ABCDEFGH"), true);
    assert.equal(ORDER_NO_RE.test("REL-abcdefgh"), false);
    assert.equal(ORDER_NO_RE.test("REL-ABCDEFG"), false);
    assert.equal(ORDER_NO_RE.test("REL-ABCDEFGHI"), false);
    assert.equal(ORDER_NO_RE.test("REL-ABCDEFG0"), false); // 0 易和 O 混
    assert.equal(ORDER_NO_RE.test("REL-ABCDEFGI"), false); // I 易和 1 混
    assert.equal(ORDER_NO_RE.test("rel-ABCDEFGH"), false);
    assert.equal(ORDER_NO_RE.test("ABC-ABCDEFGH"), false);
  });
});

describe("buildPayUrl：爱发电付款页预填", () => {
  it("指向 order/create，user_id / custom_price / remark 都在", () => {
    const url = new URL(buildPayUrl("creator123", 12.5, "REL-ABCDEFGH"));
    assert.equal(url.origin, "https://afdian.com");
    assert.equal(url.pathname, "/order/create");
    assert.equal(url.searchParams.get("user_id"), "creator123");
    assert.equal(url.searchParams.get("custom_price"), "12.50");
    assert.equal(url.searchParams.get("remark"), "REL-ABCDEFGH");
  });

  it("custom_price 固定两位小数（付款页金额栏显示一致）", () => {
    assert.equal(new URL(buildPayUrl("u", 1, "REL-ABCDEFGH")).searchParams.get("custom_price"), "1.00");
    assert.equal(new URL(buildPayUrl("u", 10.5, "REL-ABCDEFGH")).searchParams.get("custom_price"), "10.50");
  });

  it("特殊字符正确转义：remark 解回来还是原值（不拼坏 URL）", () => {
    const remark = "REL-ABCDEFGH&x=1 中文+空格";
    const url = new URL(buildPayUrl("u", 5, remark));
    assert.equal(url.searchParams.get("remark"), remark);
    // 原始串里不能出现未转义的 & 把参数截断
    assert.equal(url.searchParams.get("x"), null);
  });
});

describe("calcQuote：目标美元本金 + 服务费 × 汇率 = 应付人民币", () => {
  const tiers = DEFAULT_SERVICE_FEE_TIERS; // [0:1.0, 10:0.8, 30:0.5]
  const RATE = 7.2;

  it("充 $10：第一档 10% → 费 $1，总 $11，应付 ¥79.20", () => {
    const q = calcQuote(10, RATE, tiers);
    assert.equal(q.usd, 10);
    assert.equal(q.fee, 1);
    assert.equal(q.fee_percent, 10);
    assert.equal(q.total_usd, 11);
    assert.equal(q.cny, 79.2);
  });

  it("充 $35：分段累进 1.00 + 1.60 + 0.25 = $2.85，总 $37.85，应付 ¥272.52", () => {
    const q = calcQuote(35, RATE, tiers);
    assert.equal(q.usd, 35);
    assert.equal(q.fee, 2.85);
    assert.equal(q.total_usd, 37.85);
    // 平均费率 2.85/35 = 8.142857…%，round4
    assert.equal(q.fee_percent, 8.1429);
    assert.equal(q.cny, 272.52);
  });

  it("应付人民币四舍五入到分（不是直接保留浮点尾巴）", () => {
    // 11 × 7.123456 = 78.358016 → 78.36
    assert.equal(calcQuote(10, 7.123456, tiers).cny, 78.36);
  });

  it("本金为 0 / 负数 / NaN / Infinity → 全 0", () => {
    for (const bad of [0, -1, -0.01, NaN, Infinity, -Infinity]) {
      const q = calcQuote(bad, RATE, tiers);
      assert.deepEqual(q, { usd: 0, fee: 0, fee_percent: 0, total_usd: 0, cny: 0 }, `usd=${bad}`);
    }
  });

  it("阶梯为空 → 全 0（没配置就别下单）", () => {
    assert.deepEqual(calcQuote(10, RATE, []), {
      usd: 0,
      fee: 0,
      fee_percent: 0,
      total_usd: 0,
      cny: 0,
    });
  });

  it("汇率非法（0 / 负数 / NaN）时 cny = 0，但美元部分照算（后台能看到费用）", () => {
    for (const badRate of [0, -7.2, NaN, Infinity]) {
      const q = calcQuote(10, badRate, tiers);
      assert.equal(q.usd, 10, `rate=${badRate}`);
      assert.equal(q.fee, 1, `rate=${badRate}`);
      assert.equal(q.total_usd, 11, `rate=${badRate}`);
      assert.equal(q.cny, 0, `rate=${badRate}`);
    }
  });

  it("单档阶梯 [0:1.0] 退化成「每 10 美元收 1 美元」", () => {
    const q = calcQuote(25, RATE, [{ from: 0, rate: 1.0 }]);
    assert.equal(q.fee, 2.5);
    assert.equal(q.total_usd, 27.5);
    assert.equal(q.cny, 198); // 27.5 × 7.2
  });
});

describe("proRateUsd：按实付/应付比例折算到账本金", () => {
  it("足额付款 → 到账等于目标本金", () => {
    assert.equal(proRateUsd(10, 79.2, 79.2), 10);
  });

  it("付一半 → 到账一半", () => {
    assert.equal(proRateUsd(10, 39.6, 79.2), 5);
  });

  it("实付超过应付（用户自己多付）→ 封顶为目标本金，不额外送", () => {
    assert.equal(proRateUsd(10, 100, 79.2), 10);
  });

  it("向下取整到 4 位（宁少勿多）", () => {
    // 10 × 1/3 = 3.33333… → 3.3333
    assert.equal(proRateUsd(10, 1, 3), 3.3333);
    // 10 × 79.19/79.2 = 9.99873… → 9.9987
    assert.equal(proRateUsd(10, 79.19, 79.2), 9.9987);
  });

  it("任一参数非法或 <= 0 → 0", () => {
    assert.equal(proRateUsd(0, 79.2, 79.2), 0);
    assert.equal(proRateUsd(-1, 79.2, 79.2), 0);
    assert.equal(proRateUsd(NaN, 79.2, 79.2), 0);
    assert.equal(proRateUsd(10, 0, 79.2), 0);
    assert.equal(proRateUsd(10, -1, 79.2), 0);
    assert.equal(proRateUsd(10, NaN, 79.2), 0);
    assert.equal(proRateUsd(10, 79.2, 0), 0);
    assert.equal(proRateUsd(10, 79.2, -1), 0);
    assert.equal(proRateUsd(10, 79.2, NaN), 0);
  });
});

/* ------------------------------------------------------------------ */
/* 🔒 ping 的 params 里必须带 user_id（2026-12-06 真实故障）             */
/* ------------------------------------------------------------------ */
/*
 * 真实故障：后台「测试连接」按钮报
 *   {"ec":400003,"em":"params was not valid json string",
 *    "data":{"explain":"params must be json string"}}
 *
 * 根因：`pingAfdian()` 调 `postOpenApi("ping", {})` —— params 是**空对象**。
 * 爱发电 ping 接口要求 params 里必须有 `user_id`，传空就被拒。
 *
 * 那句话极具误导性：看着像 JSON 序列化坏了（我们明明 stringify 过），
 * 实际是「内容里缺它要的字段」。实测补上 user_id 立刻 `ec:200 em:"pong"`。
 *
 * 用户当时凭据和签名都是对的，只有这一个按钮走错分支。
 *
 * ## 为什么用源码断言而不是真调用
 *
 * `pingAfdian()` 会真连爱发电 + 读 Supabase（见本文件头），单测里不能调。
 * 所以改成读源码断言调用形状——丑但有效：这几行错了立刻红。
 */
describe("🔒 pingAfdian 的 params 必须带 user_id", () => {
  it("源码里 ping 调用带上了 user_id，而不是空对象", async () => {
    const { readFile } = await import("node:fs/promises");
    const src = await readFile(new URL("../src/lib/afdian.ts", import.meta.url), "utf8");
    // 取出 pingAfdian 函数体（从 export async function pingAfdian 到下一个顶层 export）
    const start = src.indexOf("export async function pingAfdian");
    assert.ok(start > 0, "找不到 pingAfdian，函数是不是改名了？");
    const rest = src.slice(start);
    const end = rest.indexOf("\n}\n");
    const body = rest.slice(0, end > 0 ? end : undefined);

    assert.match(body, /postOpenApi[^(]*\(\s*"ping"/, "应当调用 postOpenApi(\"ping\", ...)");
    // 关键：必须出现 user_id，且**不能**是光秃秃的空对象
    assert.match(body, /user_id/, "params 里必须带 user_id（否则 ec:400003）");
    assert.doesNotMatch(
      body,
      /postOpenApi[^(]*\(\s*"ping"\s*,\s*\{\s*\}\s*\)/,
      "不能传空 params —— 那正是 2026-12-06 那次故障的写法",
    );
  });
});
