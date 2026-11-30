import { loadStats } from "@/lib/usage";
import { statsEnabled } from "@/lib/config";
import { dashboardAuthorized, unauthorized } from "@/lib/apiAuth";
import { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  if (!dashboardAuthorized(req)) return unauthorized();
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
