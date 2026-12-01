import { loadLedger, currentCharged } from "./billing";
import { fetchUsage } from "./upstream";
import { statsEnabled } from "./config";

/**
 * 剩余估算余额 = 充值额 − 上游已用。
 *
 * 为什么单独成模块：这是「我们还有多少钱能花」的唯一口径，
 * 账单页（/admin、/dashboard）显示它，限额校验也要用它（分配出去的额度不能超过它）。
 * 两处必须同一个算法，所以只在这里算一次，别人来调。
 *
 * 依赖方向：budget → billing / upstream，单向；billing 和 upstream 互不认识，
 * 这里只做把它们拼起来这一件事。不 import quota（谁分配、谁校验是调用方的事）。
 */

export interface RemainingBudget {
  /** 上游已用（美元）；查不到为 null */
  used_usd: number | null;
  /** 充值额（流水求和） */
  charged_usd: number;
  /** 估算余额 = 充值额 − 已用；查不到已用时为 null */
  remaining_usd: number | null;
  /** 拿不到上游已用的原因，给界面提示用 */
  error?: string;
}

/** 查一次剩余预算。查上游失败不抛，返回 remaining_usd: null，让调用方自己决定宽严。 */
export async function remainingBudget(): Promise<RemainingBudget> {
  if (!statsEnabled()) {
    return { used_usd: null, charged_usd: 0, remaining_usd: null, error: "统计未启用" };
  }

  const ledger = await loadLedger();
  const charged = currentCharged(ledger);

  let used: number | null = null;
  let error: string | undefined;
  try {
    const usage = await fetchUsage();
    used = usage.used_usd;
    if (used === null) error = usage.error ?? "上游没给出用量";
  } catch (e) {
    error = (e as Error).message;
  }

  const remaining = used === null ? null : Math.round((charged - used) * 10000) / 10000;
  return { used_usd: used, charged_usd: charged, remaining_usd: remaining, ...(error ? { error } : {}) };
}

/**
 * 分配限额前的前置检查：所有人的限额加起来不能超过剩余余额，否则多的部分就是我们在垫钱。
 *
 * 判定**严格**：`已分配（不含本人）+ 新限额 > 剩余` 就拒绝。
 * 恰好等于剩余是允许的（等于就是刚好花完，不垫钱）。
 *
 * 拿不到余额（上游挂了 / 没配上游密钥）时**放行**，但带上 warning——
 * 这个校验是为了防手滑，不该因为上游一时抽风就让人完全没法调限额；
 * 界面上会把 warning 显示出来，让管理员自己决定要不要再看一眼。
 *
 * 返回 ok=false 时，detail 是一句能直接显示给管理员的话。
 */
export interface AllocateCheck {
  ok: boolean;
  /** 已分配（不含本人）+ 新限额 */
  requested_total: number;
  /** 剩余余额；查不到为 null */
  remaining_usd: number | null;
  /** 放行了但不是满额校验（拿不到余额）时的提醒 */
  warning?: string;
  /** ok=false 时的拒绝原因 */
  detail?: string;
}

export async function checkAllocation(
  newLimit: number | null,
  alreadyAllocatedExcluding: number,
): Promise<AllocateCheck> {
  // 取消限额（null）永远是允许的：它只会减少分配
  if (newLimit === null) {
    return { ok: true, requested_total: alreadyAllocatedExcluding, remaining_usd: null };
  }

  const requested = Math.round((alreadyAllocatedExcluding + newLimit) * 10000) / 10000;
  const budget = await remainingBudget();
  const remaining = budget.remaining_usd;

  if (remaining === null) {
    return {
      ok: true,
      requested_total: requested,
      remaining_usd: null,
      warning: `查不到剩余余额（${budget.error ?? "上游没回应"}），这次没有做总额校核，请自己确认余额够用`,
    };
  }

  if (requested > remaining) {
    // 浮点减出来会是 0.010000000000001563 这种尾巴，先按分取整再比较，
    // 只有真超过 1 分钱才算超（免得显示一句吓人的长小数）
    const over = Math.round((requested - remaining) * 100) / 100;
    if (over <= 0) return { ok: true, requested_total: requested, remaining_usd: remaining };
    return {
      ok: false,
      requested_total: requested,
      remaining_usd: remaining,
      detail:
        `所有用户的限额加起来有 $${requested.toFixed(2)}，超过剩余估算余额 $${remaining.toFixed(2)}（多出 $${over.toFixed(2)}）。` +
        "先充值，或把别人的限额调低，再设这个数。",
    };
  }

  return { ok: true, requested_total: requested, remaining_usd: remaining };
}
