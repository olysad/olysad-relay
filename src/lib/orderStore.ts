/**
 * 爱发电充值订单：创建 / 列表 / 查单入账 / 取消。
 *
 * 业务背景（V1，无 Webhook）：
 *   用户下单 → 跳爱发电付款页（金额 + 归户码预填）
 *   → 用户回来点「我已支付」→ 服务端 query-order 查单 → 确认 status=2 后入账。
 * 归户靠 remark：下单时把 relay 订单号（REL-XXXXXXXX）当「订单留言」预填，
 * 查单时按 remark 找回本地订单，所以 remark 在库里是唯一约束。
 *
 * **幂等与并发是本文件的核心**，靠三层保证：
 *   ① 入账只走数据库函数 relay_afdian_credit_order：它在**一个事务**里完成
 *      「订单 CAS（pending/cancelled → credited）+ 账户加额度」，要么全成、要么全回滚。
 *      因此不存在「订单标了 credited 但钱没加」或「钱加了订单还能再加」的半截状态，
 *      重复点击 / 并发查单最多只有一个请求能把状态抢到 credited；
 *   ② out_trade_no 唯一约束是最后一道闸：同一笔爱发电订单只可能回填到一条记录；
 *   ③ 额度加法在 SQL 里做 `credit_limit_usd = credit_limit_usd + delta`，不做服务端
 *      read-modify-write，天然不会丢更新。
 *
 * 历史坑（2026-12 改）：第一版是「先 update 订单 → 再调 relay_credit_limit_add
 * 加额度 → 加额度失败再把订单改回 pending 让用户重试」。两步之间任何失败都会留下
 * 半截状态，而且「RPC 实际已成功但响应超时」时回退后重试会**重复加钱**。
 * 现在整段搬进 DB 函数一次性完成，代码里不再有回退逻辑，也不需要 quota.addUserLimit
 * （那个函数保留给以后的兑换码入账用）。
 *
 * 算账口径（2026-12-03 改，见迁移 20261211_afdian_usd_amount.sql）：
 *   用户输入**目标美元本金** usd_amount → 服务费 fee_usd（分段累进阶梯，美元）
 *   → 应付人民币 amount_cny = (usd_amount + fee_usd) × 下单时汇率。
 *   到账按「实付 / 应付」比例折算本金（proRateUsd），用户改价也能按比例到账；
 *   旧订单（V1 人民币口径，usd_amount 为 null）回退按汇率快照折算。
 *
 * 依赖方向：orderStore → afdian / settings / serviceFee / supabase，单向，不成环；
 * 不 import 路由 / React / next 的 request 上下文，方便单测里只测纯函数部分。
 *
 * 订单状态：四个值，收口于 2026-12-22（迁移 20261222_order_status_collapse.sql）
 *
 *   pending     待支付，等用户去爱发电付款
 *   credited    已入账，额度已加到账号（对账依据，不可再改、不可删）
 *   cancelled   作废（用户点 × 取消，或超 24h 没付款由系统替用户取消）
 *   unexpected  异常：订单走到了系统没预期的状态，需要人工看
 *
 * **为什么没有 expired**：状态要回答的是「这笔单现在算什么」，不是「谁按的按钮」。
 * 「超 24h 没付款」和「用户点 × 取消」后果完全一样——钱没来、单子作废，
 * 区别只在触发者是时间还是用户。两个名字并存只会让人问「过期和取消有什么区别」，
 * 也让每处判断多一条分支。典型场景：用户没点 ×，而是直接把浏览器后台清了，
 * 24 小时后自动作废——这本来就是取消，不是另一种东西。
 * 所以自动过期现在写 cancelled，函数叫 cancelStalePending（系统替用户取消）。
 *
 * **为什么叫 unexpected 而不是 ignored**：原名描述「系统忽略了它」，
 * 但真实含义是「这笔单走到了系统没预期的状态，要人看」。「异常」是个通用词：
 * 以后所有「自动化走完了但对不上」的订单都归这里，不用为每种异常再造一个状态。
 *
 * 两条硬约束（改状态集合前必须先读这两条）：
 *   - **cancelled 必须能补查入账**：用户关闭付款弹窗就是取消，但「关窗」和
 *     「刚刚付完款」可能只差几秒。入账事务的 CAS 含 cancelled，补查才能把这笔钱认回来。
 *     收窄 CAS 或 canRecheck 等于吞掉已付的钱。
 *   - **unexpected 不可补查**：它是要人看的状态，再跑一遍自动化不会改变结论，
 *     硬跑只会在日志里刷屏。
 */

import { adminClient } from "./supabase";
import {
  buildPayUrl,
  cnyToUsd,
  makeOrderNo,
  queryOrders,
  fetchUsdCnyRate,
  type AfdianOrder,
} from "./afdian";
import { getAfdianSettings, getServiceFeeTiersRaw } from "./settings";
import { AFDIAN_MAX_CNY, calcQuote, parseTiersFromStorage, proRateUsd } from "./serviceFee";

/** 前端 / API 层看到的订单形状（字段名转成 camelCase，金额转成 number） */
export interface OrderView {
  id: number;
  orderNo: string;
  /** 用户下单时输入的目标本金（美元）；旧订单（V1 人民币口径）为 null */
  usdAmount: number | null;
  /** 下单时按服务费阶梯算出的服务费（美元）；旧订单为 0 或 null */
  feeUsd: number | null;
  /** 应付人民币（新口径 =（本金+服务费）×汇率；旧口径 = 用户输入的人民币） */
  amountCny: number;
  paidAmountCny: number | null;
  creditedUsd: number | null;
  rateUsdCny: number | null;
  /** 四态，含义见文件头「订单状态」一节；库里 check 约束与这里必须一致 */
  status: "pending" | "credited" | "cancelled" | "unexpected";
  createdAt: string;
  paidAt: string | null;
  creditedAt: string | null;
  outTradeNo: string | null;
  remark: string;
}

/** relay_afdian_orders 的一行（PostgREST 里 numeric 可能以字符串返回，统一 Number() 收口） */
interface AfdianOrderRow {
  id: number;
  order_no: string;
  user_id: number | string;
  usd_amount: number | string | null;
  fee_usd: number | string | null;
  amount_cny: number | string;
  paid_amount_cny: number | string | null;
  credited_usd: number | string | null;
  rate_usd_cny: number | string | null;
  rate_source: string | null;
  rate_at: string | null;
  out_trade_no: string | null;
  remark: string;
  status: string;
  raw: unknown;
  created_at: string;
  paid_at: string | null;
  credited_at: string | null;
}

type OrderStatus = OrderView["status"];
const KNOWN_STATUS = new Set<OrderStatus>(["pending", "credited", "cancelled", "unexpected"]);

/**
 * CAS（取消 / 标异常）允许的起始状态：**只有 pending**。
 *
 * 收口后 cancelled 自己就是终态「作废」，再取消一次没有意义，
 * 所以这里不含 cancelled——但它不等于「cancelled 死了」：
 * checkAndCreditOrder 仍会为 cancelled 单补查，查到已付款照样入账（钱不丢的底线）。
 * 谁要动这个集合，先读文件头「两条硬约束」。
 */
const ACTIVE_STATUSES: OrderStatus[] = ["pending"];

/**
 * relay_afdian_credit_order 的返回值（见迁移 20261210_afdian_orders.sql）。
 * 注意它返回的是**函数视角的结果**：'credited' 才是本次抢到并成功入账；
 * 没抢到时会原样回读库里的真实状态，所以类型就是「四种状态 + missing」。
 *
 * 收口后这里不可能再出现 expired / ignored：库里的约束已经不允许这两个值，
 * 沿用旧名字只会在类型上留一个永远碰不到的分支，反而让人以为它们还活着。
 */
type CreditRpcResult = OrderStatus | "missing";

/** 订单列表每页条数（和迁移里的 user_created_idx 配合，按 created_at desc 翻页） */
const ORDERS_PAGE_SIZE = 20;
/**
 * pending 超过这么久没付款就自动取消（展示用；取消后仍允许补查单入账）。
 * 叫「取消」而不是「过期」：见文件头为什么 expired 并入 cancelled。
 */
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * 查单找已付款订单时最多翻几页。
 * query-order 每页固定 50 条（page_size 实测不生效），5 页 = 最近 250 单。
 * V1 没有 Webhook/Cron 对账，这里就是「补查单」的兜底范围：
 * 比这更早的付款查不到，交给后续对账任务，不能在这个同步接口里无限翻页
 * （用户每点一次「我已支付」都翻全部历史，又慢又容易被接口限流）。
 */
const MAX_SCAN_PAGES = 5;

function toNumber(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toStatus(raw: string): OrderStatus {
  // DB 有 check 约束，正常不会出现未知值；真出现了按 pending 处理最安全（还能再查/取消）
  return KNOWN_STATUS.has(raw as OrderStatus) ? (raw as OrderStatus) : "pending";
}

/** 库里一行 → 对外 OrderView。所有 numeric 都过 Number()，避免前端拿到字符串做加法 */
function toOrderView(row: AfdianOrderRow): OrderView {
  return {
    id: Number(row.id),
    orderNo: row.order_no,
    usdAmount: toNumber(row.usd_amount),
    feeUsd: toNumber(row.fee_usd),
    amountCny: Number(row.amount_cny),
    paidAmountCny: toNumber(row.paid_amount_cny),
    creditedUsd: toNumber(row.credited_usd),
    rateUsdCny: toNumber(row.rate_usd_cny),
    status: toStatus(row.status),
    createdAt: row.created_at,
    paidAt: row.paid_at,
    creditedAt: row.credited_at,
    outTradeNo: row.out_trade_no,
    remark: row.remark,
  };
}

/**
 * 读一行的原始数据，并校验归属。
 * 用 id + user_id 两个条件一次过滤：越权查别人的订单会直接「不存在」，
 * 不会泄露别人的订单信息（包括金额、归户码）。
 */
async function fetchOrderRow(userId: number, orderId: number): Promise<AfdianOrderRow> {
  if (!Number.isFinite(orderId) || orderId <= 0) throw new Error("订单 ID 不合法");
  const { data, error } = await adminClient()
    .from("relay_afdian_orders")
    .select("*")
    .eq("id", orderId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`读取订单失败：${error.message}`);
  if (!data) throw new Error("订单不存在或不属于当前用户");
  return data as AfdianOrderRow;
}

/**
 * 按归户码（remark）查爱发电订单，返回已付款（status=2）的那笔；没有则 null。
 *
 * 为什么不能只看第一页：query-order 每页固定 50 条、按创建时间倒序，
 * 用户付款到点「我已支付」之间平台可能又产生几十单（尤其热门创作者），
 * 只查最近 50 单会让「更早一点的付款」永远查不到，钱进不了账（P1）。
 * 这里从 page 1 往后翻，最多 MAX_SCAN_PAGES 页；到 total_page 或空页就停。
 *
 * status 用 Number() 归一化再比 2：官方文档写的是数字，但线上实际返回可能是
 * 字符串 "2"（不同接口层级混用），严格 === 2 会永远匹配不到。
 */
async function findPaidByRemark(remark: string): Promise<AfdianOrder | null> {
  for (let pageNo = 1; pageNo <= MAX_SCAN_PAGES; pageNo++) {
    const page = await queryOrders({ page: pageNo });
    const hit = page.list.find((o) => Number(o.status) === 2 && o.remark === remark);
    if (hit) return hit;
    // 空页 / 已到最后一页：再往后只会白白多打一次接口
    if (page.list.length === 0 || pageNo >= page.total_page) return null;
  }
  return null;
}

/**
 * CAS：只有 status 还是给定的可处理状态时才更新，返回真正被更新的行。
 * statuses 默认 pending（取消用）；标 unexpected 时把 cancelled 也算上
 * （取消单之后又查到一笔 0 金额订单，说明它是兑换码/测试单，标异常比留在 cancelled 更准确）。
 *
 * 返回空数组 = 没抢到（别的请求先改了状态）。**调用方必须判长度**，
 * 空数组不代表出错，恰恰是幂等生效的表现。
 * 仅用于不进钱的状态变更（取消、标异常）；入账必须走事务 RPC。
 */
async function casUpdateActive(
  orderId: number,
  patch: Record<string, unknown>,
  statuses: OrderStatus[] = ACTIVE_STATUSES,
): Promise<AfdianOrderRow[]> {
  const { data, error } = await adminClient()
    .from("relay_afdian_orders")
    .update(patch)
    .eq("id", orderId)
    .in("status", statuses)
    .select("*");
  if (error) {
    // 保留原始 error（带 code），调用方要区分唯一约束冲突
    throw error;
  }
  return (data ?? []) as AfdianOrderRow[];
}

/** out_trade_no 唯一约束冲突（23505）：同一笔爱发电订单已经被别的记录入过账 */
function isUniqueViolation(e: unknown): boolean {
  const rec = e as { code?: string; message?: string } | null;
  return rec?.code === "23505" || /duplicate key|unique constraint/i.test(rec?.message ?? "");
}

/**
 * 把订单标记成 unexpected（异常），不入账，返回对应结果。
 *
 * 触发条件：查到的那笔已付款订单实付 0（兑换码抵扣 / 测试单），或金额字段异常。
 * 这类单**不能入账**（没进钱），但也**不能算取消**（用户确实操作过、平台侧确实有这笔单），
 * 它走到了我们对账逻辑没预期的分支——所以是异常，要人看。
 *
 * 不给它补查路径：再跑一遍自动化还是同一个结论，只会刷屏日志。
 */
async function markUnexpected(
  row: AfdianOrderRow,
  paidOrder: AfdianOrder,
): Promise<{ order: OrderView; result: OrderStatus }> {
  const paid = Number(paidOrder.total_amount);
  const now = new Date().toISOString();
  let updated: AfdianOrderRow[];
  try {
    updated = await casUpdateActive(
      row.id,
      {
        status: "unexpected",
        out_trade_no: paidOrder.out_trade_no,
        paid_amount_cny: Number.isFinite(paid) ? Math.max(paid, 0) : 0,
        paid_at: now,
        raw: paidOrder,
      },
      // cancelled 也算：checkAndCreditOrder 会为 cancelled 单补查单，
      // 查到的是 0 金额订单时把它标成 unexpected 比留在 cancelled 更准确
      [...ACTIVE_STATUSES, "cancelled"],
    );
  } catch (e) {
    if (isUniqueViolation(e)) {
      // 单号已被别的记录占用：按本地真实状态返回，不重复处理
      const fresh = await fetchOrderRow(Number(row.user_id), row.id);
      return { order: toOrderView(fresh), result: toStatus(fresh.status) };
    }
    throw new Error(`更新订单状态失败：${(e as Error).message}`);
  }
  if (updated.length === 0) {
    const fresh = await fetchOrderRow(Number(row.user_id), row.id);
    return { order: toOrderView(fresh), result: toStatus(fresh.status) };
  }
  return { order: toOrderView(updated[0]), result: "unexpected" };
}

/**
 * 确认一笔爱发电订单已支付并入账（checkAndCreditOrder / cancelOrder 共用）。
 *
 * **订单状态 + 加额度在一个 DB 事务里完成**（relay_afdian_credit_order）：
 *   - 事务内先 CAS（id + user_id + status in ('pending','cancelled')）→ credited 并回填
 *     out_trade_no / paid_amount / credited_usd / paid_at / raw；
 *   - 抢不到 CAS 说明别处已经处理过，函数返回真实状态，本次不加钱（幂等）；
 *   - CAS 成功后同一事务里加额度，任何一步失败整体回滚 → 用户重试是安全的，
 *     不会出现「加了一次钱但订单还是 pending」导致重复加钱的情况。
 *
 * 为什么 CAS 里含 **cancelled**（收口后这条更关键）：expired 并进 cancelled 之后，
 * 「超时自动作废」和「用户点 × 作废」都是 cancelled，而这两种单都可能对应一笔真实付款
 * （超时之后才付、关窗那一刻恰好付完）。CAS 含 cancelled 才能把钱认回来。
 * 这条口径必须与 payOrders.canRecheck 和数据库函数保持一致，缺一边就是「页面允许补查、
 * 后端 CAS 抢不到」，钱永远卡在 cancelled 里。
 * RPC 抛错（out_trade_no 唯一冲突 / user_not_found）直接向上抛：事务已回滚，
 * 接口回 500 让用户重试即可。
 *
 * 到账金额用订单行快照算，不用实时汇率：新单按「实付 / 应付」比例折算目标本金
 * （proRateUsd，应付 = amount_cny），旧单回退「实付 / 汇率快照」（cnyToUsd）。
 * 付款前后汇率或用户改价都不影响订单快照，账才对得上。
 *
 * ⚠️ **这里不做、也不许加「剩余余额」校核**：用户已经付过钱，入账不能因为
 * 估算余额不足被拦（先垫资、后补仓）。余额校核只属于管理员手动分配额度
 * （`lib/budget.ts` 的 checkAllocation，见 tests/allocation-guard.test.ts）。
 */
async function creditPaidOrder(
  row: AfdianOrderRow,
  paidOrder: AfdianOrder,
): Promise<{ order: OrderView; result: OrderStatus }> {
  const paid = Number(paidOrder.total_amount);
  // total_amount <= 0（兑换码抵扣 / 测试单 / 字段异常）不是真实入账，标 unexpected
  if (!Number.isFinite(paid) || paid <= 0) {
    const unexpected = await markUnexpected(row, paidOrder);
    // markUnexpected 也可能因为并发没抢到 CAS，这时返回本地真实状态（如已被别的请求 credited）
    return { order: unexpected.order, result: toStatus(unexpected.result) };
  }

  // 到账本金口径（2026-12-03 起）：按「实付 / 应付」比例折算目标本金。
  // 用户可以在爱发电页面改金额，改了就按同一比例缩放到账（订单快照上的 fee_usd 不变）。
  // 旧订单（V1 人民币口径，usd_amount 为 null）没有目标本金，回退按汇率快照折算。
  // 注意：row.amount_cny 是**应付**人民币（下单快照），不是实付；实付是 paid。
  const payableCny = Number(row.amount_cny);
  const usdAmount = toNumber(row.usd_amount);
  let credited: number;
  if (usdAmount != null && usdAmount > 0) {
    credited = proRateUsd(usdAmount, paid, payableCny);
  } else {
    const rate = row.rate_usd_cny == null ? NaN : Number(row.rate_usd_cny);
    credited = cnyToUsd(paid, rate);
  }
  if (credited <= 0) {
    // 新单一定有 usd_amount + amount_cny 快照，旧单一定有 rate 快照；真缺了说明数据异常，
    // 宁可让用户找管理员，也不能按 0 入账把人家付的钱吞掉
    throw new Error(
      `订单 ${row.order_no} 的金额/汇率快照缺失或非法，无法自动入账；请管理员核对后手动补额度`,
    );
  }

  let result: CreditRpcResult;
  try {
    const { data, error } = await adminClient().rpc("relay_afdian_credit_order", {
      p_order_id: Number(row.id),
      p_user_id: Number(row.user_id),
      p_out_trade_no: paidOrder.out_trade_no,
      p_paid_amount: paid,
      p_credited_usd: credited,
      p_paid_at: new Date().toISOString(),
      p_raw: paidOrder,
    });
    if (error) throw error;
    result = String(data) as CreditRpcResult;
  } catch (e) {
    if (isUniqueViolation(e)) {
      throw new Error(
        `爱发电订单 ${paidOrder.out_trade_no} 已被其他订单记录占用，疑似重复入账；事务已回滚，请管理员核对`,
      );
    }
    // 事务已回滚，订单状态没变，用户重试是安全的
    throw new Error(`订单 ${row.order_no} 入账失败（已回滚，可重试）：${(e as Error).message}`);
  }

  switch (result) {
    case "credited":
    case "cancelled":
    case "pending":
    case "unexpected": {
      // RPC 只返回结果字符串，重新读一次拿最新字段（到账金额、时间等）。
      // pending / cancelled / unexpected 都是「没抢到 CAS」时 RPC 回读的真实状态，
      // 原样返回给调用方，由上层决定怎么展示（cancelled 仍可再补查）。
      const fresh = await fetchOrderRow(Number(row.user_id), row.id);
      return { order: toOrderView(fresh), result };
    }
    case "missing":
      // 订单不存在 / 不属于该用户（理论上前面已经校验过，这里兜并发删除）
      throw new Error("订单不存在或不属于当前用户");
    default:
      throw new Error(`订单 ${row.order_no} 入账返回了未知状态：${String(result)}`);
  }
}

/**
 * 下单：用户输入**目标美元本金** → 算服务费/应付人民币 → 建 pending 订单 → 返回付款页链接。
 *
 * 口径（迁移 20261211）：
 *   usd_amount = 用户输入的本金（美元）
 *   fee_usd    = 阶梯算出的服务费（美元）
 *   amount_cny = (usd_amount + fee_usd) × 实时汇率（四舍五入到分）
 * payUrl 的金额预填 amount_cny，用户实际付的就是这个数；到账按「实付/应付」比例折算。
 *
 * 为什么汇率失败就不下单：宁可不下单，也不拿过期汇率糊弄（入账用的是订单行的汇率快照）。
 * 应付人民币限制在 [¥1, ¥30000]：低于 1 元付款页/手续费没意义，高于 30000 平台会拒。
 * 归户码 remark 直接等于订单号：一单一码，且库里 remark 唯一。
 */
export async function createOrder(
  userId: number,
  usdAmount: number,
): Promise<{ order: OrderView; payUrl: string }> {
  const settings = await getAfdianSettings();
  if (!settings.enabled) {
    throw new Error("afdian 充值入口未开启（管理员在后台关掉了）");
  }
  if (!settings.userId || !settings.token) {
    throw new Error("afdian 未配置：缺少创作者 user_id 或 API Token，暂时无法充值");
  }

  // 用户输入的合法性先查（不用白跑一次汇率请求）；注意这里单位是**美元本金**
  if (!Number.isFinite(usdAmount) || usdAmount <= 0) {
    throw new Error("充值本金必须大于 0（单位：美元）");
  }

  // 服务费阶梯读库（坏表/没配会自动回落到默认阶梯，见 parseTiersFromStorage）
  const { tiers } = parseTiersFromStorage(await getServiceFeeTiersRaw());
  // 汇率必须实时查（不能写死）
  const { rate, source } = await fetchUsdCnyRate();

  const quote = calcQuote(usdAmount, rate, tiers);
  if (quote.cny < 1) {
    throw new Error(`应付金额不足 1 元，请提高充值本金（当前约 ¥${quote.cny.toFixed(2)}）`);
  }
  if (quote.cny > AFDIAN_MAX_CNY) {
    throw new Error(`应付金额超出爱发电上限（¥${AFDIAN_MAX_CNY}），请降低充值本金`);
  }

  const rateAt = new Date().toISOString();
  const orderNo = makeOrderNo();
  const remark = orderNo;

  const { data, error } = await adminClient()
    .from("relay_afdian_orders")
    .insert({
      order_no: orderNo,
      user_id: userId,
      usd_amount: quote.usd,
      fee_usd: quote.fee,
      amount_cny: quote.cny,
      rate_usd_cny: rate,
      rate_source: source,
      rate_at: rateAt,
      remark,
      status: "pending",
    })
    .select("*")
    .single();
  if (error) throw new Error(`创建订单失败：${error.message}`);

  return {
    order: toOrderView(data as AfdianOrderRow),
    // user_id 上面已确认非空；付款页预填金额用算出来的应付人民币，和订单行一致
    payUrl: buildPayUrl(settings.userId, quote.cny, remark),
  };
}

/**
 * 顺手把该账号超 24h 的 pending 单标成 cancelled。
 *
 * **这是系统替用户做的取消**，不是另一种状态：用户没点 ×，直接把浏览器后台清了，
 * 24 小时后自动作废——后果和主动取消完全一样（钱没来、单子作废）。
 * 所以它写 cancelled，前端看到的就是「已取消」。（以前叫 expireStalePending / 写 expired，
 * 2026-12-22 收口时改掉，理由见文件头。）
 *
 * 放在「读列表」时做（而不是单开 cron）：用户看订单页时才需要这份状态，
 * 而且 update ... where status='pending' and created_at < cutoff 是幂等的，
 * 两个请求同时跑也只有一个会改到，结果一样。
 * 失败只记日志：自动取消是展示优化，不能因为它把订单列表打成 500。
 *
 * 注意 cancelled **不是终态**：用户付了款但过了 24h 才回来点「我已支付」，
 * 入账 RPC 仍允许从 cancelled 补入账（见 creditPaidOrder / 迁移里的 CAS 条件）。
 * 这条是钱不丢的底线，改这里时不要以为「取消了就不用管了」。
 */
async function cancelStalePending(userId: number): Promise<void> {
  const cutoff = new Date(Date.now() - PENDING_TTL_MS).toISOString();
  try {
    const { error } = await adminClient()
      .from("relay_afdian_orders")
      .update({ status: "cancelled" })
      .eq("user_id", userId)
      .eq("status", "pending")
      .lt("created_at", cutoff);
    if (error) console.error("[orderStore] 自动取消超时订单失败:", error.message);
  } catch (e) {
    console.error("[orderStore] 自动取消超时订单出错:", (e as Error).message);
  }
}

/** 某账号的订单列表（每页 20，按创建时间倒序）。page 从 1 起，非法值按 1 */
export async function listOrders(
  userId: number,
  page: number,
): Promise<{ orders: OrderView[]; total: number }> {
  await cancelStalePending(userId);

  const p = Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1;
  const from = (p - 1) * ORDERS_PAGE_SIZE;
  // count: "exact" 和取页数据一趟查完，省一次往返；按 id 兜底排序保证翻页稳定
  const { data, error, count } = await adminClient()
    .from("relay_afdian_orders")
    .select("*", { count: "exact" })
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .range(from, from + ORDERS_PAGE_SIZE - 1);
  if (error) throw new Error(`读取订单列表失败：${error.message}`);

  const rows = (data ?? []) as AfdianOrderRow[];
  return { orders: rows.map(toOrderView), total: count ?? rows.length };
}

/**
 * 「我已支付」：查单确认后入账。
 *
 * 幂等：credited / unexpected 直接返回当前状态，既不查单也不加钱。
 * pending / cancelled **都继续查单**：
 *   - pending：正常等待中的单，可能有付款了但还没点过；
 *   - cancelled：这里**必须含**，是钱不丢的底线。取消的两种来路都会出现
 *     「单子作废了但其实已经付过款」：
 *       ① 取消流程是「先查单（空）→ 再 CAS 标 cancelled」，两步之间用户恰好付款；
 *       ② 自动超时取消的单（24h 没付款），用户之后才回来付款。
 *     所以允许从 cancelled 补入账（入账事务的 CAS 条件含 cancelled），竞态能自愈；
 *     重复入账仍由 out_trade_no 唯一约束和事务内的状态 CAS 挡住。
 *     ⚠️ 收窄这个集合等于吞掉已付的钱，改之前先读文件头「两条硬约束」。
 *   - unexpected 不查：它是「系统没预期的状态，要人看」，重跑自动化结论不变，只会刷屏。
 */
export async function checkAndCreditOrder(
  userId: number,
  orderId: number,
): Promise<{ order: OrderView; result: OrderStatus }> {
  const row = await fetchOrderRow(userId, orderId);
  if (row.status === "credited" || row.status === "unexpected") {
    // 已入账 / 异常单：直接回真实状态，重复点击的常见路径
    return { order: toOrderView(row), result: toStatus(row.status) };
  }

  // 按归户码翻页查已付款订单（见 findPaidByRemark）。查不到 = 还没付，
  // 保持原状态让用户过会儿再点（pending 返回 pending，cancelled 返回 cancelled）。
  const matched = await findPaidByRemark(row.remark);
  if (!matched) {
    return { order: toOrderView(row), result: toStatus(row.status) };
  }
  return await creditPaidOrder(row, matched);
}

/**
 * 取消订单。
 *
 * **先查单再取消**：用户可能付了款但还没点「我已支付」就来取消，
 * 这时直接标 cancelled 会把已付的钱吞掉。查到已支付就先走入账，返回 credited。
 * 只对 pending 生效——收口后 cancelled 就是「作废」这个终态本身，
 * 再取消一次没有意义；其它状态（credited / unexpected）不是取消的语义。
 * 查不到才 CAS 标 cancelled（只从 pending 抢）；
 * CAS 没抢到就重读返回真实状态（可能与补查入账撞车，变成 credited）。
 *
 * 注意「查单空 → 用户恰好付款 → 标 cancelled」的窗口无法用单条 SQL 消掉，
 * 兜底是 checkAndCreditOrder 允许 cancelled 单再查单补入账（见上）。
 */
export async function cancelOrder(
  userId: number,
  orderId: number,
): Promise<{ order: OrderView; result: "cancelled" | "credited" | "not_available" }> {
  const row = await fetchOrderRow(userId, orderId);
  if (row.status !== "pending") {
    return {
      order: toOrderView(row),
      result: toStatus(row.status) === "credited" ? "credited" : "not_available",
    };
  }

  const matched = await findPaidByRemark(row.remark);
  if (matched) {
    // 已付款：先入账，入账成功即不可取消
    const credited = await creditPaidOrder(row, matched);
    return {
      order: credited.order,
      result: credited.result === "credited" ? "credited" : "not_available",
    };
  }

  let updated: AfdianOrderRow[];
  try {
    updated = await casUpdateActive(row.id, { status: "cancelled" });
  } catch (e) {
    throw new Error(`取消订单失败：${(e as Error).message}`);
  }
  if (updated.length === 1) {
    return { order: toOrderView(updated[0]), result: "cancelled" };
  }

  // CAS 没抢到：并发操作（同时点「我已支付」/ 另开标签页取消）改了状态，重读返回真实结果
  const fresh = await fetchOrderRow(userId, orderId);
  return {
    order: toOrderView(fresh),
    result: toStatus(fresh.status) === "credited" ? "credited" : "not_available",
  };
}

/**
 * 删除订单（2026-12-03 加）。
 *
 * 规则（用户确认过的口径）：
 *   - **已到账（credited）不能删**：那是对账依据，删了账单和额度对不上；
 *   - **已取消（cancelled）/ 异常（unexpected）可以删**；
 *     cancelled 含「用户点 ×」和「超时自动取消」两种来路——收口后同一种状态，
 *     删除口径也随之统一，不用再为 expired 单独列一条；
 *   - **待支付（pending）删除 = 先取消、再删除**（未付款且未取消的单）；
 *   - **删之前一定先查单**：cancelled / pending 都可能其实已经付过款
 *     （晚付款、取消与查单的竞态），直接删记录会让这笔钱永远无法入账。
 *     查到已付款就先按正常路径入账（返回 credited），这张单就不能删了。
 *     这条对 cancelled 尤其重要：取消单背后可能就躺着一笔真实付款。
 *
 * 删除用**带状态条件的 DELETE**（`status in (...)`）：从「取消」到「删除」之间
 * 如果被并发的查单入账了（状态变 credited），这条 DELETE 会删 0 行，改为返回
 * 「已到账、不能删」——不会出现「额度加了但订单记录没了」的悬空。
 *
 * 返回的 order 是**删除前的快照**（成功时也会带），给审计留订单号 / 金额用。
 */
export async function deleteOrder(
  userId: number,
  orderId: number,
): Promise<{ order: OrderView | null; result: "deleted" | "credited" | "not_allowed" }> {
  const row = await fetchOrderRow(userId, orderId);
  if (row.status === "credited") {
    return { order: toOrderView(row), result: "credited" };
  }

  // 删前查单：防「已付款但还没入账」的单被删掉，钱悬空
  const matched = await findPaidByRemark(row.remark);
  if (matched) {
    const credited = await creditPaidOrder(row, matched);
    if (credited.result === "credited") {
      return { order: credited.order, result: "credited" };
    }
    // 其余结果（unexpected 等）：不是真入账，可以继续删
  }

  // 未付款且还没取消：先取消再删（用户要求「删除就等于直接取消并删除」）
  if (row.status === "pending") {
    try {
      const updated = await casUpdateActive(row.id, { status: "cancelled" });
      if (updated.length === 0) {
        // 并发改了状态：可能刚被别的请求入账了
        const fresh = await fetchOrderRow(userId, orderId);
        return {
          order: toOrderView(fresh),
          result: fresh.status === "credited" ? "credited" : "not_allowed",
        };
      }
    } catch (e) {
      throw new Error(`删除前取消失败：${(e as Error).message}`);
    }
  }

  const { error, count } = await adminClient()
    .from("relay_afdian_orders")
    .delete({ count: "exact" })
    .eq("id", row.id)
    .eq("user_id", userId)
    .in("status", ["pending", "cancelled", "unexpected"]);
  if (error) throw new Error(`删除订单失败：${error.message}`);
  if (!count) {
    // 删除条件没命中 = 期间被并发入账（或已不存在），重读给真实状态
    const fresh = await fetchOrderRow(userId, orderId);
    return {
      order: toOrderView(fresh),
      result: fresh.status === "credited" ? "credited" : "not_allowed",
    };
  }
  return { order: toOrderView(row), result: "deleted" };
}
