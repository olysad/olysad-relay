import { loadCallsPage, type CallPathFilter, type CallStatusFilter } from "@/lib/usage";
import { statsEnabled } from "@/lib/config";
import { dashboardAuthorized, unauthorized } from "@/lib/apiAuth";
import { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

const PATHS: CallPathFilter[] = ["all", "chat", "aux"];
const STATUSES: CallStatusFilter[] = ["all", "failed"];

/**
 * 记录页数据：GET /api/calls?page=1&limit=30&path=all|chat|aux&status=all|failed
 * 只返回当前页；筛选在数据库侧做，免得把整张表拉到前端再过滤。
 */
export async function GET(req: NextRequest) {
  if (!dashboardAuthorized(req)) return unauthorized();
  if (!statsEnabled()) {
    return Response.json(
      { error: "stats disabled", detail: "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 未配置" },
      { status: 503 },
    );
  }
  const sp = req.nextUrl.searchParams;
  const page = Number(sp.get("page") ?? 1);
  const limit = Number(sp.get("limit") ?? 30);
  const path = sp.get("path") ?? "all";
  const status = sp.get("status") ?? "all";

  try {
    const res = await loadCallsPage({
      page: Number.isFinite(page) ? page : 1,
      limit: Number.isFinite(limit) ? limit : 30,
      path: PATHS.includes(path as CallPathFilter) ? (path as CallPathFilter) : "all",
      status: STATUSES.includes(status as CallStatusFilter) ? (status as CallStatusFilter) : "all",
    });
    return Response.json(res);
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}
