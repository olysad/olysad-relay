import { NextRequest } from "next/server";
import { adminClient } from "@/lib/supabase";
import { statsEnabled } from "@/lib/config";
import { badRequest, jsonError, notFound, parseKeyId, requireApiAdmin, requireApiUser, statsDisabled } from "@/lib/apiAuth";
import { loadPrices, fetchAllPrices } from "@/lib/pricing";
import { applyUsageScope, buildScope, scopeFilterIds } from "@/lib/usage";

export const dynamic = "force-dynamic";

export interface PricingRow {
  model: string;
  prompt_per_mtok: number;
  completion_per_mtok: number;
  note: string | null;
  updated_at: string;
}

/**
 * 单价表。单位是「美元 / 100 万 tokens」。
 *
 * 读：登录用户都能看（只能看；「缺单价的模型」按自己的用量算）；
 * 写：只有管理员——单价直接影响账面金额，不能让普通用户改。
 */

export async function GET(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  const sp = req.nextUrl.searchParams;
  const keyId = parseKeyId(sp.get("key_id"));
  if (keyId === "invalid") return badRequest("key_id 不合法");
  const scoped = await buildScope(user, keyId);
  if (!scoped.ok) {
    return scoped.status === 404 ? notFound() : badRequest("key_id 不合法");
  }

  try {
    // 分页逻辑统一在 pricing.ts，别在两处各维护一份
    const data = await fetchAllPrices();

    // 最近 30 天实际调用过、但还没配单价的模型：控制台上主动提示去补，
    // 免得用了新模型也不知道该填哪儿。范围跟着当前用户走。
    const ids = await scopeFilterIds(scoped.scope);
    const since = new Date(Date.now() - 30 * 86400_000).toISOString();
    const q = adminClient()
      .from("relay_usage")
      .select("model")
      .eq("path", "/v1/chat/completions")
      .gte("created_at", since);
    const { data: used } = await applyUsageScope(q, ids)
      .not("model", "is", null)
      .limit(5000);

    const configured = new Set((data ?? []).map((r) => String(r.model)));
    const missing = new Map<string, number>();
    for (const r of used ?? []) {
      const m = String(r.model);
      if (!configured.has(m)) missing.set(m, (missing.get(m) ?? 0) + 1);
    }

    return Response.json({
      missing: [...missing]
        .map(([model, calls]) => ({ model, calls }))
        .sort((a, b) => b.calls - a.calls)
        .slice(0, 20),
      rows: (data ?? []).map((r) => ({
        model: String(r.model),
        prompt_per_mtok: Number(r.prompt_per_mtok),
        completion_per_mtok: Number(r.completion_per_mtok),
        note: (r.note as string | null) ?? null,
        updated_at: String(r.updated_at),
      })) satisfies PricingRow[],
    });
  } catch (e) {
    return jsonError(500, "读取单价失败", (e as Error).message);
  }
}

/**
 * 新增或修改一个模型的单价（仅管理员）。
 * body: { model, prompt_per_mtok, completion_per_mtok, note? }
 *   model 支持 "claude-*" 这种通配，匹配不到具体模型时兜底用
 */
export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiAdmin(req);
  if (error) return error;

  let body: { model?: unknown; prompt_per_mtok?: unknown; completion_per_mtok?: unknown; note?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("请求格式不对");
  }

  const model = typeof body.model === "string" ? body.model.trim() : "";
  const prompt = Number(body.prompt_per_mtok);
  const completion = Number(body.completion_per_mtok);

  if (!model || model.length > 120) {
    return badRequest("模型名不能为空，且不超过 120 字");
  }
  if (!Number.isFinite(prompt) || prompt < 0 || !Number.isFinite(completion) || completion < 0) {
    return badRequest("单价必须是非负数字");
  }

  try {
    // 用 upsert 写，改完立刻让读缓存失效
    const { error: writeError } = await adminClient()
      .from("relay_pricing")
      .upsert(
        {
          model,
          prompt_per_mtok: prompt,
          completion_per_mtok: completion,
          note: typeof body.note === "string" ? body.note.trim().slice(0, 200) || null : null,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "model" },
      );
    if (writeError) throw new Error(writeError.message);

    // 读缓存是模块级的，改完强制刷一次，免得接下来 5 分钟还按旧价算
    await loadPrices(true);
    return Response.json({ ok: true });
  } catch (e) {
    return jsonError(500, "保存单价失败", (e as Error).message);
  }
}

/** 删除一个模型的单价（仅管理员），?model=xxx。删掉之后这个模型退回按差值估算 */
export async function DELETE(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiAdmin(req);
  if (error) return error;

  const model = req.nextUrl.searchParams.get("model");
  if (!model) return badRequest("缺少 model");
  try {
    const { error: delError } = await adminClient().from("relay_pricing").delete().eq("model", model);
    if (delError) throw new Error(delError.message);
    await loadPrices(true);
    return Response.json({ ok: true });
  } catch (e) {
    return jsonError(500, "删除单价失败", (e as Error).message);
  }
}
