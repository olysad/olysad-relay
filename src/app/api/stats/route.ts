import { loadStats } from "@/lib/usage";
import { statsEnabled, DASHBOARD_PASSWORD } from "@/lib/config";
import { COOKIE_NAME, passwordMatches, verifyCookieValue } from "@/lib/dashAuth";
import { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

function cookieFrom(req: NextRequest): string | undefined {
  const raw = req.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === COOKIE_NAME) return rest.join("=");
  }
  return undefined;
}

function authorized(req: NextRequest): boolean {
  if (!DASHBOARD_PASSWORD) return true; // 没设密码就不拦，方便首次部署

  // 1. 登录页发的 cookie（主要方式）
  if (verifyCookieValue(cookieFrom(req))) return true;

  // 2. Bearer 口令（脚本/curl 用）
  const auth = req.headers.get("authorization") ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return passwordMatches(auth.slice(7).trim());
  }

  // 3. ?key= 口令（保留兼容，书签老链接还能用）
  const key = req.nextUrl.searchParams.get("key");
  return key !== null && passwordMatches(key);
}

export async function GET(req: NextRequest) {
  if (!authorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
  if (!statsEnabled()) {
    return Response.json(
      { error: "stats disabled", detail: "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 未配置" },
      { status: 503 },
    );
  }
  const days = Number(req.nextUrl.searchParams.get("days") ?? 7);
  try {
    const stats = await loadStats(Number.isFinite(days) ? days : 7);
    return Response.json(stats);
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}
