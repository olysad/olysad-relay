/**
 * 充值订单的**退款金额纯计算**。
 *
 * ## 只管算数，别的什么都不做
 *
 * 不查库、不读配置、不碰订单状态机、不改回调、不做对账。
 * 输入是一笔订单上已有的几个数字，输出「能退多少」，仅此而已。
 * 真正的退款动作、幂等、状态流转，是别的模块的事。
 *
 * ## 公式（一行）
 *
 *   可退实付(USD) = 总实付 × (1 − 已用额度 / 总额度)，下限 0
 *   可退人民币    = 可退实付 × 退款时点汇率
 *
 * ## 为什么这个公式能同时兼容「服务费模型」和「客单价模型」
 *
 * 公式**只依赖两个量**：总实付、总额度。它不知道也不需要知道
 * 「本金 / 服务费」怎么拆分——服务费只是总实付的**组成部分**，
 * 随实付一起按未消耗比例退还，不单独分摊、不单独扣减。
 *
 *   - 过渡期：总实付 = 本金 + 服务费（如 1.0 + 0.1 = 1.1），总额度 = 本金（1.0）
 *   - 客单价：服务费恒为 0，总实付 = 客单价 = 总额度
 *
 * 所以客单价落地时，**服务费传 0 即可，公式和这个文件零改动**。
 * 代码里**不许出现**「if 有服务费 then 分摊 else …」——那正是要避免的分叉。
 *
 * ## 汇率一律用「退款时点」的
 *
 * 不追溯充值时的历史汇率，不加任何历史汇率分支。退款时点的汇率是调用方传进来的，
 * 与充值汇率不同时也不提示、不告警、不追溯——那是调用方的取值口径，不是这里的事。
 */

/** 计算用的原始输入 */
export interface RefundQuoteInput {
  /**
   * 用户实付总额（USD）。**本金 + 服务费**。
   * 客单价模型下服务费为 0，此值等于客单价。
   */
  totalPaidUsd: number;
  /** 用户获得的额度（USD）。作为分母，必须 > 0 */
  creditedUsd: number;
  /** 用户已消耗额度（USD）。≥ 0 */
  usedUsd: number;
  /** **退款时点**汇率（1 USD = rate CNY），必须 > 0 */
  rateUsdCny: number;
}

/** 计算结果 */
export interface RefundQuote {
  /** 可退实付（USD），不会被算成负数 */
  refundableUsd: number;
  /** 可退人民币（元，已分位向下取整） */
  refundableCny: number;
}

/** 计算成功 / 失败的判别结果 */
export type RefundQuoteResult =
  | { ok: true; quote: RefundQuote }
  | { ok: false; reason: string };

/** 校验失败时的错误标记，调用方可据此区分「参数不对」和「内部异常」 */
export const REFUND_QUOTE_INVALID = "refund_quote_invalid" as const;

/** 所有入参必须是有限数，且满足各自的下界 */
function validate(input: RefundQuoteInput): string | null {
  const { totalPaidUsd, creditedUsd, usedUsd, rateUsdCny } = input;

  // 非有限数（NaN / Infinity）一律拦掉：放进后面的算术只会得到 NaN，静默传播
  for (const [name, v] of [
    ["totalPaidUsd", totalPaidUsd],
    ["creditedUsd", creditedUsd],
    ["usedUsd", usedUsd],
    ["rateUsdCny", rateUsdCny],
  ] as const) {
    if (typeof v !== "number" || !Number.isFinite(v)) {
      return `${REFUND_QUOTE_INVALID}: ${name} 不是有限数`;
    }
  }

  // 总额度是分母：≤ 0 直接拒绝，绝不除零
  if (creditedUsd <= 0) {
    return `${REFUND_QUOTE_INVALID}: 总额度必须大于 0（会作为分母）`;
  }
  // 汇率 ≤ 0：算出来的人民币没有意义
  if (rateUsdCny <= 0) {
    return `${REFUND_QUOTE_INVALID}: 汇率必须大于 0`;
  }
  // 实付 ≤ 0：没有可退的钱
  if (totalPaidUsd <= 0) {
    return `${REFUND_QUOTE_INVALID}: 总实付必须大于 0`;
  }
  // 已用额度为负：无意义，不静默当成 0（那会把数据错误藏起来）
  if (usedUsd < 0) {
    return `${REFUND_QUOTE_INVALID}: 已用额度不能为负`;
  }

  return null;
}

/**
 * 人民币按**分**向下取整。
 *
 * 为什么向下取整：宁少退不多退——多退一分是实打实的损失，少退一分用户基本感知不到。
 * 这是用户 2026-12-10 明确选定的口径（「怎么简单怎么来，直接砍掉，符合站点利益」）。
 *
 * ⚠️ 这里**直接用 Math.floor**，不做「先消掉浮点噪声」的处理。
 * 代价是某些恰好是整数分的金额会被浮点误差削掉一分（例如 0.29 可能算成 0.28），
 * 但换来的是一条谁都能一眼看懂的规则。取舍已定，不要再「优化」成 round 再 floor。
 */
function floorToCents(cny: number): number {
  return Math.floor(cny * 100) / 100;
}

/**
 * 计算可退金额。**参数非法时抛异常**——调用方如果不确定输入是否干净，
 * 用下面那个 `calcRefundableSafe()` 拿判别结果。
 */
export function calcRefundable(input: RefundQuoteInput): RefundQuote {
  const err = validate(input);
  if (err) throw new Error(err);

  const { totalPaidUsd, creditedUsd, usedUsd, rateUsdCny } = input;

  /*
   * 未消耗比例 = 1 − 已用 / 总额度。
   *
   * `Math.max(0, ...)` 兜住「用超了」的情况：已用 ≥ 总额度时可退为 0，
   * **不能为负**（负数意味着用户倒欠我们钱，那是另一个概念，不该混进「可退金额」）。
   */
  const remainingRatio = Math.max(0, 1 - usedUsd / creditedUsd);
  const refundableUsd = totalPaidUsd * remainingRatio;
  const refundableCny = floorToCents(refundableUsd * rateUsdCny);

  return { refundableUsd, refundableCny };
}

/**
 * 同上，但**不抛异常**，返回判别式。
 *
 * 接口层用这个：参数来自用户和库，必须能优雅拒绝而不是让整个请求 500。
 */
export function calcRefundableSafe(input: RefundQuoteInput): RefundQuoteResult {
  const err = validate(input);
  if (err) return { ok: false, reason: err };
  return { ok: true, quote: calcRefundable(input) };
}

/**
 * 扣掉「已经退过的钱」之后，**现在还能退多少**。
 *
 * ## 为什么这一步要单独成一个函数
 *
 * `calcRefundable` 算的是「这笔充值累计能退多少」（毛额）；
 * 用户可能已经退过一部分，真正能再退的是 `毛额 − 已退`。
 * 两件事分开写，是因为**分母和分子都不能因为退款而缩小**。
 *
 * ## 推导（为什么已退要从可退里减，而不是从总额度里减）
 *
 * 设：总实付 P、总额度 C、已用 U、已退美元 R。
 *
 * 用户拿到 C 额度、用了 U，还剩 C−U 没用，对应实付里 `P × (1 − U/C)` 那么多钱，
 * 这是**累计**可退上限。已经退过 R，所以还能退：
 *
 *     还能退 = P × (1 − U/C) − R
 *
 * 如果错误地把总额度改成 C−R（「退了钱，额度也该减少」），代入会得到
 * 一个偏大的数——等于把已退的钱又算了一遍可退。实测例子：
 * 充两笔共 C=2、P=2.2，用了 0.5，已退 0.825：
 *   - 正确：2.2 × 0.75 − 0.825 = 0.825
 *   - 错误（C'=1.375）：2.2 × (1 − 0.5/1.375) ≈ 1.4 —— 多退了将近一倍
 *
 * ## 输入都是账户级
 *
 * 这四个数来自账户汇总（`lib/accountTotals.ts`），不是某一笔订单——
 * 额度是共享池，分不清哪笔用了多少，用户已确认按账户比例算。
 */
export function refundableNow(input: {
  totalPaidUsd: number;
  creditedUsd: number;
  usedUsd: number;
  refundedUsd: number;
  rateUsdCny: number;
}): { quote: number; cny: number } {
  const gross = calcRefundable({
    totalPaidUsd: input.totalPaidUsd,
    creditedUsd: input.creditedUsd,
    usedUsd: input.usedUsd,
    rateUsdCny: input.rateUsdCny,
  });
  // 已退金额不能为负（负数等于凭空多出可退额度）
  const refunded = Number.isFinite(input.refundedUsd) && input.refundedUsd > 0 ? input.refundedUsd : 0;
  const netUsd = Math.max(0, gross.refundableUsd - refunded);
  // 取整仍然只在 floorToCents 里做一次，不在这里另写一套
  return { quote: netUsd, cny: floorToCents(netUsd * input.rateUsdCny) };
}
