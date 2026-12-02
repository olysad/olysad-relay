import { NextRequest } from "next/server";
import { badRequest, jsonError, notFound, requireApiAdmin, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { bumpSessionVersion, findUserById } from "@/lib/users";
import { logAudit } from "@/lib/audit";

export const dynamic = "force-dynamic";

/**
 * 强制下线一个账号（仅 admin）：会话版本 +1。
 *
 * `POST /api/admin/users/[id]/sessions` → { ok: true }
 *
 * 这是「会话可撤销」的管理员入口：目标账号所有已登录设备下一次请求就被踢，
 * 不用改密码、也不用等 7 天 Cookie 过期。
 * 改密码（PATCH /api/admin/users/[id]）也会顺手 +1，两条路走的是同一个版本号。
 *
 * 先 findUserById 判断存在性再 bump：bump 返回 false 只有「账号没了」这一种原因，
 * 分开查一次是为了给出明确的 404，而不是把「不存在」和「写失败」混在一起。
 * 强制下线自己（admin 对自己点）不拦：等于「退出所有设备」，是合理操作。
 */

interface Ctx {
  params: Promise<{ id: string }>;
}

export async function POST(req: NextRequest, ctx: Ctx) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiAdmin(req);
  if (error) return error;

  // 路径里的 [id]：只认正整数（和 admin/users/[id] 的 parseId 同一套规则）
  const { id: rawId } = await ctx.params;
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) return badRequest("账号 id 不合法");

  try {
    const target = await findUserById(id);
    if (!target) return notFound();

    const ok = await bumpSessionVersion(id);
    if (!ok) return notFound();

    // 记下「谁把谁踢了」：审计失败不影响主流程（logAudit 内部吞异常）。
    await logAudit({
      action: "user.force_logout",
      actor: { id: user.id, username: user.username },
      targetType: "user",
      targetId: String(id),
      detail: { reason: "admin force logout" },
      req,
    });

    return Response.json({ ok: true });
  } catch (e) {
    console.error("[admin/users/sessions] 强制下线失败:", (e as Error).message);
    return jsonError(500, "强制下线失败", (e as Error).message);
  }
}
