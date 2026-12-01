import { isOverLimit, limitOfUser, spentByUser } from "./quota";
import { findUserById } from "./users";

/**
 * 「我这把 key 还能花多少」——给持 key 的外部调用方看的余额。
 *
 * 场景：调用方手里只有一个 `sk-oly-*`，没有网站账号、没有会话，
 * 想知道这个账号还剩多少钱、会不会被拦。
 *
 * 三条边界（都是刻意为之）：
 *   1. **余额是账号级、不是 key 级**。限额本来就按账号分（quota.ts 文件头），
 *      账号下几把 key 花的是同一个池子，拆到单把 key 没有意义——
 *      硬拆只能编一个不属于它的数字。所以这里返回的是「这把 key 所属账号」的额度。
 *   2. **只给额度这一件事**。全站账单、充值流水、上游地址、同账号其它 key 的明细
 *      一概不出现——那些是管理员才知道的商业信息，持 key 者不需要、也不该拿到。
 *   3. **判定复用的还是 quota.ts 那几个函数**（limitOfUser / spentByUser / isOverLimit），
 *      「已花 >= 限额」永远只有一处定义，这里看到的 blocked 和转发真的拦不拦不可能不一致。
 *
 * 为什么不直接调 selfUsage.selfQuota：那个要传 Role，而角色和额度无关
 * （管理员也可能被设限额），传一个假角色回去读太别扭。这里把同样的三个函数接起来，
 * 少绕一层，也避免这个模块背上「角色」这个概念。
 *
 * 依赖方向：balance → quota / users，单向，不成环。
 * 和 usage.ts 的 loadUsageByKey 并列：那个管「用了多少」，这个管「还剩多少」。
 */

export interface KeyBalance {
  /** 这把 key 自己的身份（不含明文尾数以外的任何东西） */
  key: { id: number; name: string | null; masked: string };
  /** 所属账号——只给 id 和用户名，不给角色、哈希、限额历史 */
  account: { id: number; username: string };
  /** 额度（美元，账号级）；永远是数字，0 = 不给用 */
  limit_usd: number;
  /** 已花（美元，账号下所有密钥累计） */
  spent_usd: number;
  /** 余额 = 限额 - 已花；负数 = 已超支 */
  remaining_usd: number;
  /** 已用百分比 0~100；限额为 0 时为 null（没法除） */
  percent: number | null;
  /** true = 已经到/超限额，下一次调用会被 402 拦下 */
  blocked: boolean;
  /** 口径说明，省得调用方把 remaining 理解成「这把 key 专属的钱」 */
  scope: "account";
}

/** 金额留 4 位：上游计价能到 $0.000001，展示上 4 位足够，也不用浮点尾巴 */
function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * 查一把 key 所属账号的余额。
 *
 * 传进来的 key 必须**已经校验过是 active 的**（在路由层做），
 * 这里不做鉴权判断——只负责把数据组织成对外的形状。
 */
export async function balanceOfKey(key: {
  id: number;
  user_id: number;
  name: string | null;
  masked: string;
}): Promise<KeyBalance> {
  // 限额和已花都是账号级，三个查询彼此独立，并发发出。
  // 查库失败会抛出去 → 路由层回 500，调用方据此知道「这次没查到」，
  // 不会把一次故障误读成「余额为 0」而被自己吓一跳。
  const [limit, spent, user] = await Promise.all([
    limitOfUser(key.user_id),
    spentByUser(key.user_id),
    findUserById(key.user_id),
  ]);

  return {
    key: { id: key.id, name: key.name, masked: key.masked },
    // 用户被删了（不该发生，key 有外键级联）就只给 id，不编名字
    account: { id: key.user_id, username: user?.username ?? `user#${key.user_id}` },
    limit_usd: limit,
    spent_usd: round4(spent),
    remaining_usd: round4(limit - spent),
    percent: limit > 0 ? Math.min(Math.round((spent / limit) * 1000) / 10, 100) : null,
    blocked: isOverLimit(limit, spent),
    scope: "account",
  };
}
