/**
 * 充值服务费：阶梯表 + 分段累进计算。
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
 * ⚠️ 这段计算**只给人看**：它不进计费、不改 relay_usage、不影响任何扣款。
 *    真正收费怎么落地还没定（见 README「收费」一节），先只做「算给你看」。
 *    所以这个模块被前端和后端共用也没关系——算错了最多是显示错，不会算错钱。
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
