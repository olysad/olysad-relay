/**
 * src/lib/meter.ts → tokenWeight / planDeltaAllocation 的纯函数测试。
 *
 * 为什么值得钉住：这是整个计费系统里**最容易算错钱**的一段。
 * 2026-12-04 修过一次真实事故（差值把上游历史花费分给新调用，4 条 $0.11 的调用
 * 被均分成每条 $3.78），修完之后规则变成了「按 token 占比 + 单条 $2 上限 + 余量顺延」。
 * 规则复杂到光看代码很难确认对不对，而且它原来埋在 216 行的 settleOnce 中间，
 * **没有任何单测能碰到它**——所以 2026-12-05 把它抽成纯函数并补上这些用例。
 *
 * 导入链：meter.ts 顶层 import supabase / config / upstream / pricing，
 * 都无副作用（adminClient 懒创建、statsEnabled 只读 env），
 * 这里只碰两个纯导出，不连数据库。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { planDeltaAllocation, tokenWeight } from "../src/lib/meter";

/** 造一条待分配记录 */
const row = (id: number, weight: number) => ({ id, weight });

describe("tokenWeight：优先用 token，没有 token 就用估算折算", () => {
  it("prompt + completion 相加", () => {
    assert.equal(
      tokenWeight({ prompt_tokens: 100, completion_tokens: 50, estimated_usd: null }),
      150,
    );
  });

  it("只有 prompt 也算", () => {
    assert.equal(tokenWeight({ prompt_tokens: 30, completion_tokens: null, estimated_usd: null }), 30);
  });

  it("token 为 0（不是 null）时改用估算", () => {
    assert.equal(
      tokenWeight({ prompt_tokens: 0, completion_tokens: 0, estimated_usd: 0.002 }),
      2000,
    );
  });

  it("估算按 1e6 折算成等价 token 数", () => {
    assert.equal(tokenWeight({ prompt_tokens: null, completion_tokens: null, estimated_usd: 1 }), 1_000_000);
  });

  it("全 null → 权重 0（不参与分配）", () => {
    assert.equal(tokenWeight({ prompt_tokens: null, completion_tokens: null, estimated_usd: null }), 0);
  });

  it("负数当 0 算，不会产生负权重", () => {
    assert.equal(tokenWeight({ prompt_tokens: -10, completion_tokens: -5, estimated_usd: null }), 0);
    assert.equal(tokenWeight({ prompt_tokens: null, completion_tokens: null, estimated_usd: -1 }), 0);
  });

  it("有 token 时**不**看估算（token 优先）", () => {
    // 有 token 就该按真实 token 走，不能因为也有估算就把权重放大
    assert.equal(tokenWeight({ prompt_tokens: 10, completion_tokens: 0, estimated_usd: 5 }), 10);
  });
});

describe("planDeltaAllocation：按权重比例分配", () => {
  it("两条 1:1，budget $4 → 各 $2（正好到上限边界）", () => {
    const r = planDeltaAllocation(4, [row(1, 100), row(2, 100)]);
    assert.deepEqual(r.plan, [{ id: 1, amt: 2 }, { id: 2, amt: 2 }]);
    assert.equal(r.plannedSum, 4);
    assert.equal(r.rest, 0);
    assert.equal(r.truncatedCount, 0);
  });

  it("三条 2:1:1，budget $4 → 前两条各 $2 的那条被上限截断", () => {
    // 第一条按比例算出来是 4 * 0.5 = $2，正好等于上限，不算截断
    const r = planDeltaAllocation(4, [row(1, 200), row(2, 100), row(3, 100)]);
    assert.deepEqual(r.plan, [
      { id: 1, amt: 2 },
      { id: 2, amt: 1 },
      { id: 3, amt: 1 },
    ]);
    assert.equal(r.truncatedCount, 0);
  });

  it("9:1，budget $10 → 两条都被截到 $2，剩 $6 丢弃", () => {
    // 第一条按比例是 $9，超上限 → 只记 $2；
    // 第二条是最后一条，按规则直接拿当时的 rest（$10 - $2 = $8），$8 仍超上限 → 也截到 $2。
    // **注意**：最后一条不是「拿剩余全给它」，而是「拿还剩下的，但同样受 $2 上限约束」。
    const r = planDeltaAllocation(10, [row(1, 900), row(2, 100)]);
    assert.deepEqual(r.plan, [
      { id: 1, amt: 2 },
      { id: 2, amt: 2 },
    ]);
    assert.equal(r.truncatedCount, 2);
    // 剩 $6 分不出去了 —— 这是「整轮末尾丢弃」的部分
    assert.equal(r.rest, 6);
  });

  it("4 条各拿 $2，合计 $8，末尾 $2 被丢（不是「记 2 丢 8」）", () => {
    // 这是 2026-12-04 文档曾写反的场景：$10 / 4 条，每条按比例 $2.5 超上限，
    // 各记 $2 共 $8，剩 $2 丢弃。旧文档写成「超过的部分直接丢弃」会让人以为只记 $2。
    const r = planDeltaAllocation(10, [row(1, 100), row(2, 100), row(3, 100), row(4, 100)]);
    assert.deepEqual(r.plan, [
      { id: 1, amt: 2 },
      { id: 2, amt: 2 },
      { id: 3, amt: 2 },
      { id: 4, amt: 2 },
    ]);
    assert.equal(r.plannedSum, 8);
    assert.equal(r.rest, 2);
    assert.equal(r.truncatedCount, 4); // 最后一条拿 rest=$4 也超上限，同样被截
  });
});

describe("planDeltaAllocation：最后一条拿走余量", () => {
  it("除不尽时最后一条吃掉舍入余量，总和精确等于 budget", () => {
    const r = planDeltaAllocation(1, [row(1, 1), row(2, 1), row(3, 1)]);
    assert.equal(r.plannedSum, 1, "三条合计必须精确等于 budget，不能漏分");
    assert.equal(r.rest, 0);
    // 前两条各 $0.333333，最后一条 $0.333334
    assert.equal(r.plan[2]!.amt, 0.333334);
  });

  it("最后一条无论权重多少，都拿走当前剩下的", () => {
    // 极端：最后一条权重极小，按比例几乎分不到，但它吃 rest
    const r = planDeltaAllocation(1, [row(1, 1), row(2, 999_999)]);
    assert.equal(r.plannedSum + r.rest, 1);
  });
});

describe("planDeltaAllocation：单条上限", () => {
  it("单条最多 $2", () => {
    const r = planDeltaAllocation(100, [row(1, 1), row(2, 1)]);
    // 第一条按比例 $50 → 截到 $2；第二条 $50 → 截到 $2
    assert.deepEqual(r.plan, [
      { id: 1, amt: 2 },
      { id: 2, amt: 2 },
    ]);
    assert.equal(r.plannedSum, 4);
  });

  it("被截断的条数被统计出来（给调用方打日志用）", () => {
    const r = planDeltaAllocation(100, [row(1, 1), row(2, 1), row(3, 1)]);
    // 前两条按比例 $33.33 被截到 $2；最后一条直接拿 rest（还剩 $98）也被截到 $2
    assert.equal(r.truncatedCount, 3);
    assert.equal(r.plannedSum, 6);
  });
});

describe("planDeltaAllocation：边界与防御", () => {
  it("空列表 → 空计划，budget 全剩", () => {
    const r = planDeltaAllocation(5, []);
    assert.deepEqual(r.plan, []);
    assert.equal(r.plannedSum, 0);
    assert.equal(r.rest, 5);
  });

  it("budget <= 0 → 空计划", () => {
    for (const b of [0, -1, -0.5]) {
      const r = planDeltaAllocation(b, [row(1, 100)]);
      assert.deepEqual(r.plan, [], `budget=${b} 不该分配`);
      assert.equal(r.plannedSum, 0);
    }
  });

  it("权重全 0 → 按条数均分，不除零", () => {
    // 正常路径不会进来（调用方已过滤 weight > 0），但兜底分支不能崩
    const r = planDeltaAllocation(3, [row(1, 0), row(2, 0), row(3, 0)]);
    assert.equal(r.plannedSum, 3);
    assert.deepEqual(r.plan.map((p) => p.amt), [1, 1, 1]);
  });

  it("没有任何一条超过当前 rest（浮点防御）", () => {
    // 用一堆会产生浮点误差的权重
    const rows = Array.from({ length: 7 }, (_, i) => row(i + 1, 1 / 7));
    const r = planDeltaAllocation(0.1, rows);
    let spent = 0;
    for (const p of r.plan) {
      assert.ok(p.amt <= 0.1, `单条 ${p.amt} 不该超过 budget`);
      spent = Math.round((spent + p.amt) * 1e6) / 1e6;
      assert.ok(spent <= 0.1 + 1e-9, `累计分配 ${spent} 超过了 budget`);
    }
    assert.ok(r.rest >= 0, "rest 不能为负");
  });

  it("极小 budget 不会分出一堆 0 金额记录", () => {
    const r = planDeltaAllocation(0.000001, [row(1, 1), row(2, 1), row(3, 1)]);
    // 每条分到 0.0000003，round6 后可能成为 0 → 不进 plan
    for (const p of r.plan) assert.ok(p.amt > 0, "plan 里不该有金额 <= 0 的记录");
  });

  it("计划总额 + 剩余 = budget（守恒）", () => {
    const cases: [number, number[]][] = [
      [1, [1, 2, 3]],
      [10, [100, 1, 1]],
      [0.37, [5, 7, 11, 13]],
      [2, [1]],
    ];
    for (const [budget, weights] of cases) {
      const r = planDeltaAllocation(budget, weights.map((w, i) => row(i + 1, w)));
      const total = Math.round((r.plannedSum + r.rest) * 1e6) / 1e6;
      assert.equal(total, Math.round(budget * 1e6) / 1e6,
        `budget=${budget} weights=${weights}：计划 ${r.plannedSum} + 剩余 ${r.rest} 应等于 ${budget}`);
    }
  });
});
