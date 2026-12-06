import { NextRequest } from "next/server";
import { requireApiAdmin, serverError, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { headBucket } from "@/lib/r2";
import { getR2Configured, r2SettingsView } from "@/lib/settings";

export const dynamic = "force-dynamic";

/**
 * 图片存储（Cloudflare R2）「测试连接」（**仅管理员**）。
 *
 *   POST → { ok: true }
 *        | { ok: false, error: string }
 *
 * 后台「网站设置 → 图片存储」的「测试连接」按钮调它：拿库里（或环境变量兜底）的
 * 那份配置去请求一次 bucket 级的 HEAD（`headBucket()`），让管理员配完当场知道通不通，
 * 不用等用户发图、等 /api/chat 落图失败才发现。
 *
 * ## 鉴权（安全边界，不要动）
 *
 * 这个端点会**拿服务端的 R2 凭据发一次真实的对外请求**：不鉴权的话，
 * 任何人都能借它当「配置探测 / 出网探针」。所以两道闸，一道都不能少：
 *
 *   1. `statsEnabled()` 关着直接 503，跟其它 admin 接口一致；
 *   2. `requireApiAdmin(req)` —— 未登录 401、非 admin 角色 403。
 *      注意它是**判别联合**（`{ user, error }`），只能写 `if (error) return error`；
 *      写成 `if (!user) return error` 会漏掉 403 —— 见 lib/apiAuth.ts 顶部的注释。
 *
 * 返回里**不回显任何凭据**（R2 的 secret 连打码预览都不给，见 lib/settings.ts
 * 的 r2SettingsView）：只有 ok 和一个给人看的原因。原因里也不拼 endpoint 以外的配置。
 *
 * ## 为什么失败一律 200
 *
 * 跟 `/api/admin/afdian/test` 同一个理由：这是「检测」不是「业务」。
 * 凭据错 / 网络不通 / 没配齐，都是**正常的检测结果**，用 `{ ok: false, error }`
 * 表达；回 500 的话后台只能弹「网络错误」，管理员看不出到底是哪一步坏了。
 *
 * ## headBucket 为什么不够详细
 *
 * lib/r2.ts 的 `headBucket()` 把「非 2xx」和「抛异常」都折成了 `false`
 * （它给 /api/chat 那条链路用，那里只需要「能不能存」）。具体状态码它打在
 * 服务端日志里（含 403 = 凭据 / 账号对不上、token 没这个桶的权限）。
 * 这里不去改 r2.ts 的返回值形状，而是在 `error` 里给出**照着做能改对**的下一步，
 * 详细的 HTTP 状态码让运维去日志里看。
 */
export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { error } = await requireApiAdmin(req);
  if (error) return error;

  // 没配齐就直接给结论，不去发请求：headBucket 自己也会返回 false，
  // 但它会先打一条「配置不齐」的日志，而这里能给出更具体的提示。
  let configured: boolean;
  try {
    configured = await getR2Configured();
  } catch (e) {
    // 读库失败也只是「测不了」，别把后台搞成 500
    return serverError("读取图片存储配置失败", e);
  }
  if (!configured) {
    // 把「还缺哪几项」列出来——这是管理员最想知道的信息，而且不含任何值
    let missing: string[] = [];
    try {
      missing = await missingKeys();
    } catch {
      // 上面刚读过一次，这里再失败就只给通用文案
    }
    return Response.json({
      ok: false,
      error:
        "配置不齐（图片存储整体关闭）" +
        (missing.length ? "，还缺：" + missing.join(" / ") : "") +
        "。四项必填是 account_id / bucket / access_key_id / secret_key。",
    });
  }

  /*
   * headBucket 正常情况下不抛（它内部 catch 了网络异常 / 超时），
   * 这里再包一层兜的是调用层意外（例如读配置期间库断了）。
   * 兜出来的错也回成 ok:false 而不是 500：对管理员来说「测不通」就是检测结果。
   */
  let ok = false;
  try {
    ok = await headBucket();
  } catch (e) {
    return Response.json({ ok: false, error: "测试请求出错：" + ((e as Error)?.message || "未知错误") });
  }

  if (ok) return Response.json({ ok: true });
  return Response.json({
    ok: false,
    error:
      "连不上 bucket。常见原因：account id / access key / secret 对不上，" +
      "或者这个 R2 API token 没有该桶的读写权限；具体 HTTP 状态码见服务端日志（[r2] 开头）。",
  });
}

/** 还缺哪几项（空数组 = 配齐）。口径跟 getR2Configured 一致，只回字段名 */
async function missingKeys(): Promise<string[]> {
  const v = await r2SettingsView();
  const missing: string[] = [];
  if (!v.account_id) missing.push("account_id");
  if (!v.bucket) missing.push("bucket");
  if (!v.endpoint) missing.push("endpoint");
  if (!v.access_key_id) missing.push("access_key_id");
  if (!v.secret.configured) missing.push("secret_key");
  return missing;
}
