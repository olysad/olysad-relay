import type { UserStatus } from "./types";

/**
 * 账号状态的判断与归一化。
 *
 * 2026-12-02 单独成模块的原因：
 *   以前这些函数写在 users.ts 里，但**转发鉴权（keys.ts）需要判断「这把密钥的
 *   主人是不是被封了」**——于是 keys.ts 被迫 import users.ts，两个本来平行的领域
 *   （密钥 / 账号）在鉴权路径上直接绑死。users.ts 一改，可能连转发一起挂。
 *
 *   抽出来之后依赖变成：
 *       keys.ts  ──┐
 *                  ├──→ userStatus.ts ──→ types.ts（只有类型）
 *       users.ts ──┘
 *   两边都只认识「状态」这一个概念，谁也不认识谁。
 *
 * 这个文件**不碰数据库、不 import 任何业务模块**，全是纯函数，好测也好读。
 * 需要读写账号状态的请用 users.ts（那是账号表的入口）；
 * 这里只管「给一个状态值，判断它算不算被封」。
 */

/**
 * 状态归一化：认不出来的一律按 active。
 *
 * 为什么是「认不出 → active」而不是反过来：迁移没跑过 / 某次查询没带上这一列时，
 * 值是 undefined。这时候如果按「不认识就封」处理，**全站所有人会同时被拒**——
 * 一次部署失误就把所有用户停掉。反过来按 active 处理，最坏情况是「这次封禁没生效」，
 * 影响一个人、且管理员很快会发现按钮没反应。
 *
 * 库里有 check 约束保证只可能是 active / banned，这里的兜底是防「代码比迁移先上」。
 */
export function toStatus(raw: unknown): UserStatus {
  return raw === "banned" ? "banned" : "active";
}

/**
 * 这个账号算不算被封禁。**全站判断账号状态只走这一个入口**，
 * 别在各处直接比较 `status === "active"`。
 *
 * 理由：以后要加「限时封禁」（banned_until 到点自动解封）之类的规则，
 * 只改这一个函数，keys.ts / session.ts / users.ts 的调用方全都不用动。
 *
 * 语义：**不是 active 就视为封禁**。user 为 null / undefined（账号已经不存在）
 * 也算封禁——调用方本来也不该放行一个查不到的账号。
 */
export function isBanned(user: { status: UserStatus } | null | undefined): boolean {
  if (!user) return true;
  return user.status !== "active";
}
