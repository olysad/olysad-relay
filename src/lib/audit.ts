import type { NextRequest } from "next/server";
import { clientIp } from "./clientIp";
import { adminClient } from "./supabase";

/**
 * 管理操作审计日志（表 relay_audit_log，迁移见 supabase/migrations/20261208_audit_log.sql）。
 *
 * 定位：**旁路记录**，不是主流程的一部分。
 *   - 写失败只 console.error，绝不让业务接口报错或改变响应；
 *   - 调用方一律在「业务已经成功之后」再写，顺序不能反——
 *     反过来的话，审计失败虽然被吞了，但业务失败时也会白记一条。
 *
 * 绝不写进 detail 的东西（写埋点前自己先过一遍）：
 *   - 密码明文 / 哈希；
 *   - 上游密钥（aihubmix_api_key）、自定义请求头的**值**；
 *   - 用户密钥明文。
 * 设置类只记「改了哪些字段名」，不记值——日志是给多人看的，密钥一旦落进
 * 审计表，等于多开了一个长期留存的泄露面（备份、导出、运维查询都会带着它）。
 */

export type AuditAction =
  | "auth.login"
  | "auth.login_failed"
  | "auth.logout_all"
  | "user.create"
  | "user.password"
  | "user.role"
  | "user.ban"
  | "user.unban"
  | "user.limit"
  | "user.delete"
  | "user.force_logout"
  | "settings.update"
  | "pricing.upsert"
  | "pricing.delete"
  | "pricing.sync"
  | "billing.charge"
  | "billing.delete"
  | "afdian.order_created"
  | "afdian.order_credited"
  | "afdian.order_cancelled"
  | "afdian.order_deleted"
  /*
   * Waffo 充值订单（2026-12-10，A1）。和爱发电那四条**对称**，不要合并成一个
   * `pay.order_created` 再往 detail 里塞渠道——渠道是审计里最先要看的一维，
   * 做成独立动作才能直接按 action 筛，也免得有渠道没写 detail 时就分不清。
   *
   * 四个动作的落地状态不一样，写清楚免得后来人以为漏了：
   *   - `waffo.order_created`：**已有调用**（`/api/pay/waffo/orders` 建单成功后）；
   *   - 其余三条**只登记类型、暂未调用**：入账由 Webhook 触发，属 task-2（B1）的写域，
   *     在那里调；**不要**在有 Webhook 之前从别处凑一条出来，那是假账。
   */
  | "waffo.order_created"
  | "waffo.order_credited"
  | "waffo.order_cancelled"
  | "waffo.order_deleted"
  /**
   * 管理员手点了一次**补账**（2026-12-10，E1）。
   *
   * 单独一条而不是复用 `waffo.order_credited`：后者是「订单入账」这个事实，
   * 这条是「有人点了补账按钮」这个动作。一次补账可能入账 0 条、也可能 20 条，
   * 混在一起就分不清「钱是 Webhook 自己进来的」还是「人手动捞回来的」。
   * detail 只记六个计数，**不记任何事件内容 / 订单号 / 凭据**。
   */
  | "waffo.orders_reconciled"
  /**
   * 管理员点了一次「发送测试邮件」（2026-12-10，拒付告警）。
   *
   * 发信是**对外产生副作用**的动作，谁点的、发没发成都要留痕。
   * detail 只记「成功/失败 + 收件人数」，**不记收件人地址以外的内容**，
   * 更不记 SMTP 密码。
   */
  | "admin.mail_test"
  /**
   * 用户删自己的网页对话。**硬删**（2026-12-05 用户拍板），删了没有转储。
   * 记这条是因为「用户索要删除权」时服务端要能自证删过——
   * 审计表只记「谁在什么时候删了哪个会话」，**不记对话内容**。
   */
  | "chat.delete";

/**
 * 全部合法动作。两个用途：
 *   1. GET /api/admin/audit 的 action 过滤按这份白名单校验（防止拿任意串去查）；
 *   2. 前端要渲染筛选项时可以直接引用，不必再抄一份。
 */
export const AUDIT_ACTIONS: readonly AuditAction[] = [
  "auth.login",
  "auth.login_failed",
  "auth.logout_all",
  "user.create",
  "user.password",
  "user.role",
  "user.ban",
  "user.unban",
  "user.limit",
  "user.delete",
  "user.force_logout",
  "settings.update",
  "pricing.upsert",
  "pricing.delete",
  "pricing.sync",
  "billing.charge",
  "billing.delete",
  "afdian.order_created",
  "afdian.order_credited",
  "afdian.order_cancelled",
  "afdian.order_deleted",
  "waffo.order_created",
  "waffo.order_credited",
  "waffo.order_cancelled",
  "waffo.order_deleted",
  "waffo.orders_reconciled",
  "admin.mail_test",
  "chat.delete",
];

/** 判断一个字符串是不是白名单里的动作（审计查询的 ?action= 用它） */
export function isAuditAction(v: string): v is AuditAction {
  return (AUDIT_ACTIONS as readonly string[]).includes(v);
}

/** 操作者快照。actor_username 存当时的用户名：账号后来被删或改名，日志里还认得出是谁。 */
export interface AuditActor {
  id: number;
  username: string;
}

export interface AuditInput {
  action: AuditAction;
  actor?: AuditActor | null;
  targetType?: string | null;
  targetId?: string | number | null;
  detail?: Record<string, unknown> | null;
  /** 用来取 clientIp（只作参考，不参与安全判断，见 clientIp.ts） */
  req?: Request | null;
}

/** detail 是 text 列；超长就截断，别让一条日志把行撑爆 */
const MAX_DETAIL_CHARS = 4000;
/** target_id 也是 text 列，理论上够用，但同样防一手异常超长输入 */
const MAX_TARGET_ID_CHARS = 200;

/**
 * 把 detail 序列化成 JSON 字符串。
 * 序列化失败（循环引用等）返回 null，而不是让整条日志丢掉——
 * 至少「谁在什么时候做了什么」还能留下。
 */
function serializeDetail(detail: Record<string, unknown> | null | undefined): string | null {
  if (detail == null) return null;
  try {
    const json = JSON.stringify(detail);
    if (!json || json === "{}") return null;
    return json.length > MAX_DETAIL_CHARS ? json.slice(0, MAX_DETAIL_CHARS) : json;
  } catch {
    return null;
  }
}

/** 空值统一落 null（库里对应列就是 null，前端不用区分 "" 和 null） */
function nullableText(v: string | null | undefined): string | null {
  if (v == null) return null;
  const s = v.trim();
  return s ? s : null;
}

/**
 * 写一条审计。全 try/catch：失败只 console.error，绝不影响业务。
 *
 * 调用方约定：
 *   - 在业务成功之后调用（登录失败那条是唯一例外，它记录的就是失败本身）；
 *   - 管理员操作传 requireApiAdmin 返回的 user 当 actor；登录失败传 null；
 *   - 能传 req 就传，方便排查来源 IP。
 */
export async function logAudit(input: AuditInput): Promise<void> {
  try {
    const action = input.action;
    if (!action) return;

    const actor = input.actor ?? null;
    let ip: string | null = null;
    if (input.req) {
      try {
        // clientIp 的参数类型是 NextRequest（Route Handler 里拿到的就是它），
        // 契约里 req 声明成 Request 是为了让 lib 层不绑 Next.js；这里窄化一下即可。
        // clientIp 自 2026-12-04 起是 async（要读 IP 信任配置），必须 await：
        // 漏了 await 拿到的是 Promise，会被原样写进 client_ip 列。
        // 它内部吞掉所有异常、时长为一次缓存命中的函数调用，不会把审计拖住；
        // 万一真走到这个 catch，也只是这一条的 IP 记成 null，业务不受影响。
        ip = await clientIp(input.req as NextRequest);
      } catch {
        ip = null;
      }
    }

    const targetId =
      input.targetId == null || input.targetId === ""
        ? null
        : String(input.targetId).slice(0, MAX_TARGET_ID_CHARS);

    const row = {
      actor_id: actor ? actor.id : null,
      actor_username: actor ? nullableText(actor.username) : null,
      action,
      target_type: nullableText(input.targetType),
      target_id: targetId,
      detail: serializeDetail(input.detail),
      client_ip: ip,
      // created_at 交给库里的 default now()，不要用应用进程的时间
    };

    const { error } = await adminClient().from("relay_audit_log").insert(row);
    if (error) {
      console.error("[audit] 写入失败:", error.message);
    }
  } catch (e) {
    console.error("[audit] 写入异常:", (e as Error)?.message ?? e);
  }
}
