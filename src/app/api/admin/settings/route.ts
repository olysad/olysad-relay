import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiAdmin, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { SETTING_KEYS, setSetting, settingsSummary } from "@/lib/settings";
import { getCustomHeaders, normalizeHeaders, publicHeaders, setCustomHeaders } from "@/lib/headers";

export const dynamic = "force-dynamic";

/**
 * 站点设置（仅管理员）。上游密钥这一类东西从这里改，
 * 改完立刻生效，不用重启、不用动环境变量。
 *
 *   GET  → { settings, headers }
 *         settings.upstream_key 是打码预览；headers 是自定义请求头的
 *         `[{name, preview, length}]`，值同样只有打码预览。
 *   POST { aihubmix_api_key?, headers? } → { settings, headers }
 *        - aihubmix_api_key：空串 = 清除，不传 = 不动；
 *        - headers：**整份覆盖**，`[{name, value}]`，传 [] = 全部清掉。
 *          某条 value 留空 = 这条不算数（页面删行用），不想动就别传这个字段。
 *
 * 返回里永远只有打码预览，读不回明文。
 *
 * 自定义请求头（2026-12 改）：以前叫「计费请求头」，只能配一条、只用在查账单上。
 * 现在是一组，**加进所有发往上游的请求**（转发对话、查账单、查模型列表都一样），
 * 不按路径区分。别把 relay 自己的密钥配进来——那个头是 Authorization。
 *
 * 安全：值会原样加进**所有**上游请求，包括别的用户触发的转发，
 * 所以这里只收「上游（第三方）要的鉴权头 / 定制头」，绝不能放本站自己的秘密；
 * 校验在 lib/headers.ts 的 normalizeHeaders（头名合法性、长度上限、保留名单）。
 */

export async function GET(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiAdmin(req);
  if (error) return error;

  try {
    return Response.json({
      settings: await settingsSummary(),
      headers: publicHeaders(await getCustomHeaders()),
    });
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
    headers?: unknown;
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

  if (body.headers !== undefined) {
    // 校验放在写库前：一条不合法就整份不保存，免得存进半截配置
    const parsed = normalizeHeaders(body.headers);
    if (!parsed.ok) return badRequest(parsed.error);
    tasks.push(setCustomHeaders(parsed.headers));
  }

  if (!tasks.length) return badRequest("没有要改的设置");

  try {
    await Promise.all(tasks);
    return Response.json({
      settings: await settingsSummary(),
      headers: publicHeaders(await getCustomHeaders()),
    });
  } catch (e) {
    return jsonError(500, "保存设置失败", (e as Error).message);
  }
}
