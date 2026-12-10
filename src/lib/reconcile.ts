/**
 * 补账（reconcile）的纯逻辑：条数解析与回包形状。
 *
 * **为什么放在 `lib/` 而不是路由里**：Next.js 的 route 文件只允许导出
 * `GET` / `POST` / `dynamic` 之类约定字段，多导出一个普通函数会让
 * `next build` 直接报 `does not match the required types of a Next.js Route`。
 * 而这两个东西都需要被单测直接引用，所以必须住在 `lib/`。
 *
 * 这也是项目「API 路由层一律很薄」那条规矩的正面例子：
 * 判断逻辑在这里、单测打得到，路由只负责鉴权、限流、调库、拼回包。
 */

/** 默认扫多少条（与 `creditPendingOrders` 的默认值一致，改一处就要看另一处） */
export const DEFAULT_RECONCILE_LIMIT = 50;

/** 单次请求最多扫多少条。它管的是「这条 HTTP 请求别跑超时」，lib 那道另管「别全表扫描」 */
export const MAX_RECONCILE_LIMIT = 200;

/**
 * 解析 `?limit=`。**不抛错**：拿不准就落默认值。
 *
 * 先用正则圈住「纯十进制正整数」，再 `Number()`：`Number("")` 是 0、
 * `Number("  ")` 是 0、`Number("0x10")` 是 16、`Number("1e3")` 是 1000，
 * 这些写法一个都不该被当成合法条数。
 *
 * 超过上限**夹到上限**而不是拒绝：拒绝会让管理员以为接口坏了，
 * 而「点了但只扫 200 条」是他能理解的行为。
 */
export function parseReconcileLimit(raw: string | null | undefined): number {
  if (raw == null) return DEFAULT_RECONCILE_LIMIT;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return DEFAULT_RECONCILE_LIMIT;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) return DEFAULT_RECONCILE_LIMIT;
  return Math.min(n, MAX_RECONCILE_LIMIT);
}

/** 补账一次的回包。**全是计数**，没有一个字段与钱、凭据、事件内容有关 */
export interface ReconcileBody {
  /** 真正逐条处理过的事件条数 */
  scanned: number;
  /** 这次真的入账了的条数 */
  credited: number;
  /** 还是 `awaiting_order`（订单行仍未落库）的条数 */
  stillAwaiting: number;
  /** 变成 `anomaly` / `unattributable` 的条数 —— **要人看**（lib 只给合计，不拆） */
  needsAttention: number;
  /** 被别的补账占着、这次跳过的条数（既不是错误，也不是已处理） */
  skipped: number;
  /**
   * 这次没补成、下次再来的条数（含整次查询失败记的那一条）。
   *
   * ⚠️ **读反的重灾区**：它**不是**「重试次数」，也**不是**「重试成功数」，
   * 而是「失败或没做完」的条数。`> 0` 常常是正常现象（扫描时订单还没落库），
   * 别在界面上报成故障。名字沿用 lib 的 `retried` 没有改名，
   * 语义钉在 `waffoCredit.ts` 的类型注释与本仓库的测试里。
   */
  errors: number;
  /** 这次实际生效的 limit（夹过之后），让人知道自己点了多大范围 */
  limit: number;
  /** 只在「整次查询失败 / 撞限流」时给的一句话原因；正常跑完不出现 */
  em?: string;
}

/** 全零的回包。`limit` 照传入值填，其余计数从 0 起 */
export function emptyReconcileBody(limit: number): ReconcileBody {
  return {
    scanned: 0,
    credited: 0,
    stillAwaiting: 0,
    needsAttention: 0,
    skipped: 0,
    errors: 0,
    limit,
  };
}
