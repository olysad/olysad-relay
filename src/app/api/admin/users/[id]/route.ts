import { NextRequest } from "next/server";
import { badRequest, jsonError, notFound, requireApiAdmin, statsDisabled } from "@/lib/apiAuth";
import { logAudit, type AuditAction } from "@/lib/audit";
import { statsEnabled } from "@/lib/config";
import {
  adminSetPassword,
  countAdmins,
  deleteUser,
  findUserById,
  lastAdminGuard,
  setUserRole,
  setUserStatus,
  validPassword,
} from "@/lib/users";
import { isOverLimit, limitsOfAllUsers, setUserLimit, spentByUser, totalAllocatedLimit } from "@/lib/quota";
import { checkAllocation } from "@/lib/budget";
import type { Role, UserStatus } from "@/lib/types";
import type { AdminUserWithQuota } from "../route";

export const dynamic = "force-dynamic";

/**
 * 单个账号的维护（仅 admin）。
 *
 *   PATCH  { password?, role?, limit_usd?, status? } → { user }
 *   DELETE → { ok: true }
 *
 * 两条硬约束：
 *  1) 不能把**最后一个可用管理员**降级或删掉——否则再也没有人能进后台改设置。
 *     这条既覆盖「误操作把唯一 admin 降成 user」，也覆盖「管理员把自己降级」。
 *     「可用」= `role='admin' and status='active'`：已封禁的管理员登不进来，
 *     救不了场，所以它们**不占**这个名额（2026-12-04 修，见下面两处检查的注释）。
 *  2) 密码不可逆：只存 scrypt 哈希，PATCH password 就是「重置成新密码」，
 *     旧密码立即失效，管理员看不到也查不到旧密码。
 *
 * limit_usd（2026-12 加，2026-12-01 收紧）：这个账号的累计花费上限（美元）。
 * null / "" = **0**，也就是一律拦——不再有「不限」。
 * 仍然用「没传 vs 传了」区分含义：没传 = 不动限额，传了 0 / 空 = 设成 0。
 * 这两者混在一起就会在改密码时顺手把限额清成 0，把人停了。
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
 * 限额解析：没传 = undefined（不改）；null / "" / 空白 = 0（**一律拦**）；
 * 非负数字字符串或数字 = 数字；其余（负数、NaN、true、数组、超长小数…）= "invalid"。
 *
 * 2026-12-01 起没有「不限」这一档了：留空 = 0 = 不给用。
 * 以前留空表示「取消限额 = 不限」，等于随便一点就把一个人变成无限花；
 * 现在要放开只能显式填一个正数。
 */
function parseLimit(raw: unknown): number | undefined | "invalid" {
  if (raw === undefined) return undefined;
  if (raw === null) return 0;
  if (typeof raw === "string" && raw.trim() === "") return 0;
  if (typeof raw !== "number" && typeof raw !== "string") return "invalid";
  const n = Number(raw);
  // Number.isFinite 同时挡掉 NaN / Infinity；负数没有意义（库里也有 >= 0 的约束）
  if (!Number.isFinite(n) || n < 0) return "invalid";
  return Math.round(n * 100) / 100;
}

/**
 * 读单个账号的限额（只用来把响应行补全，不参与任何判断）。
 *
 * 不用 quota.ts 的 limitOfUser：那个函数为了「宁可不放行」会把读失败吞成 0，
 * 响应里写着「0」而库里其实有值，管理员会以为限额被清成了 0。
 * 这里返回 null 表示「没读到」，调用方原样传给前端，让它显示「未确认」。
 */
async function readLimit(id: number): Promise<number | null> {
  const limits = await limitsOfAllUsers();
  return limits.get(id) ?? null;
}

export async function PATCH(req: NextRequest, ctx: Ctx) {
  if (!statsEnabled()) return statsDisabled();
  const { user: actor, error } = await requireApiAdmin(req);
  if (error) return error;

  const id = await parseId(ctx);
  if (!id) return badRequest("账号 id 不合法");

  let body: { password?: unknown; role?: unknown; limit_usd?: unknown; status?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("请求格式不对");
  }

  // limit_usd：区分「没传」和「传了空」——前者不动限额，后者把限额设成 0（= 停用）。
  // 没有「取消 = 变成不限」这条路了：0 就是 0，不会因为这个账号就不受限制。
  const limitRaw = parseLimit(body.limit_usd);
  if (limitRaw === "invalid") return badRequest("限额必须是非负数字（留空 = 0，即不给用）");
  const wantsLimit = limitRaw !== undefined;

  const wantsPassword = body.password !== undefined;
  const wantsRole = body.role !== undefined && body.role !== null && body.role !== "";
  const wantsStatus = body.status !== undefined && body.status !== null && body.status !== "";
  if (!wantsPassword && !wantsRole && !wantsLimit && !wantsStatus) {
    return badRequest("没有要修改的内容");
  }

  const password = typeof body.password === "string" ? body.password : "";
  if (wantsPassword && !validPassword(password)) return badRequest("密码至少 8 位、最多 128 位");

  let role: Role | null = null;
  if (wantsRole) {
    if (body.role !== "admin" && body.role !== "user") return badRequest("角色只能是 admin 或 user");
    role = body.role;
  }

  // status：目前只做**永久**封禁，没有「解封时间」这一项。
  // 想扩展成限时封禁时，这里多认一个 until 字段、传给 setUserStatus 即可，
  // 本文件的其余结构不用动（判断入口始终是 users.ts 的 isBanned）。
  let status: UserStatus | null = null;
  if (wantsStatus) {
    if (body.status !== "active" && body.status !== "banned") {
      return badRequest("状态只能是 active 或 banned");
    }
    status = body.status;
  }

  try {
    const target = await findUserById(id);
    if (!target) return notFound();

    // 限额的「改前值」：审计要记 before/after；响应行的兜底也用它。
    // 放在写操作**之前**读，改完再读就只能看到新值了。
    // （wantsLimit 为 false 时这个值用来补全响应行，和原来写在后面读等价——
    //   这条路径本来就不会改限额。）
    const limitBefore = await readLimit(id);

    // 降级前的保护：不能把全站最后一个**可用**管理员降级（2026-12-04 修）。
    //
    // 判定逻辑收在 users.ts 的 lastAdminGuard（纯函数、可单测），这里只负责
    // 查「全站可用管理员数」。为什么是可用（active）而不是全部管理员：
    // 已封禁的管理员登不进后台、救不了场，不占名额。原实现数的是全部管理员，
    // 于是「A 活跃 + B 已封禁」时 A 能把自己降级，降完可用管理员为 0。
    if (role === "user" && target.role === "admin" && target.status === "active") {
      const blocked = lastAdminGuard(target, await countAdmins(true), "demote");
      if (blocked) return badRequest(blocked);
    }

    // 封禁前的保护：不能把「最后一个还能用的管理员」封掉，
    // 否则没人能进后台解封（和降级、删除是同一个坑）。
    //
    // 这里算的是「**还能用**的管理员」（activeOnly=true），不是全部管理员：
    // 否则 A 把 B 封了之后，A 再封自己时仍会被当成「还有 2 个管理员」而放行，
    // 两个 admin 全封死，保护形同虚设。见 users.ts 的 countAdmins() 注释。
    if (status === "banned" && target.role === "admin") {
      const admins = await countAdmins(true);
      if (admins <= 1) {
        return badRequest("这是最后一个可用的管理员，不能封禁；否则没人能再管理后台");
      }
    }

    // 一次 PATCH 可能同时改多项（密码 + 角色 + 限额），**每成功一步就立刻写一条审计**，
    // 而不是攒到最后统一写：攒着的话，密码已经改了、后面的角色/限额却失败返回，
    // 这条实际发生过的改密就永远没有记录。审计是旁路，失败也不影响业务（logAudit 吞异常）。
    const audit = (action: AuditAction, detail: Record<string, unknown>) =>
      logAudit({
        action,
        actor: { id: actor.id, username: actor.username },
        targetType: "user",
        targetId: id,
        detail,
        req,
      });

    if (wantsPassword) {
      await adminSetPassword(id, password);
      // 密码只记「已修改」，前后值都不落库（哈希也不记）
      await audit("user.password", { username: target.username, password: "已修改" });
    }

    let user = target;
    if (role && role !== target.role) {
      const updated = await setUserRole(id, role);
      if (!updated) return notFound();
      user = updated;
      await audit("user.role", { username: target.username, before: target.role, after: role });
    }

    // 封禁 / 解封。**不动 relay_keys**：key 保持原样，
    // 失效是鉴权时多查一道账号状态实现的（见 keys.ts 的 authenticateRelayToken）。
    // 所以解封之后那些 key 自动恢复能用，用户不用重新发。
    if (status && status !== target.status) {
      const updated = await setUserStatus(id, status);
      if (!updated) return notFound();
      user = updated;
      await audit(status === "banned" ? "user.ban" : "user.unban", {
        username: target.username,
        before: target.status,
        after: status,
      });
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
      // 设成 0 不占额度（反而只会让这个人更用不上），不必查上游校核，
      // 也就不会因为上游慢而拖住「把人停了」这个操作。
      if (limitRaw > 0) {
        const allocated = await totalAllocatedLimit(id);
        const check = await checkAllocation(limitRaw, allocated);
        if (!check.ok) return badRequest(check.detail ?? "超过剩余余额");
        allocationWarning = check.warning;
      }
      await setUserLimit(id, limitRaw);
      await audit("user.limit", { username: target.username, before: limitBefore, after: limitRaw });
    }

    // 返回的这一行和 GET /api/admin/users 的行同形（含限额三字段），
    // 前端保存后可以直接用它刷新那一行，不必再拉一次整个列表。
    //
    // limit 为 null 只表示「没读到」（readLimit 的约定），这时不拿它做判断，
    // 已花也照常算——限额 0 也是限额，花了多少一样要显示出来。
    const limit = wantsLimit ? limitRaw : limitBefore;
    const spent = await spentByUser(id);
    const row: AdminUserWithQuota = {
      id: user.id,
      username: user.username,
      role: user.role,
      status: user.status,
      created_at: user.created_at,
      // key_count 不在这里算：改密码 / 改限额都不会动密钥，调用方手里本来就有这一行。
      // 需要最新值时它自己会重新拉列表。
      key_count: 0,
      credit_limit_usd: limit,
      spent_usd: spent,
      // limit 为 null（没读到）时不能当成「不限」：over_limit 按 true 报，
      // 让管理员看见「这行状态未知」，别以为还能用。
      over_limit: limit === null ? true : isOverLimit(limit, spent),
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
  const { user: actor, error } = await requireApiAdmin(req);
  if (error) return error;

  const id = await parseId(ctx);
  if (!id) return badRequest("账号 id 不合法");

  try {
    const target = await findUserById(id);
    if (!target) return notFound();

    // 删除前的保护：不能把全站最后一个**可用**管理员删掉（2026-12-04 改）。
    // 判定同样收在 users.ts 的 lastAdminGuard 里，和降级共用一份逻辑。
    // 删一个**已封禁**的管理员不减少可用管理员数量 → lastAdminGuard 放行。
    if (target.role === "admin" && target.status === "active") {
      const blocked = lastAdminGuard(target, await countAdmins(true), "delete");
      if (blocked) return badRequest(blocked);
    }

    const removed = await deleteUser(id);
    if (!removed) return notFound();
    // 账号已经没了，用户名只能从删除前的 target 快照里取——这正是审计要留的
    await logAudit({
      action: "user.delete",
      actor: { id: actor.id, username: actor.username },
      targetType: "user",
      targetId: id,
      detail: { username: target.username, role: target.role },
      req,
    });
    // 调用记录不删（relay_usage.key_id 置空），只是不再归属任何人
    return Response.json({ ok: true });
  } catch (e) {
    console.error("[admin/users] 删除失败:", (e as Error).message);
    return jsonError(500, "删除失败", (e as Error).message);
  }
}
