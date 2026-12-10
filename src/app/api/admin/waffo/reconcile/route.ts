import { NextRequest } from "next/server";
import { requireApiAdmin, statsDisabled } from "@/lib/apiAuth";
import { logAudit } from "@/lib/audit";
import { statsEnabled } from "@/lib/config";
import { hitRateLimit } from "@/lib/ratelimit";
import {
  emptyReconcileBody,
  parseReconcileLimit,
  type ReconcileBody,
} from "@/lib/reconcile";
import { creditPendingOrders } from "@/lib/waffoCredit";

export const dynamic = "force-dynamic";

/**
 * Waffo **补账**（仅管理员）。
 *
 *   POST ?limit=N  → { scanned, credited, stillAwaiting, needsAttention, skipped,
 *                     errors, limit, em? }
 *
 * 后台「收费管理 → Waffo 收款」的「补录入账」按钮调它。
 *
 * ## 它补的是什么
 *
 * `order.completed` 先于本地订单行到达时，Webhook 会把事件标成
 * `credit_state = 'awaiting_order'` 并**回 200**——对方认为送达，不会再推。
 * 这类事件只能靠 `creditPendingOrders()` 重新走一遍入账，而在此之前
 * **没有任何入口调它**，于是会永久堆积。「钱已经付了、额度没加」是这条链路上
 * 最不能留死角的状态，所以这个按钮不是锦上添花。
 *
 * ## 回包为什么长这样（和 `CreditPendingReport` 的差异是**故意的**）
 *
 * lib 侧给的是六个计数，本接口原样转出前把两件事说清楚：
 *   - `needsAttention` 是 `anomaly + unattributable` 的合计，lib **不分开报**
 *     （它逐条处理时只累加这一个计数）。接口这边**不猜、不拆**
 *     ——拆出来必然是编的。后台按「有 3 条需要人工看」显示，要细节就去看
 *     事件行的 `credit_note`（那里写着每条的具体原因），而不是在这里伪造一个 2/1。
 *   - `errors` = lib 的 `retried`（这次没处理完、下次再来的条数）**再叠加**
 *     「整次查询失败」记的那 1 条——两者对后台的意义一样：这次没补成，让人再点一次。
 *
 * `skipped` 单独给：被别的补账占着而跳过的条数。它不是错误（多个人同时点按钮很正常），
 * 但把它藏进 `errors` 里会让人以为补账坏了。
 *
 * ## 唯一的例外：鉴权与限流（仍是 200）
 *
 * 鉴权不通过时回 401 / 403 —— 那不是「补账结果」，是「你有没有资格点这个按钮」，
 * 用 200 表达会让后台把「没登录」显示成「补账完成 0 条」。
 * 除此之外**一律回 200**，结果全在 body 里：这是「点一下按钮」的交互接口，
 * 状态码只表达「这次请求服务器有没有处理完」。后台拿到 500 时只剩一句「网络错误」，
 * 把「读库挂了 / 有事件仍在等待 / 有异常要人看」这些真正有用的信息全弄丢了。
 *
 * ## 判别联合（别改回 `if (!user)`）
 *
 * `requireApiAdmin` 的返回是判别联合，**只能写 `if (error) return error`**。
 * 这个项目为 `if (!user)` 付过代价：非管理员分支里 `user` 与 `error` 都有值，
 * 条件不成立 → 403 被静默丢掉 → 管理员接口对普通用户放行。
 * 现在 tsc 会把写错的提前返回直接报错，别绕开它。
 *
 * ## limit：默认 50，硬上限 200
 *
 * `creditPendingOrders` 自己有 `MAX_PENDING_SCAN`（50）的硬上限，所以这里再卡 200
 * **不是**为了扫更多——真传 200 也只处理 50 条。两层上限管的是两件事：
 *   - lib 那道管「记账链路上的顺手补账不许变成全表扫描」；
 *   - 这里这道管「后台这条 HTTP 请求最多拖多久」。补账是**逐条串行**的，每条要打几次库
 *     加一个事务 RPC；哪天 lib 侧的上限被调大，这道闸能拦住「点一下按钮跑超时」。
 *
 * 非法 `?limit=`（非数字 / ≤0 / 小数 / 带符号）**按默认 50**，不报错：它只是运维手感，
 * 对结果没有危害（上限是常量，传什么都不会超），为它回 400 只会让前端多一条分支。
 * 超过上限**夹到上限**而不是当没传：运维想一次尽量多扫时，夹到 200 比悄悄回落 50
 * 更符合意图。
 *
 * ## 失败怎么表达
 *
 *   - `creditPendingOrders` 整个抛错（读库挂了 / 表不存在）→ **仍回 200**，
 *     `errors: 1` + `em` 说明原因。后台据此显示「补账没跑成」，而不是「网络错误」。
 *   - 单条事件处理失败**不会抛到这里**：lib 内部逐条 try/catch、记日志继续下一条，
 *     记在 `retried` 里，到这儿就是 `errors`。
 *
 * ## 审计
 *
 * 每次都记一条 `waffo.orders_reconciled`——**包括「点了但一条没补」和「跑挂了」的那次**，
 * 那同样是运维事实，而且「点了几次都没补上」正是最该被看见的形态。
 * detail 只有计数和 limit，**不记事件内容、不记订单号、不记任何凭据**。
 * 和建单那条一样 `await` 但**不看结果**：`logAudit` 自己全 try/catch，审计失败不能
 * 把一个已经跑完的补账打成失败；也不能不 await（响应返回后 lambda 可能被冻结）。
 */

/** 连点第一道闸：同一个管理员 20 秒内最多触发 3 次（进程内计数，够用） */
const RECONCILE_LIMIT = 3;
const RECONCILE_WINDOW_MS = 20_000;


export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  // 判别联合：只能写 `if (error) return error`（见文件头「判别联合」）
  const { user, error } = await requireApiAdmin(req);
  if (error) return error;

  const limit = parseReconcileLimit(req.nextUrl?.searchParams?.get("limit") ?? null);

  /*
   * 连点保护。按管理员 id 分桶：一个人手快点两下不该拦住另一个管理员并行补账；
   * 用全局桶的话，两个管理员同时处理告警会互相把对方拦掉。
   *
   * 撞限流**回 200 + `em` 说明**，不是 429：这仍然是「这一次点了什么结果」，
   * 只是结果是「太频繁，等一下」。后台把它显示成提示，不显示成失败。
   */
  const rl = hitRateLimit(`admin:waffo:reconcile:${user.id}`, RECONCILE_LIMIT, RECONCILE_WINDOW_MS);
  if (!rl.allowed) {
    return Response.json({
      ...emptyReconcileBody(limit),
      em: `操作太频繁：${rl.resetInSeconds} 秒后再试（这次没有扫描任何事件）`,
    } satisfies ReconcileBody);
  }

  let body: ReconcileBody;
  try {
    const r = await creditPendingOrders(limit);
    body = {
      scanned: r.scanned,
      credited: r.credited,
      stillAwaiting: r.stillAwaiting,
      needsAttention: r.needsAttention,
      skipped: r.skipped,
      errors: r.retried,
      limit,
    };
  } catch (e) {
    // 读库挂了 / 表不在：仍然 200，把原因放 body（见文件头「失败怎么表达」）
    console.error(`[waffo] 补账执行失败：${(e as Error).message}`);
    body = { ...emptyReconcileBody(limit), errors: 1, em: (e as Error).message || "补账执行失败" };
  }

  await logAudit({
    action: "waffo.orders_reconciled",
    actor: { id: user.id, username: user.username },
    targetType: "waffo_webhook_events",
    targetId: null,
    // 只有计数；**别往这里加事件 id / 订单号 / 任何凭据**
    detail: {
      scanned: body.scanned,
      credited: body.credited,
      stillAwaiting: body.stillAwaiting,
      needsAttention: body.needsAttention,
      skipped: body.skipped,
      errors: body.errors,
      limit: body.limit,
    },
    req,
  });

  return Response.json(body);
}
