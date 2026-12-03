import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { adminClient } from "./supabase";
import { SUPABASE_SERVICE_KEY, statsEnabled } from "./config";
import { parseTiersFromStorage, type ServiceFeeTier } from "./serviceFee";

/**
 * 站点设置：存在 relay_settings（key/value 两列）。
 *
 * 上游密钥是「全站共用的一把」，改了要立刻对所有人生效，
 * 所以它不该放环境变量（改一次要重新部署），而是放库里由管理员在后台改。
 *
 * 敏感值（密钥）用 AES-256-GCM 加密后再进库：
 * 数据库备份、误贴日志、Supabase 表格页里看到的都是密文。
 * 加密密钥来自 SETTINGS_SECRET，没配时从 SESSION_SECRET 派生并告警。
 */

/** 会用到 settings 的键名集中在这，避免各处拼字符串拼错 */
export const SETTING_KEYS = {
  /** 上游密钥（加密存储） */
  upstreamKey: "aihubmix_api_key",
  /** 模型单价的数据源地址（明码存，见下面 pricingSourceUrl） */
  pricingSourceUrl: "pricing_source_url",
  /** 充值服务费阶梯表（明码，JSON，见 lib/serviceFee.ts） */
  serviceFeeTiers: "service_fee_tiers",
  /** 爱发电：创作者 user_id（明码，后台回显完整值，方便核对） */
  afdianUserId: "afdian_user_id",
  /** 爱发电：开放 API Token（加密存储，后台只回打码） */
  afdianToken: "afdian_token",
  /** 爱发电充值开关："1" 开启 / 其它 = 关闭（未配置时默认开启） */
  afdianEnabled: "afdian_enabled",
} as const;
/*
 * 「上游 billing 额外头」这个键搬去了 lib/headers.ts：2026-12 起它变成
 * 「一组自定义上游请求头」，对所有上游请求生效，不只查账单。键名沿用旧值，老数据原地可读。
 */

/**
 * 自定义上游请求头的键（lib/headers.ts 用）。
 * 放在这里定义是为了依赖方向保持单向：settings → 谁都不依赖，headers → settings。
 */
export const CUSTOM_HEADERS_KEY = "aihubmix_billing_header";

/**
 * 要加密存储的键；其余按明文存。
 * 自定义请求头也登记在这：它存的是 JSON、里面全是密钥类的值，不登记会被当明文落库。
 */
const SECRET_KEYS = new Set<string>([SETTING_KEYS.upstreamKey, CUSTOM_HEADERS_KEY, SETTING_KEYS.afdianToken]);

/* ---------------- 加密 ---------------- */

let warnedSecret = false;

/**
 * 加密密钥。跟 auth.ts 的会话签名分开派生（不同盐），
 * 两边泄露一把不影响另一把。
 */
function settingsSecret(): Buffer {
  const configured = (process.env.SETTINGS_SECRET ?? "").trim();
  if (configured) return createHash("sha256").update(configured).digest();
  const session = (process.env.SESSION_SECRET ?? "").trim();
  if (session) {
    if (!warnedSecret) {
      console.warn("[settings] 没配 SETTINGS_SECRET，加密密钥从 SESSION_SECRET 派生；建议单独配一个");
      warnedSecret = true;
    }
    return createHash("sha256").update(`olysad-relay-settings:${session}`).digest();
  }
  if (SUPABASE_SERVICE_KEY) {
    if (!warnedSecret) {
      console.warn(
        "[settings] 没配 SETTINGS_SECRET / SESSION_SECRET，加密密钥从 SUPABASE_SERVICE_ROLE_KEY 派生；" +
          "想以后换这把钥匙又不丢已存的密钥，现在就配 SETTINGS_SECRET。",
      );
      warnedSecret = true;
    }
    return createHash("sha256").update(`olysad-relay-settings:${SUPABASE_SERVICE_KEY}`).digest();
  }
  // 连 Supabase 都没配：加密了也存不进去，给个稳定值免得抛异常
  return createHash("sha256").update("olysad-relay-settings:noop").digest();
}

/** 密文格式：v1:<iv base64>:<tag base64>:<正文 base64>；带版本号方便以后换算法 */
export function encryptValue(plain: string): string {
  const iv = randomBytes(12); // GCM 推荐 12 字节
  const cipher = createCipheriv("aes-256-gcm", settingsSecret(), iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${body.toString("base64")}`;
}

/** 解密；不是自己格式的一律当解密失败返回 null（不抛） */
export function decryptValue(stored: string): string | null {
  const parts = stored.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  try {
    const iv = Buffer.from(parts[1]!, "base64");
    const tag = Buffer.from(parts[2]!, "base64");
    const body = Buffer.from(parts[3]!, "base64");
    const decipher = createDecipheriv("aes-256-gcm", settingsSecret(), iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(body), decipher.final()]);
    return plain.toString("utf8");
  } catch {
    // GCM 校验失败 = 密文被改过或换了钥匙
    return null;
  }
}

/* ---------------- 读写 ---------------- */

/**
 * 读原始 value（不区分是否加密）。读不到 / 读库失败都返回 null，不抛：
 * 上游密钥读不到只是「账单查不了」，不该把整个转发或控制台拖垮。
 */
export async function getSetting(key: string): Promise<string | null> {
  if (!statsEnabled()) return null;
  try {
    const { data, error } = await adminClient()
      .from("relay_settings")
      .select("value")
      .eq("key", key)
      .maybeSingle();
    if (error) {
      console.error(`[settings] 读 ${key} 失败:`, error.message);
      return null;
    }
    return (data?.value as string | null) ?? null;
  } catch (e) {
    console.error(`[settings] 读 ${key} 出错:`, (e as Error).message);
    return null;
  }
}

/** 写一项。空串表示删除这一项（回落到默认 / 未配置） */
export async function setSetting(key: string, value: string | null): Promise<void> {
  if (!statsEnabled()) throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 未配置");
  const v = typeof value === "string" ? value.trim() : "";
  if (!v) {
    const { error } = await adminClient().from("relay_settings").delete().eq("key", key);
    if (error) throw new Error(error.message);
    return;
  }
  const stored = SECRET_KEYS.has(key) ? encryptValue(v) : v;
  const { error } = await adminClient()
    .from("relay_settings")
    .upsert({ key, value: stored, updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) throw new Error(error.message);
}

/** 读一项明文设置：加密存的自动解出来；解不开当没有 */
export async function getSecret(key: string): Promise<string | null> {
  const raw = await getSetting(key);
  if (!raw) return null;
  if (!SECRET_KEYS.has(key)) return raw;
  return decryptValue(raw);
}

/* ---------------- 上游密钥 ---------------- */

/*
 * 环境变量 AIHUBMIX_API_KEY 只当「一次性迁移种子」：
 * 库里第一次读不到时，如果环境变量还有值，就加密写进库，然后照常用它。
 * 下一次读到的就是库里的了——之后改密钥只在后台改，跟环境变量无关。
 *
 * 用一次性标记（每进程）避免同一个请求里反复回库尝试迁移。
 */
let seedTried = false;

async function seedFromEnvOnce(): Promise<string | null> {
  if (seedTried) return null;
  seedTried = true;
  const fromEnv = (process.env.AIHUBMIX_API_KEY ?? "").trim();
  if (!fromEnv) return null;
  try {
    await setSetting(SETTING_KEYS.upstreamKey, fromEnv);
    console.log("[settings] 已把环境变量 AIHUBMIX_API_KEY 加密写入 relay_settings，之后只读数据库");
    return fromEnv;
  } catch (e) {
    console.error("[settings] 环境变量里的上游密钥写入数据库失败:", (e as Error).message);
    // 写不进去也别把密钥丢了：本次先用着，下次再试试
    seedTried = false;
    return fromEnv;
  }
}

/**
 * 上游密钥。只读数据库；读失败 / 没配返回 null，不抛。
 * 调用方拿到 null 就当「账单功能没配」，不要重试、不要崩。
 */
export async function getUpstreamKey(): Promise<string | null> {
  const stored = await getSecret(SETTING_KEYS.upstreamKey);
  if (stored) return stored;
  return seedFromEnvOnce();
}

/** 管理员改上游密钥（自动加密）。传空串 = 清除 */
export async function setUpstreamKey(value: string | null): Promise<void> {
  await setSetting(SETTING_KEYS.upstreamKey, value);
}

/** 上游密钥有没有配；只在要展示状态的地方用，不返回明文 */
export async function upstreamKeyConfigured(): Promise<boolean> {
  return Boolean(await getUpstreamKey());
}

/* ---------------- 单价数据源 ---------------- */

/**
 * 默认数据源：llm24.net 的 AIHubMix 供应商页。
 *
 * 为什么不是 AIHubMix 官方：官方 /v1/models **不返回价格**（README 记过），
 * 现有这 535 条单价本来就是人工从 llm24 抄的，所以自动刷新的来源就是它。
 * 第三方页面结构会变，所以抓取侧有一堆兜底（见 lib/priceSync.ts）。
 */
export const DEFAULT_PRICING_SOURCE = "https://llm24.net/provider/aihubmix";

/**
 * 单价数据源地址。库里有就用库里的，没配回落到默认值。
 * **明码存储**：它不是秘密，而且管理员要能看见自己配的是什么。
 *
 * 注意：这个值最终会被服务端 `fetch`，所以写入前必须过 priceSync 的 URL 校验
 * （只允许 https、禁止私网），否则就是一个 SSRF 入口。校验放在价格模块里，
 * 因为「什么样的地址能抓」跟这个设置项的语义是同一件事。
 */
export async function getPricingSourceUrl(): Promise<string> {
  const stored = (await getSetting(SETTING_KEYS.pricingSourceUrl))?.trim();
  return stored || DEFAULT_PRICING_SOURCE;
}

/** 保存数据源地址。传空串 = 回落到默认值（删掉这一行） */
export async function setPricingSourceUrl(value: string | null): Promise<void> {
  await setSetting(SETTING_KEYS.pricingSourceUrl, value);
}

/* ---------------- 充值服务费阶梯 ---------------- */

/**
 * 服务费阶梯表的**原始字符串**（JSON）。
 * 解析和默认值都在 lib/serviceFee.ts：那边才是「阶梯长什么样」的定义方，
 * 这里只负责存取，免得 settings.ts 把计算逻辑也揽进来。
 *
 * 明码存：不是秘密，管理员要能看见自己配的是什么。
 */
export async function getServiceFeeTiersRaw(): Promise<string | null> {
  return getSetting(SETTING_KEYS.serviceFeeTiers);
}

/** 保存阶梯表原始字符串。传空串 = 删掉这一行（回落到默认阶梯） */
export async function setServiceFeeTiersRaw(value: string | null): Promise<void> {
  await setSetting(SETTING_KEYS.serviceFeeTiers, value);
}

/* ---------------- 爱发电充值配置 ---------------- */

/**
 * 爱发电开放 API 的凭据与开关。
 *
 * 全部存 relay_settings（key/value 一张表），**不读任何环境变量**：
 * 管理员在 /admin「收费管理」里填一次就生效，改凭据不用重新部署。
 * token 加密存库（见 SECRET_KEYS），user_id 明码（后台要回显完整值核对）。
 *
 * 默认开启：保存了 user_id + token 就可下单；没保存时下单接口会按「未配置」拒绝。
 */
export interface AfdianSettings {
  /** 创作者 user_id；未配置为 null */
  userId: string | null;
  /** 开放 API Token（解密后）；未配置 / 解不开为 null */
  token: string | null;
  /** 充值入口是否开启 */
  enabled: boolean;
}

/** 没配过开关时的默认值：开启（配好凭据即可用） */
const DEFAULT_AFDIAN_ENABLED = true;

/** 读爱发电配置（含解密后的 token）。只给服务端用，**绝不能原样回给前端**。 */
export async function getAfdianSettings(): Promise<AfdianSettings> {
  const userId = (await getSetting(SETTING_KEYS.afdianUserId))?.trim() || null;
  const token = await getSecret(SETTING_KEYS.afdianToken);
  const enabledRaw = (await getSetting(SETTING_KEYS.afdianEnabled))?.trim();
  return {
    userId,
    token,
    enabled: enabledRaw == null ? DEFAULT_AFDIAN_ENABLED : enabledRaw === "1",
  };
}

/**
 * 管理员改爱发电配置。字段不传 = 不动；传空串 = 清除。
 * token 传空串表示清除（不是「保持原值」——要保持就别传这个字段）。
 */
export async function setAfdianSettings(input: {
  userId?: string | null;
  token?: string | null;
  enabled?: boolean;
}): Promise<void> {
  if (input.userId !== undefined) await setSetting(SETTING_KEYS.afdianUserId, input.userId);
  if (input.token !== undefined) await setSetting(SETTING_KEYS.afdianToken, input.token);
  if (input.enabled !== undefined) await setSetting(SETTING_KEYS.afdianEnabled, input.enabled ? "1" : "0");
}

/** 凭据是否配齐（user_id + token 都有）；不返回明文 */
export async function afdianConfigured(): Promise<boolean> {
  const s = await getAfdianSettings();
  return Boolean(s.userId && s.token);
}

/* ---------------- 给后台展示用 ---------------- */

export interface SecretView {
  configured: boolean;
  /** 打码预览，如 "sk-ZV…E1F9"；未配置为 null。前端只能看到这个 */
  preview: string | null;
  updated_at: string | null;
}

export interface SettingsSummary {
  upstream_key: SecretView;
  /** 单价数据源（明码，管理员可见） */
  pricing_source: {
    url: string;
    /** true = 用的是默认值，库里没单独配过 */
    is_default: boolean;
  };
  /** 充值服务费阶梯（明码，管理员可见）。解析和默认值在 lib/serviceFee.ts */
  service_fee: {
    tiers: ServiceFeeTier[];
    /** true = 用的是默认阶梯，库里没单独配过 */
    is_default: boolean;
  };
  /** 爱发电充值配置。token 只有打码预览，user_id 完整回显（不是秘密） */
  afdian: {
    user_id: string | null;
    token: SecretView;
    enabled: boolean;
    /** user_id 和 token 是否都配齐 */
    configured: boolean;
  };
}

/** 密钥打码：只露头尾，够辨认是哪把，又没法直接拿去用 */
export function maskSecret(secret: string | null | undefined): string | null {
  if (!secret) return null;
  if (secret.length <= 8) return "••••";
  return `${secret.slice(0, 4)}…${secret.slice(-4)}`;
}

async function secretView(key: string): Promise<SecretView> {
  const plain = await getSecret(key);
  let updatedAt: string | null = null;
  if (plain && statsEnabled()) {
    try {
      const { data } = await adminClient()
        .from("relay_settings")
        .select("updated_at")
        .eq("key", key)
        .maybeSingle();
      updatedAt = (data?.updated_at as string | undefined) ?? null;
    } catch {
      /* 时间拿不到不影响状态展示 */
    }
  }
  return { configured: Boolean(plain), preview: maskSecret(plain), updated_at: updatedAt };
}

/** 后台设置页要的整包状态，永远不含明文 */
export async function settingsSummary(): Promise<SettingsSummary> {
  const upstream = await secretView(SETTING_KEYS.upstreamKey);
  const configured = await getSetting(SETTING_KEYS.pricingSourceUrl);
  const feeRaw = await getSetting(SETTING_KEYS.serviceFeeTiers);
  const fee = parseTiersFromStorage(feeRaw);
  const afdianToken = await secretView(SETTING_KEYS.afdianToken);
  const afdianUserId = (await getSetting(SETTING_KEYS.afdianUserId))?.trim() || null;
  const afdianEnabledRaw = (await getSetting(SETTING_KEYS.afdianEnabled))?.trim();
  const afdianEnabled = afdianEnabledRaw == null ? true : afdianEnabledRaw === "1";
  return {
    upstream_key: upstream,
    pricing_source: {
      url: configured?.trim() || DEFAULT_PRICING_SOURCE,
      is_default: !configured?.trim(),
    },
    service_fee: { tiers: fee.tiers, is_default: fee.isDefault },
    afdian: {
      user_id: afdianUserId,
      token: afdianToken,
      enabled: afdianEnabled,
      configured: Boolean(afdianUserId && afdianToken.configured),
    },
  };
}
