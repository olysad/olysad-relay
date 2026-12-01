import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiAdmin, requireApiUser, statsDisabled } from "@/lib/apiAuth";
import { relayTarget, statsEnabled } from "@/lib/config";
import {
  addCharge,
  currentCharged,
  deleteCharge,
  loadLedger,
  sumCharged,
  type ChargeRow,
} from "@/lib/billing";
// 查上游已用金额走 upstream.ts：控制台账单和调用金额统计（meter.ts）共用同一个
// 上游接口，两边都只依赖 upstream.ts，互不 import，改坏一边不影响另一边。
import { fetchUsage } from "@/lib/upstream";
import { upstreamKeyConfigured } from "@/lib/settings";

export const dynamic = "force-dynamic";

/**
 * 账单。
 *
 * 读（已用 / 充值额 / 余额）：登录用户都能看；
 * 写（改充值额、撤回流水）：只有管理员——这是全站共用的账，一个人改了所有人看到的都变。
 *
 * 上游密钥已经从环境变量搬到数据库（管理员在 /api/admin/settings 改），
 * 这里只调 upstream.ts，不再自己碰密钥。
 */

/**
 * 账单汇总。
 *
 * 为什么普通用户也要能看 `charged_usd` / `used_usd` / `remaining_usd`：
 * 余额是全站共用一本账——用户私下给钱、我们再统一充进同一个上游 key，
 * 所以「还剩多少钱」大家都有知情权。
 *
 * 但 `ledger` 是管理层记的账：谁什么时候给了多少、我们自己扣了多少，
 * 那是内部流水，普通用户不该看到别人什么时候充了多少钱。
 * 所以非管理员一律返回 `ledger: []`（**不是删字段**）——前端少一个分支，
 * 直接按空数组渲染就自然什么都不显示。
 */
async function summarize(
  ledger: ChargeRow[],
  used: number | null,
  err: string | undefined,
  isAdmin: boolean,
) {
  // 一条流水都没有时，用库里的初始充值额兜底，避免显示成 0。
  // 注意：算 charged_usd 用的是完整流水，收窄只影响返回给前端的那一份。
  const charged = await currentCharged(ledger);
  const remaining = used === null ? null : Math.round((charged - used) * 10000) / 10000;
  return {
    used_usd: used,
    charged_usd: charged,
    remaining_usd: remaining,
    ledger: isAdmin ? ledger : [],
    fallback_initial: !ledger.length,
    usage_source: used === null ? "unavailable" : "upstream",
    ...(err ? { usage_error: err } : {}),
    upstream: relayTarget(),
    billing_enabled: await upstreamKeyConfigured(),
  };
}

/**
 * 当前账单（已用 / 充值额 / 估算余额）。
 * 登录即可读；但流水明细 ledger 只对管理员返回（见 summarize 的注释）。
 */
export async function GET(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  // ?recheck=1 才真的去问上游；默认也查，但前端可以靠 Cache-Control 少打几次
  const recheck = req.nextUrl.searchParams.get("recheck") === "1";
  const isAdmin = user.role === "admin";

  try {
    const ledger = await loadLedger();
    const usage = await fetchUsage();
    const res = Response.json(await summarize(ledger, usage.used_usd, usage.error, isAdmin));
    // 上游结果放宽缓存，避免每次开控制台都打一次
    res.headers.set("Cache-Control", recheck ? "no-store" : "private, max-age=60");
    return res;
  } catch (e) {
    return jsonError(500, "读取账单失败", (e as Error).message);
  }
}

/**
 * 调整充值额（仅管理员）。
 * body: { amount: number, note?: string }  → 追加一条流水（正数充值、负数扣减）
 *       { set: number, note?: string }     → 把充值额直接调成某个数（自动补差额流水）
 */
export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiAdmin(req);
  if (error) return error;

  let body: { amount?: number; set?: number; note?: string };
  try {
    body = await req.json();
  } catch {
    return badRequest("请求格式不对");
  }

  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 100) : null;

  try {
    if (typeof body.set === "number" && Number.isFinite(body.set)) {
      const ledger = await loadLedger();
      // 一条流水都没有时要拿「初始充值额」做基准，它在库里，所以要 await
      const current = ledger.length ? sumCharged(ledger) : await currentCharged(ledger);
      const diff = Math.round((body.set - current) * 10000) / 10000;
      if (Math.abs(diff) < 0.0001) {
        return Response.json({ ok: true, changed: false });
      }
      await addCharge(diff, note ?? `直接调整到 $${body.set}`);
    } else if (typeof body.amount === "number" && Number.isFinite(body.amount) && body.amount !== 0) {
      await addCharge(Math.round(body.amount * 10000) / 10000, note);
    } else {
      return badRequest("amount 或 set 必须是有效数字");
    }

    const ledger = await loadLedger();
    const usage = await fetchUsage();
    // 走到这里的都是管理员（上面 requireApiAdmin 拦过），流水照给
    return Response.json(await summarize(ledger, usage.used_usd, usage.error, true));
  } catch (e) {
    return jsonError(500, "调整充值额失败", (e as Error).message);
  }
}

/** 撤回一条调整流水（仅管理员），?id=12 */
export async function DELETE(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiAdmin(req);
  if (error) return error;

  const id = Number(req.nextUrl.searchParams.get("id"));
  if (!Number.isInteger(id) || id <= 0) {
    return badRequest("id 不合法");
  }
  try {
    await deleteCharge(id);
    const ledger = await loadLedger();
    const usage = await fetchUsage();
    // 走到这里的都是管理员（上面 requireApiAdmin 拦过），流水照给
    return Response.json(await summarize(ledger, usage.used_usd, usage.error, true));
  } catch (e) {
    return jsonError(500, "撤回失败", (e as Error).message);
  }
}
