import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { adminClient } from "./supabase";
import {
  AIHUBMIX_BILLING_HDR,
  CHARGE_INITIAL,
  SUPABASE_SERVICE_KEY,
  statsEnabled,
} from "./config";

/**
 * 站点设置：存在 relay_settings（key/value 两列）。
 *
 * 上游 AIHubMix 密钥是「全站共用的一把」，改了要立刻对所有人生效，
 * 所以它不该放环境变量（改一次要重新部署），而是放库里由管理员在后台改。
 *
 * 敏感值（密钥）用 AES-256-GCM 加密后再进库：
 * 数据库备份、误贴日志、Supabase 表格页里看到的都是密文。
 * 加密密钥来自 SETTINGS_SECRET，没配时从 SESSION_SECRET 派生并告警。
 */

/** 会用到 settings 的键名集中在这，避免各处拼字符串拼错 */
export const SETTING_KEYS = {
  /** 上游 AIHubMix 密钥（加密存储） */
  upstreamKey: "aihubmix_api_key",
  /** 上游 billing 接口的额外头，如 "X-Relay-Token: xxx"（加密存储） */
  billingHeader: "aihubmix_billing_header",
  /** 流水表还没有任何记录时的初始充值额（美元，明文） */
  chargeInitial: "charge_initial",
} as const;

/** 要加密存储的键；其余按明文存 */
const SECRET_KEYS = new Set<string>([SETTING_KEYS.upstreamKey, SETTING_KEYS.billingHeader]);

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
 * 上游 AIHubMix 密钥。只读数据库；读失败 / 没配返回 null，不抛。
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

/**
 * 上游 billing 接口的额外头。库里有就用库里的，
 * 没有就用环境变量兜底（老部署配过），两处都空就是不需要额外头。
 */
export async function getBillingHeader(): Promise<string> {
  const stored = await getSecret(SETTING_KEYS.billingHeader);
  return stored || AIHUBMIX_BILLING_HDR || "";
}

/** 初始充值额：库里有就用库里的，否则用环境变量（默认 20） */
export async function getChargeInitial(): Promise<number> {
  const stored = await getSetting(SETTING_KEYS.chargeInitial);
  const n = stored == null ? NaN : Number(stored);
  if (Number.isFinite(n)) return n;
  return CHARGE_INITIAL;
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
  billing_header: SecretView;
  charge_initial: { value: string | null };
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
  const [upstream, header, charge] = await Promise.all([
    secretView(SETTING_KEYS.upstreamKey),
    secretView(SETTING_KEYS.billingHeader),
    getSetting(SETTING_KEYS.chargeInitial),
  ]);
  return {
    upstream_key: upstream,
    billing_header: header,
    charge_initial: { value: charge },
  };
}
