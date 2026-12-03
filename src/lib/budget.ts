import { sumAllCharges } from "./billing";
import { fetchUsage, type UpstreamUsage } from "./upstream";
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

/**
 * 查上游用量的超时（毫秒）。
 *
 * 为什么要有：`fetchUsage()` 内部给的是 20 秒超时，而「改限额」是管理员点一下就要有反馈的操作——
 * 上游慢的时候保存要转 20 秒，看起来就像按钮没反应（踩过）。
 * 这里再压一道：拿不到就按「未知」处理，交给调用方决定宽严。
 */
const USAGE_TIMEOUT_MS = 3000;
/** 外层硬时限：fetch 那边被 socket 拖住时，到点直接放弃（比 USAGE_TIMEOUT_MS 留一点余量） */
const HARD_LIMIT_MS = 5000;

/**
 * 查一次剩余预算。查上游失败 / 超时不抛，返回 remaining_usd: null，让调用方自己决定宽严。
 *
 * 关于「超时」：`AbortSignal.timeout` 只保证「我们不再等它」，底层 socket 的收尾
 * 仍可能拖住事件循环（尤其连不上、建连卡死的时候，实测外面还是慢好几秒）。
 * 所以这里额外用 `Promise.race` 兜一层**整体时限**：到点就返回「未知」，
 * 让调用方（改限额）立刻拿到响应，不被上游拖住。丢掉的那个 promise 内部有 try/catch，
 * 晚些时候 reject 也不会变成未捕获异常。
 */
export async function remainingBudget(): Promise<RemainingBudget> {
  if (!statsEnabled()) {
    return { used_usd: null, charged_usd: 0, remaining_usd: null, error: "统计未启用" };
  }

  let charged = 0;
  try {
    // 用全量求和，不能拿 loadLedger() 的最近 100 条算（第 101 笔起会被截掉）
    charged = await sumAllCharges();
  } catch (e) {
    return {
      used_usd: null,
      charged_usd: 0,
      remaining_usd: null,
      error: `读充值流水失败：${(e as Error).message}`,
    };
  }

  let used: number | null = null;
  let error: string | undefined;
  try {
    // 两重保险：
    //  1) 把超时传进 fetch，它按这个时间中断连接；
    //  2) 外面再 race 一个略长的硬时限，卡在建连 / DNS 时也能提前返回。
    //
    // 定时器用完要 clear：上游很快回来时，那个 5 秒的 setTimeout 还挂着，
    // 会让 Node 多留一个待触发的定时器（请求多了就是泄漏）。
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hardLimit = new Promise<UpstreamUsage>((resolve) => {
      timer = setTimeout(
        () => resolve({ used_usd: null, error: `查上游超过 ${HARD_LIMIT_MS / 1000} 秒没回应` }),
        HARD_LIMIT_MS,
      );
    });
    let usage: UpstreamUsage;
    try {
      usage = await Promise.race([fetchUsage(USAGE_TIMEOUT_MS), hardLimit]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    used = usage.used_usd;
    if (used === null) error = usage.error ?? "上游没给出用量";
  } catch (e) {
    error = (e as Error).message;
  }

  const remaining = used === null ? null : Math.round((charged - used) * 10000) / 10000;
  return { used_usd: used, charged_usd: charged, remaining_usd: remaining, ...(error ? { error } : {}) };
}

/** 金额按「分」取整——页面显示、限额保存、分配校核都用这个粒度 */
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * 「已分配限额」是否真的超过「剩余估算余额」。
 *
 * **判定粒度是分**：差额不足 1 分按「相等」处理。
 *
 * 为什么必须有这一层：剩余余额是「充值额 − 上游已用」算出来的 4 位小数
 * （实测余额 19.8461、管理页显示 $19.85），而限额只精确到分。拿两串
 * 4 位小数直接比大小，会出现「页面显示两个 $19.85，却红字提示已超支」的假警报
 * （2026-12-03 修）。`checkAllocation()` 的保存校核和 `/api/admin/users`
 * 顶部的汇总共用这一个函数，避免「保存放行、汇总报超」两处口径打架。
 *
 * 查不到余额（null）不算超：交给界面显示「未知」，别拿未知当已知。
 */
export function isOverAllocated(allocated: number, remaining: number | null): boolean {
  if (remaining === null) return false;
  return round2(allocated - remaining) > 0;
}

/**
 * 分配限额前的前置检查：所有人的限额加起来不能超过剩余余额，否则多的部分就是我们在垫钱。
 *
 * **调用方只有两个：管理员建号时给初始限额（`POST /api/admin/users`）、
 * 管理员改限额（`PATCH /api/admin/users/[id]`）。** 用户充值入账（爱发电订单）
 * 走数据库事务 `relay_afdian_credit_order` 直接加额度，**不经过这里**——
 * 钱是用户真金白银付的，不能因为「估算余额不够」被卡（先垫资、后补仓）。
 * 往充值路径加这个校核会让用户付了钱到不了账；`tests/allocation-guard.test.ts`
 * 钉住这条边界，加错地方 CI 会直接红。
 *
 * 判定**严格**：`已分配（不含本人）+ 新限额 > 剩余` 就拒绝。
 * 恰好等于剩余是允许的（等于就是刚好花完，不垫钱）；精度按分（见 isOverAllocated）。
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

  if (isOverAllocated(requested, remaining)) {
    // 先按分取整再算差额，只有真超过 1 分钱才算超（免得显示一句吓人的长小数）
    const over = round2(requested - remaining);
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
