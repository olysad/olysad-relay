import { NextRequest } from "next/server";
import { jsonError, requireApiUser, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { selfQuota } from "@/lib/selfUsage";

export const dynamic = "force-dynamic";

/**
 * 我自己的额度：限额 / 已用 / 余额。
 *
 *   200 → { limit, spent, remaining, percent, over }
 *   401 → 未登录（requireApiUser 给）
 *   503 → 统计未启用（SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 没配）
 *   500 → 查询失败
 *
 * 谁能看：**任何已登录账号只能看自己的**。这里不接受 ?user_id= 之类的参数，
 * 用户 id 只从会话里取——多一个参数就多一处越权入口。
 *
 * 和 /api/billing 的区别：billing 是管理员看**全站**上游账单（仅管理员），
 * 这个接口是每个人看**自己**的账号额度，管理员和普通用户都能调。
 */
export async function GET(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();

  // AuthResult 是判别联合：必须先判 error，收窄之后 user 才一定存在
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  try {
    const q = await selfQuota({ id: user.id, role: user.role });
    return Response.json(q);
  } catch (e) {
    return jsonError(500, "读取额度失败", (e as Error).message);
  }
}
