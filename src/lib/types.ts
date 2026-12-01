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

/** 对外暴露的用户信息，永远不含 password_hash */
export interface User {
  id: number;
  username: string;
  role: Role;
  created_at: string;
}

/** 会话里携带的最小信息（不含 created_at：那是库里的，会话不用背） */
export interface SessionUser {
  id: number;
  username: string;
  role: Role;
}
