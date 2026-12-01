import { NextRequest } from "next/server";
import { badRequest, jsonError, notFound, parseKeyId, requireApiUser, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { buildScope, loadStats } from "@/lib/usage";

export const dynamic = "force-dynamic";

/**
 * 用量概览：GET /api/stats?days=7[&key_id=N]
 *
 * 需要登录。普通用户只能看到自己密钥产生的调用；
 * key_id 不传 = 自己全部，传了 = 只看这把（不是自己的回 404）。
 */
export async function GET(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  const sp = req.nextUrl.searchParams;
  const keyId = parseKeyId(sp.get("key_id"));
  if (keyId === "invalid") return badRequest("key_id 不合法");

  const scoped = await buildScope(user, keyId);
  if (!scoped.ok) {
    return scoped.status === 404 ? notFound() : badRequest("key_id 不合法");
  }

  const days = Number(sp.get("days") ?? 7);
  try {
    const stats = await loadStats(scoped.scope, Number.isFinite(days) ? days : 7);
    return Response.json(stats);
  } catch (e) {
    return jsonError(500, "统计失败", (e as Error).message);
  }
}
