import { adminClient } from "./supabase";
import { statsEnabled } from "./config";

/**
 * 每次调用的金额统计，第一优先：按 token 单价直接算。
 *
 * 为什么不全用上游快照差值：上游的 billing 接口只给「整站累计用量」，
 * 几分钟内连着调好几次时，差值没法分清是给哪一次的，会算串。
 * 有单价就直接用这条调用自己的 prompt/completion token 乘单价，并发也不会错。
 *
 * 单价存 Supabase 的 relay_pricing，单位是「美元 / 百万 tokens」
 * （字段名里的 mtok 就是 million tokens，1 mtok = 1,000,000 个 token）；
 * 表里没有的模型才退回去用余额差值（见 meter.ts）。
 */

/**
 * 把整张单价表按页拉全。
 * Supabase 单次查询有行数上限（低档项目 500 行）。单价表已经 500+ 条，
 * 不按页拉会悄悄少读一截——少读的模型退化成模糊匹配，金额就算错了。
 * 单价接口（/api/pricing）和这里的缓存都用它，只维护一份分页逻辑。
 */
export async function fetchAllPrices(): Promise<
  { model: string; prompt_per_mtok: unknown; completion_per_mtok: unknown; note: unknown; updated_at: unknown }[]
> {
  const PAGE = 500;
  const rows: { model: string; prompt_per_mtok: unknown; completion_per_mtok: unknown; note: unknown; updated_at: unknown }[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await adminClient()
      .from("relay_pricing")
      .select("model,prompt_per_mtok,completion_per_mtok,note,updated_at")
      .order("model", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    rows.push(...((data ?? []) as typeof rows));
    if (!data || data.length < PAGE) break;
    if (rows.length > 20_000) break; // 防御：别因为异常一直转
  }
  return rows;
}

export interface Price {
  prompt_per_mtok: number;
  completion_per_mtok: number;
}

/** 一次取全表并缓存这个时长；调用频率不高，不值得每次查库 */
const CACHE_MS = 5 * 60_000;
let cache: { at: number; table: Map<string, Price> } | null = null;

function priceFromRows(rows: { model: string; prompt_per_mtok: unknown; completion_per_mtok: unknown }[]) {
  const m = new Map<string, Price>();
  for (const r of rows) {
    const p = Number(r.prompt_per_mtok);
    const c = Number(r.completion_per_mtok);
    if (r.model && Number.isFinite(p) && Number.isFinite(c)) {
      m.set(r.model, { prompt_per_mtok: p, completion_per_mtok: c });
    }
  }
  return m;
}

/** 读单价表（带 5 分钟缓存）；读不到就返回空表，不影响主流程 */
export async function loadPrices(force = false): Promise<Map<string, Price>> {
  if (!statsEnabled()) return new Map();
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.table;
  try {
    const rows = await fetchAllPrices();
    const table = priceFromRows(rows);
    cache = { at: Date.now(), table };
    return table;
  } catch (e) {
    console.error("[pricing] load failed:", (e as Error).message);
    // 表还没建 / 读失败：用上一份缓存，没有就当没有单价
    return cache?.table ?? new Map();
  }
}

/**
 * 已知的「模型变体」后缀词：`gpt-4o` 与 `gpt-4o-mini` 是两个不同模型、价格不同，
 * 不能把 mini 当成 `gpt-4o` 的版本后缀去命中。
 *
 * 为什么需要：第三层只要求「表名是模型名前缀 + 紧跟分隔符」，所以表里只有 `gpt-4o`
 * 时，调用 `gpt-4o-mini` 会命中 `gpt-4o` 的价格（实测差十几倍）。日期 / 版本后缀
 * （`-2024-11-20`、`-v2`）仍要允许，所以只排除已知的变体词。
 * 宁可漏配（退回差值估算），也不能把 mini 按大模型计价。
 */
const VARIANT_SUFFIXES = new Set([
  "mini",
  "micro",
  "nano",
  "tiny",
  "small",
  "flash",
  "lite",
  "light",
  "turbo",
  "fast",
  "search",
  "preview",
  "thinking",
]);

/** rest 形如 "-mini" / "-mini-2024-01-01"：取第一段判断是不是已知变体词 */
function isVariantSuffix(rest: string): boolean {
  const first = rest.slice(1).split(/[-.:_]/)[0];
  return first != null && first !== "" && VARIANT_SUFFIXES.has(first.toLowerCase());
}

/**
 * 找「表里的名字是模型名的前缀」的单价：完全同名，或表名后面紧跟分隔符。
 *
 * 禁止反向匹配（表名比模型名长）——以前允许 "name.startsWith(model)"，
 * 结果 "gemini-4-hydrogen" 会撞上别的以同前缀开头的条目、
 * "claude-fable-5-2" 会撞上 "claude-fable-5"，算出来的钱是错的。
 * 同一层里多个候选时取**最长**的表名（越具体越优先）。
 */
function lookupExactOrPrefix(table: Map<string, Price>, model: string): Price | null {
  const exact = table.get(model);
  if (exact) return exact;

  let best: { name: string; price: Price } | null = null;
  for (const [name, price] of table) {
    if (name.includes("*")) continue;
    if (!model.startsWith(name)) continue;
    const rest = model.slice(name.length);
    // 分隔符**不含 "/"**：`a/b` 若用 "/" 当分隔符会先命中表里的 `a`（误配），
    // 得留给 lookup 的第四层「前缀剥离」去试 `b`。模型名里的 "/" 是厂商前缀，
    // 不是版本后缀分隔符。
    if (!rest || !/^[-.:_]/.test(rest)) continue;
    // 变体词不算版本后缀：表里只有 gpt-4o 时，gpt-4o-mini 不能按 gpt-4o 计价。
    if (isVariantSuffix(rest)) continue;
    if (!best || name.length > best.name.length) best = { name, price };
  }
  return best?.price ?? null;
}

/**
 * 在单价表里找模型对应的价格。
 *
 * 顺序（越来越宽松）：
 *   1. 完全相同的名字；
 *   2. 单价表里写的通配行，比如 "claude-*"；
 *   3. 调用记录里的模型名比表里多一个后缀，比如表里 "gpt-4o"、实际调 "gpt-4o-2024-11-20"；
 *   4. 上游给模型名加了厂商前缀，比如实际调 "google-vertex/gemini-4-hydrogen"、
 *      表里只有裸名 "gemini-4-hydrogen"：按 "/" 从左到右逐段剥掉前缀再试。
 *
 * 第 3、4 层都只认「完全同名」和「表名是模型名前缀 + 紧跟分隔符」两种，且都不允许
 * 反着匹配。第 4 层剥到只剩最后一段就停，不会无限剥；剥出的每一段同样取最长表名。
 * 宁可匹配不到（退回差值估算），也不能匹配错。
 *
 * 导出是为了让测试能直接喂纯函数表数据（不触库）；业务里请用 priceCost / estimateCostUsd。
 */
export function lookup(table: Map<string, Price>, model: string): Price | null {
  // 先按原样查；查不到再按 trim 后查一次。
  //
  // 为什么要 trim（2026-12-05，对抗复核抓到的漏钱路径）：模型名是**客户端可控的**，
  // 而 `modelWhitelist.isModelAllowed` 判定前会 trim。于是
  // `" deepseek-v4-flash "` 能**通过白名单**，但这里不 trim 就查不到单价
  // → `estimateCostUsd` 返回 null → `rowCost` 按 0 算 → **这笔在限额上完全免费**。
  // 加这一层是双保险：即使某个入口忘了归一化模型名，也不会因此白送一次调用。
  //
  // 注意顺序：**先查原样**再查 trim 版本，而不是一进来就 trim。
  // 因为单价表里理论上可能存在带前后空格的条目（虽然不该有），
  // 原样命中优先能保证「精确配置的第一优先」这个既有语义不变。
  const exact = table.get(model);
  if (exact) return exact;
  const trimmed = model.trim();
  if (trimmed !== model) {
    const byTrimmed = table.get(trimmed);
    if (byTrimmed) return byTrimmed;
    // 下面几层（通配 / 前缀剥离）也用 trim 后的名字去试，
    // 否则 `" google-vertex/x "` 这种既过不了原样、也过不了通配。
    model = trimmed;
  }

  // 通配行：越长越具体，取最长的那条
  let bestWild: { name: string; price: Price } | null = null;
  for (const [name, price] of table) {
    if (!name.includes("*")) continue;
    const prefix = name.replace(/\*+$/, "");
    if (model.startsWith(prefix) && (!bestWild || prefix.length > bestWild.name.length)) {
      bestWild = { name: prefix, price };
    }
  }
  if (bestWild) return bestWild.price;

  // 模型名带后缀（日期 / 版本号）：表里的名字必须是模型名的前缀，并且后面紧跟分隔符，
  // 避免 "gpt-4" 命中 "gpt-4o"
  const suffix = lookupExactOrPrefix(table, model);
  if (suffix) return suffix;

  // 前缀剥离：模型名里没有 "/" 就没有可剥的前缀，到此为止
  if (!model.includes("/")) return null;

  const segments = model.split("/");
  // i 从 1 开始：a/b/c-model → 先试 b/c-model，再试 c-model；i 到最后一整段为止，
  // 不会把模型名本身也剥空。空段（连续斜杠）跳过，避免拿空串去查表。
  for (let i = 1; i < segments.length; i++) {
    const rest = segments.slice(i).join("/");
    if (!rest) continue;
    const hit = lookupExactOrPrefix(table, rest);
    if (hit) return hit;
  }
  return null;
}

/** 有单价就用它算这条记录的金额；返回 null 表示这个模型没配单价 */
export async function priceCost(
  model: string | null,
  promptTokens: number | null,
  completionTokens: number | null,
): Promise<{ usd: number; kind: "price" } | null> {
  if (!model) return null;
  const table = await loadPrices();
  const price = lookup(table, model);
  if (!price) return null;

  const p = promptTokens ?? 0;
  const c = completionTokens ?? 0;
  // 一个 token 都没拿到就谈不上按单价算，交给快照差值
  if (p === 0 && c === 0) return null;

  const usd = (p * price.prompt_per_mtok + c * price.completion_per_mtok) / 1_000_000;
  return { usd: round6(usd), kind: "price" };
}

/**
 * 没有 usage 时的**粗估**金额，只用于限额占位，不进正式账。
 *
 * 背景：有些上游 / 路径压根不回 token（流式没回 usage、或响应体里没有 usage 字段），
 * 于是这次调用在限额里算 $0——白嫖。这里按字节数估算 token：
 *   token ≈ ceil(bytes / 4)
 * 4 字节一个 token 是英文为主的粗略经验值，中文、JSON 包装、SSE 的 data: 前缀
 * 都会让误差更大，所以**只用来占位**，真实结算仍然靠 usage / 快照差值；
 * 写库时只能写 estimated_usd，绝不能当 cost_usd。
 *
 * 模型在单价表里查不到时返回 null（没有单价就没法估），调用方据此不写这一列。
 * 故意不复用 priceCost：那个函数在没有 token 时返回 null，且语义是「正式金额」。
 */
export async function estimateCostUsd(
  model: string | null,
  promptBytes: number,
  completionBytes: number,
): Promise<number | null> {
  if (!model) return null;
  const table = await loadPrices();
  const price = lookup(table, model);
  if (!price) return null;

  const p = Math.ceil(Math.max(0, promptBytes) / 4);
  const c = Math.ceil(Math.max(0, completionBytes) / 4);
  // 两边都没字节：没有可估的东西，别写个 0 进去假装估过
  if (p === 0 && c === 0) return null;

  const usd = (p * price.prompt_per_mtok + c * price.completion_per_mtok) / 1_000_000;
  return round6(usd);
}

/** 金额统一保留 6 位小数（上游计价精度到 $0.000001） */
export function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}
