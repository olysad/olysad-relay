import { quotaState } from "./quota";
import type { Role } from "./types";

/**
 * 「我自己的额度」：把 lib/quota.ts 的限额和已花，整理成前端直接能用的形状。
 *
 * 和 quota.ts 的分工：
 *   - quota.ts 是**判定层**，服务转发前用配额拦不拦得住调用（quotaState / spentByUser）；
 *   - 这个文件是**展示层**，只给 /dashboard 和 /api/me/quota 用，
 *     多算一些给人看的派生值（余额、进度百分比、是否已超）。
 * 不 import 账单 / 计量模块，依赖方向只有 selfUsage → quota，保持单向。
 *
 * 口径（2026-12 定，和 quota.ts 文件头一致）：
 *   - 限额是**账号级**的，算这个账号**所有密钥加起来**花了多少；
 *   - limit 为 null = 不限；
 *   - spent 只算 relay_usage 里**已经登记了金额**的记录，所以每次查询都会微微上升，
 *     页面上的数字和真正「会不会被拦」用的是同一个函数，不会两套口径。
 */

/** dashboard 顶部那块要的最小用户信息：只要这两个字段，不必传整条会话 */
export interface SelfUsageUser {
  id: number;
  role: Role;
}

export interface SelfQuota {
  /** 限额（美元）；null = 不限 */
  limit: number | null;
  /** 已花（美元），这个账号所有密钥累计 */
  spent: number;
  /** 余额 = 限额 - 已花；不限时为 null（界面上显示「—」） */
  remaining: number | null;
  /** 进度条百分比，0~100；不限 / 限额为 0 时为 null（不画进度条） */
  percent: number | null;
  /** 是否已经到/超限额。注意允许最后一笔超额，所以超一点点是正常的 */
  over: boolean;
}

/**
 * 算一个账号的限额 / 已用 / 余额。
 *
 * 管理员也需要这个：管理员的「我的额度」一样有意义（他自己也可能被设了限额），
 * 所以这里不按角色分叉，role 只是留给调用方判断要不要再附全站账单。
 */
export async function selfQuota(user: SelfUsageUser): Promise<SelfQuota> {
  // 判定统一走 quota.quotaState：「会不会被拦」只有一处定义，
  // 页面上看到的 over 和转发接口真的拦不拦绝不可能是两套口径。
  const { limit, spent, blocked } = await quotaState(user.id);

  if (limit === null) {
    // 不限：余额和百分比都没有意义，给 null 让界面统一显示「—」并且不画进度条
    return { limit: null, spent: round4(spent), remaining: null, percent: null, over: false };
  }

  const remaining = round4(limit - spent);
  // 限额为 0 时没法算百分比（除零），按「没有进度条」处理：
  // over 会是 true，界面靠这一条提示用户已经被拦住了。
  const percent = limit > 0 ? Math.min(Math.round((spent / limit) * 1000) / 10, 100) : null;
  return {
    limit,
    spent: round4(spent),
    remaining,
    percent,
    over: blocked,
  };
}

/** 金额留 4 位：上游计价能到 $0.000001，展示上 4 位足够，也不用浮点尾巴 */
function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
