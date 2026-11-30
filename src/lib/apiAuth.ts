import { NextRequest } from "next/server";
import { DASHBOARD_PASSWORD } from "./config";
import { COOKIE_NAME, passwordMatches, verifyCookieValue } from "./dashAuth";

function cookieFrom(req: NextRequest): string | undefined {
  const raw = req.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === COOKIE_NAME) return rest.join("=");
  }
  return undefined;
}

/**
 * 面板接口的鉴权：cookie / Bearer / ?key= 三种都认。
 * 任何时候 DASHBOARD_PASSWORD 为空都放行，方便首次部署。
 */
export function dashboardAuthorized(req: NextRequest): boolean {
  if (!DASHBOARD_PASSWORD) return true;

  // 1. 登录页发的 cookie（主要方式）
  if (verifyCookieValue(cookieFrom(req))) return true;

  // 2. Bearer 口令（脚本 / curl 用）
  const auth = req.headers.get("authorization") ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return passwordMatches(auth.slice(7).trim());
  }

  // 3. ?key= 口令（保留兼容，书签老链接还能用）
  const key = req.nextUrl.searchParams.get("key");
  return key !== null && passwordMatches(key);
}

export function unauthorized() {
  return Response.json({ error: "unauthorized" }, { status: 401 });
}
