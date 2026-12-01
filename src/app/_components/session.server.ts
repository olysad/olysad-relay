/**
 * 服务端读会话。**只给服务端组件 / 页面用**，文件名带 `.server` 提醒别从客户端引入
 * （客户端要用的东西都在同目录的 session.ts）。
 *
 * 这里走 `@/lib/session` 的 `getSession()`；那几个模块由后端同学维护，
 * 所以用运行时动态 import 而不是顶层 import：
 *  - 模块还没落地时（前端先写、后端后写），页面照样能编译能打开，
 *    只是菜单显示「未登录」，不会整个站白屏；
 *  - 布局层不需要把服务端模块静态绑死。
 *
 * 别的页面照抄这段宽松写法要谨慎：页面自己该用
 * `const me = await requireUser(); if (!me) redirect("/login")`，该拦就拦。
 */
import { normalizeUser, type SessionUser } from "./session";

export async function currentUser(): Promise<SessionUser | null> {
  try {
    const mod = await import("@/lib/session");
    const user = await mod.getSession();
    return normalizeUser(user);
  } catch {
    return null;
  }
}
