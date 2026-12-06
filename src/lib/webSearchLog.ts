/**
 * 联网搜索的**花费流水**（2026-12-06）。
 *
 * ## 为什么单独一个模块、单独一张表
 *
 * 搜索费是**站长自己出**（DeepSeek Search 每 1000 次成功请求 5 元，失败/无结果不计费），
 * **不进用户额度**。它和 `relay_usage` 在四个维度上都错开：
 *
 * | | relay_usage | 搜索流水 |
 * | --- | --- | --- |
 * | 谁付钱 | 用户（从额度扣） | **站长** |
 * | 计量单位 | token | 次数 |
 * | 是否要结算 | cost_usd / estimated_usd 双列 + meter 流程 | 固定单价，无需结算 |
 * | 用途 | **限额判定**（`spentByUser` 求和） | 只做对账 / 展示 |
 *
 * 往 `relay_usage` 加列是错的：那张表有部分索引
 * （`where cost_usd is not null or estimated_usd is not null`），
 * 搜索行 token 全 null、金额列也不该写（写了就等于算进用户额度），
 * 必然落在谓词之外——**花了成本、占表空间、两处都用不上**。
 *
 * ## 记账绝不影响业务
 *
 * 跟 `usage.ts` 的 `recordUsage` 同一套防御：没开统计直接返回、
 * 任何异常只 log 不抛。**记搜索账失败绝不能把一轮对话搞挂。**
 *
 * ## 依赖方向
 *
 * → `config`（statsEnabled）、`supabase`。不依赖 forward / usage / quota，
 * 也就不会污染限额链路。
 */

import { adminClient } from "./supabase";
import { statsEnabled } from "./config";

/** DeepSeek Search 的计费单价：5 元 / 1000 次成功请求 */
export const WEB_SEARCH_COST_CNY_PER_CALL = 5 / 1000;

/**
 * 人民币 → 美元。**只用于展示**（站内账本都是美元，合并看的时候要换算）。
 *
 * 写死不查汇率：这里不是真实结算，一个近似值足够；真实汇率每天变，
 * 为它引入网络调用和失败分支不值得（`afdian.ts` 那边有实时汇率，那是要**真扣钱**的场景）。
 */
export const CNY_TO_USD_APPROX = 0.14;

export interface WebSearchLogRow {
  userId: number | null;
  chatId?: number | null;
  model?: string | null;
  query: string;
  /** 搜索本身成功没有 */
  ok: boolean;
  /** 拿到几条结果 */
  resultCount: number;
  durationMs: number;
}

/**
 * 记一条搜索流水。
 *
 * `billable` 的判定跟供应商口径一致：**成功且拿到结果**才算钱
 * （DeepSeek 文档：Search 的 results 必须非空、Fetch 必须返回正文才计费）。
 * 所以「成功但 0 条结果」不写成本。
 *
 * @returns 写进去了返回 true；没开统计 / 写失败返回 false（调用方不用管）
 */
export async function recordWebSearch(row: WebSearchLogRow): Promise<boolean> {
  if (!statsEnabled()) return false;
  const billable = row.ok && row.resultCount > 0;
  const costCny = billable ? WEB_SEARCH_COST_CNY_PER_CALL : 0;
  try {
    const { error } = await adminClient().from("relay_web_search_log").insert({
      user_id: row.userId,
      chat_id: row.chatId ?? null,
      model: row.model ?? null,
      // 查询词截断：这一列是排查用的，不该存用户完整提问
      query: row.query.slice(0, 200),
      ok: row.ok,
      billable,
      result_count: row.resultCount,
      duration_ms: row.durationMs,
      cost_cny: costCny,
      cost_usd: Number((costCny * CNY_TO_USD_APPROX).toFixed(6)),
    });
    if (error) {
      console.error("[websearch] 流水写入失败（不影响对话）:", error.message);
      return false;
    }
    return true;
  } catch (e) {
    console.error("[websearch] 流水写入异常（不影响对话）:", (e as Error).message);
    return false;
  }
}

/** 某段时间内的搜索花费汇总（管理页 / 对账用） */
export interface WebSearchSpend {
  /** 搜索总次数（含不计费的） */
  total: number;
  /** 其中计费的次数 */
  billable: number;
  costCny: number;
  costUsd: number;
}

/**
 * 统计从某个时间点起的搜索花费。
 *
 * 用 `billable` 过滤 + 分页求和：PostgREST 单次查询有行数上限
 * （项目在 `quota.ts` 里踩过「`.limit(5000)` 被静默截断」），
 * 这里沿用同样的翻页写法，避免少算。
 */
export async function webSearchSpendSince(sinceIso: string): Promise<WebSearchSpend> {
  const empty: WebSearchSpend = { total: 0, billable: 0, costCny: 0, costUsd: 0 };
  if (!statsEnabled()) return empty;

  const PAGE = 1000;
  let from = 0;
  let total = 0;
  let billable = 0;
  let costCny = 0;
  let costUsd = 0;

  try {
    for (;;) {
      const { data, error } = await adminClient()
        .from("relay_web_search_log")
        .select("billable, cost_cny, cost_usd")
        .gte("created_at", sinceIso)
        .range(from, from + PAGE - 1);
      if (error) throw new Error(error.message);
      const rows = (data ?? []) as Array<{ billable: boolean; cost_cny: number; cost_usd: number }>;
      // 结束条件是「这一页为空」，不能靠「不满一页 = 到底」——
      // PostgREST 的 max-rows 被调小会让我们提前收工（quota.ts 的同一条教训）。
      if (rows.length === 0) break;
      for (const r of rows) {
        total++;
        if (r.billable) {
          billable++;
          costCny += Number(r.cost_cny) || 0;
          costUsd += Number(r.cost_usd) || 0;
        }
      }
      // 步进用**实际拿到的行数**，不是固定 PAGE：PostgREST 的 max-rows 可能小于
      // 我们的 PAGE，用固定步进会跳过中间的数据（quota.ts / pricing.ts 踩过两次）。
      from += rows.length;
      if (from > 1_000_000) break; // 硬上限，防跑飞
    }
  } catch (e) {
    console.error("[websearch] 花费统计失败:", (e as Error).message);
  }
  return {
    total,
    billable,
    costCny: Number(costCny.toFixed(6)),
    costUsd: Number(costUsd.toFixed(6)),
  };
}
