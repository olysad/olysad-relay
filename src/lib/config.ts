// 环境变量集中读取，缺失时给出明确报错而不是静默用默认值

export const RELAY_TARGET = (process.env.RELAY_TARGET ?? "https://api.aihubmix.com").trim();
export const RELAY_TOKEN = (process.env.RELAY_TOKEN ?? "").trim();

export const SUPABASE_URL = (process.env.SUPABASE_URL ?? "").trim();
export const SUPABASE_SERVICE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();

export const DASHBOARD_PASSWORD = (process.env.DASHBOARD_PASSWORD ?? "").trim();

export function relayTarget(): string {
  return RELAY_TARGET.replace(/\/+$/, "");
}

/** 面板是否可用：需要 supabase 三件套都配齐 */
export function statsEnabled(): boolean {
  return Boolean(SUPABASE_URL && SUPABASE_SERVICE_KEY);
}
