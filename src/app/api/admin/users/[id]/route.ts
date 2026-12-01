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
import { isOverLimit, limitsOfAllUsers, setUserLimit, spentByUser, totalAllocatedLimit } from "@/lib/quota";
import { checkAllocation } from "@/lib/budget";
import type { Role } from "@/lib/types";
import type { AdminUserWithQuota } from "../route";

export const dynamic = "force-dynamic";

/**
 * 单个账号的维护（仅 admin）。
 *
 *   PATCH  { password?, role?, limit_usd? } → { user }
 *   DELETE → { ok: true }
 *
 * 两条硬约束：
 *  1) 不能把**最后一个管理员**降级或删掉——否则再也没有人能进后台改设置。
 *     这条既覆盖「误操作把唯一 admin 降成 user」，也覆盖「管理员把自己降级」。
 *  2) 密码不可逆：只存 scrypt 哈希，PATCH password 就是「重置成新密码」，
 *     旧密码立即失效，管理员看不到也查不到旧密码。
 *
 * limit_usd（2026-12 加）：这个账号的累计花费上限（美元），null / "" = 取消限额。
 * 用 == null 判「前端传了 null 字段」还是「压根没传这个字段」，两种分支含义不同：
 * 没传 = 不动限额，传 null = 明确取消。这两者混在一起就会在改密码时顺手清掉限额。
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

/**
 * 限额解析：没传 = undefined（不改）；null / "" / 空串 = null（取消限额）；
 * 非负数字字符串或数字 = 数字；其余（负数、NaN、true、数组、超长小数…）= "invalid"。
 *
 * 用 == null 而不是 === undefined 是故意的：前端两种都当「取消」发，
 * 后端两种也都要认，免得一边发 null 一边只认 "" 就静默失效。
 */
function parseLimit(raw: unknown): number | null | undefined | "invalid" {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw === "string" && raw.trim() === "") return null;
  if (typeof raw !== "number" && typeof raw !== "string") return "invalid";
  const n = Number(raw);
  // Number.isFinite 同时挡掉 NaN / Infinity；负数没有意义（库里也有 >= 0 的约束）
  if (!Number.isFinite(n) || n < 0) return "invalid";
  return n;
}

/**
 * 读单个账号的限额（只用来把响应行补全，不参与任何判断）。
 *
 * 不用 quota.ts 的 limitOfUser：那个函数为了「宁可放行」会把读失败吞成 null，
 * 响应里写着「不限」而库里其实有值，管理员会以为限额被清了。
 * 这里读失败就抛出去，回 500，让管理员重试——此时修改本身已经落库了，
 * 但前端能看出来「没确认成功」。
 */
async function readLimit(id: number): Promise<number | null> {
  const limits = await limitsOfAllUsers();
  return limits.get(id) ?? null;
}

export async function PATCH(req: NextRequest, ctx: Ctx) {
  if (!statsEnabled()) return statsDisabled();
  const { error } = await requireApiAdmin(req);
  if (error) return error;

  const id = await parseId(ctx);
  if (!id) return badRequest("账号 id 不合法");

  let body: { password?: unknown; role?: unknown; limit_usd?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("请求格式不对");
  }

  // limit_usd：区分「没传」和「传了 null」——前者不动限额，后者才是取消
  const limitRaw = parseLimit(body.limit_usd);
  if (limitRaw === "invalid") return badRequest("限额必须是非负数字，留空或 null 表示取消限额");
  const wantsLimit = limitRaw !== undefined;

  const wantsPassword = body.password !== undefined;
  const wantsRole = body.role !== undefined && body.role !== null && body.role !== "";
  if (!wantsPassword && !wantsRole && !wantsLimit) return badRequest("没有要修改的内容");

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

    // 限额放在最后写：前面几步（改密码 / 改角色）失败时就不会把限额先改掉一半。
    //
    // 写之前做总额校核：所有人的限额加起来不能超过剩余估算余额，否则超出的部分
    // 是我们垫钱。allocated 要排除本人——他是「改成」这个新值，不是叠加。
    //
    // 顺序上「先校核、后写」：校核不过就不该写进库。
    // 但校核要查上游，慢的时候会拖住保存，所以 remainingBudget 内部有硬时限
    // （3 秒 fetch 超时 + 5 秒外层兜底）。拿不到余额时放行并给 warning——
    // 这个取舍有代价，见 README「查不到余额时放行」。
    let allocationWarning: string | undefined;
    if (wantsLimit) {
      const allocated = await totalAllocatedLimit(id);
      const check = await checkAllocation(limitRaw as number | null, allocated);
      if (!check.ok) return badRequest(check.detail ?? "超过剩余余额");
      allocationWarning = check.warning;
      await setUserLimit(id, limitRaw as number | null);
    }

    // 返回的这一行和 GET /api/admin/users 的行同形（含限额三字段），
    // 前端保存后可以直接用它刷新那一行，不必再拉一次整个列表。
    // 已花沿用的口径和列表一致：只有设了限额才去算，不限时一律报 0
    // （和 quota.ts 的 quotaState 一个道理：没上限时「花了多少」不参与任何判断）。
    const limit = wantsLimit ? (limitRaw as number | null) : (await readLimit(id));
    const spent = limit === null ? 0 : await spentByUser(id);
    const row: AdminUserWithQuota = {
      id: user.id,
      username: user.username,
      role: user.role,
      created_at: user.created_at,
      // key_count 不在这里算：改密码 / 改限额都不会动密钥，调用方手里本来就有这一行。
      // 需要最新值时它自己会重新拉列表。
      key_count: 0,
      credit_limit_usd: limit,
      spent_usd: spent,
      over_limit: isOverLimit(limit, spent),
    };
    // 返回的 user 永远不含密码哈希。
    // allocation_warning 只在「拿不到余额、没能满额校核」时出现，前端据此弹提醒。
    return Response.json(allocationWarning ? { user: row, allocation_warning: allocationWarning } : { user: row });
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
