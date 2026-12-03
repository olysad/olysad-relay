/**
 * 充值服务费：阶梯表 + 分段累进计算 + 报价（美元本金 → 服务费 → 应付人民币）。
 *
 * 背景：以前服务费是「每满 10 美元收 1 美元，不足 10 的部分满 5 收 0.5、不足 5 收 0.25」，
 * 一张写死的规则表。2026-12 改成**管理员可配的分段累进阶梯**：
 *
 *     前 10 美元       × 每 10 美元收 1.00   = 1.00
 *     10~30 的部分     × 每 10 美元收 0.80   = 1.60
 *     30 以上的部分    × 每 10 美元收 0.50   = ……
 *
 * 也就是「每一段各算各的、加起来」，不是「整个金额套一个费率」。
 * 好处是大额充值每一块钱的边际费率可以更低，这也是支付行业的标准做法。
 *
 * ⚠️ **这个模块是充值收费的核心规则**（2026-12-03 起）：
 *   - `/orders` 的实时报价（GET /api/pay/afdian/quote）调用 calcQuote；
 *   - 建单时用 calcQuote 算应付人民币，写进订单快照；
 *   - 入账按 proRateUsd 把实付金额折算回目标美元本金。
 * 所以改这里的阶梯边界、取整、封顶，会**直接改变用户实际付多少、到账多少**，
 * 不是「只影响显示」。改之前先看 docs/V2/AFDIAN.md 的「金额换算」。
 * 它仍然不写 relay_usage、不参与调用计费——充值金额只落在 relay_afdian_orders。
 *
 * 为什么放 lib 而不是写进页面脚本：页面脚本是 String.raw 字符串，没法单测；
 * 而阶梯的边界条件（正好等于起点、金额为 0、空表、只写一档）最容易写错，
 * 必须能被测试覆盖。这里全是纯函数，没有 IO。
 */

/**
 * 一档阶梯。
 *
 * from：这一档的**起点（含）**，单位美元。第一档必须是 0。
 * rate：这一档里**每 10 美元收多少美元**服务费。
 *
 * 为什么费率按「每 10 美元」表达，而不直接写百分比：
 * 管理员填的是「满 10 收 1」这种直觉表达，换算成 10% 反而要多想一步。
 * 内部计算时 rate / 10 才是「每一美元收多少」。
 */
export interface ServiceFeeTier {
  from: number;
  rate: number;
}

/**
 * 默认阶梯：保留原来的规则手感，但改成分段累进。
 *
 * 0 起收 1 美元 / 10 美元（= 10%），超过 10 美元的部分降到 0.8 / 10（= 8%），
 * 超过 30 美元再降到 0.5 / 10（= 5%）。
 *
 * 注意：这**不是**原来那条「每满 10 收 1、余数满 5 收 0.5、不足 5 收 0.25」的精确复刻——
 * 那条规则是「统一阶梯 + 余数特判」，分段累进下没有等价写法。
 * 想要接近原来的手感，管理员在页面上把阶梯调回一档 [0, 1.0] 就退化成
 * 「每满 10 收 1」，余数部分按比例收。
 */
export const DEFAULT_SERVICE_FEE_TIERS: ServiceFeeTier[] = [
  { from: 0, rate: 1.0 },
  { from: 10, rate: 0.8 },
  { from: 30, rate: 0.5 },
];

/** 单笔充值金额上限（美元）。超过就当输入错了，不参与计算 */
export const MAX_AMOUNT = 1_000_000;
/** 阶梯最多几档（防有人填一大堆把页面撑爆） */
export const MAX_TIERS = 50;

/* ---------------- 校验 ---------------- */

export type TierParseResult =
  | { ok: true; tiers: ServiceFeeTier[] }
  | { ok: false; error: string };

/**
 * 校验并规范化一份阶梯表。**写库前必须过这一关**，读的时候也要过（库里可能有手工改坏的脏数据）。
 *
 * 规则：
 *   - 至少一档，最多 MAX_TIERS 档
 *   - 第一档的 from 必须是 0（否则 [0, 第一档) 这段没有价格，算不了）
 *   - from 必须严格递增（不能重复、不能倒序）
 *   - rate 必须是有限的非负数；最多 4 位小数（跟页面输入精度一致）
 *   - from 也最多 2 位小数（美元分）
 */
export function parseTiers(input: unknown): TierParseResult {
  if (!Array.isArray(input)) return { ok: false, error: "阶梯必须是数组" };
  if (!input.length) return { ok: false, error: "至少要有一档" };
  if (input.length > MAX_TIERS) return { ok: false, error: `最多 ${MAX_TIERS} 档` };

  const out: ServiceFeeTier[] = [];
  let prev = -Infinity;
  for (let i = 0; i < input.length; i++) {
    const raw = input[i];
    if (!raw || typeof raw !== "object") return { ok: false, error: `第 ${i + 1} 档格式不对` };
    const r = raw as Record<string, unknown>;
    const from = Number(r.from);
    const rate = Number(r.rate);

    if (!Number.isFinite(from) || from < 0) return { ok: false, error: `第 ${i + 1} 档的起点必须是非负数字` };
    if (from > MAX_AMOUNT) return { ok: false, error: `第 ${i + 1} 档的起点太大了` };
    if (Math.round(from * 100) / 100 !== from) return { ok: false, error: `第 ${i + 1} 档的起点最多两位小数` };

    if (!Number.isFinite(rate) || rate < 0) return { ok: false, error: `第 ${i + 1} 档的费率必须是非负数字` };
    if (Math.round(rate * 10000) / 10000 !== rate) return { ok: false, error: `第 ${i + 1} 档的费率最多四位小数` };
    // 费率上限：每 10 美元最多收 10 美元 = 100%，再高基本是输错了
    if (rate > 10) return { ok: false, error: `第 ${i + 1} 档的费率太高了（每 10 美元最多收 10）` };

    if (i === 0 && from !== 0) return { ok: false, error: "第一档的起点必须是 0" };
    if (from <= prev) return { ok: false, error: `第 ${i + 1} 档的起点必须比上一档大` };

    prev = from;
    out.push({ from, rate });
  }
  return { ok: true, tiers: out };
}

/**
 * 从库里存的 JSON 字符串解析阶梯。
 * 解析不出来 / 校验不过 → 回落到默认阶梯（**绝不让一张坏表把计算器搞崩**）。
 */
export function parseTiersFromStorage(raw: string | null | undefined): {
  tiers: ServiceFeeTier[];
  isDefault: boolean;
} {
  const s = (raw ?? "").trim();
  if (!s) return { tiers: DEFAULT_SERVICE_FEE_TIERS, isDefault: true };
  try {
    const parsed = JSON.parse(s);
    const r = parseTiers(parsed);
    if (!r.ok) {
      console.error(`[serviceFee] 库里的阶梯表不合法（${r.error}），已回落到默认值`);
      return { tiers: DEFAULT_SERVICE_FEE_TIERS, isDefault: true };
    }
    return { tiers: r.tiers, isDefault: false };
  } catch {
    console.error("[serviceFee] 库里的阶梯表不是合法 JSON，已回落到默认值");
    return { tiers: DEFAULT_SERVICE_FEE_TIERS, isDefault: true };
  }
}

/** 序列化成要存进库的字符串 */
export function serializeTiers(tiers: ServiceFeeTier[]): string {
  return JSON.stringify(tiers.map((t) => ({ from: t.from, rate: t.rate })));
}

/* ---------------- 计算（分段累进） ---------------- */

export interface ServiceFeeResult {
  /** 用户想充的本金（美元） */
  amount: number;
  /** 服务费（美元） */
  fee: number;
  /** 实付 = 本金 + 服务费 */
  total: number;
  /** 服务费占本金的百分比；amount 为 0 时为 0 */
  fee_percent: number;
  /** 每一段各算了多少，给计算器拆开显示用（可能为空 = 金额为 0） */
  breakdown: { from: number; to: number; rate: number; fee: number }[];
}

/**
 * 分段累进算服务费。
 *
 * 算法：把 [0, amount] 按阶梯的起点切成若干段，每段用**它自己的**费率算，再累加。
 *
 *     段 i = [tiers[i].from, min(tiers[i+1].from, amount)]
 *     该段收费 = 段长 / 10 × tiers[i].rate
 *
 * 例：阶梯 [0:1.0, 10:0.8, 30:0.5]，充 35
 *     [0,10)  10/10 × 1.0 = 1.00
 *     [10,30) 20/10 × 0.8 = 1.60
 *     [30,35)  5/10 × 0.5 = 0.25
 *     合计 2.85
 *
 * 金额为 0 / 负数 / 非数字 → 一律返回 0 服务费（不抛异常，计算器要能边打字边算）。
 */
export function calcServiceFee(amount: number, tiers: ServiceFeeTier[]): ServiceFeeResult {
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0 || !tiers.length) {
    return { amount: Number.isFinite(amt) && amt > 0 ? amt : 0, fee: 0, total: 0, fee_percent: 0, breakdown: [] };
  }
  // 上限保护：超了按上限算（页面会另外提示），避免算出天文数字
  const n = Math.min(amt, MAX_AMOUNT);

  const breakdown: ServiceFeeResult["breakdown"] = [];
  let fee = 0;
  for (let i = 0; i < tiers.length; i++) {
    const start = tiers[i]!.from;
    if (start >= n) break; // 这一档起点已经超过要充的钱了，后面都不算
    const nextStart = i + 1 < tiers.length ? tiers[i + 1]!.from : Infinity;
    const end = Math.min(nextStart, n);
    const width = end - start;
    if (width <= 0) continue;
    const segFee = (width / 10) * tiers[i]!.rate;
    fee += segFee;
    breakdown.push({ from: start, to: end, rate: tiers[i]!.rate, fee: round4(segFee) });
  }

  const total = n + fee;
  return {
    amount: n,
    fee: round4(fee),
    total: round4(total),
    // 费率百分比按总金额算（平均费率），不是边际费率——用户关心的是「整体多付几个点」
    fee_percent: n > 0 ? round4((fee / n) * 100) : 0,
    breakdown,
  };
}

/** 金额统一留 4 位小数：服务费最多算到分，4 位足够且不会留浮点尾巴 */
export function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/* ---------------- 充值报价（美元本金口径，2026-12-03 起） ---------------- */

/**
 * 一次充值报价（用户输入的是**目标美元本金**，不是人民币）。
 *
 * 口径：
 *   本金 usd（用户想要到账的额度）
 *   + 服务费 fee（按同一份阶梯分段累进，美元）
 *   = 应付美元 total_usd
 *   × 下单时汇率 = 应付人民币 cny（四舍五入到分）
 *
 * 为什么本金和费用都用美元算：服务费阶梯本来就是美元口径（每 10 美元收多少），
 * 先把美元总额算干净、最后一步才乘汇率，比「人民币先加钱再折算」少一层取整误差，
 * 阶梯边界也更直观（充 $10 就是第一档，不用先除汇率）。
 *
 * 非法输入（非有限数 / <= 0 / 阶梯为空）→ 全 0，交给调用方按「无法下单」处理。
 * rate 非法时 cny = 0，但 usd / fee 仍照算（后台预览还能看到「费用算不出来」）。
 */
export interface Quote {
  /** 目标本金（美元，保留 4 位小数，和 DB numeric(12,4) 一致） */
  usd: number;
  /** 服务费（美元） */
  fee: number;
  /** 服务费占本金的百分比（平均费率，展示用） */
  fee_percent: number;
  /** 应付美元 = 本金 + 服务费 */
  total_usd: number;
  /** 应付人民币（四舍五入到分）；汇率非法时为 0 */
  cny: number;
}

/** 爱发电付款页的单笔金额上限（人民币）。超过这个数下单页会被平台拒 */
export const AFDIAN_MAX_CNY = 30_000;

export function calcQuote(usdAmount: number, rateUsdCny: number, tiers: ServiceFeeTier[]): Quote {
  const zero: Quote = { usd: 0, fee: 0, fee_percent: 0, total_usd: 0, cny: 0 };
  const usd = Number(usdAmount);
  if (!Number.isFinite(usd) || usd <= 0 || !tiers.length) return zero;

  // 服务费复用分段累进实现，不在这里再写一套（边界条件只维护一处）
  const feeResult = calcServiceFee(usd, tiers);
  const fee = feeResult.fee;
  const totalUsd = round4(usd + fee);

  // 汇率方向：1 USD = rate CNY；非法汇率不抛，cny 给 0 让调用方拒绝下单
  const rate = Number(rateUsdCny);
  const cny =
    Number.isFinite(rate) && rate > 0 ? Math.round(totalUsd * rate * 100) / 100 : 0;

  return {
    usd: round4(usd),
    fee,
    fee_percent: feeResult.fee_percent,
    total_usd: totalUsd,
    cny,
  };
}

/**
 * 按「实付 / 应付」比例折算到账本金（美元）。
 *
 * 为什么按比例而不是按实付金额重算：用户下单后可以在爱发电页面改金额，
 * 改了就得按**同一比例**缩放到账（比如应付 ¥79.2、实付 ¥39.6 → 到账一半本金 $5）。
 * 按实付人民币重新走阶梯也可以，但那样「服务费阶梯」会随用户改价而变，
 * 和订单快照上的 fee_usd 对不上，对账时说不清。比例口径和订单快照自洽：
 * 到账 = 目标本金 × 实付/应付，最多不超过目标本金。
 *
 * 向下取整到 4 位小数（宁少勿多，避免浮点误差多送）。
 * 任一参数非法或 <= 0 → 0（调用方当失败处理）。
 */
export function proRateUsd(usdAmount: number, paidCny: number, payableCny: number): number {
  const usd = Number(usdAmount);
  const paid = Number(paidCny);
  const payable = Number(payableCny);
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  if (!Number.isFinite(paid) || paid <= 0) return 0;
  if (!Number.isFinite(payable) || payable <= 0) return 0;

  // 实付超过应付（用户自己多付）不额外送：比例封顶 1，到账最多等于目标本金
  const ratio = Math.min(1, paid / payable);
  const out = Math.floor(usd * ratio * 10000 + 1e-9) / 10000;
  // 再兜一次上限：浮点极端情况下也不能超过目标本金
  return Math.min(round4(usd), out);
}
