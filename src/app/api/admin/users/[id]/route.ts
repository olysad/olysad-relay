import { NextRequest } from "next/server";
import { badRequest, jsonError, notFound, requireApiAdmin, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import {
  adminSetPassword,
  countAdmins,
  deleteUser,
  findUserById,
  setUserRole,
  validPassword,
} from "@/lib/users";
import type { Role } from "@/lib/types";

export const dynamic = "force-dynamic";

/**
 * 单个账号的维护（仅 admin）。
 *
 *   PATCH  { password?, role? } → { user }
 *   DELETE → { ok: true }
 *
 * 两条硬约束：
 *  1) 不能把**最后一个管理员**降级或删掉——否则再也没有人能进后台改设置。
 *     这条既覆盖「误操作把唯一 admin 降成 user」，也覆盖「管理员把自己降级」。
 *  2) 密码不可逆：只存 scrypt 哈希，PATCH password 就是「重置成新密码」，
 *     旧密码立即失效，管理员看不到也查不到旧密码。
 */

interface Ctx {
  params: Promise<{ id: string }>;
}

/** 路径里的 [id]：只认正整数 */
async function parseId(ctx: Ctx): Promise<number | null> {
  const { id } = await ctx.params;
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export async function PATCH(req: NextRequest, ctx: Ctx) {
  if (!statsEnabled()) return statsDisabled();
  const { error } = await requireApiAdmin(req);
  if (error) return error;

  const id = await parseId(ctx);
  if (!id) return badRequest("账号 id 不合法");

  let body: { password?: unknown; role?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("请求格式不对");
  }

  const wantsPassword = body.password !== undefined;
  const wantsRole = body.role !== undefined && body.role !== null && body.role !== "";
  if (!wantsPassword && !wantsRole) return badRequest("没有要修改的内容");

  const password = typeof body.password === "string" ? body.password : "";
  if (wantsPassword && !validPassword(password)) return badRequest("密码至少 8 位、最多 128 位");

  let role: Role | null = null;
  if (wantsRole) {
    if (body.role !== "admin" && body.role !== "user") return badRequest("角色只能是 admin 或 user");
    role = body.role;
  }

  try {
    const target = await findUserById(id);
    if (!target) return notFound();

    // 降级前的保护：目标现在是管理员、要变成 user，且全站只剩他一个管理员 → 拒绝
    if (role === "user" && target.role === "admin") {
      const admins = await countAdmins();
      if (admins <= 1) {
        return badRequest("这是最后一个管理员，不能降级；否则没人能再管理后台");
      }
    }

    if (wantsPassword) await adminSetPassword(id, password);

    let user = target;
    if (role && role !== target.role) {
      const updated = await setUserRole(id, role);
      if (!updated) return notFound();
      user = updated;
    }
    // 返回的 user 永远不含密码哈希
    return Response.json({ user });
  } catch (e) {
    console.error("[admin/users] 修改失败:", (e as Error).message);
    return jsonError(500, "修改失败", (e as Error).message);
  }
}

export async function DELETE(req: NextRequest, ctx: Ctx) {
  if (!statsEnabled()) return statsDisabled();
  const { error } = await requireApiAdmin(req);
  if (error) return error;

  const id = await parseId(ctx);
  if (!id) return badRequest("账号 id 不合法");

  try {
    const target = await findUserById(id);
    if (!target) return notFound();

    if (target.role === "admin") {
      const admins = await countAdmins();
      if (admins <= 1) {
        return badRequest("这是最后一个管理员，不能删除；否则没人能再管理后台");
      }
    }

    const removed = await deleteUser(id);
    if (!removed) return notFound();
    // 调用记录不删（relay_usage.key_id 置空），只是不再归属任何人
    return Response.json({ ok: true });
  } catch (e) {
    console.error("[admin/users] 删除失败:", (e as Error).message);
    return jsonError(500, "删除失败", (e as Error).message);
  }
}
