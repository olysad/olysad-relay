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
    `${COOKIE_NAME}=${issueCookieValue()}; Path=/; Max-Age=${COOKIE_OPTIONS.maxAge}; HttpOnly; SameSite=Lax; Secure`,
  );
  return res;
}

export async function DELETE() {
  const res = Response.json({ ok: true });
  res.headers.append(
    "Set-Cookie",
    `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
  );
  return res;
}
