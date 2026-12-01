import { NextRequest } from "next/server";
import { badRequest, jsonError, notFound, requireApiUser, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { deleteKey, updateKey } from "@/lib/keys";

export const dynamic = "force-dynamic";

/**
 * 单把密钥：改名 / 启停 / 删除。
 *
 *   PATCH  { name?, status? } → { key }
 *   DELETE                    → { ok: true }
 *
 * 不是自己的密钥一律 404（不告诉对方「这把存在但不是你的」）。
 */

type Ctx = { params: Promise<{ id: string }> };

async function keyId(ctx: Ctx): Promise<number | null> {
  const { id } = await ctx.params;
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export async function PATCH(req: NextRequest, ctx: Ctx) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  const id = await keyId(ctx);
  if (id == null) return badRequest("密钥 id 不合法");

  let body: { name?: unknown; status?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("请求格式不对");
  }

  const patch: { name?: string | null; status?: "active" | "disabled" } = {};
  if (body.name !== undefined) {
    if (body.name !== null && typeof body.name !== "string") return badRequest("name 必须是字符串");
    patch.name = typeof body.name === "string" ? body.name : "";
  }
  if (body.status !== undefined) {
    if (body.status !== "active" && body.status !== "disabled") {
      return badRequest("status 只能是 active 或 disabled");
    }
    patch.status = body.status;
  }
  if (!Object.keys(patch).length) return badRequest("没有要改的字段");

  try {
    const key = await updateKey(user, id, patch);
    if (!key) return notFound();
    return Response.json({ key });
  } catch (e) {
    return jsonError(500, "更新密钥失败", (e as Error).message);
  }
}

export async function DELETE(req: NextRequest, ctx: Ctx) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  const id = await keyId(ctx);
  if (id == null) return badRequest("密钥 id 不合法");

  try {
    const ok = await deleteKey(user, id);
    if (!ok) return notFound();
    return Response.json({ ok: true });
  } catch (e) {
    return jsonError(500, "删除密钥失败", (e as Error).message);
  }
}
