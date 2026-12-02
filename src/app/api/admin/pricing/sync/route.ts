import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiAdmin, statsDisabled } from "@/lib/apiAuth";
import { logAudit } from "@/lib/audit";
import { statsEnabled } from "@/lib/config";
import { getPricingSourceUrl } from "@/lib/settings";
import {
  applyPriceChanges,
  checkSourceUrl,
  previewPriceSync,
  type PriceChange,
  type SyncDiff,
} from "@/lib/priceSync";
import { loadPrices } from "@/lib/pricing";

export const dynamic = "force-dynamic";

/**
 * 模型单价的「刷新」与「应用」（**仅管理员**）。
 *
 * 这是整站唯一会去抓外部页面的接口，所以分成两步、绝不合并：
 *
 *   GET  /api/admin/pricing/sync
 *        → 抓数据源、跟库里比，返回差异预览。**一行都不写库。**
 *          { ok: true, url, fetched_ms, bytes, upstream_count, diff }
 *          diff = { unchanged, changes[], added[], missing[], total }
 *          其中 changes[].big = true 的（变动 > 20%）需要人工确认。
 *
 *   POST /api/admin/pricing/sync
 *        body: { models: string[], auto?: boolean }
 *        → 把指定模型的价格写成数据源的值。
 *          auto=true 时会自动带上「小幅变动 + 新增」，
 *          管理员在页面上勾选的大幅变动通过 models 显式传进来。
 *
 * 为什么不在 GET 之后自动写：
 *   价格直接关钱。上游页面改版 / 抓错一次，自动写就是全表价格变成 0.0001，
 *   用户调一晚上你亏一晚上。多一次「点确认」值这个钱。
 *
 * 为什么这条路由放在 /api/admin/ 下、而不是 /api/pricing：
 *   管理操作集中在一个前缀里，鉴权逻辑（requireApiAdmin）只在 lib/apiAuth.ts 一处，
 *   审计时「哪些接口能改数据」一眼能看完。
 */

/** 只把对外要的字段挑出来，别把内部结构整个抛给前端 */
function publicDiff(d: SyncDiff) {
  return {
    unchanged: d.unchanged,
    total: d.total,
    changes: d.changes.map((c) => ({
      model: c.model,
      from: { prompt: c.from.prompt, completion: c.from.completion },
      to: { prompt: c.to.prompt, completion: c.to.completion },
      prompt_ratio: round4(c.prompt_ratio),
      completion_ratio: round4(c.completion_ratio),
      big: c.big,
    })),
    added: d.added,
    missing: d.missing,
  };
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * GET：抓一次，比一次，返回预览。
 * ?url= 可以临时指定数据源（用来「先试试这个地址行不行」），不传就用库里配的。
 */
export async function GET(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { error } = await requireApiAdmin(req);
  if (error) return error;

  const override = req.nextUrl.searchParams.get("url");
  let url = (await getPricingSourceUrl()).trim();
  if (override) {
    // 临时地址也要过同一套校验，不能因为「只是试试」就放过 SSRF
    const checked = checkSourceUrl(override);
    if (!checked.ok) return badRequest(checked.error);
    url = checked.url;
  }

  try {
    const r = await previewPriceSync(url);
    if (!r.ok) return jsonError(502, "抓取数据源失败", r.error);
    return Response.json({
      ok: true,
      url: r.url,
      fetched_ms: r.fetched_ms,
      bytes: r.bytes,
      upstream_count: r.upstream_count,
      diff: publicDiff(r.diff),
    });
  } catch (e) {
    return jsonError(500, "刷新失败", (e as Error).message);
  }
}

/**
 * POST：把选定的价格写库。
 *
 * body:
 *   { models: ["gemini-4-argon", ...], auto?: true }
 *
 * 语义（故意做成「要么给全、要么给 auto」两种，不做部分合并）：
 *   auto=true  → 由服务端**重新抓一次**数据源，把「小幅变动 + 新增」全部写入。
 *                管理员不用把整份列表传上来，也就没法伪造价格。
 *   models=[…] → 只写这些模型，价格**取服务端重新抓到的值**，
 *                前端传上来的只有模型名，**值永远由服务端决定**。
 *
 * 这一点很重要：如果让前端传「模型 + 新价格」，那这个接口就等于
 * 「管理员任意改价」的后门，绕过了页面上的确认。现在价格只能来自数据源。
 */
export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user: actor, error } = await requireApiAdmin(req);
  if (error) return error;

  let body: { models?: unknown; auto?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("请求格式不对");
  }

  const auto = body.auto === true;
  // 非 auto 模式必须有明确的模型名单；auto 模式下这个集合是空的、也不该被用到。
  // 用空 Set 而不是 null：下面两个循环里就不用反复判 null，也不会漏判。
  const wanted = new Set<string>();
  if (!auto) {
    if (!Array.isArray(body.models)) return badRequest("models 必须是数组，或者传 auto: true");
    const list = body.models.filter((m): m is string => typeof m === "string" && Boolean(m.trim()));
    if (!list.length) return badRequest("没有选中任何模型");
    if (list.length > 5000) return badRequest("一次最多应用 5000 个模型");
    for (const m of list) wanted.add(m.trim());
  }

  try {
    // 重新抓一遍再写：保证写进去的是「这一刻数据源的真实价格」，
    // 而不是几分钟前 GET 那次抓到的（可能已经变了，也可能那次是脏的）。
    const url = (await getPricingSourceUrl()).trim();
    const preview = await previewPriceSync(url);
    if (!preview.ok) return jsonError(502, "抓取数据源失败", preview.error);

    const toWrite: { model: string; prompt: number; completion: number }[] = [];
    for (const c of preview.diff.changes as PriceChange[]) {
      const take = auto ? !c.big : wanted.has(c.model);
      if (take) toWrite.push({ model: c.model, prompt: c.to.prompt, completion: c.to.completion });
    }
    for (const model of preview.diff.added) {
      // 新增的模型：只要在选定范围内就写。auto 模式下全写
      // （新模型没有「旧价」可比，谈不上「涨价太猛」的风险；不写反而让它的调用一直算不出钱）
      if (!auto && !wanted.has(model)) continue;
      const up = preview.upstream.get(model);
      if (up) toWrite.push({ model, prompt: up.prompt, completion: up.completion });
    }

    if (!toWrite.length) {
      // applied 0：没有任何写入，不算一次「应用费率」，不留审计
      return Response.json({ ok: true, applied: 0, message: "没有匹配到要写入的变动" });
    }

    const r = await applyPriceChanges(toWrite);
    // 双保险：applyPriceChanges 内部已经刷过缓存，这里再刷一次以防它中途出错
    await loadPrices(true);
    // 单价直接关钱，留下「谁在什么时候批量应用了多少个模型的价格」
    await logAudit({
      action: "pricing.sync",
      actor: { id: actor.id, username: actor.username },
      targetType: "pricing",
      targetId: null,
      detail: { applied: r.applied, mode: auto ? "auto" : "selected" },
      req,
    });
    return Response.json({ ok: true, applied: r.applied, models: toWrite.map((m) => m.model) });
  } catch (e) {
    return jsonError(500, "写入单价失败", (e as Error).message);
  }
}
