import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiAdmin, statsDisabled } from "@/lib/apiAuth";
import { logAudit } from "@/lib/audit";
import { relayTarget, statsEnabled } from "@/lib/config";
import {
  addCharge,
  deleteCharge,
  loadLedger,
  sumAllCharges,
  type ChargeRow,
} from "@/lib/billing";
// 查上游已用金额走 upstream.ts：控制台账单和调用金额统计（meter.ts）共用同一个
// 上游接口，两边都只依赖 upstream.ts，互不 import，改坏一边不影响另一边。
import { fetchUsage } from "@/lib/upstream";
import { settleOnce } from "@/lib/meter";
import { upstreamKeyConfigured } from "@/lib/settings";

export const dynamic = "force-dynamic";

/**
 * 账单（上游已用 / 充值额 / 估算余额 / 充值流水）。
 *
 * **整组接口都只对管理员开放**（2026-12 改）。
 * 以前普通用户在 /dashboard 能看三张卡片，现在账单整个搬进了 /admin：
 * 这是管理层和上游之间的账，跟某个用户自己的用量分开看更清楚，
 * 也就不必再维护「普通用户给什么、不给什么」的那套裁剪逻辑了。
 *
 * 上游密钥已经从环境变量搬到数据库（管理员在 /api/admin/settings 改），
 * 这里只调 upstream.ts，不再自己碰密钥。
 */

/**
 * 账单汇总。调用方已经过 requireApiAdmin，所以流水照给。
 *
 * charged 必须是 sumAllCharges() 的全量合计——ledger 只是最近 100 条展示用，
 * 拿它求和会把充值额算少（第 101 笔起漏掉）。
 */
async function summarize(
  ledger: ChargeRow[],
  charged: number,
  used: number | null,
  err: string | undefined,
) {
  // 没流水就是 0（不再有「初始充值额」兜底），页面上会提示先记一笔
  const remaining = used === null ? null : Math.round((charged - used) * 10000) / 10000;
  return {
    used_usd: used,
    charged_usd: charged,
    remaining_usd: remaining,
    ledger,
    // 语义保持：最近 100 条都没有，才提示先记一笔
    fallback_initial: !ledger.length,
    usage_source: used === null ? "unavailable" : "upstream",
    ...(err ? { usage_error: err } : {}),
    upstream: relayTarget(),
    billing_enabled: await upstreamKeyConfigured(),
  };
}

/**
 * 当前账单（已用 / 充值额 / 估算余额 / 流水）。**仅管理员**。
 *
 * 这里同时会把「待定」金额结掉：没配单价的调用要靠上游累计花费做差值估算，
 * 所以这里是最完整的一次结算触发点（调用结束后也会在有「匹配不上单价」的记录时
 * 做一次短超时降级结算，见 meter.ts 的 settleAfterCall）。
 */
export async function GET(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { error } = await requireApiAdmin(req);
  if (error) return error;

  // ?recheck=1 才真的去问上游；默认也查，但前端可以靠 Cache-Control 少打几次
  const recheck = req.nextUrl.searchParams.get("recheck") === "1";

  try {
    // 先结算再读流水：刚按差值结出来的金额要立刻出现在页面上。
    // 注意这里会查两次上游：settleOnce 只在「确实有待分配的 unpriced 记录」时才查，
    // 而账单页不管有没有待分配都要显示最新的「已用 / 余额」，所以下面还要补一次
    // fetchUsage()。管理员手动刷新频率低，两次请求可以接受；想省一次就把
    // settleOnce 查到的 used 回传给 summarize。
    await settleOnce();
    // 合计走全量求和；ledger 只是最近 100 条，给页面展示
    const charged = await sumAllCharges();
    const ledger = await loadLedger();
    const usage = await fetchUsage();
    const res = Response.json(await summarize(ledger, charged, usage.used_usd, usage.error));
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
    // 审计要记「这次到底动了多少」：set 模式记目标值与实际差额，amount 模式记入账金额
    let auditDetail: Record<string, unknown> | null = null;
    if (typeof body.set === "number" && Number.isFinite(body.set)) {
      // 「当前值」也要全量求和，不能拿被截断的最近 100 条算差额
      const current = await sumAllCharges();
      const diff = Math.round((body.set - current) * 10000) / 10000;
      if (Math.abs(diff) < 0.0001) {
        return Response.json({ ok: true, changed: false });
      }
      await addCharge(diff, note ?? `直接调整到 $${body.set}`);
      auditDetail = { set: body.set, delta: diff, note };
    } else if (typeof body.amount === "number" && Number.isFinite(body.amount) && body.amount !== 0) {
      const amount = Math.round(body.amount * 10000) / 10000;
      await addCharge(amount, note);
      auditDetail = { amount, note };
    } else {
      return badRequest("amount 或 set 必须是有效数字");
    }

    // 流水已经写进去了，先留痕再读汇总：
    // 后面读上游 / 流水若失败会返回 500，但调账这个动作其实已经发生，不能因此漏记。
    if (auditDetail) {
      await logAudit({
        action: "billing.charge",
        actor: { id: user.id, username: user.username },
        targetType: "billing",
        targetId: null,
        detail: auditDetail,
        req,
      });
    }

    const charged = await sumAllCharges();
    const ledger = await loadLedger();
    const usage = await fetchUsage();
    return Response.json(await summarize(ledger, charged, usage.used_usd, usage.error));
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
    // 撤回也已经发生，先留痕再读汇总（理由同 POST）
    await logAudit({
      action: "billing.delete",
      actor: { id: user.id, username: user.username },
      targetType: "billing",
      targetId: id,
      detail: { id },
      req,
    });
    const charged = await sumAllCharges();
    const ledger = await loadLedger();
    const usage = await fetchUsage();
    return Response.json(await summarize(ledger, charged, usage.used_usd, usage.error));
  } catch (e) {
    return jsonError(500, "撤回失败", (e as Error).message);
  }
}
