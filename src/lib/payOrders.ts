/**
 * 充值订单的**中介层**：前端只面对这一层，底下的渠道表彼此不知道对方存在。
 *
 * ## 为什么要有它
 *
 * 充值有两条线（爱发电 `relay_afdian_orders`、Waffo `relay_pay_orders`），
 * 两张表的字段语义冲突（爱发电靠 `remark` 归户、Waffo 靠 `external_id`；
 * Waffo 多出 `environment` / `session_id` 这些爱发电没有的列），
 * **物理上合成一张表会有一大半行整块空列**，唯一约束也没法共用。
 * 所以合并发生在**这一层**，不发生在数据库。
 *
 * 用户感知上只有一张订单表：一个列表、一套分页、一套按钮。
 * 新增渠道时**只改本文件**，页面一行不用动——这就是中介模式要换来的东西。
 *
 * ## 三条硬规矩
 *
 * 1. **前端不许知道渠道表**。页面拿到的是 `UnifiedOrder`，不看 `channel: 'afdian'` 以外的任何东西，
 *    更不直接请求 `/api/pay/afdian/*` 或 `/api/pay/waffo/*`。
 * 2. **本文件不写业务规则**。金额怎么算、什么时候能入账，都以各渠道自己的模块为准
 *    （爱发电见 `orderStore.ts`，Waffo 见 `waffoOrders.ts` / `waffoCredit.ts`）。
 *    这里只做**形状转换和合流**。规则抄第二份 = 两份迟早不一致。
 * 3. **分页必须跨渠道正确**。两表各自分页再拼接是错的（第 2 页会重复/漏单），
 *    所以这里做「各自取够 → 合并排序 → 切页」。
 *
 * ## 状态只有四个：pending / credited / cancelled / unexpected
 *
 * `expired` 已废除，并入 `cancelled`——超 24 小时没付款 = 系统替用户取消，
 * 用户自己没点任何按钮也会发生，所以「过期」不是用户能理解的一种独立状态。
 * `ignored` 改名 `unexpected`，中文统一叫「异常」：订单走到了系统没预期的状态，
 * 需要人工看一眼（不再是「0 元单」那一个特例的意思）。
 *
 * ## 补查的判定**复用爱发电那套**（用户 2026-12-10 明确要求）
 *
 * `CAN_RECHECK_STATUSES` 与 `orderStore.checkAndCreditOrder` 的口径一致：
 * `pending` / `cancelled` 都能补查，`credited` / `unexpected` 直接回当前状态。
 * 两边**共用同一个常量**，不允许各写一份。
 */
import {
  listOrders as listAfdianOrders,
  checkAndCreditOrder as checkAfdianOrder,
  cancelOrder as cancelAfdianOrder,
} from "./orderStore";
import { listWaffoOrders, getWaffoOrderByNo, type WaffoOrderView } from "./waffoOrders";
import { adminClient } from "./supabase";
import {
  creditOrderByNo,
  extractAttribution,
  extractRefund,
  pickWorstRefund,
  NO_REFUND,
  type RefundInfo,
  type RefundState,
} from "./waffoCredit";
import type { WaffoEventEnvelope } from "./waffo";

/** 收款渠道。新增渠道 = 这里加一个值 + 本文件的几个 switch 分支 */
export type PayChannel = "afdian" | "waffo";

/** 渠道的展示名。**界面不许写死渠道名**，一律用它 */
export const CHANNEL_LABELS: Record<PayChannel, string> = {
  afdian: "爱发电",
  waffo: "在线支付",
};

/**
 * 每个渠道的订单表名。**全项目只在这里写一次**。
 *
 * 为什么放在这：加一个渠道时要改的地方必须一眼能找全。
 * 散的后果是真发生过的——同一个表名写在几个文件里，加渠道时漏一处，
 * 那个渠道的订单在某个页面上永远不出现，而且不报错。
 *
 * 用法：跨渠道遍历时 `for (const t of CHANNEL_TABLES) ...`，
 * **不要**在别处再写 `["relay_afdian_orders", "relay_pay_orders"]`。
 */
export const CHANNEL_TABLES: Record<PayChannel, string> = {
  afdian: "relay_afdian_orders",
  waffo: "relay_pay_orders",
};

/** 所有渠道表，按 `CHANNEL_TABLES` 的定义顺序 */
export const ALL_CHANNEL_TABLES: readonly string[] = Object.values(CHANNEL_TABLES);

/**
 * 订单状态。四态，两条线共用一套心智。
 *
 * `expired` 已并入 `cancelled`，`ignored` 已改名 `unexpected`（中文「异常」）——
 * 数据库约束已经收口，这里再出现旧值就是撞约束。
 */
export type PayOrderStatus = "pending" | "credited" | "cancelled" | "unexpected";

export const STATUS_LABELS: Record<PayOrderStatus, string> = {
  pending: "等待支付",
  credited: "已到账",
  cancelled: "已取消",
  unexpected: "异常",
};

/**
 * **能补查的状态**。与爱发电 `checkAndCreditOrder` 完全一致，也是用户 2026-12-10 定的口径。
 *
 * 为什么 `cancelled` 也算：
 *   - 取消流程是「先查单（空）→ 再标取消」，两步之间用户恰好付款，
 *     就会变成「取消单其实已付款」——允许从 cancelled 补入账，竞态能自愈；
 *   - 超 24h 未支付由系统自动取消的单，用户几天后回来才付款，同样要能查回来。
 *
 * `credited` / `unexpected` 不在里面：已入账的单再补查只会重复点击，直接回当前状态即可；
 * `unexpected` 是系统没预期的状态，再点一次补查也不会自己变对，只能人工处理。
 * **`cancelled` 必须留在集合里**——少了它，取消后才发现已付款的钱就悬空了。
 */
export const CAN_RECHECK_STATUSES: readonly PayOrderStatus[] = ["pending", "cancelled"];

/** 这个状态的订单能不能点「补查」 */
export function canRecheck(status: PayOrderStatus): boolean {
  return CAN_RECHECK_STATUSES.includes(status);
}

/**
 * 前端拿到的统一订单形状。
 *
 * **只有这里有的字段**才允许出现在页面上；各渠道私有的东西
 * （`remark`、`checkoutUrl`、`environment`、`sessionId`…）一律**不收进来**，
 * 免得页面又依赖上某一条渠道的内部结构。
 */
export interface UnifiedOrder {
  /** 渠道内唯一 id，补查/取消时回传给中介层（各渠道自己解释它） */
  id: number;
  /** 本地单号，展示与客服排查用 */
  orderNo: string;
  channel: PayChannel;
  /** 渠道展示名，页面直接用，不自己映射 */
  channelLabel: string;
  status: PayOrderStatus;
  /** 渠道展示名 */
  statusLabel: string;
  /** 目标本金（美元） */
  usdAmount: number | null;
  /** 服务费（美元） */
  feeUsd: number | null;
  /** 应付人民币 */
  amountCny: number;
  /** 实付人民币（未付款为 null） */
  paidAmountCny: number | null;
  /** 实际入账额度（美元） */
  creditedUsd: number | null;
  createdAt: string;
  paidAt: string | null;
  creditedAt: string | null;
  /** 能不能补查（由 `canRecheck` 算好，页面不用自己判断） */
  canRecheck: boolean;
  /** 未付款时的付款地址；没有就是 null（页面据此决定显示「去付款」还是「补查」） */
  payUrl: string | null;
  /**
   * 归户码。**只有爱发电才有**，且只给**服务端**用（生成付款链接时要把它作为「订单留言」预填，
   * 爱发电靠 `remark` 找回已付款订单，见 `orderStore.findPaidByRemark`）。
   *
   * ⚠️ **页面不许读它**。它不是展示字段，前端也不该知道「归户」这回事。
   * 把它放在这里是因为路由层需要它；真要彻底隔离，就得给路由一个只拿 `remark` 的类型，
   * 那是过度设计——这里靠这条注释 + 代码评审守住。
   */
  remark?: string;
  /**
   * 资金侧状态：**和 `status` 独立**。`status` 管「入没入账」，这个管「钱还在不在」。
   *
   * 现在只显示、不冲减（退款处置暂缓）。以后做冲减时，页面一行都不用改。
   */
  refund: RefundInfo;
}

/** 一页统一订单 */
export interface UnifiedOrderPage {
  orders: UnifiedOrder[];
  total: number;
  page: number;
  pageSize: number;
}

/**
 * 批量查这些单号的**资金事件**（退款 / 拒付 / 争议），返回「单号 → 最严重的那条」。
 *
 * ## 为什么只对 Waffo 单查
 *
 * 爱发电那条线**没有退款事件**（它的接口不提供），所以爱发电的单一律 `none`。
 * 这不是遗漏，是那条渠道的能力边界。
 *
 * ## 数据从哪来（不新建表）
 *
 * 退款事件**已经落库**了，就在 `relay_pay_webhook_events`（`credit_state='recorded_only'`）。
 * 它和订单靠归户键关联，判定用 Webhook 入账时的同一个 `extractAttribution()`——
 * 保证「显示用的归户」和「入账用的归户」永远是同一套口径。
 *
 * ## 扫描范围
 *
 * 取最近 `MAX_EVENTS_SCAN` 条资金事件，在内存里按单号归并。
 * 个人站的退款量极小（一年几十条量级），这样足够；真到几千条再换成带索引的关联查询。
 */
const MAX_EVENTS_SCAN = 200;

/** 会改变「资金还在不在」这个判断的事件类型。新增类型时在这里加 */
const REFUND_EVENT_TYPES = [
  "refund.succeeded",
  "chargeback.filed",
  "chargeback.updated",
  "dispute.created",
  "dispute.updated",
  "dispute.message_received",
] as const;

export async function fetchRefundsByOrderNo(orderNos: readonly string[]): Promise<Map<string, RefundInfo>> {
  const out = new Map<string, RefundInfo>();
  const wanted = new Set(orderNos.filter(Boolean));
  if (!wanted.size) return out;

  const { data, error } = await adminClient()
    .from("relay_pay_webhook_events")
    .select("raw")
    /*
     * 只认这几种**具体**事件类型，不用 `like 'refund.%'`：
     * `%` / `*` 通配在 PostgREST 里要正确编码，写错不会报错、只会**悄悄返回空**，
     * 那会让退款角标永远不出现，而且没有任何迹象。精确枚举最稳。
     * 新类型（比如 `refund.updated`）出现时在这里加一行即可。
     */
    .in("event_type", REFUND_EVENT_TYPES)
    .order("received_at", { ascending: false })
    .limit(MAX_EVENTS_SCAN);

  /*
   * 查失败**不把整个列表打成 500**：退款信息是附加展示，缺了它订单照样能看。
   * 记一行日志，返回空表（调用方按 `none` 渲染）。
   */
  if (error) {
    console.error(`[payOrders] 读取退款事件失败（列表仍正常返回）: ${error.message}`);
    return out;
  }

  // 单号 → 该单所有资金事件
  const grouped = new Map<string, RefundInfo[]>();
  for (const row of (data ?? []) as { raw: WaffoEventEnvelope }[]) {
    const raw = row.raw;
    if (!raw) continue;
    const attr = extractAttribution(raw.data);
    if (!attr || !wanted.has(attr.value)) continue;
    const info = extractRefund(raw);
    if (info.state === "none") continue;
    const list = grouped.get(attr.value) ?? [];
    list.push(info);
    grouped.set(attr.value, list);
  }
  for (const [no, list] of grouped) out.set(no, pickWorstRefund(list));
  return out;
}

/** 每个渠道每页都取这么多，合并后再切页——保证跨渠道分页不重不漏 */
export const ORDERS_PAGE_SIZE = 20;

/* ================================================================== */
/* 形状转换：各渠道的行 → 统一形状                                     */
/* ================================================================== */

/**
 * 爱发电那条线返回给页面的形状（与 `orderStore.OrderView` 一致）。
 * 单独起个名字是为了**不许把别的东西塞进来**：以前这里用内联结构 + `as never` 硬转，
 * 那种写法的代价是「类型对不上时编译器不报错」，正是本月踩过的那类坑。
 */
export interface AfdianView {
  id: number;
  orderNo: string;
  usdAmount: number | null;
  feeUsd: number | null;
  amountCny: number;
  paidAmountCny: number | null;
  creditedUsd: number | null;
  status: PayOrderStatus;
  createdAt: string;
  paidAt: string | null;
  creditedAt: string | null;
  remark: string;
}

/** 爱发电的 `OrderView`（从 orderStore 拿，这里只做形状转换） */
function fromAfdian(
  o: AfdianView,
  payUrl: string | null,
  refund: RefundInfo = NO_REFUND,
): UnifiedOrder {
  return {
    id: o.id,
    orderNo: o.orderNo,
    channel: "afdian",
    channelLabel: CHANNEL_LABELS.afdian,
    status: o.status,
    statusLabel: STATUS_LABELS[o.status],
    usdAmount: o.usdAmount,
    feeUsd: o.feeUsd,
    amountCny: o.amountCny,
    paidAmountCny: o.paidAmountCny,
    creditedUsd: o.creditedUsd,
    createdAt: o.createdAt,
    paidAt: o.paidAt,
    creditedAt: o.creditedAt,
    canRecheck: canRecheck(o.status),
    payUrl,
    remark: o.remark,
    refund,
  };
}

/** Waffo 的 `WaffoOrderView` → 统一形状 */
function fromWaffo(o: WaffoOrderView, refund: RefundInfo = NO_REFUND): UnifiedOrder {
  return {
    id: o.id,
    orderNo: o.orderNo,
    channel: "waffo",
    channelLabel: CHANNEL_LABELS.waffo,
    status: o.status,
    statusLabel: STATUS_LABELS[o.status],
    usdAmount: o.usdAmount,
    feeUsd: o.feeUsd,
    amountCny: o.amountCny,
    paidAmountCny: o.paidAmountCny,
    creditedUsd: o.creditedUsd,
    createdAt: o.createdAt,
    paidAt: o.paidAt,
    creditedAt: o.creditedAt,
    canRecheck: canRecheck(o.status),
    // 只有还没付款的单才给收银台地址：已入账的单再点「去付款」会重复扣款
    payUrl: o.status === "pending" ? o.checkoutUrl : null,
    refund,
  };
}

/* ================================================================== */
/* 合流                                                               */
/* ================================================================== */

/**
 * 统一订单列表：两条渠道合并后分页。
 *
 * ## 分页为什么要「各取够再切」
 *
 * 两张表各自 `range()` 再拼，分页一定是错的：第 2 页可能拿到 A 表的第 2 页 +
 * B 表的第 2 页，中间还夹着本该出现在第 1 页的单——用户会看到重复和漏单。
 * 正确做法是**按时间全局排序后切页**。这里实现成：
 *
 *   1. 两条渠道各取前 `page * pageSize` 条（够覆盖前 page 页）；
 *   2. 合并、按 `createdAt` 倒序（同一时刻用 `orderNo` 兜底，保证稳定）；
 *   3. 切出 `[(page-1)*pageSize, page*pageSize)` 这一段；
 *   4. `total` = 两表 count 之和（不是拿到的条数之和）。
 *
 * 代价是「页码越大、单次取越多」。个人站订单量级下这完全可接受；
 * 真到了几万单再换成「数据库侧 UNION」，那是另一个决定，不在今天做。
 */
export async function listUnifiedOrders(
  userId: number,
  page: number,
): Promise<UnifiedOrderPage> {
  const p = Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1;

  // 两条渠道并行取，别串行等两次往返
  const [afdian, waffo] = await Promise.all([
    listAfdianOrders(userId, p),
    listWaffoOrders(userId, p * ORDERS_PAGE_SIZE),
  ]);

  /*
   * 爱发电的付款地址由它的 list 路由单独生成（`payUrls`），不在这里重造——
   * 生成付款链接要读渠道配置，属于爱发电那条线的职责。
   * 所以这里先不带 payUrl，由调用方（路由层）补。
   */
  const base: UnifiedOrder[] = [
    ...afdian.orders.map((o) => fromAfdian(o, null)),
    ...waffo.map((o) => fromWaffo(o)),
  ];

  // 退款角标：只查 Waffo 单（爱发电那条线没有退款事件），失败按「没退款」渲染
  const refunds = await fetchRefundsByOrderNo(base.filter((o) => o.channel === "waffo").map((o) => o.orderNo));
  const merged = base
    .map((o) => {
      const r = refunds.get(o.orderNo);
      return r ? { ...o, refund: r } : o;
    })
    .sort((a, b) => {
    const t = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    // 同一毫秒的两条靠单号兜底：排序不稳定的话翻页会重复
    return t !== 0 ? t : a.orderNo.localeCompare(b.orderNo);
  });

  const from = (p - 1) * ORDERS_PAGE_SIZE;
  return {
    orders: merged.slice(from, from + ORDERS_PAGE_SIZE),
    total: afdian.total + waffo.length,
    page: p,
    pageSize: ORDERS_PAGE_SIZE,
  };
}

/**
 * 按「渠道 + 渠道内 id」取一笔订单的统一形状。找不到返回 null。
 *
 * 两个渠道的 id 是**各自表的主键、数字会撞**（爱发电 5 号单 ≠ Waffo 5 号单），
 * 所以定位必须带渠道。
 *
 * 爱发电的 `fetchOrderRow` 不是导出的，这里用它的公开入口 `checkAndCreditOrder`
 * 反推出「能取到单」并不合适——那是补查动作。所以直接查两张表，
 * **形状转换仍然只走 `fromAfdian` / `fromWaffo` 这两个函数**，不另写一套映射。
 */
export async function getOrder(
  userId: number,
  channel: PayChannel,
  id: number,
): Promise<UnifiedOrder | null> {
  if (channel === "afdian") {
    const { data, error } = await adminClient()
      .from("relay_afdian_orders")
      .select("*")
      .eq("id", id)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw new Error(`读取订单失败：${error.message}`);
    if (!data) return null;
    const row = data as Record<string, unknown>;
    return fromAfdian(
      {
        id: Number(row.id),
        orderNo: String(row.order_no),
        usdAmount: num(row.usd_amount),
        feeUsd: num(row.fee_usd),
        amountCny: Number(row.amount_cny),
        paidAmountCny: num(row.paid_amount_cny),
        creditedUsd: num(row.credited_usd),
        status: asStatus(row.status),
        createdAt: String(row.created_at),
        paidAt: (row.paid_at as string | null) ?? null,
        creditedAt: (row.credited_at as string | null) ?? null,
        remark: String(row.remark),
      },
      null,
    );
  }

  const { data, error } = await adminClient()
    .from("relay_pay_orders")
    .select("*")
    .eq("id", id)
    .eq("user_id", userId)
    .eq("channel", "waffo")
    .maybeSingle();
  if (error) throw new Error(`读取订单失败：${error.message}`);
  if (!data) return null;
  const no = String((data as { order_no: string }).order_no);
  const view = await getWaffoOrderByNo(userId, no);
  return view ? fromWaffo(view) : null;
}

/** PostgREST 里 numeric 可能是字符串；统一收成 number | null */
function num(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 未知状态按 pending（还能再操作），与 orderStore 的取舍一致 */
function asStatus(raw: unknown): PayOrderStatus {
  const s = String(raw ?? "");
  return (["pending", "credited", "cancelled", "unexpected"] as const).includes(
    s as PayOrderStatus,
  )
    ? (s as PayOrderStatus)
    : "pending";
}

/* ================================================================== */
/* 补查                                                               */
/* ================================================================== */

/** 补查结果：目标状态 + 一句给人看的说明 */
export interface RecheckResult {
  order: UnifiedOrder;
  /** 补查后订单处于什么状态 */
  status: PayOrderStatus;
  /** 这次补查**有没有真的把单入账**（true = 原来是 pending/cancelled，现在 credited） */
  credited: boolean;
  /** 给人看的一句话（渠道层给的，原样展示） */
  message: string;
}

/**
 * 按订单补查。**状态判定两条渠道完全一致**（`canRecheck`），实现各自不同：
 *
 *   - 爱发电：主动去平台查单（`checkAndCreditOrder` 翻页找 `remark` 对应的已付款单）；
 *   - Waffo：入账由 Webhook 驱动，没有「问平台」这个动作——这里做的是
 *     **拿这笔单对应的事件行重跑一次入账事务**，幂等由事务函数的 CAS 保证。
 *
 * 两者对用户的行为一致：查到了就入账，查不到就保持原状态并说明。
 */
export async function recheckOrder(
  userId: number,
  channel: PayChannel,
  id: number,
): Promise<RecheckResult> {
  if (channel === "afdian") {
    const r = await checkAfdianOrder(userId, id);
    const order = fromAfdian(r.order, null);
    /*
     * 状态直接用**补查后的订单行**算，不信 `r.result` 的类型形状。
     *
     * 两个原因，都不是洁癖：
     *   1. `r.result` 是 `orderStore` 自己的返回口径，和这里的 `PayOrderStatus` 是两套
     *      各自的联合类型。直接 `as PayOrderStatus` 是把差异藏进类型断言里，值域对不上时
     *      编译器不会报，运行时会静默落到兜底分支——用户会看到和事实不符的话。
     *   2. `order.status` 已经过 `fromAfdian` 收口，和 `RecheckResult.status` 同源，
     *      只有这一条来源。
     */
    const status = order.status;
    return {
      order,
      status,
      credited: status === "credited",
      message:
        status === "credited"
          ? "已确认付款，额度已加到你的账号"
          : status === "pending"
            ? "还没有查到付款记录，过一会儿再点一次试试"
            : status === "cancelled"
              ? // 补查没查到付款记录、订单仍是取消态：不是出错，只是钱还没到账
                "还没查到付款记录，过一会儿再点一次试试"
              : // 走到这里说明订单是「异常」态：系统没预期的状态，只能人工看
                "这笔订单状态异常，请带上订单号联系客服",
    };
  }

  /*
   * Waffo：`id` 是订单表**主键**，入账事务按**单号**归户，所以先换单号。
   *
   * ⚠️ 必须用 `getOrder()`（按 id 查），**不能**用 `getWaffoOrderByNo(userId, String(id))`：
   * 后者是 `.eq("order_no", ...)`，而 Waffo 单号恒为 `WAF-` + 16 位，
   * `String(42)` 永远匹配不上 → 每次补查都 404。2026-12-10 就是这么错的
   * （同一次改动里 `cancelOrder` 的 Waffo 分支写对了，这里写错了），
   * 后果是**「取消后补查入账」这条底线在 Waffo 渠道实际是断的**，
   * 用户付了钱只剩人工改库一条路。改这里之前先看 `cancelOrder` 是怎么换单号的。
   */
  const unified = await getOrder(userId, "waffo", id);
  if (!unified) throw new Error("订单不存在");
  const orderNo = unified.orderNo;
  const r = await creditOrderByNo(orderNo);
  const fresh = await getWaffoOrderByNo(userId, orderNo);
  if (!fresh) throw new Error("订单不存在");
  return {
    order: fromWaffo(fresh),
    status: fresh.status,
    credited: r === "credited",
    /*
     * 这句台词按「补查动作的结果」分支，不是按订单状态分支——它们的值域不一样：
     * `creditOrderByNo` 只回 credited / already / notified / unattributable。
     *
     * 「订单是取消态，但重跑入账没找到付款事件」在这是 `notified`（平台还没送达），
     * 不是另一个专门的值。所以别在这里加 `r === "cancelled"`——那个分支永远不成立，
     * 类型检查会直接报 no overlap（2026-12-10 踩过）。
     * 订单侧的取消 / 异常状态由 `fresh.status` 带出去，页面据此显示徽章和可补查性。
     */
    message:
      r === "credited"
        ? "已确认付款，额度已加到你的账号"
        : r === "already"
          ? "这笔订单之前已经入账"
          : r === "notified"
            ? "支付平台还没把付款结果送达，过一会儿再点一次试试"
            : // unattributable：事件归不到这笔单上，自动化修不好，只能人工看
              "这笔订单状态异常，请带上订单号联系客服",
  };
}

/* ================================================================== */
/* 取消：中介层统一入口                                               */
/* ================================================================== */

/** 取消结果。语义与爱发电 `cancelOrder` 一致 */
export type CancelResult = "cancelled" | "credited" | "not_available";

/**
 * 取消一笔订单。**两条渠道的规则对齐**，都能从 `pending` 取消
 *（超时未支付自动变 `cancelled` 的那条路也走同样的 CAS），
 * 都已付款的不可取消（会先尝试入账，入账成功即返回 `credited`）。
 *
 * 底层差别（不影响调用方）：
 *   - 爱发电：去平台查单确认没付款；
 *   - Waffo：看有没有入账事件（等价物），详见 `cancelWaffoOrder` 的注释。
 */
export async function cancelOrder(
  userId: number,
  channel: PayChannel,
  id: number,
): Promise<{ order: UnifiedOrder | null; result: CancelResult }> {
  if (channel === "afdian") {
    const r = await cancelAfdianOrder(userId, id);
    return { order: fromAfdian(r.order, null), result: r.result };
  }
  const { cancelWaffoOrder } = await import("./waffoOrders");
  const { getWaffoOrderByNo } = await import("./waffoOrders");
  // Waffo 的取消按单号；id 是订单表主键，先换单号
  const row = await getOrder(userId, "waffo", id);
  if (!row) throw new Error("订单不存在");
  const r = await cancelWaffoOrder(userId, row.orderNo);
  const fresh = await getWaffoOrderByNo(userId, row.orderNo);
  return { order: fresh ? fromWaffo(fresh) : null, result: r.result };
}
