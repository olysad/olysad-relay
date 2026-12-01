import { NextRequest } from "next/server";
import { SESSION_COOKIE, sessionCookieOptions, serializeCookie } from "@/lib/auth";

export const dynamic = "force-dynamic";

/**
 * 退出登录：把会话 Cookie 立刻作废。
 *
 * 会话是自签名的、服务端不存状态，所以「注销」= 让浏览器把 Cookie 删掉。
 * 已经泄露出去的 Cookie 在过期前仍然有效（7 天），
 * 要彻底作废所有设备的登录就换 SESSION_SECRET 并重新部署。
 */
export async function POST(req: NextRequest) {
  const res = Response.json({ ok: true });
  res.headers.append(
    "Set-Cookie",
    `${SESSION_COOKIE}=; ${serializeCookie({ ...sessionCookieOptions(req), maxAge: 0 })}`,
  );
  return res;
}
