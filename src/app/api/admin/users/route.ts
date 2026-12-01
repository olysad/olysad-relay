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
import type { Role } from "@/lib/types";

export const dynamic = "force-dynamic";

/**
 * 管理员用户管理（仅 admin）。
 *
 *   GET  → { users: [{ id, username, role, created_at, key_count }] }
 *   POST { username, password, role? } → 201 { user }
 *
 * 密码永远只进不出：响应里不带任何哈希或明文，管理员也无从查看别人的密码。
 * 忘记密码的唯一处理方式是「重置成新密码」（PATCH /api/admin/users/[id]）。
 *
 * 鉴权一律 requireApiAdmin + `if (error) return error;`——
 * 判 error 而不是判 user，是之前越权漏洞的教训（见 apiAuth.ts 的 AuthResult 注释）。
 */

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
    const users = await listUsersWithKeyCount();
    return Response.json({ users });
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
