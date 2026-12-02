import { cookies } from "next/headers";
import { SESSION_COOKIE, verifySession } from "./auth";
import { findUserById, isBanned } from "./users";
import type { SessionUser, User } from "./types";

/**
 * 会话 → 用户 的编排层。
 *
 * 依赖方向只有一条：session → auth（验签）+ users（查库）。
 * auth.ts 只管签名、users.ts 只管表，谁都不认识对方，这里把它们拼起来。
 *
 * 为什么「验签之后还要回库查一次」：签名只能证明「这张签证是我们签的」，
 * 证明不了「人还该不该有这些权限」。删号 / 降级 / 改名之后，
 * 旧 Cookie 必须在下一秒就失效——回库一查就知道。
 */

/**
 * 服务端读会话。
 *
 * 查库失败（Supabase 抖了 / 网络抖了）时退回签名里的信息，
 * 宁可少拦一次，也不要因为数据库瞬断把所有人踢下线。
 */
export async function getSession(): Promise<User | null> {
  const jar = await cookies();
  return resolveSession(jar.get(SESSION_COOKIE)?.value);
}

/** 拿一段原始 Cookie 值换用户；接口层（有 req 对象、没有 cookies() 上下文）用这个 */
export async function resolveSession(cookieValue: string | undefined): Promise<User | null> {
  const session = verifySession(cookieValue);
  if (!session) return null;
  try {
    const fresh = await findUserById(session.id);
    // 查得到库、但用户没了：会话作废
    if (!fresh) return null;
    // 账号被封禁：**已登录的会话立即失效**。
    // 这一句是「封禁」对网站本身的立即生效点——不解这一刀，
    // 被封的人手里的 Cookie 还能继续进控制台，直到过期为止。
    if (isBanned(fresh)) return null;
    // 会话版本对不上：签发之后改过密码 / 被管理员强制下线 / 自己退出过所有设备。
    // 这一刀是「会话可撤销」的生效点，旧 Cookie 下一次请求就作废。
    if (fresh.sessionVersion !== session.sessionVersion) return null;
    return fresh;
  } catch {
    // 查库失败（Supabase 抖了）：退回签名里的信息，宁可少拦一次，
    // 也不要因为数据库瞬断把所有人踢下线。
    //
    // 这里是**降级信任签名**：签名里的 sessionVersion 原样带出去，
    // 但这一期间**无法比对版本**——改密 / 强制下线在这里暂时拦不住，
    // 等数据库恢复后下一次请求才会作废。这是已知取舍，可接受：
    // 数据库都连不上时，本来也没法撤销任何东西。
    //
    // 这里 status 只能是 active：签名里没有这个字段，也判断不了封没封。
    // 真正要紧的 key（转发）不依赖这条路，它每次都回库查，见 keys.ts。
    return { ...(session as SessionUser), status: "active", created_at: "" };
  }
}

/** 必须已登录，否则 null（调用方回 401 / 跳登录页） */
export async function requireUser(): Promise<User | null> {
  return getSession();
}

/** 必须已登录且是管理员，否则 null（调用方回 401 / 403） */
export async function requireAdmin(): Promise<User | null> {
  const user = await getSession();
  return user && user.role === "admin" ? user : null;
}
