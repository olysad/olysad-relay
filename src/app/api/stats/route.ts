import { loadStats } from "@/lib/usage";
import { statsEnabled, DASHBOARD_PASSWORD } from "@/lib/config";
import { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

function authorized(req: NextRequest): boolean {
  if (!DASHBOARD_PASSWORD) return true; // 没设密码就不拦，方便首次部署
  const auth = req.headers.get("authorization") ?? "";
  if (auth.startsWith("Bearer ")) return auth.slice(7) === DASHBOARD_PASSWORD;
  // 也接受 ?key= 便于浏览器直接打开
  return req.nextUrl.searchParams.get("key") === DASHBOARD_PASSWORD;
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
