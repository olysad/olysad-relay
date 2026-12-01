import { NextRequest } from "next/server";
import { badRequest, jsonError, statsDisabled } from "@/lib/apiAuth";
import { SESSION_COOKIE, sessionCookieOptions, serializeCookie, signSession } from "@/lib/auth";
import { statsEnabled } from "@/lib/config";
import { login, normalizeUsername } from "@/lib/users";

export const dynamic = "force-dynamic";

/**
 * 登录。成功发一个 httpOnly 会话 Cookie。
 *
 * body: { username, password }
 *   200 → { ok: true, user }
 *   401 → 用户名或密码不对（故意不区分是哪一项）
 */
export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();

  let body: { username?: unknown; password?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("请求格式不对");
  }

  const username = normalizeUsername(body.username);
  const password = typeof body.password === "string" ? body.password : "";

  try {
    const result = await login(username, password);
    if (!result.ok) {
      return jsonError(401, "用户名或密码不对");
    }
    const res = Response.json({ ok: true, user: result.user });
    res.headers.append(
      "Set-Cookie",
      `${SESSION_COOKIE}=${encodeURIComponent(signSession(result.user))}; ${serializeCookie(
        sessionCookieOptions(req),
      )}`,
    );
    return res;
  } catch (e) {
    console.error("[auth/login] 失败:", (e as Error).message);
    return jsonError(500, "登录失败", (e as Error).message);
  }
}
