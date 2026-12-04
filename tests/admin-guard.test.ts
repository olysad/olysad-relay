/**
 * src/lib/users.ts → lastAdminGuard 的纯函数测试。
 *
 * 为什么值得钉住：这条判定管的是「谁还能管后台」。判错一次（多放一个删除/降级）
 * 就可能让全站没有可用管理员，谁也进不去——2026-12-04 就真出过这个漏洞：
 * 原实现数「全部管理员」（含已封禁的），于是 A 活跃 + B 已封禁时，
 * A 把自己降级能通过检查，降完全站可用管理员变成 0。
 *
 * 下面第一个 describe 就是那个漏洞的原样复现，改动它之前先看 route 文件头的说明。
 *
 * 导入链：users.ts 顶层 import supabase / config 等，都无副作用（adminClient 懒创建），
 * 这里只碰纯函数 lastAdminGuard，不连数据库。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { lastAdminGuard, type AdminTarget } from "../src/lib/users";

const activeAdmin: AdminTarget = { role: "admin", status: "active" };
const bannedAdmin: AdminTarget = { role: "admin", status: "banned" };
const normalUser: AdminTarget = { role: "user", status: "active" };
const bannedUser: AdminTarget = { role: "user", status: "banned" };

describe("lastAdminGuard：最后一个可用管理员的保护（漏洞复现场景）", () => {
  it("【漏洞原样】A 活跃 + B 已封禁，A 把自己降级 → 必须拦住", () => {
    // activeAdmins = 1（只有 A 是可用管理员；B 已封禁不计）
    // 改之前：数的是「全部管理员」= 2，放行 → 降级后全站 0 个可用管理员
    const reason = lastAdminGuard(activeAdmin, 1, "demote");
    assert.notEqual(reason, null, "最后一个可用管理员不能自我降级");
    assert.match(reason!, /最后一个可用的管理员/);
    assert.match(reason!, /不能降级/);
  });

  it("【漏洞原样】同上场景，删除自己 → 必须拦住", () => {
    const reason = lastAdminGuard(activeAdmin, 1, "delete");
    assert.notEqual(reason, null);
    assert.match(reason!, /不能删除/);
  });

  it("两个可用管理员时，降级其中一个 → 放行（还剩 1 个）", () => {
    assert.equal(lastAdminGuard(activeAdmin, 2, "demote"), null);
  });

  it("两个可用管理员时，删除其中一个 → 放行", () => {
    assert.equal(lastAdminGuard(activeAdmin, 2, "delete"), null);
  });
});

describe("lastAdminGuard：已封禁的管理员不占可用名额", () => {
  it("目标已封禁、全站只剩 1 个可用管理员，删他 → 放行", () => {
    // 这是 countAdmins 注释里那条「删已封禁的不该卡住」的设计意图：
    // 删掉一个登不进来的人，可用管理员数量没变。
    assert.equal(lastAdminGuard(bannedAdmin, 1, "delete"), null);
  });

  it("目标已封禁、全站只剩 1 个可用管理员，降级他 → 放行", () => {
    assert.equal(lastAdminGuard(bannedAdmin, 1, "demote"), null);
  });

  it("全站只有他自己一个可用管理员、他却是已封禁的（矛盾态）也放行", () => {
    // 理论上不该出现（已封禁就不是可用），但万一数据坏了也别把操作卡死
    assert.equal(lastAdminGuard(bannedAdmin, 0, "delete"), null);
  });
});

describe("lastAdminGuard：普通账号一律放行", () => {
  it("普通用户，全站只剩 1 个可用管理员 → 删他放行", () => {
    assert.equal(lastAdminGuard(normalUser, 1, "delete"), null);
  });

  it("普通用户，全站只剩 1 个可用管理员 → 降级他放行（本来就是 user）", () => {
    assert.equal(lastAdminGuard(normalUser, 1, "demote"), null);
  });

  it("已封禁的普通用户 → 放行", () => {
    assert.equal(lastAdminGuard(bannedUser, 1, "delete"), null);
  });
});

describe("lastAdminGuard：边界值", () => {
  it("activeAdmins = 0 且目标是可用管理员（数据矛盾）→ 仍然拦住", () => {
    // 0 <= 1，走保护分支。宁可拒一次也别放行成零管理员
    assert.notEqual(lastAdminGuard(activeAdmin, 0, "demote"), null);
    assert.notEqual(lastAdminGuard(activeAdmin, 0, "delete"), null);
  });

  it("activeAdmins = 1 是唯一的拦截点，2 就放行", () => {
    assert.notEqual(lastAdminGuard(activeAdmin, 1, "delete"), null);
    assert.equal(lastAdminGuard(activeAdmin, 2, "delete"), null);
  });

  it("文案区分「降级」和「删除」，别混用", () => {
    const demote = lastAdminGuard(activeAdmin, 1, "demote")!;
    const del = lastAdminGuard(activeAdmin, 1, "delete")!;
    assert.match(demote, /降级/);
    assert.doesNotMatch(demote, /删除/);
    assert.match(del, /删除/);
    assert.doesNotMatch(del, /降级/);
  });
});
