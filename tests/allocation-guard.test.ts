/**
 * 架构约束测试：**只有管理员手动分配额度才走「剩余余额」校核**。
 *
 * 业务规则（2026-12-03 用户明确）：
 *   - 用户充值（爱发电订单入账）→ 钱已经付了，必须到账，**不查余额**；
 *   - 兑换码等未来提额路径同理（先垫资、后补仓）；
 *   - 只有管理员手动分配额度（建号初始限额、改限额）才校核
 *     「所有人限额之和 ≤ 剩余估算余额」。
 *
 * 为什么用「扫源码」这种笨办法钉住：这个边界是**架构性的**，不是某个函数对不对，
 * 一旦有人把 checkAllocation / remainingBudget 接进充值路径，用户付完钱可能是 500
 * 或直接不到账。单测不好覆盖（要真连库），静态扫描最直接：违反就红。
 *
 * 白名单只有两个管理员接口和 budget.ts 自己（定义处）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(TESTS_DIR);
const SRC = join(ROOT, "src");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(p);
  }
  return out;
}

function relPosix(p: string): string {
  return relative(ROOT, p).split(sep).join("/");
}

/** 允许出现「余额校核」的源码文件（定义处 + 两个管理员分配接口） */
const ALLOWED_CALLERS = new Set([
  "src/lib/budget.ts",
  "src/app/api/admin/users/route.ts",
  "src/app/api/admin/users/[id]/route.ts",
]);

describe("余额校核的边界：只有管理员手动分配额度才查", () => {
  const callers = walk(SRC)
    .map((p) => ({ path: relPosix(p), text: readFileSync(p, "utf8") }))
    .filter((f) => f.text.includes("checkAllocation("))
    .map((f) => f.path);

  it("checkAllocation 只出现在白名单三个文件里", () => {
    const extra = callers.filter((p) => !ALLOWED_CALLERS.has(p)).sort();
    assert.deepEqual(
      extra,
      [],
      `有文件在管理员分配路径之外引用了余额校核（会卡住用户充值）：\n  ${extra.join("\n  ")}`,
    );
  });

  it("两个管理员分配接口都真的在校核（防误删）", () => {
    assert.ok(callers.includes("src/app/api/admin/users/route.ts"), "建号时少了总额校核");
    assert.ok(callers.includes("src/app/api/admin/users/[id]/route.ts"), "改限额时少了总额校核");
  });

  it("充值入账模块（orderStore）不引用任何余额校核", () => {
    const text = readFileSync(join(ROOT, "src/lib/orderStore.ts"), "utf8");
    for (const word of ["checkAllocation(", "remainingBudget("]) {
      assert.equal(
        text.includes(word),
        false,
        `orderStore.ts 里出现了 ${word}：用户充值不能走余额校核（钱已付，必须到账）`,
      );
    }
  });
});
