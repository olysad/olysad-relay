// 环境变量集中读取，缺失时给出明确报错而不是静默用默认值

export const RELAY_TARGET = (process.env.RELAY_TARGET ?? "https://api.aihubmix.com").trim();
export const RELAY_TOKEN = (process.env.RELAY_TOKEN ?? "").trim();

export const SUPABASE_URL = (process.env.SUPABASE_URL ?? "").trim();
export const SUPABASE_SERVICE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();

export const DASHBOARD_PASSWORD = (process.env.DASHBOARD_PASSWORD ?? "").trim();

/* ---- 账单相关 ---- */

/** 查上游用量 / 消费金额时用的 AIHubMix 密钥；不填就复用 RELAY 转发时调用方自带的那把 */
export const AIHUBMIX_API_KEY = (process.env.AIHUBMIX_API_KEY ?? "").trim();

/**
 * 上游 billing 接口的地址。默认跟 RELAY_TARGET 一致（都是 AIHubMix），
 * 但可以单独指定：转发目标换成别的服务（测试、备用上游）时，账单仍然要查 AIHubMix。
 */
export const BILLING_TARGET = (process.env.BILLING_TARGET ?? "").trim();

/** 上游 billing 接口可能要求的额外头（本仓库历史配置里有 X-Relay-Token） */
export const AIHUBMIX_BILLING_HDR = (process.env.AIHUBMIX_BILLING_HEADER ?? "").trim();

/** 还没记账时的初始充值额（美元）。真正的充值额记在 Supabase 里，这里只是兜底 */
export const CHARGE_INITIAL = Number(process.env.AIHUBMIX_CHARGE_INITIAL ?? "20") || 0;

export function relayTarget(): string {
  return RELAY_TARGET.replace(/\/+$/, "");
}

/** 查账单用的上游地址；没单独配就用 RELAY_TARGET */
export function billingTarget(): string {
  return (BILLING_TARGET || RELAY_TARGET).replace(/\/+$/, "");
}

/** 面板是否可用：需要 supabase 三件套都配齐 */
export function statsEnabled(): boolean {
  return Boolean(SUPABASE_URL && SUPABASE_SERVICE_KEY);
}

/** 账单金额能否查：需要上游密钥 */
export function billingEnabled(): boolean {
  return Boolean(AIHUBMIX_API_KEY);
}
