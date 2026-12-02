/**
 * 账号相关的公共类型。
 *
 * 单独放一个文件是为了断开 auth.ts ↔ users.ts 的双向依赖：
 * users 需要 auth 的哈希函数（users → auth，单向是对的），
 * auth 只认得出「这是谁」这个形状，不该反过来认识 users 的模块本身。
 * 两边都从这里拿类型，import 关系就是干净的一条直线。
 */

/** admin 能改上游密钥 / 单价 / 充值额；user 只能看自己的东西 */
export type Role = "admin" | "user";

/**
 * 账号状态。库里有同名约束 relay_users_status_check。
 *
 * 为什么是状态而不是布尔 is_banned：以后要加「限时封禁」「只读」这类，
 * 布尔就得再开一列，每处判断都得同时看两个字段。现在只有两种，
 * 但所有判断都走 users.ts 的 isBanned() 一个入口，扩展时只改那一处。
 */
export type UserStatus = "active" | "banned";

/** 对外暴露的用户信息，永远不含 password_hash */
export interface User {
  id: number;
  username: string;
  role: Role;
  /** 账号状态。缺失时按 active 处理（兼容还没跑迁移的库） */
  status: UserStatus;
  /**
   * 会话版本号。每次「改密码 / 强制下线 / 退出所有设备」都 +1，
   * 会话里签的是签发时的值，回库比对不一致就让旧会话作废。
   * 库里的列是 session_version，缺失时按 0 处理（兼容还没跑迁移的库）。
   */
  sessionVersion: number;
  created_at: string;
}

/** 会话里携带的最小信息（不含 created_at：那是库里的，会话不用背） */
export interface SessionUser {
  id: number;
  username: string;
  role: Role;
  /** 签发会话时的版本号；Cookie 里字段名是 v，老 Cookie 没有它按 0 处理 */
  sessionVersion: number;
}
