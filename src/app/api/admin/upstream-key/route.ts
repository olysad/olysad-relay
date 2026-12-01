import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiAdmin, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { SETTING_KEYS, setSetting, settingsSummary } from "@/lib/settings";

export const dynamic = "force-dynamic";

/**
 * 只改上游密钥的老入口，保留给「只填一把 key」的场景：
 *   POST { aihubmix_api_key } → { settings }
 * 完整设置（额外头、初始充值额）走 /api/admin/settings。
 * 两个入口写的是同一行数据，行为一致。
 */
export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiAdmin(req);
  if (error) return error;

  let body: { aihubmix_api_key?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("请求格式不对");
  }

  if (typeof body.aihubmix_api_key !== "string") {
    return badRequest("aihubmix_api_key 必须是字符串");
  }
  const v = body.aihubmix_api_key.trim();
  if (v && (v.length < 8 || /\s/.test(v))) {
    return badRequest("密钥看起来不对（至少 8 位且不含空格）");
  }

  try {
    await setSetting(SETTING_KEYS.upstreamKey, v);
    return Response.json({ settings: await settingsSummary() });
  } catch (e) {
    return jsonError(500, "保存失败", (e as Error).message);
  }
}
