import { NextRequest } from "next/server";
import { dashboardAuthorized, unauthorized } from "@/lib/apiAuth";
import {
  addCharge,
  deleteCharge,
  loadLedger,
  sumCharged,
  type ChargeRow,
} from "@/lib/billing";
// 查上游已用金额走 upstream.ts：面板账单和调用金额统计（meter.ts）共用同一个
// 上游接口，两边都只依赖 upstream.ts，互不 import，改坏一边不影响另一边。
import { fetchUpstreamUsage } from "@/lib/upstream";
import {
  AIHUBMIX_API_KEY,
  AIHUBMIX_BILLING_HDR,
  CHARGE_INITIAL,
  billingEnabled,
  billingTarget,
  relayTarget,
  statsEnabled,
} from "@/lib/config";

export const dynamic = "force-dynamic";

function summarize(ledger: ChargeRow[], used: number | null, err?: string) {
  // 一条流水都没有时，用环境变量里的初始充值额兜底，避免显示成 0
  const charged = ledger.length ? sumCharged(ledger) : Math.round(CHARGE_INITIAL * 10000) / 10000;
  const remaining =
    used === null ? null : Math.round((charged - used) * 10000) / 10000;
  return {
    used_usd: used,
    charged_usd: charged,
    remaining_usd: remaining,
    ledger,
    fallback_initial: !ledger.length,
    usage_source: used === null ? "unavailable" : "upstream",
    ...(err ? { usage_error: err } : {}),
    upstream: relayTarget(),
    billing_enabled: billingEnabled(),
  };
}

/** GET：当前账单（已用 / 充值额 / 估算余额 + 调整流水） */
export async function GET(req: NextRequest) {
  if (!dashboardAuthorized(req)) return unauthorized();
  if (!statsEnabled()) {
    return Response.json(
      { error: "stats disabled", detail: "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 未配置" },
      { status: 503 },
    );
  }

  // ?recheck=1 才真的去问上游；默认只在需要时查，减少上游请求
  const recheck = req.nextUrl.searchParams.get("recheck") === "1";

  try {
    const ledger = await loadLedger();
    const usage = await fetchUpstreamUsage(
      billingTarget(),
      AIHUBMIX_API_KEY,
      AIHUBMIX_BILLING_HDR,
    );

    const res = Response.json(summarize(ledger, usage.used_usd, usage.error));
    // 上游结果放宽缓存，避免每次开面板都打一次
    res.headers.set("Cache-Control", recheck ? "no-store" : "private, max-age=60");
    return res;
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}

/**
 * POST：调整充值额。
 * body: { amount: number, note?: string }  → 追加一条流水（正数充值、负数扣减）
 *       { set: number, note?: string }     → 把充值额直接调成某个数（自动补差额流水）
 */
export async function POST(req: NextRequest) {
  if (!dashboardAuthorized(req)) return unauthorized();
  if (!statsEnabled()) {
    return Response.json({ error: "stats disabled" }, { status: 503 });
  }

  let body: { amount?: number; set?: number; note?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "请求格式不对" }, { status: 400 });
  }

  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 100) : null;

  try {
    if (typeof body.set === "number" && Number.isFinite(body.set)) {
      const ledger = await loadLedger();
      const current = ledger.length ? sumCharged(ledger) : CHARGE_INITIAL;
      const diff = Math.round((body.set - current) * 10000) / 10000;
      if (Math.abs(diff) < 0.0001) {
        return Response.json({ ok: true, changed: false });
      }
      await addCharge(diff, note ?? `直接调整到 $${body.set}`);
    } else if (typeof body.amount === "number" && Number.isFinite(body.amount) && body.amount !== 0) {
      await addCharge(Math.round(body.amount * 10000) / 10000, note);
    } else {
      return Response.json({ error: "amount 或 set 必须是有效数字" }, { status: 400 });
    }

    const ledger = await loadLedger();
    const usage = await fetchUpstreamUsage(billingTarget(), AIHUBMIX_API_KEY, AIHUBMIX_BILLING_HDR);
    return Response.json(summarize(ledger, usage.used_usd, usage.error));
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}

/** DELETE：撤回一条调整流水，?id=12 */
export async function DELETE(req: NextRequest) {
  if (!dashboardAuthorized(req)) return unauthorized();
  if (!statsEnabled()) {
    return Response.json({ error: "stats disabled" }, { status: 503 });
  }
  const id = Number(req.nextUrl.searchParams.get("id"));
  if (!Number.isInteger(id) || id <= 0) {
    return Response.json({ error: "id 不合法" }, { status: 400 });
  }
  try {
    await deleteCharge(id);
    const ledger = await loadLedger();
    const usage = await fetchUpstreamUsage(billingTarget(), AIHUBMIX_API_KEY, AIHUBMIX_BILLING_HDR);
    return Response.json(summarize(ledger, usage.used_usd, usage.error));
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}
