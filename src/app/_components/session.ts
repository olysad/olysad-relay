/**
 * 登录用户的形状 + 几个和会话有关的小工具。
 *
 * 这个文件**不能** import 任何服务端模块：
 * 客户端组件（LoginForm / SiteMenu）也会引入它，一旦带上 `next/headers` 之类的导入，
 * 整个客户端包就会炸（Next 会报 "You're importing a component that needs next/headers"）。
 * 所以「读会话」拆在 session.server.ts 里，只有服务端组件用得到它。
 */

/** 登录用户的公开信息。字段跟 GET /api/me 的 {user} 一致 */
export interface SessionUser {
  id: number;
  username: string;
  role: "admin" | "user";
  created_at?: string;
}

/** 账号规则：前后端共用。3–32 位字母、数字、下划线、横线 */
export const USER_RE = /^[A-Za-z0-9_-]{3,32}$/;

/** 密码最短长度 */
export const MIN_PASSWORD = 8;

/** 注册 / 登录成功后的默认落地页 */
export const DEFAULT_NEXT = "/console";

/**
 * 登录后往哪儿跳。`?next=` 由登录页带上，只认站内路径，
 * 免得被人拿 `?from=https://别的站` 当开放跳转使。
 */
export function safeNext(raw: string | null | undefined): string {
  if (!raw) return "";
  if (!raw.startsWith("/") || raw.startsWith("//")) return "";
  return raw;
}

/** 把后端回来的用户对象收成固定形状；多了少了都不影响界面 */
export function normalizeUser(raw: unknown): SessionUser | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = Number(o.id);
  const username = typeof o.username === "string" ? o.username : "";
  if (!Number.isInteger(id) || id <= 0 || !username) return null;
  return {
    id,
    username,
    role: o.role === "admin" ? "admin" : "user",
    created_at: typeof o.created_at === "string" ? o.created_at : undefined,
  };
}

/** 浏览器：问后端 GET /api/me，401 就是没登录 */
export async function fetchMe(): Promise<SessionUser | null> {
  const res = await fetch("/api/me", {
    cache: "no-store",
    credentials: "same-origin",
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return normalizeUser(data?.user);
}
