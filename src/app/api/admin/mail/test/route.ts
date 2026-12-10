import { NextRequest } from "next/server";
import { jsonError, requireApiAdmin, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { hitRateLimit } from "@/lib/ratelimit";
import { logAudit } from "@/lib/audit";
import { loadMailConfig, sendAlert } from "@/lib/notify";

export const dynamic = "force-dynamic";

/**
 * 告警邮件「发一封测试信」（**仅管理员**）。
 *
 *   POST → { ok: true, to: string[] }
 *        | { ok: false, error: string }
 *
 * ## 为什么需要这个接口
 *
 * 告警通道有一个**在本地永远验证不了的环节**：Vercel 的出网 IP 能不能连上
 * 阿里企业邮箱的 SMTP。本机能发信不代表部署后能发——两边的网络环境完全不同。
 *
 * 没有这个接口，唯一的验证办法是「等真的来一笔拒付」——那时候已经晚了。
 * 有了它，部署完点一下就知道通不通。
 *
 * ## 为什么失败一律 200
 *
 * 跟 `/api/admin/r2/test` 同一个理由：这是「检测」不是「业务」。
 * SMTP 认证失败、网络不通、没配齐，都是**正常的检测结果**，
 * 用 `{ ok: false, error }` 表达；回 500 的话后台只能弹「网络错误」。
 *
 * ## 限流
 *
 * 5 次/分钟。每次调用都会**真的发一封邮件出去**（消耗发信配额、
 * 可能被收件方判定为骚扰），不能让管理员连点。
 */
const TEST_LIMIT = 5;

export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiAdmin(req);
  if (error) return error;

  const limit = hitRateLimit(`admin:mail:test:${user.id}`, TEST_LIMIT, 60_000);
  if (!limit.allowed) {
    return jsonError(429, `测试太频繁，${limit.resetInSeconds} 秒后再试`);
  }

  // 先判断配没配：没配不是错误，是「还没接」，给出明确的下一步
  let cfg;
  try {
    cfg = await loadMailConfig();
  } catch (e) {
    // 读库失败也只是「测不了」
    return Response.json({
      ok: false,
      error: `读取邮件配置失败：${(e as Error).message}`,
    });
  }

  if (!cfg) {
    return Response.json({
      ok: false,
      error:
        "告警邮件还没配齐。四项必填是：SMTP 主机 / 登录名 / 密码 / 收件人。" +
        "阿里企业邮箱的主机是 smtp.mxhichina.com（不是 smtp.aliyun.com），端口 465。",
    });
  }

  /*
   * 真的发一封。`sendAlert` 保证不抛异常，所以这里拿到的永远是判别结果，
   * 不需要 try/catch——那正是 notify.ts 存在的原因。
   */
  const result = await sendAlert(
    "【测试】olysad-relay 告警通道连通性检查",
    [
      "这是管理员在后台点的「发送测试邮件」。",
      "",
      `发件服务器：${cfg.smtp.host}:${cfg.smtp.port}`,
      `发件地址：${cfg.from}`,
      `收件人：${cfg.to.join(", ")}`,
      "",
      "收到这封说明告警通道可用；以后拒付 / 争议事件会发到这个邮箱。",
      "",
      "—— olysad-relay 自动测试",
    ].join("\n"),
  );

  /*
   * 审计：发信是一个「对外产生副作用」的动作，谁点的、发没发成都要留痕。
   * 审计失败不影响响应（audit() 内部吞掉异常），这是项目一贯口径。
   */
  await logAudit({
    action: "admin.mail_test",
    actor: { id: user.id, username: user.username },
    targetType: "settings",
    targetId: null,
    req,
    detail: {
      ok: result.sent,
      // 只记人数，不记地址：收件人本身不是秘密，但审计页是全站可见的，
      // 没必要把运营者的个人邮箱摊在日志里
      recipients: cfg.to.length,
      ...(result.sent ? {} : { reason: result.reason }),
    },
  });

  if (!result.sent) {
    return Response.json({ ok: false, error: result.reason });
  }
  return Response.json({ ok: true, to: cfg.to });
}
