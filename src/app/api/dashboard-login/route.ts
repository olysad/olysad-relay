import { NextRequest } from "next/server";
import {
  COOKIE_NAME,
  COOKIE_OPTIONS,
  issueCookieValue,
  passwordMatches,
} from "@/lib/dashAuth";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  let password = "";
  try {
    const body = await req.json();
    if (typeof body?.password === "string") password = body.password;
  } catch {
    return Response.json({ error: "请求格式不对" }, { status: 400 });
  }

  if (!passwordMatches(password)) {
    // 故意不区分「空口令」和「口令错」，避免被试探
    return Response.json({ error: "口令不对" }, { status: 401 });
  }

  const res = Response.json({ ok: true });
  res.headers.append(
    "Set-Cookie",
    `${COOKIE_NAME}=${issueCookieValue()}${cookieAttrs(req)}`,
  );
  return res;
}

export async function DELETE(req: NextRequest) {
  const res = Response.json({ ok: true });
  res.headers.append(
    "Set-Cookie",
    `${COOKIE_NAME}=; Path=/; Max-Age=0${cookieAttrs(req)}`,
  );
  return res;
}

/**
 * Cookie 属性。Secure 只在 HTTPS 下加：
 * 本地用 http://IP:端口 测试时，带 Secure 的 Cookie 会被浏览器直接丢弃，
 * 表现成「口令明明对，登录完又跳回登录页」。
 */
function cookieAttrs(req: NextRequest): string {
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const isHttps = proto ? proto === "https" : req.nextUrl.protocol === "https:";
  return `; Path=/; Max-Age=${COOKIE_OPTIONS.maxAge}; HttpOnly; SameSite=Lax${isHttps ? "; Secure" : ""}`;
}
