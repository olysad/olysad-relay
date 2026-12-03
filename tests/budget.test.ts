/**
 * src/lib/budget.ts → isOverAllocated 的纯函数测试。
 *
 * 为什么值得钉住：这是「已分配限额是否超过剩余估算余额」的唯一判定，
 * 保存校核（checkAllocation）和管理页顶部汇总（/api/admin/users 的 quota.over）共用它。
 * 2026-12-03 修过一个假警报：余额 4 位小数、限额/页面只到分，前端拿原始浮点直接比，
 * 把 $19.8461 和 $19.85 之间不到 1 分的差说成「已分配超过余额」。
 *
 * 导入链说明：budget.ts 顶层 import billing / upstream / config，
 * 三者顶层都没有副作用（adminClient 懒创建、statsEnabled 只读环境变量），
 * 导入不会连数据库。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { isOverAllocated } from "../src/lib/budget";

describe("isOverAllocated：已分配是否真的超过剩余余额（按分比较）", () => {
  it("余额查不到（null）→ 不算超，界面显示「未知」", () => {
    assert.equal(isOverAllocated(10, null), false);
  });

  it("已分配 < 余额 → 不超", () => {
    assert.equal(isOverAllocated(10, 10.01), false);
  });

  it("已分配 == 余额 → 不超（恰好等于余额是允许的）", () => {
    assert.equal(isOverAllocated(19.85, 19.85), false);
  });

  it("显示相同（都是 $19.85）、4 位小数略小的余额 → 不报超（不足 1 分）", () => {
    // 真实场景：充值 35 − 上游已用 15.1539 = 19.8461；页面两处都显示 $19.85
    assert.equal(isOverAllocated(19.85, 19.8461), false);
  });

  it("真超过 1 分 → 报超", () => {
    assert.equal(isOverAllocated(19.86, 19.8461), true);
    assert.equal(isOverAllocated(20, 19.99), true);
  });

  it("浮点尾巴不影响判定：0.1 + 0.2 与 0.3 按分相等", () => {
    assert.equal(isOverAllocated(0.1 + 0.2, 0.3), false);
  });

  it("余额为负（已超支）→ 报超", () => {
    assert.equal(isOverAllocated(0, -0.01), true);
  });
});
