import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiAdmin, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import {
  adminCreateUser,
  listUsersWithKeyCount,
  normalizeUsername,
  validPassword,
  validUsername,
} from "@/lib/users";
import { isOverLimit, limitsOfAllUsers, spentByAllUsers } from "@/lib/quota";
import { remainingBudget } from "@/lib/budget";
import type { Role } from "@/lib/types";

export const dynamic = "force-dynamic";

/**
 * 管理员用户管理（仅 admin）。
 *
 *   GET  → { users: [{ id, username, role, created_at, key_count,
 *                     credit_limit_usd, spent_usd, over_limit }] }
 *   POST { username, password, role? } → 201 { user }
 *
 * 密码永远只进不出：响应里不带任何哈希或明文，管理员也无从查看别人的密码。
 * 忘记密码的唯一处理方式是「重置成新密码」（PATCH /api/admin/users/[id]）。
 *
 * 限额三字段（2026-12 加，配合 lib/quota.ts）：
 *   - credit_limit_usd：限额，null = 不限；
 *   - spent_usd：这个账号所有密钥累计花掉多少（同一口径，见 quota.ts 文件头）；
 *   - over_limit：spent_usd >= credit_limit_usd，也就是转发接口此刻会回 402 的状态。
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
  created_at: string;
  key_count: number;
  /** 限额（美元）；null = 不限 */
  credit_limit_usd: number | null;
  /** 已花（美元），该账号所有密钥累计 */
  spent_usd: number;
  /** 已到/超限额——这个状态下调转发会被回 402 */
  over_limit: boolean;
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
    // limitsOfAllUsers / spentByAllUsers 内部出错时返回空 Map（限额当不限、已花当 0），
    // 所以它们坏了最多是列表上数字不准，不会让列表整体打不开。
    const [rows, limits, spent, budget] = await Promise.all([
      listUsersWithKeyCount(),
      limitsOfAllUsers(),
      spentByAllUsers(),
      // 剩余估算余额：改限额时总额不能超它（见 /api/admin/users/<id> 的 PATCH）。
      // remainingBudget 内部已经兜住异常（查不到给 null），不会拖垮整个列表。
      remainingBudget(),
    ]);
    const users: AdminUserWithQuota[] = rows.map((u) => {
      // Map 里没有 = 读不到：限额按「不限」、已花按 0 处理（宁可显示得宽松，也不乱标红）
      const limit = limits.has(u.id) ? (limits.get(u.id) ?? null) : null;
      const used = spent.get(u.id) ?? 0;
      return {
        ...u,
        credit_limit_usd: limit,
        spent_usd: used,
        over_limit: isOverLimit(limit, used),
      };
    });
    // 已分配的限额总和（给管理页显示「已分配 / 余额」）
    let allocated = 0;
    for (const u of users) {
      if (u.credit_limit_usd != null) allocated += u.credit_limit_usd;
    }
    return Response.json({
      users,
      quota: {
        allocated_usd: Math.round(allocated * 10000) / 10000,
        remaining_usd: budget.remaining_usd,
        ...(budget.error ? { error: budget.error } : {}),
      },
    });
  } catch (e) {
    return jsonError(500, "读取账号列表失败", (e as Error).message);
  }
}

export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { error } = await requireApiAdmin(req);
  if (error) return error;

  let body: { username?: unknown; password?: unknown; role?: unknown };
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

  if (!validUsername(username)) {
    return badRequest("用户名 3-32 位，只能用字母、数字、下划线和连字符");
  }
  if (!validPassword(password)) {
    return badRequest("密码至少 8 位、最多 128 位");
  }

  try {
    const result = await adminCreateUser({ username, password, role: finalRole });
    if (!result.ok) return jsonError(409, "用户名已存在");
    return Response.json({ user: result.user }, { status: 201 });
  } catch (e) {
    console.error("[admin/users] 建号失败:", (e as Error).message);
    return jsonError(500, "创建账号失败", (e as Error).message);
  }
}
