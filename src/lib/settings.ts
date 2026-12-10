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
  /** 可信 IP 的取法：cloudflare / vercel / direct / none（明码；未配置或非法一样落到 none，见 getIpTrustMode） */
  ipTrustMode: "ip_trust_mode",
  /** Cloudflare 注入的共享密钥，用来判定「请求确实经过了 CF」（加密存储，见 SECRET_KEYS） */
  originVerifyKey: "origin_verify_key",
  /**
   * 联网搜索的 API Key（DeepSeek Search，加密存储，后台只回打码）。
   *
   * 2026-12-06 新增。这笔钱**由站长承担**（不进用户额度），所以必须登记进 SECRET_KEYS：
   * 漏登记不会报错，只会静悄悄地明文落库——那正是 PITFALLS 记过的坑。
   */
  webSearchKey: "web_search_key",
  /**
   * 图片存储（Cloudflare R2）的五个配置项，2026-12-06 新增。
   *
   * 用户明确要求「新增配置一律放管理面板，别逼着去 Vercel 改环境变量」，
   * 所以它们的主来源是 relay_settings；环境变量 `R2_*` 只做兜底
   * （读取优先级：面板值 → 环境变量 → 没有 = 整个图片存储关闭）。
   *
   * 前四个明码存（管理员要能看见自己配的是什么，access key id 本身也不是秘密）；
   * **只有 secret 登记进 SECRET_KEYS**——漏登记不会报错，只会静悄悄地明文落库，
   * 正是 PITFALLS 记过的坑。
   */
  r2AccountId: "r2_account_id",
  r2Bucket: "r2_bucket",
  /** 自定义 endpoint；没配时按 account id 拼默认值（见 lib/r2.ts） */
  r2Endpoint: "r2_endpoint",
  r2AccessKeyId: "r2_access_key_id",
  /** S3 secret（加密存储，读取一律走 getSecret） */
  r2SecretKey: "r2_secret_key",
  /**
   * Waffo Pancake Webhook 验签公钥（PEM，明码存）。2026-12-10 新增。
   *
   * 公开信息：公钥只能**验**签，泄漏它伪造不了任何请求（私钥仍在 Waffo 手里）。
   * 所以不登记进 SECRET_KEYS——登记了反而让管理员读不回来、没法核对页面上的键对不对。
   *
   * ⚠️ **这是旧键，2026-12-10 拆成下面两个按环境分开的键**（W1）。它现在只剩一个身份：
   * 「Test 那把的历史存放处」。拆键时库里已有的那一把实测就是 Test 的公钥，
   * 所以 `getWaffoWebhookPublicKey("test")` 在新键没配时会回退到它；
   * **prod 永不回退**（回退就等于把 Test 的钥匙当正式环境用，正是 W1 要修的错）。
   * 它**不进** SETTING_KEYS 之外任何地方，也不出现在 API 响应里，只以布尔形式露脸。
   * 保留这个常量只是为了别让老数据变成孤儿，键名不能改——改了就读不到了。
   */
  waffoWebhookPublicKey: "waffo_webhook_public_key",
  /**
   * Waffo Webhook 验签公钥 · Test 环境（PEM，明码存）。2026-12-10 拆键（W1）。
   *
   * **为什么必须拆成两个键**：Waffo 的 Test 与 Production 是**两套平台级密钥**
   * （所有店铺各共用一把，见 docs/future/WAFFO.md「环境是两套平台级公钥」）。
   * 单键方案下真实付款（`prod` 环境推送）用 Test 的公钥验签必然失败，
   * 表现是「钱付了、事件进不来」，而且验签逻辑看起来完全正确、无从下手。
   *
   * **为什么不把两把拼成一个字符串再挨个试**：验签时「试哪一把」本身就是安全判断——
   * 拿 Test 的钥匙放行一条声称来自 Prod 的请求（或反过来），等于让一个环境的密钥
   * 替另一个环境背书。选钥规则必须按环境显式确定，不能靠拼接蒙。
   *
   * 明码存、不登记 SECRET_KEYS：公钥只能验签，伪造不了请求，管理员还要能读回来核对
   * 「面板上填的是不是 Test 那一把」——配错的表现是验签恒失败，只能靠人眼比对。
   */
  waffoWebhookPublicKeyTest: "waffo_webhook_public_key_test",
  /** Waffo Webhook 验签公钥 · Production 环境（PEM，明码存）。理由见上面 Test 那个键 */
  waffoWebhookPublicKeyProd: "waffo_webhook_public_key_prod",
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
 *
 * origin_verify_key 同理：它是一把「只有 CF 和本站知道」的共享密钥，
 * 谁能读到它谁就能伪造「我来自 CF」让 IP 桶信任伪造的 CF-Connecting-IP，
 * 所以必须密文落库 —— 漏登记不会报错，只会静悄悄地明文入库，正是 PITFALLS 记过的坑。
 *
 * r2_secret_key（2026-12-06）是 S3 签名的私钥：拿到它 + access key id 就能
 * 任意读写整个桶（所有用户的聊天图）。它和 access key id 是一对，
 * 但只有 secret 是秘密——登记这里，读的时候必须走 getSecret（getSetting 拿到的是密文）。
 *
 * Waffo 的两把 webhook 公钥**故意不在**这里：公钥是公开信息，只能验签、伪造不了请求
 * （私钥在 Waffo 手里）。登记成密文反而有害——管理员在后台读回来核对「填的是哪一把」
 * 是排查验签失败的唯一手段，加密之后连这个手段都没了。见 SETTING_KEYS 里那两个键。
 */
const SECRET_KEYS = new Set<string>([
  SETTING_KEYS.upstreamKey,
  CUSTOM_HEADERS_KEY,
  SETTING_KEYS.afdianToken,
  SETTING_KEYS.originVerifyKey,
  SETTING_KEYS.webSearchKey,
  SETTING_KEYS.r2SecretKey,
]);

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

/* ---------------- 内存缓存 ---------------- */

/**
 * 设置项的内存缓存。
 *
 * 为什么要有：转发链路每个请求都要读两项设置——上游密钥（getUpstreamKey）和
 * 自定义请求头（lib/headers 的 getCustomHeaders）。不加缓存时这两项 = 两次串行
 * 查 relay_settings + 两次 AES-GCM 解密，全都压在「把请求转给上游之前」的路上，
 * 白白抬高了首字节延迟；而这两项一小时也未必改一次，是典型的读多写极少的配置。
 *
 * 为什么是 60 秒：多实例部署（Vercel 每个实例各有一份内存）时，实例之间没法
 * 互相通知失效，只能靠 TTL 兜底。60 秒 = 「后台改完到所有实例都看到新值」的
 * 最坏延迟：够短，改错了很快能纠正；又够长，绝大多数请求直接吃内存。
 * 对比 lib/pricing.ts 的 5 分钟：那边一次要翻全表、错了代价更大，所以给得长；
 * 这边是单个小值，可以承受更短的 TTL。
 *
 * 代价（明说）：**绕过本进程 setSetting 的改动**（直接 SQL 改表、在别的实例后台改）
 * 本实例最多 60 秒内仍读旧值。所以后台保存一律走 setSetting，它会主动失效缓存。
 * 想立刻强刷：调 invalidateSetting / invalidateAllSettings，或者等 TTL。
 */
const SETTINGS_CACHE_MS = 60_000;

/** 一条缓存：什么时候存的 + 值。原始 value 和「解密后的明文」共用这个结构 */
type CacheEntry = { at: number; value: string | null };

/** 解密结果的缓存条目：额外记住「是由哪份密文解出来的」，防两层 TTL 错位 */
type SecretCacheEntry = CacheEntry & { raw: string };

/** key → 原始 value（不区分是否加密），null 表示库里确实没有这一项 */
const rawCache = new Map<string, CacheEntry | SecretCacheEntry>();

/** "secret:" + key → 解密后的明文，免得每请求都做一次 GCM 解密 */
const SECRET_PREFIX = "secret:";

/** 读缓存：过期当没有。过期条目留着不删（会被覆盖），省一次 delete */
function cacheGet(key: string): CacheEntry | null {
  const hit = rawCache.get(key) as CacheEntry | undefined;
  if (!hit) return null;
  if (Date.now() - hit.at < SETTINGS_CACHE_MS) return hit;
  return null;
}

/** 丢掉某一项的缓存（含它的解密结果）。写入成功后必须调，否则 TTL 内读到的还是旧值 */
export function invalidateSetting(key: string): void {
  rawCache.delete(key);
  rawCache.delete(SECRET_PREFIX + key);
}

/** 丢掉全部缓存。用于一次改一批、或怀疑进程内状态跟库不一致时强制重读 */
export function invalidateAllSettings(): void {
  rawCache.clear();
}

/* ---------------- 读写 ---------------- */

/**
 * 回库读一次原始 value。ok=false 表示「读失败」，跟「库里没有（value=null）」区分开：
 * 只有后者能写进缓存。
 */
async function fetchSetting(key: string): Promise<{ ok: boolean; value: string | null }> {
  try {
    const { data, error } = await adminClient()
      .from("relay_settings")
      .select("value")
      .eq("key", key)
      .maybeSingle();
    if (error) {
      console.error(`[settings] 读 ${key} 失败:`, error.message);
      return { ok: false, value: null };
    }
    return { ok: true, value: (data?.value as string | null) ?? null };
  } catch (e) {
    console.error(`[settings] 读 ${key} 出错:`, (e as Error).message);
    return { ok: false, value: null };
  }
}

/**
 * 读原始 value（不区分是否加密）。读不到 / 读库失败都返回 null，不抛：
 * 上游密钥读不到只是「账单查不了」，不该把整个转发或控制台拖垮。
 *
 * 带 60 秒内存缓存（见上面 SETTINGS_CACHE_MS）。
 */
export async function getSetting(key: string): Promise<string | null> {
  // 没配 Supabase：本来就不查库，直接返回 null，**绝不缓存**——
  // 否则环境变量补上之后，cached null 会让它 60 秒内看着像「没配」。
  if (!statsEnabled()) return null;

  const hit = cacheGet(key);
  if (hit) return hit.value;

  const r = await fetchSetting(key);
  /*
   * 失败**不写缓存**：读库失败是暂时状态（网络抖动、库在维护、表还没建），
   * 把它当成「确实没配」缓存 60 秒，会让上游密钥整整一分钟读成 null，
   * 转发链路就会误判成「账单没配」、控制台状态也会闪。宁可下次请求再打一次库。
   */
  if (!r.ok) return null; // 已有旧缓存也不动：让它按自己的 TTL 自然过期
  rawCache.set(key, { at: Date.now(), value: r.value });
  return r.value;
}

/** 写一项。空串表示删除这一项（回落到默认 / 未配置） */
export async function setSetting(key: string, value: string | null): Promise<void> {
  if (!statsEnabled()) throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 未配置");
  const v = typeof value === "string" ? value.trim() : "";
  if (!v) {
    const { error } = await adminClient().from("relay_settings").delete().eq("key", key);
    if (error) throw new Error(error.message);
    invalidateSetting(key);
    return;
  }
  const stored = SECRET_KEYS.has(key) ? encryptValue(v) : v;
  const { error } = await adminClient()
    .from("relay_settings")
    .upsert({ key, value: stored, updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) throw new Error(error.message);
  /*
   * 失效放在写**成功之后**：写失败上面已经抛了，缓存保持原样，跟库里的事实一致。
   * 不能只靠 TTL 兜底——管理员保存完再刷新后台，看到还是旧值会以为没存上。
   */
  invalidateSetting(key);
}

/** 读一项明文设置：加密存的自动解出来；解不开当没有 */
export async function getSecret(key: string): Promise<string | null> {
  const raw = await getSetting(key);
  if (!raw) return null;
  if (!SECRET_KEYS.has(key)) return raw;
  /*
   * 解密结果单独缓存一层：GCM 解密虽然是纯 CPU，但同样是每请求一次的同步开销，
   * 转发链路上没必要重复做。
   *
   * 只认「密文没变」的缓存：把缓存里那份明文绑在**本次读到的 raw** 上。
   * 两层各有自己的 TTL，光靠 invalidateSetting 保证不了先后顺序，
   * 绑上 raw 之后，无论哪层先过期，密文一变就必然重解，不会出现
   * 「库里换了密钥、转发还拿着旧明文」这种最难查的错。
   */
  const cacheKey = SECRET_PREFIX + key;
  const hit = cacheGet(cacheKey) as SecretCacheEntry | null;
  if (hit && hit.raw === raw) return hit.value;
  const plain = decryptValue(raw);
  rawCache.set(cacheKey, { at: Date.now(), value: plain, raw });
  return plain;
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

/* ---------------- 可信 IP 配置 ---------------- */

/**
 * 可信 IP 取法的四种取值。
 *
 * 为什么要显式声明「信哪个头」，而不是让 clientIp() 自己猜：
 * 前置 Cloudflare 之后，X-Forwarded-For 首段变成了 CF 节点 IP（同一台机器两次请求
 * 还是不同节点），拿它做登录限流会让「一桶」变成「无数桶」—— 爆破防护直接失效。
 * 但反过来，直接无脑信 CF-Connecting-IP 也不行：从 Vercel 默认域名绕过 CF 直连时，
 * 那个头根本不存在，而这时唯一真实的来源是 XFF。所以「信谁」必须由部署形态决定，
 * 不能靠代码猜。
 *
 * 代价（明说）：配置错了就是错的。比如实际走 CF 却配成 vercel，限流又会退回到按
 * 节点 IP 计数；实际没 CF 却配成 cloudflare 且配了 origin_verify_key，会导致
 * 密钥校验不过、整体降级走 XFF。所以这个值要在后台按部署实况设置，改部署形态要同步改它。
 */
export type IpTrustMode = "cloudflare" | "vercel" | "direct" | "none";

/** 合法取值全集，按「从保守到信任」之外的固定顺序列出，供后台下拉和校验共用 */
export const IP_TRUST_MODES: readonly IpTrustMode[] = ["cloudflare", "vercel", "direct", "none"];

/**
 * 把库里的原始字符串解析成生效模式。纯函数、无 I/O，方便单测和调用方复用。
 *
 * **非法 / 未配置 / 空白一律 → "none"（fail-closed，等于关掉 IP 桶）**。
 * 这是有意为之，不是偷懒：宁可登录只剩全局限流，也不能因为「配置写错了」「表里被塞了
 * 乱码」就退回某个宽松模式去相信一个可以随便伪造的头。不做大小写宽松、不做 trim 之外的
 * 猜测、也不给默认值 —— "none" 就是安全侧的默认值。
 */
export function parseIpTrustMode(raw: string | null | undefined): IpTrustMode {
  const v = (raw ?? "").trim();
  return (IP_TRUST_MODES as readonly string[]).includes(v) ? (v as IpTrustMode) : "none";
}

/**
 * 当前生效的可信 IP 模式。读不到（没配 Supabase / 读库失败 / 表里没有）一律返回 "none"，不抛：
 * 它挂在请求路径上（clientIp → resolveClientIp），那里不允许因为一个配置项把请求打挂。
 *
 * 走 getSetting，所以带 60 秒内存缓存 —— 每个请求都要读的模式值，不值得每请求查一次库。
 */
export async function getIpTrustMode(): Promise<IpTrustMode> {
  return parseIpTrustMode(await getSetting(SETTING_KEYS.ipTrustMode));
}

/**
 * 管理员改可信 IP 模式。非法值**抛错**（让调用方有回 400 的机会），而不是悄悄写成 none：
 * 后台点保存后「看起来存上了、其实是关掉了限流」是最难查的一类故障。
 *
 * 传 null / 空串 = 清除这一项（回落到未配置，也就是 none）。
 */
export async function setIpTrustMode(mode: string | null): Promise<void> {
  const raw = (mode ?? "").trim();
  if (!raw) {
    await setSetting(SETTING_KEYS.ipTrustMode, null);
    return;
  }
  if (!(IP_TRUST_MODES as readonly string[]).includes(raw)) {
    throw new Error(`ip_trust_mode 非法：${raw}（可选 ${IP_TRUST_MODES.join(" / ")}）`);
  }
  await setSetting(SETTING_KEYS.ipTrustMode, raw);
}

/**
 * Cloudflare 注入的共享密钥（解密后的明文）。未配置 / 解不开返回 null，不抛。
 *
 * 它只用来做一次相等比较：请求头里的值 == 这里的值，才认为「这个请求确实经过了 CF」。
 * 所以调用方拿到的明文**绝不能回给前端、不能进日志、不能进审计 detail**，
 * 需要展示「配没配」时一律用 settingsSummary().ip_trust.origin_key_configured。
 */
export async function getOriginVerifyKey(): Promise<string | null> {
  return getSecret(SETTING_KEYS.originVerifyKey);
}

/**
 * 管理员改 CF 共享密钥（自动加密，见 SECRET_KEYS）。传空串 = 清除，
 * 清除后 clientIp 不再做密钥校验，cloudflare 模式会整体退回按 XFF 取 IP（有意降级，见 clientIp）。
 */
export async function setOriginVerifyKey(value: string | null): Promise<void> {
  await setSetting(SETTING_KEYS.originVerifyKey, value);
}

/* ---------------- 图片存储（Cloudflare R2）配置 ---------------- */

/**
 * R2 的五个配置项合并后的结果（已解密、已应用「面板 → 环境变量」优先级）。
 *
 * **这是服务端内部类型**，`secretKey` 是明文：绝不能回给前端、
 * 不能进日志、不能进审计 detail。后台要看「配没配」走 `r2SettingsSummary`。
 */
export interface R2Settings {
  accountId: string;
  bucket: string;
  /** 已去掉结尾 `/` 的地址；`https://<account>.r2.cloudflarestorage.com` */
  endpoint: string;
  accessKeyId: string;
  secretKey: string;
  /** 每一项是「面板里配的」还是「读的环境变量」——后台提示用，不含值 */
  source: {
    accountId: R2SettingSource;
    bucket: R2SettingSource;
    endpoint: R2SettingSource;
    accessKeyId: R2SettingSource;
    secretKey: R2SettingSource;
  };
}

/** 一项配置的来源。`none` = 面板和环境变量都没有 */
export type R2SettingSource = "panel" | "env" | "none";

/** 面板键 → 环境变量名。**优先级就是这里的顺序：先面板、后 env**（见 readR2Item） */
const R2_ENV_NAMES: Readonly<Record<keyof Omit<R2Settings, "source">, string>> = {
  accountId: "R2_ACCOUNT_ID",
  bucket: "R2_BUCKET",
  endpoint: "R2_ENDPOINT",
  accessKeyId: "R2_ACCESS_KEY_ID",
  secretKey: "R2_SECRET_ACCESS_KEY",
};

/**
 * 读一项：**面板值 → 环境变量 → 空**。
 *
 * 为什么面板优先：用户明确要求新增配置放管理面板（改一次不用重新部署），
 * 环境变量只是「没跑管理面板就先配着」的兜底。反过来优先环境变量的话，
 * 面板上填了也不生效，管理员会以为是没保存。
 *
 * secret 必须用 `getSecret`：它才会解密。用 `getSetting` 拿到的是
 * `v1:iv:tag:body` 那串密文，拿去签名会得到 403，而且看起来像「凭据错了」。
 */
async function readR2Item(
  key: string,
  envName: string,
  secret = false,
): Promise<{ value: string; source: R2SettingSource }> {
  const panel = (secret ? await getSecret(key) : await getSetting(key))?.trim();
  if (panel) return { value: panel, source: "panel" };
  /*
   * 环境变量要自己 trim：Vercel 上粘贴时常带换行，而签名的密钥里多一个 `\n`
   * 就是另一个密钥——症状是恒定的 403，非常难查。
   */
  const env = (process.env[envName] ?? "").trim();
  if (env) return { value: env, source: "env" };
  return { value: "", source: "none" };
}

/**
 * 读 R2 的全部配置（不判「配没配」，那个由 `getR2Configured` 决定）。
 *
 * endpoint 没配时按 account id 拼默认值——这是 Cloudflare 公开的固定规则，
 * 不算猜（见 lib/r2.ts 文件头第 1 条）。account id 也没有就留空，交给配置判定。
 */
export async function getR2Settings(): Promise<R2Settings> {
  const [accountId, bucket, endpointRaw, accessKeyId, secretKey] = await Promise.all([
    readR2Item(SETTING_KEYS.r2AccountId, R2_ENV_NAMES.accountId),
    readR2Item(SETTING_KEYS.r2Bucket, R2_ENV_NAMES.bucket),
    readR2Item(SETTING_KEYS.r2Endpoint, R2_ENV_NAMES.endpoint),
    readR2Item(SETTING_KEYS.r2AccessKeyId, R2_ENV_NAMES.accessKeyId),
    readR2Item(SETTING_KEYS.r2SecretKey, R2_ENV_NAMES.secretKey, true),
  ]);

  const endpoint = (endpointRaw.value || (accountId.value ? `https://${accountId.value}.r2.cloudflarestorage.com` : ""))
    .replace(/\/+$/, "");

  return {
    accountId: accountId.value,
    bucket: bucket.value,
    endpoint,
    accessKeyId: accessKeyId.value,
    secretKey: secretKey.value,
    source: {
      accountId: accountId.source,
      bucket: bucket.source,
      endpoint: endpointRaw.source,
      accessKeyId: accessKeyId.source,
      secretKey: secretKey.source,
    },
  };
}

/**
 * 四项必填（account_id / bucket / access_key_id / secret_key）齐全才为 true。
 *
 * **缺一项就整体关闭**（fail-closed），和 `statsEnabled()` 同款：
 * 配了一半去发请求，得到的是一个「看起来配好了、其实一直 403」的状态，
 * 比明确「没配、历史图退回 `[N 张图片]`」难查得多。
 *
 * endpoint 不参与判定：没填会按 account id 拼默认值，填了才用填的。
 */
export async function getR2Configured(): Promise<boolean> {
  const s = await getR2Settings();
  return Boolean(s.accountId && s.bucket && s.accessKeyId && s.secretKey && s.endpoint);
}

/**
 * 管理员改 R2 配置。字段不传 = 不动；传空串 = 清除这一项。
 *
 * `secretKey` 走 `setSetting` 即可：是否加密由 `SECRET_KEYS` 决定，
 * 登记过就会自动加密，不在这里手动区分。
 */
export async function setR2Settings(input: {
  accountId?: string | null;
  bucket?: string | null;
  endpoint?: string | null;
  accessKeyId?: string | null;
  secretKey?: string | null;
}): Promise<void> {
  if (input.accountId !== undefined) await setSetting(SETTING_KEYS.r2AccountId, input.accountId);
  if (input.bucket !== undefined) await setSetting(SETTING_KEYS.r2Bucket, input.bucket);
  if (input.endpoint !== undefined) await setSetting(SETTING_KEYS.r2Endpoint, input.endpoint);
  if (input.accessKeyId !== undefined) await setSetting(SETTING_KEYS.r2AccessKeyId, input.accessKeyId);
  if (input.secretKey !== undefined) await setSetting(SETTING_KEYS.r2SecretKey, input.secretKey);
}

/**
 * 后台展示用的 R2 状态：**永远不含明文**，也不含 secret 的打码预览。
 *
 * 为什么 secret 连打码预览都不给：R2 的 secret 只有 32 个随机字符，
 * 露头尾 8 个字符对暴力猜测是有意义的帮助；而这里「配没配」已经完全够用。
 * （和上游密钥不同：那把是 `sk-` 开头的长串，打码预览能帮管理员认出是哪一把。）
 */
export interface R2SettingsView {
  /** 四项必填齐全（和 `r2Configured()` 同一个判定） */
  configured: boolean;
  account_id: string | null;
  bucket: string | null;
  /** 生效的 endpoint（可能是按 account id 拼出来的默认值） */
  endpoint: string | null;
  access_key_id: string | null;
  secret: { configured: boolean };
  /** 每一项的值从哪来，后台据此提示「这是环境变量兜底的」 */
  source: R2Settings["source"];
}

export async function r2SettingsView(): Promise<R2SettingsView> {
  const s = await getR2Settings();
  return {
    configured: await getR2Configured(),
    account_id: s.accountId || null,
    bucket: s.bucket || null,
    endpoint: s.endpoint || null,
    access_key_id: s.accessKeyId || null,
    secret: { configured: Boolean(s.secretKey) },
    source: s.source,
  };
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
  /**
   * 联网搜索凭据（2026-12-06）。只有打码预览，绝不回明文。
   *
   * 这笔钱由**站长**承担（搜索费不进用户额度），所以后台必须能看见「配没配」，
   * 否则开了联网却永远搜不到，管理员不知道是配置问题。
   */
  web_search: {
    key: SecretView;
    /** 配了没有。没配时 `/api/chat` 的联网直接 503 */
    configured: boolean;
  };
  /** 可信 IP 配置。只回「配了什么」和「配没配」，绝不回密钥明文 */
  ip_trust: {
    /** 当前解析后的生效值（未配置 / 非法 → "none"） */
    mode: IpTrustMode;
    /** 库里是否显式配置过 —— 区分「没配」和「配成了 none」，后台据此提示人要不要去配 */
    configured: boolean;
    /** origin_verify_key 是否已配；只回布尔，不回明文也不回打码预览 */
    origin_key_configured: boolean;
  };
  /**
   * 图片存储（R2）状态。**只有布尔和明文的那几项**，secret 永远不出后端。
   * 后台「图片存储」卡片用它回显。
   */
  r2: R2SettingsView;
  /**
   * Waffo webhook 验签公钥的配置状态（2026-12-10 拆成两把，见 SETTING_KEYS）。
   *
   * **只有布尔，两把公钥连同打码预览都不给**：公钥本身不是秘密，但这里的目的只是
   * 「让管理员知道还差哪一把」。真要看内容去 `relay_settings` 表里读——
   * 一旦这个对象里能拿到明文，前后端的边界就守不住了（总有人会把它直接回显到页面上，
   * 而那页面的 HTML 会被缓存、被截图、被贴进 issue）。
   *
   * `legacy` 单独列出来是为了让 W1 的收尾可见：Test 环境正靠旧键兜底时，
   * `test: false` 但 `legacy: true`——此时后台该提示「把旧键搬进 Test 键」，而不是
   * 笼统地说「没配公钥」。`prod` 为 false 就意味着**真实付款现在一定验签失败**
   * （prod 不回退），所以界面上它该比 test 更醒目。
   */
  waffo: {
    webhook_keys: {
      /** `waffo_webhook_public_key_test` 配了没有 */
      test: boolean;
      /** `waffo_webhook_public_key_prod` 配了没有。false = 正式环境事件进不来 */
      prod: boolean;
      /** 旧单键 `waffo_webhook_public_key` 还在不在（Test 环境会拿它兜底） */
      legacy: boolean;
    };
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
  /*
   * 可信 IP 两项单独读原始值：这里既要「解析后的生效值」，又要「库里到底有没有显式配过」，
   * 不能直接用 getIpTrustMode() 的结果 —— 它把「没配」和「配成了 none / 配了非法值」
   * 都压成了 "none"，后台就没法区分该提示「去配一下」还是「你已经关了」。
   */
  const ipTrustModeRaw = (await getSetting(SETTING_KEYS.ipTrustMode))?.trim() || null;
  const originVerifyKey = await getOriginVerifyKey();
  const webSearchKey = await secretView(SETTING_KEYS.webSearchKey);
  // R2 不用 secretView：它会给打码预览，而这里的 secret 连预览都不该给（理由见 r2SettingsView）
  const r2 = await r2SettingsView();
  /*
   * Waffo 两把公钥同样**不走 secretView**：它会顺带查出 updated_at、还会给打码预览。
   * 这里只要「配没配」，直接读原始值时用到的就是同一份 60 秒缓存，不额外回库。
   */
  const waffoTest = (await getSetting(SETTING_KEYS.waffoWebhookPublicKeyTest))?.trim() || "";
  const waffoProd = (await getSetting(SETTING_KEYS.waffoWebhookPublicKeyProd))?.trim() || "";
  const waffoLegacy = (await getSetting(SETTING_KEYS.waffoWebhookPublicKey))?.trim() || "";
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
    ip_trust: {
      mode: parseIpTrustMode(ipTrustModeRaw),
      configured: ipTrustModeRaw != null,
      origin_key_configured: Boolean(originVerifyKey),
    },
    web_search: {
      key: webSearchKey,
      configured: webSearchKey.configured,
    },
    r2,
    waffo: {
      webhook_keys: {
        test: Boolean(waffoTest),
        prod: Boolean(waffoProd),
        legacy: Boolean(waffoLegacy),
      },
    },
  };
}

/* ---------------- Waffo Pancake Webhook 公钥（按环境两把） ---------------- */

/**
 * Waffo 的两个环境。**这是验签选钥的唯一依据**，别的地方不许自己拼字符串判。
 *
 * 为什么用联合类型而不是 string：调用方漏处理 `null`（环境头不认识）时，
 * TypeScript 会当场报错，而不是在线上静悄悄落到「拿某一把试试看」的兜底分支。
 * 环境是两套**平台级**密钥（所有店铺共用一对），这一层判断错了，
 * 后面的验签算法再正确也没用。
 */
export type WaffoEnv = "test" | "prod";

/** 环境头白名单。顺序固定（test 在前），错误信息里照这个顺序列 */
export const WAFFO_ENVS: readonly WaffoEnv[] = ["test", "prod"];

/**
 * 解析 `X-Environment` 头（也可能是 `body.mode`，两者取值域相同）。
 *
 * **大小写不敏感**：不同投递方式的行文习惯不一样（`prod` / `Prod` / `PROD` 都见过），
 * 对大小写吹毛求疵只会让一个正确的请求被拒；而白名单本身是封闭的，宽松大小写不扩大攻击面——
 * 值不认识就还是 null。
 *
 * **除此之外一律 null，不兜底猜**：空 / 未知值 / `production` 之类的变体 / 前面带空白，
 * 全部返回 null，调用方必须当「拒绝」处理（见 webhook 路由）。这里绝不能默认返回
 * "test" 或 "prod"：给个默认值等于替攻击者选了一把钥匙，而 W1 的教训恰恰是
 * 「默认落到 Test」这件事被当成无害的便利，结果正式付款全部验签失败。
 *
 * 纯函数、无 I/O：解析规则就是安全规则，单测里能直接覆盖。
 */
export function parseWaffoEnv(env: string | null | undefined): WaffoEnv | null {
  const v = (env ?? "").trim().toLowerCase();
  return (WAFFO_ENVS as readonly string[]).includes(v) ? (v as WaffoEnv) : null;
}

/**
 * 进程内只警告一次「回退到旧键」。
 *
 * 回退状态会在**每个** webhook 请求上被求值一次，而这条日志说的是配置事实
 * （「Test 公钥还是旧那一个键里那一把」），每请求刷一遍只会把真错误挤出日志。
 * 每个实例各警告一次是够的：它报的是「该去补配置了」，不是「这条请求出了问题」。
 */
let warnedLegacyWaffoKey = false;

/** 读一项公钥：trim 过，空串当「没配」。读库失败也是 null，跟没配等价（调用方只关心能不能验） */
async function readWaffoKey(key: string): Promise<string | null> {
  return (await getSetting(key))?.trim() || null;
}

/**
 * 按环境取 Waffo webhook 的验签公钥（PEM 明文）。未配置 / 读不到返回 null，**不抛**。
 *
 * 选钥规则（两把分开的来由见 docs/ledger/HISTORY.md 里 2026-12-10 那条）：
 *
 *   - `test` → 读 `waffo_webhook_public_key_test`；**新键没配且旧键 `waffo_webhook_public_key`
 *     有值**时回退到旧键（并警告一次）。旧键实测就是 Test 那把，拆键时库里只有它，
 *     不回退的话当前线上所有测试推送会立刻全部 401——为了一个已经正确的配置去
 *     制造一次新的中断，没有道理。
 *   - `prod` → 只读 `waffo_webhook_public_key_prod`，**永不回退**。回退等于拿 Test 的
 *     钥匙去放行真实付款事件：Test 是**所有店铺共用**的一套平台级密钥，
 *     它的可信范围只到「有人拿 Waffo 测试环境签过」，够不着「真实付款成功了」。
 *     宁可直接返回 null 让路由回 503（Waffo 会重试、事件不丢），也不能验错钥匙。
 *
 * **两把钥匙各读各的，绝不拼成一个字符串挨个试**：见 SETTING_KEYS 里 Test 键的注释。
 *
 * 拿到 null 的两种情况和处理方向：没配 → 去后台补；配了但线上恒 401 →
 * 多半是把两把填反了（见 settingsSummary 里的 waffo.webhook_keys）。
 */
export async function getWaffoWebhookPublicKey(env: WaffoEnv): Promise<string | null> {
  if (env === "prod") return readWaffoKey(SETTING_KEYS.waffoWebhookPublicKeyProd);

  const own = await readWaffoKey(SETTING_KEYS.waffoWebhookPublicKeyTest);
  if (own) return own;

  /*
   * 走回退分支这一行就是「旧键当 Test 用」的全部依据。注意它**只**在 env === "test" 时
   * 可达：上面那行对 prod 已经提前 return 了。以后谁要「顺手支持一下 prod 兜底」，
   * 改的就是这行上面的提前返回——代码结构让这件事没法被误改。
   */
  const legacy = await readWaffoKey(SETTING_KEYS.waffoWebhookPublicKey);
  if (!legacy) return null;

  if (!warnedLegacyWaffoKey) {
    console.warn(
      "[waffo] Test 环境验签公钥回退到旧键 relay_settings.waffo_webhook_public_key；" +
        "请到后台把它们填进去，再清掉旧键（Prod 环境从不回退）",
    );
    warnedLegacyWaffoKey = true;
  }
  return legacy;
}

/**
 * 兼容：旧单键 `waffo_webhook_public_key` 是否还在库里。**只回布尔，不回公钥内容。**
 *
 * 用途只有一个：后台提示「旧键还没清、Test 环境正在靠它兜底」。
 * 不返回内容是为了让这个状态能安全地出现在任何响应 / 日志里——
 * 一旦这里能拿到明文，调用方迟早会顺手把它塞进接口回包。
 */
export async function hasLegacyWaffoWebhookKey(): Promise<boolean> {
  return (await readWaffoKey(SETTING_KEYS.waffoWebhookPublicKey)) != null;
}
