/**
 * 站内告警邮件——**发信是旁路，任何失败都不许影响主流程**。
 *
 * ## 为什么单独一层
 *
 * `lib/smtp.ts` 是「怎么把信发出去」，这里管「发不发、发给谁、失败了怎么办」。
 * 分开放是因为两者的失败策略完全不同：SMTP 客户端应该把错误原样抛出（它不知道
 * 调用方在干什么），而**调用方一律不该因为发信失败而改变自己的行为**。
 *
 * ## 三条硬规矩
 *
 * 1. **不 await 是常态**。Webhook 要在 10 秒内回 2xx，发信连一次 TLS 就要一两秒，
 *    放进响应路径等于给自己挖坑。用 `void sendAlert(...)` 让它自己跑。
 * 2. **发不出去只打日志**，绝不抛出到调用方。告警是锦上添花，不能变成新的故障点。
 * 3. **没配就静默跳过**。一个配置项都没填时直接返回 `{sent:false, reason:"未配置"}`，
 *    不报错——这是「还没接」，不是「坏了」。
 *
 * ## 为什么不重试
 *
 * 拒付的 `deadline` 是小时级，发一次没成，下次事件（`chargeback.updated`）还会再来。
 * 而重试需要一个持久队列——这个项目为了发一封告警信引入队列不值得。
 * 真要兜底，`/admin` 的待办清单是更靠得住的那一层（不依赖任何外部服务）。
 */

import { getSecret, getSetting, SETTING_KEYS } from "./settings";
import { sendMail, type SmtpConfig } from "./smtp";

/** 告警配置。任一项缺失就视为「没配」 */
export interface MailConfig {
  smtp: SmtpConfig;
  from: string;
  to: string[];
}

/** 发信结果：**永远不抛异常** */
export type SendResult =
  | { sent: true }
  | { sent: false; reason: string };

/**
 * 从 `relay_settings` 读告警配置。
 *
 * 返回 `null` = 没配（不是错误）。判断标准是「主机 / 用户 / 密码 / 收件人」四样齐全——
 * 缺一样就发不出去，与其发出去报错不如当成没配。
 */
export async function loadMailConfig(): Promise<MailConfig | null> {
  const host = (await getSetting(SETTING_KEYS.mailSmtpHost))?.trim() ?? "";
  const user = (await getSetting(SETTING_KEYS.mailSmtpUser))?.trim() ?? "";
  const pass = (await getSecret(SETTING_KEYS.mailSmtpPass))?.trim() ?? "";
  const toRaw = (await getSetting(SETTING_KEYS.mailTo))?.trim() ?? "";

  if (!host || !user || !pass || !toRaw) return null;

  // 端口省略默认 465：这是唯一支持的端口，见 lib/smtp.ts 文件头
  const portRaw = (await getSetting(SETTING_KEYS.mailSmtpPort))?.trim() ?? "";
  const port = portRaw ? Number(portRaw) : 465;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;

  // 发件人省略就用登录名：阿里企业邮箱要求发件人与登录账号一致，否则报 553
  const from = (await getSetting(SETTING_KEYS.mailFrom))?.trim() || user;

  const to = toRaw
    .split(/[,;，；\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (to.length === 0) return null;

  return { smtp: { host, port, user, pass }, from, to };
}

/**
 * 发一封告警信。**永远不会抛异常**，失败只返回原因。
 *
 * 调用方一般用 `void sendAlert(...)` 不等它。
 */
export async function sendAlert(
  subject: string,
  text: string,
): Promise<SendResult> {
  let cfg: MailConfig | null;
  try {
    cfg = await loadMailConfig();
  } catch (e) {
    const reason = `读取邮件配置失败：${(e as Error).message}`;
    console.error(`[notify] ${reason}`);
    return { sent: false, reason };
  }

  if (!cfg) {
    // 没配是正常状态，不刷错误日志——只在 debug 级别记一行
    return { sent: false, reason: "未配置" };
  }

  try {
    await sendMail(cfg.smtp, {
      from: cfg.from,
      fromName: "olysad-relay",
      to: cfg.to,
      subject,
      text,
    });
    console.log(`[notify] 告警已发出：${subject}`);
    return { sent: true };
  } catch (e) {
    /*
     * 这里**一定不能抛出**：调用方（Webhook）绝不能因为发信失败而回非 2xx，
     * 那会让 Waffo 重推事件，把「通知发不出去」放大成「入账反复重试」。
     * 日志里留全原因，运营者从 Vercel 日志能查到。
     */
    const reason = (e as Error).message;
    console.error(`[notify] 告警发送失败（不影响主流程）：${reason}`);
    return { sent: false, reason };
  }
}

/**
 * 拼拒付 / 争议的告警正文。
 *
 * 纯函数，方便单测。字段全部来自**已验签**的事件，可以直接展示。
 */
export function buildChargebackAlert(input: {
  eventType: string;
  eventId: string;
  orderNo: string;
  amountCny: number | null;
  deadline: string | null;
  respondBy: string | null;
  environment: string;
}): { subject: string; text: string } {
  const isDispute = input.eventType.startsWith("dispute.");
  const kind = isDispute ? "争议" : "拒付";
  const urgent = isDispute
    ? "微信支付投诉，有监管响应时限，逾期不处理是**合规问题**"
    : "逾期不响应直接判输，还要额外扣一笔拒付费";

  const subject = `【${kind}告警】${input.orderNo}${input.amountCny != null ? ` ¥${input.amountCny}` : ""}`;

  const lines = [
    `收到一笔${kind}事件，需要人工处理。`,
    "",
    `事件类型：${input.eventType}`,
    `事件 ID：${input.eventId}`,
    `订单号：${input.orderNo}`,
    `金额：${input.amountCny != null ? `¥${input.amountCny}` : "（事件里没有金额字段）"}`,
    `环境：${input.environment}`,
    "",
    "⏰ 时限：",
    input.deadline ? `  拒付响应截止：${input.deadline}` : null,
    input.respondBy ? `  监管响应截止：${input.respondBy}` : null,
    input.deadline == null && input.respondBy == null
      ? "  （事件里没有时限字段，请去 Waffo 后台确认）"
      : null,
    "",
    `为什么要管：${urgent}。`,
    "",
    "处理方式：登录 Waffo 商户后台提交申诉材料，纯通知不能代替申诉。",
    "",
    "—— olysad-relay 自动告警",
  ];

  return {
    subject,
    text: lines.filter((l) => l !== null).join("\n"),
  };
}
