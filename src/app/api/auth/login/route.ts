import { NextRequest } from "next/server";
import { badRequest, jsonError, statsDisabled } from "@/lib/apiAuth";
import { SESSION_COOKIE, sessionCookieOptions, serializeCookie, signSession } from "@/lib/auth";
import { statsEnabled } from "@/lib/config";
import { hitRateLimit } from "@/lib/ratelimit";
import { login, normalizeUsername } from "@/lib/users";

export const dynamic = "force-dynamic";

/**
 * 登录。成功发一个 httpOnly 会话 Cookie。
 *
 * body: { username, password }
 *   200 → { ok: true, user }
 *   401 → 用户名或密码不对（故意不区分是哪一项）
 *
 * 暴力破解防护（2026-12-01 加）：
 *   - 按**用户名**限流：20 次 / 5 分钟。账号体系跟运营环境（Vercel）绑在一起，
 *     代理链路上拿 IP 头不可信（客户端能伪造 x-forwarded-for，拿它当限流键等于送一把钥匙），
 *     所以用「打谁」当键，直接护住账号本身；
 *   - 密码校验是 scrypt（约 50~100ms 一次），限流同时也挡住「用登录接口打满 CPU」。
 *   - 进程内计数，多实例各数各的：实际放行量是「实例数 × 20」。这是可用性和精度的取舍，
 *     见 ratelimit.ts 文件头；真要卡死可以换共享存储。
 *   - 响应仍然是 401 的同一句文案（改 429 会让客户端把「被限流」当成「密码错了」，
 *     反而更容易误判成账号问题），但带 Retry-After，脚本能看出是被限了。
 */
const LOGIN_LIMIT = 20;
const LOGIN_WINDOW_MS = 5 * 60_000;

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

  // 用户名先归一化再当限流键：大小写 / 首尾空格的变体算同一个桶，
  // 否则「Bob」「bob」「 bob」就能各刷一份额度。空用户名的请求一律不进计算（下面直接失败）。
  if (username) {
    const rl = hitRateLimit(`login:${username.toLowerCase()}`, LOGIN_LIMIT, LOGIN_WINDOW_MS);
    if (!rl.allowed) {
      return Response.json(
        { error: "用户名或密码不对" },
        { status: 401, headers: { "Retry-After": String(rl.resetInSeconds) } },
      );
    }
  }

  try {
    const result = await login(username, password);
    if (!result.ok) {
      // 和 _components/LoginForm.tsx 的 401 文案**必须一致**：
      // 前端看到中文就直接显示，两边写法不同会在页面上露出两套说法。
      // 这句对「密码错 / 账号被封」是同一条，不泄露账号状态。
      return jsonError(401, "用户名或密码不对（如果账号已被停用，请联系管理员）");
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
