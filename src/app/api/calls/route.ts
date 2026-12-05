import { NextRequest } from "next/server";
import { badRequest, jsonError, notFound, parseKeyId, requireApiUser, serverError, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { buildScope, loadCallsPage, type CallPathFilter, type CallStatusFilter } from "@/lib/usage";

export const dynamic = "force-dynamic";

const PATHS: CallPathFilter[] = ["all", "chat", "aux"];
const STATUSES: CallStatusFilter[] = ["all", "failed"];

/**
 * 记录页数据：GET /api/calls?page=1&limit=30&path=all|chat|aux&status=all|failed[&key_id=N | &source=web]
 * 只返回当前页；筛选在数据库侧做，免得把整张表拉到前端再过滤。
 * 可见范围同 /api/stats：普通用户只看自己密钥的调用。
 *
 * source=web：只看网页版（`key_id is null`）的记录，和 key_id 互斥（同时出现 400）。
 * 见 stats/route.ts 与 usage.ts 的 buildScope。
 */
export async function GET(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  const sp = req.nextUrl.searchParams;
  const keyId = parseKeyId(sp.get("key_id"));
  if (keyId === "invalid") return badRequest("key_id 不合法");
  const source = sp.get("source");

  const scoped = await buildScope(user, keyId, source);
  if (!scoped.ok) {
    if (scoped.status === 404) return notFound();
    if (keyId != null && source === "web") return badRequest("source=web 与 key_id 不能同时使用");
    return badRequest(keyId != null ? "key_id 不合法" : "source 只支持 web");
  }

  const page = Number(sp.get("page") ?? 1);
  const limit = Number(sp.get("limit") ?? 30);
  const path = sp.get("path") ?? "all";
  const status = sp.get("status") ?? "all";

  try {
    const res = await loadCallsPage({
      scope: scoped.scope,
      page: Number.isFinite(page) ? page : 1,
      limit: Number.isFinite(limit) ? limit : 30,
      path: PATHS.includes(path as CallPathFilter) ? (path as CallPathFilter) : "all",
      status: STATUSES.includes(status as CallStatusFilter) ? (status as CallStatusFilter) : "all",
    });
    return Response.json(res);
  } catch (e) {
    return serverError("读取记录失败", e);
  }
}
