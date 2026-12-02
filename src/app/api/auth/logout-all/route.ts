import { NextRequest } from "next/server";
import { SESSION_COOKIE, sessionCookieOptions, serializeCookie } from "@/lib/auth";
import { jsonError, requireApiUser } from "@/lib/apiAuth";
import { bumpSessionVersion } from "@/lib/users";
import { logAudit } from "@/lib/audit";

export const dynamic = "force-dynamic";

/**
 * 退出所有设备：把当前账号的会话版本 +1。
 *
 * 和 /api/auth/logout（只删本机 Cookie）的区别：
 *  - logout 只是让**这台浏览器**不再带 Cookie，别的设备、已经泄露出去的 Cookie
 *    在 7 天过期前照样能用；
 *  - 这里回库把 session_version +1，所有已签发的会话下一次请求就版本对不上、全部作废。
 *
 * 本机 Cookie 也要顺手清掉，否则浏览器还会继续带着一张已作废的 Cookie，
 * 表现成「点了退出但仍显示登录中」的抖动（下一次请求才会被踢）。
 */
export async function POST(req: NextRequest) {
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  try {
    // 账号在极短时间内被删时 bump 返回 false：Cookie 照样清，按已退出处理。
    await bumpSessionVersion(user.id);

    // 审计落库失败不影响退出：logAudit 内部吞异常（见 audit.ts）。
    await logAudit({
      action: "auth.logout_all",
      actor: { id: user.id, username: user.username },
      targetType: "user",
      targetId: String(user.id),
      detail: { reason: "user logout all devices" },
      req,
    });

    const res = Response.json({ ok: true });
    res.headers.append(
      "Set-Cookie",
      `${SESSION_COOKIE}=; ${serializeCookie({ ...sessionCookieOptions(req), maxAge: 0 })}`,
    );
    return res;
  } catch (e) {
    console.error("[auth/logout-all] 失败:", (e as Error).message);
    return jsonError(500, "退出所有设备失败", (e as Error).message);
  }
}
