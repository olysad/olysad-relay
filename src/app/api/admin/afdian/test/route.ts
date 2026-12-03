import { NextRequest } from "next/server";
import { requireApiAdmin, statsDisabled } from "@/lib/apiAuth";
import { pingAfdian } from "@/lib/afdian";
import { statsEnabled } from "@/lib/config";
import { getAfdianSettings } from "@/lib/settings";

export const dynamic = "force-dynamic";

/**
 * 爱发电「测试连接」（仅管理员）。
 *
 *   POST → { ok: boolean, ec?: number, em?: string }
 *
 * 后台「收费管理 → 爱发电充值」的「测试连接」按钮调它：用库里存的凭据
 * 真去请求一次爱发电开放 API，让管理员在配完凭据后能当场确认通不通，
 * 不用等用户下单失败才发现。
 *
 * 两条原则：
 *   - **一律 200**：这是「检测」不是「业务」，凭据错 / 未配置都是正常的检测结果，
 *     用 { ok:false, em } 表达；500 会让后台只能显示「网络错误」，看不出原因。
 *   - **不回显凭据**：只回 ok / 错误码 / 错误文案，token 任何情况下都不出服务端。
 *
 * 凭据存在 relay_settings（token 加密），不读环境变量——见 lib/settings.ts。
 * 真正的签名与请求在 lib/afdian.ts 的 pingAfdian()。
 */
export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { error } = await requireApiAdmin(req);
  if (error) return error;

  let s: { userId: string | null; token: string | null };
  try {
    s = await getAfdianSettings();
  } catch (e) {
    // 读库失败也只是「测不了」，别把后台搞成 500
    return Response.json({ ok: false, em: "读取配置失败：" + (e as Error).message });
  }

  // 未配置直接给结论，不去请求（也避免拿空凭据发一次无效请求）
  if (!s.userId || !s.token) {
    return Response.json({
      ok: false,
      em: "未配置：请先在「收费管理」里填写创作者 user_id 与 API Token",
    });
  }

  try {
    const r = await pingAfdian();
    return Response.json({ ok: Boolean(r.ok), ec: r.ec, em: r.em });
  } catch (e) {
    // pingAfdian 抛错（网络 / 解析 / 暂时未实现）也当检测失败返回，不抛 500
    return Response.json({ ok: false, em: (e as Error).message || "请求爱发电失败" });
  }
}
