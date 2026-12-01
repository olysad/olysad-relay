import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiAdmin, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { SETTING_KEYS, setSetting, settingsSummary } from "@/lib/settings";

export const dynamic = "force-dynamic";

/**
 * 站点设置（仅管理员）。上游 AIHubMix 密钥这一类东西从这里改，
 * 改完立刻生效，不用重启、不用动环境变量。
 *
 *   GET  → { settings }
 *   POST { aihubmix_api_key?, billing_header?, charge_initial? } → { settings }
 *        传空串 = 清除这一项；不传 = 不动
 *
 * 返回里永远只有打码预览，读不回明文。
 */

export async function GET(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiAdmin(req);
  if (error) return error;

  try {
    return Response.json({ settings: await settingsSummary() });
  } catch (e) {
    return jsonError(500, "读取设置失败", (e as Error).message);
  }
}

export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiAdmin(req);
  if (error) return error;

  let body: {
    aihubmix_api_key?: unknown;
    billing_header?: unknown;
    charge_initial?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return badRequest("请求格式不对");
  }

  const tasks: Promise<void>[] = [];
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

  // 上游密钥：空串表示清除。长度做个下限，防止手滑把「sk-」这种半截存进去
  if (body.aihubmix_api_key !== undefined) {
    if (typeof body.aihubmix_api_key !== "string") return badRequest("aihubmix_api_key 必须是字符串");
    const v = text(body.aihubmix_api_key);
    if (v && (v.length < 8 || /\s/.test(v))) return badRequest("密钥看起来不对（至少 8 位且不含空格）");
    tasks.push(setSetting(SETTING_KEYS.upstreamKey, v));
  }

  if (body.billing_header !== undefined) {
    if (typeof body.billing_header !== "string") return badRequest("billing_header 必须是字符串");
    const v = text(body.billing_header);
    // 格式 "头名: 值"；没有冒号上游那边会静默不生效，这里直接拦下
    if (v && !v.includes(":")) return badRequest('额外头的格式是 "头名: 值"');
    tasks.push(setSetting(SETTING_KEYS.billingHeader, v));
  }

  if (body.charge_initial !== undefined) {
    const v = text(body.charge_initial);
    if (v) {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) return badRequest("初始充值额必须是非负数字");
    }
    tasks.push(setSetting(SETTING_KEYS.chargeInitial, v));
  }

  if (!tasks.length) return badRequest("没有要改的设置");

  try {
    await Promise.all(tasks);
    return Response.json({ settings: await settingsSummary() });
  } catch (e) {
    return jsonError(500, "保存设置失败", (e as Error).message);
  }
}
