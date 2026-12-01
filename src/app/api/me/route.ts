import { NextRequest } from "next/server";
import { requireApiUser } from "@/lib/apiAuth";

export const dynamic = "force-dynamic";

/**
 * 我是谁。前端用它判断登录态和是不是管理员。
 *
 *   200 → { user }
 *   401 → 未登录（不返回 { user: null }，让前端一个 if 就能分流）
 */
export async function GET(req: NextRequest) {
  const { user, error } = await requireApiUser(req);
  if (error) return error;
  return Response.json({ user });
}
