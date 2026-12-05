import { NextRequest } from "next/server";
import { SESSION_COOKIE } from "./auth";
import { resolveSession } from "./session";
import type { Role, User } from "./types";

/**
 * 接口鉴权的统一入口。
 *
 * 只有一种身份：网站账号（会话 Cookie）。不再有「口令 cookie / Bearer 口令 / ?key=」
 * 那套多路兜底——多一种放行方式就多一处能漏。脚本要调接口就自己登录拿 Cookie。
 *
 * 转发路由（/[...path]）不用这里，它认的是 sk-oly-* 密钥，见 keys.ts。
 */

/** 接口统一错误体；前端只看 error，detail 给人排错 */
export function jsonError(status: number, error: string, detail?: string) {
  return Response.json(detail ? { error, detail } : { error }, { status });
}

/**
 * 500 专用：**生产环境不回 detail**，只把它写进服务端日志。
 *
 * 为什么单独开一个（2026-12-05）：原来 28 处 500 都直接传
 * `(e as Error).message`，而那个 message 多半是 PostgREST 的原始报错，
 * 里面带表名、列名、约束名（例如 `relation "public.relay_users" does not exist`
 * / `duplicate key value violates unique constraint "relay_users_username_key"`）。
 * 这些是给排障用的内部结构信息，不该出现在接口响应里：
 *
 *   - 匿名可达的 `/api/auth/login` 是唯一能触发 500 的公开接口，
 *     虽然前端 `LoginForm` 遇到中文 error 会直接返回、不显示 detail（见 :179），
 *     但**直接 curl API 的人照样能拿到**；
 *   - 已登录用户的接口 500 也会把表结构细节漏给普通用户。
 *
 * 开发环境（`NODE_ENV !== "production"`）保留 detail，方便本地排查。
 * **不要**用它来改写 503（未配 Supabase 那种是配置提示，不是内部错误）。
 *
 * @param label 对外文案，必须是中文、不含内部信息（前端见到中文会直接显示）
 * @param e     原始异常，只进日志
 */
export function serverError(label: string, e: unknown): Response {
  const detail = e instanceof Error ? e.message : String(e);
  // 日志统一在这里打：调用点不要再自己 console.error 一遍（2026-12-05 收口，
  // 原来有 7 处调用点在 catch 里打了一条、这里又打一条，生产日志重复两行）。
  // 想加更具体的模块前缀就改 label——它同时是「对用户的文案」和「日志里的标识」，
  // 所以 label 要写成「建号失败」这种既对用户友好、又能定位的短语。
  console.error(`[api] ${label}:`, detail);
  return jsonError(500, label, process.env.NODE_ENV === "production" ? undefined : detail);
}

export function unauthorized() {
  return jsonError(401, "未登录");
}

export function forbidden() {
  return jsonError(403, "需要管理员权限");
}

export function badRequest(detail: string) {
  return jsonError(400, detail);
}

export function notFound() {
  return jsonError(404, "找不到");
}

export function statsDisabled() {
  return jsonError(503, "统计未启用", "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 未配置");
}

/**
 * 鉴权结果：**判别联合**，user 和 error 二者必有其一是 undefined。
 *
 * 为什么要这么较真：以前写成 `{ user: User | null; error?: Response }`，
 * 有人写 `if (!user) return error!` —— 非管理员时 user 有值、error 也有值，
 * 条件不成立，403 被静默丢掉，管理员接口对普通用户一路放行。
 *
 * 改成判别联合后，`user` 收窄成 User 的分支里 error 必然是 undefined，
 * 想 early-return 错误就只能写 `if (error) return error`，
 * 写错了 tsc 直接报错——从类型上堵死这类漏洞复发。
 */
export type AuthResult =
  | { user: User; error?: undefined }
  | { user: null; error: Response };

function cookieFrom(req: NextRequest): string | undefined {
  const raw = req.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === SESSION_COOKIE) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

/**
 * 从请求里认人。验签 + 回库确认「这个人还在」的活都交给 session.ts，
 * 这里只负责从 Cookie 头里把值捞出来（Route Handler 里没有 cookies() 上下文）。
 */
export async function currentUser(req: NextRequest): Promise<User | null> {
  return resolveSession(cookieFrom(req));
}

/** 必须登录。没登录时 error 是现成的 401 响应，直接 return 出去 */
export async function requireApiUser(req: NextRequest): Promise<AuthResult> {
  const user = await currentUser(req);
  return user ? { user } : { user: null, error: unauthorized() };
}

/**
 * 必须登录且是管理员。
 *
 * 非管理员时 user 一律给 null：错误分支里不夹带用户对象，
 * 调用方只要处理了 error 就自然拿不到能干活的 user，
 * 少一条「忘了判断角色还继续往下跑」的路。
 */
export async function requireApiAdmin(req: NextRequest): Promise<AuthResult> {
  const user = await currentUser(req);
  if (!user) return { user: null, error: unauthorized() };
  if (user.role !== "admin") return { user: null, error: forbidden() };
  return { user };
}

/** 是不是管理员角色（不看登录态） */
export function isAdmin(role: Role | undefined | null): boolean {
  return role === "admin";
}

/**
 * 用量查询里可选的 ?key_id=：
 *   - 不传 / 空 / "all" → null（当前用户的全部）
 *   - 非法数字 → "invalid"（调用方回 400）
 * 注意：这里只解析，不校验归属；归属（是不是自己的）交给查询层，
 * 免得两处各判断一套、漏一处就串数据。
 */
export function parseKeyId(raw: string | null): number | null | "invalid" {
  if (raw == null || raw.trim() === "" || raw.trim() === "all") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return "invalid";
  return n;
}
