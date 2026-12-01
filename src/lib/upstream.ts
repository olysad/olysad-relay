import { billingTarget } from "./config";
import { getBillingHeader, getUpstreamKey } from "./settings";

/**
 * 查 AIHubMix 上游的累计已用金额。
 *
 * 单独拎出来是因为有两个不相干的功能都要用它：
 *   - 控制台账单（billing.ts）：显示「已用 / 余额」
 *   - 调用金额统计（meter.ts）：拿累计花费当基准去分配单次金额
 * 两边都只依赖这个函数，不互相 import —— 任何一边改坏都不影响另一边。
 *
 * 单位：上游返回 {"total_usage": <美分>}，这里换算成美元。
 */

export interface UpstreamUsage {
  used_usd: number | null;
  error?: string;
}

/**
 * 这个请求必须在服务端发：手机 / 部分网络直连不上 aihubmix，
 * 但 Vercel 的服务端能连通。
 */
export async function fetchUpstreamUsage(
  base: string,
  key: string,
  extraHeader: string,
): Promise<UpstreamUsage> {
  if (!key) return { used_usd: null, error: "上游密钥未配置（管理员可在后台设置）" };

  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
  // 历史中转要求额外带一个头，格式 "Header-Name: value"
  if (extraHeader) {
    const i = extraHeader.indexOf(":");
    if (i > 0) headers[extraHeader.slice(0, i).trim()] = extraHeader.slice(i + 1).trim();
  }

  try {
    const res = await fetch(`${base.replace(/\/+$/, "")}/dashboard/billing/usage`, {
      headers,
      signal: AbortSignal.timeout(20000),
      cache: "no-store",
    });
    if (!res.ok) {
      const t = (await res.text()).slice(0, 200);
      return { used_usd: null, error: `上游 HTTP ${res.status}：${t}` };
    }
    const j = (await res.json()) as { total_usage?: number };
    if (typeof j.total_usage !== "number") {
      return { used_usd: null, error: "上游返回里没有 total_usage" };
    }
    return { used_usd: Math.round((j.total_usage / 100) * 10000) / 10000 };
  } catch (e) {
    return { used_usd: null, error: `请求上游失败：${(e as Error).message}` };
  }
}

/**
 * 用默认配置查一次；meter 和账单控制台都走这个入口。
 *
 * 密钥和额外头都从数据库读（管理员在后台改，见 settings.ts），
 * 环境变量不再参与——除了库里为空时的首次迁移种子。
 */
export async function fetchUsage(): Promise<UpstreamUsage> {
  const [key, header] = await Promise.all([getUpstreamKey(), getBillingHeader()]);
  return fetchUpstreamUsage(billingTarget(), key ?? "", header);
}
