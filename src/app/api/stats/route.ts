import { NextRequest } from "next/server";
import { badRequest, jsonError, notFound, parseKeyId, requireApiUser, serverError, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { buildScope, loadStats } from "@/lib/usage";

export const dynamic = "force-dynamic";

/**
 * 用量概览：GET /api/stats?days=7[&key_id=N | &source=web]
 *
 * 需要登录。普通用户只能看到自己密钥产生的调用；
 * key_id 不传 = 自己全部，传了 = 只看这把（不是自己的回 404）。
 *
 * source=web（2026-12-05 加）：只看「网页版」记录，也就是 `key_id is null` 的调用。
 * 网页版的 key_id 恒为 null，用户选了某把密钥时按 key_id 筛，网页版用量一条都不显示——
 * 这个选项就是补那个漏洞的入口。**和 key_id 互斥**，同时出现回 400（buildScope 判）。
 * 认不出来的 source 一律 400，不悄悄忽略：静默忽略会让前端以为自己筛上了，看到的却是全部。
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

  const days = Number(sp.get("days") ?? 7);
  try {
    const stats = await loadStats(scoped.scope, Number.isFinite(days) ? days : 7);
    return Response.json(stats);
  } catch (e) {
    return serverError("统计失败", e);
  }
}
