import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiAdmin, statsDisabled } from "@/lib/apiAuth";
import { logAudit } from "@/lib/audit";
import { statsEnabled } from "@/lib/config";
import {
  adminCreateUser,
  listUsersWithKeyCount,
  normalizeUsername,
  validPassword,
  validUsername,
} from "@/lib/users";
import { isOverLimit, limitsOfAllUsers, spentByAllUsers, totalAllocatedLimit } from "@/lib/quota";
import { checkAllocation, isOverAllocated, remainingBudget } from "@/lib/budget";
import type { Role, UserStatus } from "@/lib/types";

export const dynamic = "force-dynamic";

/**
 * 管理员用户管理（仅 admin）。
 *
 *   GET  → { users: [{ id, username, role, created_at, key_count,
 *                     credit_limit_usd, spent_usd, over_limit }] }
 *   POST { username, password, role?, limit_usd? } → 201 { user }
 *
 * 密码永远只进不出：响应里不带任何哈希或明文，管理员也无从查看别人的密码。
 * 忘记密码的唯一处理方式是「重置成新密码」（PATCH /api/admin/users/[id]）。
 *
 * 限额三字段（2026-12 加，配合 lib/quota.ts）：
 *   - credit_limit_usd：限额；**没有「不限」**，null 只在「这一行读不到」时出现，库里存的是数字；
 *   - spent_usd：这个账号所有密钥累计花掉多少（同一口径，见 quota.ts 文件头）；
 *   - over_limit：spent_usd >= credit_limit_usd，也就是转发接口此刻会回 402 的状态。
 *
 * 建号时就要定限额（2026-12-01 起）：不传 = 0 = 一律拦，不再有「建完不限」的窗口期。
 *
 * 鉴权一律 requireApiAdmin + `if (error) return error;`——
 * 判 error 而不是判 user，是之前越权漏洞的教训（见 apiAuth.ts 的 AuthResult 注释）。
 */

/**
 * 管理列表里的一行：key_count 来自 users.ts，限额三字段在这里拼上去。
 *
 * 单独定义在这里而不是往 users.ts 的 AdminUserRow 上挂：
 * 那三个字段的来源是 quota.ts，接口层负责把它们合到一起，
 * lib 层各管各的数据，别为了一个接口把两个模块焊在一起。
 */
export interface AdminUserWithQuota {
  id: number;
  username: string;
  role: Role;
  /** 账号状态：active / banned。banned 时不能登录、会话失效、名下所有 key 拒绝服务 */
  status: UserStatus;
  created_at: string;
  key_count: number;
  /** 限额（美元）；正常情况下永远是数字。null 只表示「这一行没读到」，不代表不限 */
  credit_limit_usd: number | null;
  /** 已花（美元），该账号所有密钥累计 */
  spent_usd: number;
  /** 已到/超限额——这个状态下调转发会被回 402 */
  over_limit: boolean;
}

/**
 * 限额解析：没传 = 0（一律拦）；数字 / 数字字符串 = 该值；空串 / null 也当 0。
 * 其余（负数、NaN、true、数组、超长小数…）= "invalid"。
 *
 * 为什么和 PATCH 那个 parseLimit 不同（那边「没传」= 不改）：建号是从零开始，
 * 没有「不动」可言，所以这里「没传」直接落成 0——建完就能用钥匙的只有显式给过额度的人。
 */
function parseCreateLimit(raw: unknown): number | "invalid" {
  if (raw === undefined || raw === null) return 0;
  if (typeof raw === "string" && raw.trim() === "") return 0;
  if (typeof raw !== "number" && typeof raw !== "string") return "invalid";
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return "invalid";
  return Math.round(n * 100) / 100;
}

/** 角色解析：没写 = null（走默认 user）；写了但不认识 = "invalid"（回 400） */
function parseRole(raw: unknown): Role | null | "invalid" {
  if (raw === undefined || raw === null || raw === "") return null;
  if (raw === "admin" || raw === "user") return raw;
  return "invalid";
}

export async function GET(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { error } = await requireApiAdmin(req);
  if (error) return error;

  try {
    // 三份数据并行取：账号 + 密钥数、所有人限额、所有人已花。
    // 都是「一次查全表、内存里拼」的批量接口，不会变成每人两查的 N+1。
    // limitsOfAllUsers / spentByAllUsers 内部出错时返回空 Map（限额 → null 显示「未确认」且标红、
    // 已花 → 0），所以它们坏了最多是列表上数字标红待查，不会让列表整体打不开。
    const [rows, limits, spent, budget] = await Promise.all([
      listUsersWithKeyCount(),
      limitsOfAllUsers(),
      spentByAllUsers(),
      // 剩余估算余额：改限额时总额不能超它（见 /api/admin/users/<id> 的 PATCH）。
      // remainingBudget 内部已经兜住异常（查不到给 null），不会拖垮整个列表。
      remainingBudget(),
    ]);
    const users: AdminUserWithQuota[] = rows.map((u) => {
      // Map 里没有 = 这一行读不到。**不能当成「不限」**（那一档已经取消），
      // 也不能直接说成 0（那是「管理员设成不给用」）——给 null，让界面显示「未确认」，
      // over_limit 报 true，管理员看到是红的会去查，而不是以为还能用。
      const limit = limits.has(u.id) ? (limits.get(u.id) ?? null) : null;
      const used = spent.get(u.id) ?? 0;
      return {
        ...u,
        credit_limit_usd: limit,
        spent_usd: used,
        over_limit: limit === null ? true : isOverLimit(limit, used),
      };
    });
    // 已分配的限额总和（给管理页显示「已分配 / 余额」）。
    // null（读不到）按 0 计，和 quota.totalAllocatedLimit 的口径一致。
    let allocated = 0;
    for (const u of users) {
      if (u.credit_limit_usd != null) allocated += u.credit_limit_usd;
    }
    // 超没超**在这里算一次**（按分比较，与保存时的 checkAllocation 同一口径）：
    // 页面只负责显示。以前前端拿 4 位小数自己比，会把 19.8461 和 19.85
    // 之间不足 1 分的差说成「已分配超过余额」（2026-12-03 修）。
    return Response.json({
      users,
      quota: {
        allocated_usd: Math.round(allocated * 10000) / 10000,
        remaining_usd: budget.remaining_usd,
        over: isOverAllocated(allocated, budget.remaining_usd),
        ...(budget.error ? { error: budget.error } : {}),
      },
    });
  } catch (e) {
    return jsonError(500, "读取账号列表失败", (e as Error).message);
  }
}

export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user: actor, error } = await requireApiAdmin(req);
  if (error) return error;

  let body: { username?: unknown; password?: unknown; role?: unknown; limit_usd?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("请求格式不对");
  }

  const username = normalizeUsername(body.username);
  const password = typeof body.password === "string" ? body.password : "";
  const parsedRole = parseRole(body.role);
  if (parsedRole === "invalid") return badRequest("角色只能是 admin 或 user");
  const finalRole: Role = parsedRole ?? "user";

  // 建号这一刀就把限额定下来：不传 = 0（= 一律拦）。没有「先建了以后再说」的窗口期了。
  const limitUsd = parseCreateLimit(body.limit_usd);
  if (limitUsd === "invalid") return badRequest("限额必须是非负数字（留空表示 0，即不给用）");

  if (!validUsername(username)) {
    return badRequest("用户名 3-32 位，只能用字母、数字、下划线和连字符");
  }
  if (!validPassword(password)) {
    return badRequest("密码至少 8 位、最多 128 位");
  }

  // 给了额度就走总额校核：所有用户限额加起来不能超过剩余估算余额。
  // 不传（= 0）不占额度，不必查上游，也就不该因为上游慢而拖慢建号。
  let allocationWarning: string | undefined;
  if (limitUsd > 0) {
    try {
      const allocated = await totalAllocatedLimit();
      const check = await checkAllocation(limitUsd, allocated);
      if (!check.ok) return badRequest(check.detail ?? "超过剩余余额");
      allocationWarning = check.warning;
    } catch (e) {
      // 校核本身出错（读不到已分配总额）就不能稳妥地放行，直接回 500 让管理员重试
      console.error("[admin/users] 建号前限额校核失败:", (e as Error).message);
      return jsonError(500, "检查可用余额失败，请稍后再试", (e as Error).message);
    }
  }

  try {
    const result = await adminCreateUser({ username, password, role: finalRole, limitUsd });
    if (!result.ok) return jsonError(409, "用户名已存在");
    // 建号留痕：**不含密码**，只记用户名 / 角色 / 初始限额
    await logAudit({
      action: "user.create",
      actor: { id: actor.id, username: actor.username },
      targetType: "user",
      targetId: result.user.id,
      detail: { username: result.user.username, role: finalRole, limit_usd: limitUsd },
      req,
    });
    // 响应带上限额：前端就不用再猜这个新账号能花多少（0 的话还要提示「先分配额度」）
    const payload = {
      user: { ...result.user, credit_limit_usd: limitUsd, spent_usd: 0, over_limit: limitUsd <= 0, key_count: 0 },
      ...(allocationWarning ? { allocation_warning: allocationWarning } : {}),
    };
    return Response.json(payload, { status: 201 });
  } catch (e) {
    console.error("[admin/users] 建号失败:", (e as Error).message);
    return jsonError(500, "创建账号失败", (e as Error).message);
  }
}
