// 环境变量集中读取，缺失时给出明确报错而不是静默用默认值
//
// 这里只放「部署配置」——装好就不用动的东西（上游地址、Supabase 连接）。
// 会变的东西（上游密钥、单价、充值额）都进数据库，见 settings.ts / pricing.ts。

export const RELAY_TARGET = (process.env.RELAY_TARGET ?? "https://api.aihubmix.com").trim();

/**
 * 全局 relay 令牌（老机制）。
 *
 * 现在鉴权的主线是每用户自己的 sk-oly-* 密钥（relay_keys 表），这把令牌只留给
 * 「服务器对服务器」之类的老调用方式。线上这个环境变量迟早会被删掉，所以：
 *   - 为空 = 没有全局令牌，只是少一种放行方式，**不能**因此放行任何人；
 *   - 所有用到它的地方都必须先判断非空。
 */
export const RELAY_TOKEN = (process.env.RELAY_TOKEN ?? "").trim();

export const SUPABASE_URL = (process.env.SUPABASE_URL ?? "").trim();
export const SUPABASE_SERVICE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();

/*
 * 面板口令（DASHBOARD_TOKEN / dashboardOpen）已经删掉：
 * 控制台现在走网站账号会话，见 auth.ts。
 */

/* ---- 账单相关 ---- */

/**
 * 上游 billing 接口的地址。默认跟 RELAY_TARGET 一致（都是 AIHubMix），
 * 但可以单独指定：转发目标换成别的服务（测试、备用上游）时，账单仍然要查 AIHubMix。
 */
export const BILLING_TARGET = (process.env.BILLING_TARGET ?? "").trim();

/**
 * 上游 billing 接口的额外头。正式值存在数据库（relay_settings.billing_header），
 * 这里只是没进库之前的兜底，历史部署用环境变量配过。
 */
export const AIHUBMIX_BILLING_HDR = (process.env.AIHUBMIX_BILLING_HEADER ?? "").trim();

/** 还没记账时的初始充值额（美元）。库里有配置就优先用库里的，见 settings.ts */
export const CHARGE_INITIAL = Number(process.env.AIHUBMIX_CHARGE_INITIAL ?? "20") || 0;

export function relayTarget(): string {
  return RELAY_TARGET.replace(/\/+$/, "");
}

/** 查账单用的上游地址；没单独配就用 RELAY_TARGET */
export function billingTarget(): string {
  return (BILLING_TARGET || RELAY_TARGET).replace(/\/+$/, "");
}

/** 控制台是否可用：需要 supabase 三件套都配齐 */
export function statsEnabled(): boolean {
  return Boolean(SUPABASE_URL && SUPABASE_SERVICE_KEY);
}

/*
 * billingEnabled() 从同步常量改成 async（要查库才知道上游密钥有没有配），
 * 挪到 settings.ts 的 upstreamKeyConfigured()。旧导出删掉，
 * 免得有地方 import 到一份永远不准的旧判断。
 */
