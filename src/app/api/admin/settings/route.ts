import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiAdmin, statsDisabled } from "@/lib/apiAuth";
import { logAudit } from "@/lib/audit";
import { statsEnabled } from "@/lib/config";
import {
  SETTING_KEYS,
  setAfdianSettings,
  setSetting,
  setPricingSourceUrl,
  setServiceFeeTiersRaw,
  settingsSummary,
} from "@/lib/settings";
import { getCustomHeaders, normalizeHeaders, publicHeaders, setCustomHeaders } from "@/lib/headers";
import { checkSourceUrl } from "@/lib/priceSync";
import { parseTiers, serializeTiers } from "@/lib/serviceFee";

export const dynamic = "force-dynamic";

/**
 * 站点设置（仅管理员）。上游密钥这一类东西从这里改，
 * 改完立刻生效，不用重启、不用动环境变量。
 *
 *   GET  → { settings, headers }
 *         settings.upstream_key 是打码预览；headers 是自定义请求头的
 *         `[{name, preview, length}]`，值同样只有打码预览。
 *         settings.afdian 是爱发电充值配置（user_id 完整回显；token 只有打码预览）。
 *   POST { aihubmix_api_key?, headers?, pricing_source_url?, service_fee_tiers?,
 *          afdian_user_id?, afdian_token?, afdian_enabled? } → { settings, headers }
 *        - aihubmix_api_key：空串 = 清除，不传 = 不动；
 *        - headers：**整份覆盖**，`[{name, value}]`，传 [] = 全部清掉。
 *          某条 value 留空 = 这条不算数（页面删行用），不想动就别传这个字段。
 *        - pricing_source_url：模型单价的数据源地址，空串 = 恢复默认值。
 *          会过 checkSourceUrl（只允许 https、禁私网），挡 SSRF——见 lib/priceSync.ts。
 *        - service_fee_tiers：充值服务费阶梯，整份覆盖，[] / null = 恢复默认。
 *        - afdian_user_id / afdian_token / afdian_enabled：爱发电充值配置。
 *          不传 = 不动，传空串 = 清除（token 会加密落库）；enabled 只收布尔值。
 *          这三个字段跟环境变量无关，全站只认 relay_settings 里的值。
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
  const { user: actor, error } = await requireApiAdmin(req);
  if (error) return error;

  let body: {
    aihubmix_api_key?: unknown;
    headers?: unknown;
    pricing_source_url?: unknown;
    service_fee_tiers?: unknown;
    afdian_user_id?: unknown;
    afdian_token?: unknown;
    afdian_enabled?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return badRequest("请求格式不对");
  }

  const tasks: Promise<void>[] = [];
  // 审计只记「本次改了哪些字段名」，**不记值**：这里全是密钥 / 请求头这类东西
  const changedFields: string[] = [];
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

  // 上游密钥：空串表示清除。长度做个下限，防止手滑把「sk-」这种半截存进去
  if (body.aihubmix_api_key !== undefined) {
    if (typeof body.aihubmix_api_key !== "string") return badRequest("aihubmix_api_key 必须是字符串");
    const v = text(body.aihubmix_api_key);
    if (v && (v.length < 8 || /\s/.test(v))) return badRequest("密钥看起来不对（至少 8 位且不含空格）");
    tasks.push(setSetting(SETTING_KEYS.upstreamKey, v));
    changedFields.push("aihubmix_api_key");
  }

  if (body.headers !== undefined) {
    // 校验放在写库前：一条不合法就整份不保存，免得存进半截配置
    const parsed = normalizeHeaders(body.headers);
    if (!parsed.ok) return badRequest(parsed.error);
    tasks.push(setCustomHeaders(parsed.headers));
    changedFields.push("headers");
  }

  // 单价数据源：**写库前必须过 SSRF 校验**。这个地址之后会被服务端 fetch，
  // 配成 http://127.0.0.1:5432 就等于拿服务器当内网跳板。空串 = 恢复默认值。
  if (body.pricing_source_url !== undefined) {
    if (typeof body.pricing_source_url !== "string") return badRequest("pricing_source_url 必须是字符串");
    const v = body.pricing_source_url.trim();
    if (v) {
      const checked = checkSourceUrl(v);
      if (!checked.ok) return badRequest(`数据源地址不合法：${checked.error}`);
      tasks.push(setPricingSourceUrl(checked.url));
    } else {
      tasks.push(setPricingSourceUrl(null));
    }
    changedFields.push("pricing_source_url");
  }

  // 充值服务费阶梯：**整份覆盖**，传 [] / 空 表示恢复默认阶梯。
  // 校验在 lib/serviceFee.ts（起点递增、第一档必须是 0、费率非负…），
  // 坏数据一律 400 拒绝，不能存进库里——存进去的话读的时候还得再兜一次。
  if (body.service_fee_tiers !== undefined) {
    const raw = body.service_fee_tiers;
    // 空数组 / null = 恢复默认（删掉这一条，读的时候回落 DEFAULT_SERVICE_FEE_TIERS）
    if (raw === null || (Array.isArray(raw) && raw.length === 0)) {
      tasks.push(setServiceFeeTiersRaw(null));
    } else {
      const parsed = parseTiers(raw);
      if (!parsed.ok) return badRequest(`服务费阶梯不合法：${parsed.error}`);
      tasks.push(setServiceFeeTiersRaw(serializeTiers(parsed.tiers)));
    }
    changedFields.push("service_fee_tiers");
  }

  // 爱发电充值配置：凭据全部存 relay_settings，**不读环境变量**（见 lib/settings.ts 的
  // getAfdianSettings）。规则跟上游密钥一致：**不传 = 不动，传空串 = 清除**。
  // 页面上 Token 输入框留空表示「不修改」，所以前端不会传空串来清；要清得点「清除 Token」。
  // token 会自动加密落库（SETTING_KEYS.afdianToken 在 SECRET_KEYS 里），这里不用管加密。
  if (
    body.afdian_user_id !== undefined ||
    body.afdian_token !== undefined ||
    body.afdian_enabled !== undefined
  ) {
    const patch: { userId?: string | null; token?: string | null; enabled?: boolean } = {};
    if (body.afdian_user_id !== undefined) {
      if (body.afdian_user_id !== null && typeof body.afdian_user_id !== "string") {
        return badRequest("afdian_user_id 必须是字符串");
      }
      // null / 空串都算「清除这一项」
      patch.userId = body.afdian_user_id === null ? "" : body.afdian_user_id.trim();
      changedFields.push("afdian_user_id");
    }
    if (body.afdian_token !== undefined) {
      if (body.afdian_token !== null && typeof body.afdian_token !== "string") {
        return badRequest("afdian_token 必须是字符串");
      }
      patch.token = body.afdian_token === null ? "" : body.afdian_token.trim();
      changedFields.push("afdian_token");
    }
    if (body.afdian_enabled !== undefined) {
      if (typeof body.afdian_enabled !== "boolean") return badRequest("afdian_enabled 必须是布尔值");
      patch.enabled = body.afdian_enabled;
      changedFields.push("afdian_enabled");
    }
    tasks.push(setAfdianSettings(patch));
  }

  if (!tasks.length) return badRequest("没有要改的设置");
  try {
    await Promise.all(tasks);
    await logAudit({
      action: "settings.update",
      actor: { id: actor.id, username: actor.username },
      targetType: "settings",
      targetId: null,
      detail: { fields: changedFields },
      req,
    });
    return Response.json({
      settings: await settingsSummary(),
      headers: publicHeaders(await getCustomHeaders()),
    });
  } catch (e) {
    return jsonError(500, "保存设置失败", (e as Error).message);
  }
}
