/**
 * src/lib/pricing.ts 的纯函数测试：round6 + lookup。
 *
 * 导入链说明：pricing.ts 顶层 import 了 ./supabase 和 ./config，
 * 但两者顶层都只做「读环境变量 + 定义函数」，不会创建 Supabase 客户端
 * （adminClient() 是懒创建，只有真的查库时才调用），所以导入它不会连数据库。
 * lookup 是纯函数，直接喂 Map 就能测，下面所有用例都不触库。
 *
 * 为什么 round6 值得钉住：全站金额都从这里过一遍（cost_usd / estimated_usd），
 * 精度改一位，累计账单和限额判定都会跟着漂。
 *
 * 为什么 lookup 值得钉住：上游会返回带厂商前缀的模型名
 * （如 "google-vertex/gemini-4-hydrogen"），单价表里只有裸名；
 * 匹配不到就退回余额差值均分，一次 $3.78 的错账就是这么来的（2026-12-04 事故）。
 * 同时，匹配放宽不能反过来放宽边界：错配比匹配不到更贵。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { lookup, round6 } from "../src/lib/pricing";
import type { Price } from "../src/lib/pricing";

describe("round6：金额统一保留 6 位小数", () => {
  it("1.2345678 → 1.234568（第 7 位四舍五入）", () => {
    assert.equal(round6(1.2345678), 1.234568);
  });

  it("0.0000004 → 0（不足半个最小单位，直接归零）", () => {
    assert.equal(round6(0.0000004), 0);
  });

  it("0.0000005 → 0.000001（正好半个单位进位）", () => {
    assert.equal(round6(0.0000005), 0.000001);
  });

  it("0 → 0，整数原样返回", () => {
    assert.equal(round6(0), 0);
    assert.equal(round6(3), 3);
    assert.equal(round6(123456), 123456);
  });

  it("本来就不超过 6 位的值不被改动", () => {
    assert.equal(round6(0.123456), 0.123456);
    assert.equal(round6(0.5), 0.5);
    assert.equal(round6(1e-6), 0.000001);
  });

  it("典型的单次调用金额（token × 每百万单价）", () => {
    // 1500 prompt tokens @ $0.30/mtok + 300 completion @ $1.20/mtok
    const usd = (1500 * 0.3 + 300 * 1.2) / 1_000_000; // 0.00081
    assert.equal(round6(usd), 0.00081);
    // 浮点乘法常见的小数尾巴要能被抹平
    assert.equal(round6(0.1 + 0.2), 0.3);
    assert.equal(round6(1.005 * 1e-3), 0.001005);
  });

  it("负数按同样的位数收敛（退款 / 冲正场景不会精度失控）", () => {
    assert.equal(round6(-1.2345678), -1.234568);
  });

  it("负的极小值收敛成 0（实际是 -0：与 0 用 === 相等，只有 Object.is 能区分）", () => {
    const v = round6(-0.0000004);
    // Math.round(-0.4) 得到 -0。这里把行为钉住而不是「修掉」它：
    // -0 === 0 成立，累加、比较、写进 numeric 列都不受影响，业务上无需区分。
    assert.equal(v === 0, true);
    assert.ok(Object.is(v, -0), "round6(-0.0000004) 应当是 -0");
    assert.ok(!Object.is(round6(0.0000004), -0), "正的那一侧应当是 +0");
  });

  it("幂等：已经收敛过的值再过一次不变", () => {
    const once = round6(1.2345678);
    assert.equal(round6(once), once);
    assert.equal(round6(round6(0.0000004)), 0);
  });
});

/** 用 [prompt, completion] 建一张单价表，单位与 relay_pricing 一致：美元 / 百万 tokens */
function buildTable(entries: Record<string, [number, number]>): Map<string, Price> {
  const table = new Map<string, Price>();
  for (const [model, [prompt, completion]] of Object.entries(entries)) {
    table.set(model, { prompt_per_mtok: prompt, completion_per_mtok: completion });
  }
  return table;
}

describe("lookup 第四层：带厂商前缀的模型名（前缀剥离）", () => {
  it("google-vertex/gemini-4-hydrogen 剥掉前缀，命中裸名 gemini-4-hydrogen（1.65 / 8.25）", () => {
    const table = buildTable({ "gemini-4-hydrogen": [1.65, 8.25] });
    assert.deepEqual(lookup(table, "google-vertex/gemini-4-hydrogen"), {
      prompt_per_mtok: 1.65,
      completion_per_mtok: 8.25,
    });
  });

  it("computebase/gemini-4-hydrogen 同样命中原价（2026-12-04 事故里的两种前缀）", () => {
    const table = buildTable({ "gemini-4-hydrogen": [1.65, 8.25] });
    assert.deepEqual(lookup(table, "computebase/gemini-4-hydrogen"), {
      prompt_per_mtok: 1.65,
      completion_per_mtok: 8.25,
    });
  });

  it("a/b/gpt-4o：逐段剥到 gpt-4o，且不会被 gpt-4o-mini 抢走", () => {
    const table = buildTable({ "gpt-4o": [2.5, 10], "gpt-4o-mini": [0.15, 0.6] });
    assert.equal(lookup(table, "a/b/gpt-4o")?.prompt_per_mtok, 2.5);
  });

  it("从左到右逐段剥：a/b/c-model 先试 b/c-model（找到就停），再试 c-model", () => {
    const table = buildTable({ "b/c-model": [3, 9], "c-model": [1, 2] });
    assert.equal(lookup(table, "a/b/c-model")?.prompt_per_mtok, 3, "先剥一段，b/c-model 优先");
  });

  it("剥到只剩最后一段就停：空表时 a/b/c 返回 null，不会剥出空串", () => {
    assert.equal(lookup(new Map(), "a/b/c"), null);
    assert.equal(lookup(new Map(), "a/b/c/"), null);
  });

  it("剥离出的每一段仍取最长表名：a/b/gpt-4o-2024-11-20 → gpt-4o-2024 而不是 gpt-4o", () => {
    const table = buildTable({ "gpt-4o": [2.5, 10], "gpt-4o-2024": [3, 12] });
    assert.equal(lookup(table, "a/b/gpt-4o-2024-11-20")?.prompt_per_mtok, 3);
  });

  it("连续斜杠不崩：google//gemini-4-hydrogen 跳过空段后命中", () => {
    const table = buildTable({ "gemini-4-hydrogen": [1.65, 8.25] });
    assert.equal(lookup(table, "google//gemini-4-hydrogen")?.prompt_per_mtok, 1.65);
  });

  it("无匹配返回 null（不抛错、不猜一个回来）", () => {
    assert.equal(lookup(new Map(), "google-vertex/unknown-model"), null);
    assert.equal(lookup(buildTable({ "gemini-4-hydrogen": [1.65, 8.25] }), "x/unknown-model"), null);
  });
});

describe("lookup：现有三层不被第四层破坏", () => {
  it("完全同名优先于剥离：表里同时有 google-vertex/x 与 x 时取同名那条", () => {
    const table = buildTable({ "google-vertex/x-model": [9, 9], "x-model": [1, 1] });
    assert.equal(lookup(table, "google-vertex/x-model")?.prompt_per_mtok, 9);
  });

  it("通配行优先于剥离：表里 google-vertex/* 命中通配，不再去剥", () => {
    const table = buildTable({ "google-vertex/*": [4, 8], "x-model": [1, 1] });
    assert.equal(lookup(table, "google-vertex/x-model")?.prompt_per_mtok, 4);
  });

  it("表里的 google-vertex 不会被当成 / 前缀命中：优先剥离后匹配真实模型名", () => {
    // 2026-12-04 复核 P2：模型名里的 "/" 是厂商前缀，不是版本后缀分隔符。
    // 表里恰好有个叫 "google-vertex" 的条目时，不能把它当成第三层「表名是前缀 +
    // 紧跟分隔符」而误配；应当剥掉 google-vertex/、用 x-model 去匹配。
    const table = buildTable({ "google-vertex": [5, 5], "x-model": [1, 1] });
    assert.equal(lookup(table, "google-vertex/x-model")?.prompt_per_mtok, 1);
    // 剥完还是匹配不上就返回 null，绝不退回误配的那个前缀条目
    const onlyVendor = buildTable({ "google-vertex": [5, 5] });
    assert.equal(lookup(onlyVendor, "google-vertex/x-model"), null);
  });

  it("原有后缀匹配仍工作：表 gpt-4o、实际 gpt-4o-2024-11-20", () => {
    const table = buildTable({ "gpt-4o": [2.5, 10] });
    assert.equal(lookup(table, "gpt-4o-2024-11-20")?.prompt_per_mtok, 2.5);
  });

  it("原有通配匹配仍工作：表 claude-*、实际 claude-fable-5-2", () => {
    const table = buildTable({ "claude-*": [3, 15] });
    assert.equal(lookup(table, "claude-fable-5-2")?.prompt_per_mtok, 3);
  });
});

describe("lookup：放宽匹配后仍要守住的错配边界", () => {
  it("gpt-4o 不串 gpt-4o-mini：表里只有 mini 时返回 null", () => {
    const table = buildTable({ "gpt-4o-mini": [0.15, 0.6] });
    assert.equal(lookup(table, "gpt-4o"), null);
    assert.equal(lookup(table, "vertex/gpt-4o"), null);
  });

  it("剥离后也不允许反向匹配（表名比模型名长）", () => {
    const table = buildTable({ "gemini-4-hydrogen-extra": [9, 9] });
    assert.equal(lookup(table, "google/gemini-4-hydrogen"), null);
  });

  it("大小写敏感：表 gemini-4-HYDROGEN 不命中模型 google/gemini-4-hydrogen", () => {
    const table = buildTable({ "gemini-4-HYDROGEN": [9, 9] });
    assert.equal(lookup(table, "google/gemini-4-hydrogen"), null);
  });

  it("大小写敏感：模型名里的大小写变体也不命中表里的裸名", () => {
    const table = buildTable({ "gemini-4-hydrogen": [1.65, 8.25] });
    assert.equal(lookup(table, "google/Gemini-4-hydrogen"), null);
  });

  it("剥离层只做「完全同名 / 表名前缀」，不套用通配行（按契约，避免跨厂商误配）", () => {
    const table = buildTable({ "gemini-*": [1, 1] });
    assert.equal(lookup(table, "google-vertex/gemini-4-hydrogen"), null);
  });

  it("变体词不算版本后缀：表里只有 gpt-4o 时，gpt-4o-mini 不能按 gpt-4o 计价", () => {
    // 2026-12-04 复核 P2：第三层只要求「表名是前缀 + 紧跟分隔符」，会把 -mini
    // 当成版本后缀，导致 mini 按大模型价格记（差十几倍）。现在排除已知变体词。
    const table = buildTable({ "gpt-4o": [2.5, 10] });
    assert.equal(lookup(table, "gpt-4o-mini"), null);
    assert.equal(lookup(table, "vendor/gpt-4o-mini"), null);
    assert.equal(lookup(table, "gpt-4o-flash"), null);
    // 日期 / 版本后缀仍然允许（这才是后缀匹配的本来用途）
    assert.equal(lookup(table, "gpt-4o-2024-11-20")?.prompt_per_mtok, 2.5);
    assert.equal(lookup(table, "gpt-4o-v2")?.prompt_per_mtok, 2.5);
    // 表里真的有 mini 条目时完全同名优先，不受影响
    const withMini = buildTable({ "gpt-4o": [2.5, 10], "gpt-4o-mini": [0.15, 0.6] });
    assert.equal(lookup(withMini, "gpt-4o-mini")?.prompt_per_mtok, 0.15);
  });
});

// ── 模型名 trim（2026-12-05，对抗复核抓到的漏钱路径）──────────────────────
//
// 模型名是客户端可控的：`" deepseek-v4-flash "` 能通过白名单（白名单判定前 trim），
// 但以前 lookup 不 trim → 查不到单价 → rowCost 按 0 算 → **这笔在限额上完全免费**。
// 这是白名单本身要堵的洞从侧门又开回来的路径。
describe("lookup：模型名 trim（2026-12-05 对抗复核）", () => {
  it("带前后空格也能命中单价", () => {
    const table = new Map<string, Price>([
      ["deepseek-v4-flash", { prompt_per_mtok: 0.14, completion_per_mtok: 0.28 }],
    ]);
    for (const name of [
      "deepseek-v4-flash",
      " deepseek-v4-flash",
      "deepseek-v4-flash ",
      "  deepseek-v4-flash  ",
    ]) {
      assert.ok(lookup(table, name), `应当命中单价: ${JSON.stringify(name)}`);
    }
  });

  it("先查原样、再查 trim —— 表里有带空格条目时原样优先", () => {
    const table = new Map<string, Price>([
      ["m", { prompt_per_mtok: 1, completion_per_mtok: 1 }],
      [" m ", { prompt_per_mtok: 9, completion_per_mtok: 9 }],
    ]);
    assert.equal(lookup(table, " m ")?.prompt_per_mtok, 9, "原样命中应当优先");
    assert.equal(lookup(table, "m")?.prompt_per_mtok, 1);
  });

  it("trim 之后仍然走前缀剥离那一层", () => {
    const table = new Map<string, Price>([["gemini-4-hydrogen", { prompt_per_mtok: 1, completion_per_mtok: 1 }]]);
    assert.ok(lookup(table, " google-vertex/gemini-4-hydrogen "), "trim + 前缀剥离应当命中");
  });
});
