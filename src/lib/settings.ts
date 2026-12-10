import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { adminClient } from "./supabase";
import { SUPABASE_SERVICE_KEY, statsEnabled } from "./config";
import { parseTiersFromStorage, type ServiceFeeTier } from "./serviceFee";
/*
 * 反向依赖：settings → waffoApi（waffoApi 只依赖 node:crypto，不依赖 settings），
 * 方向是单向的，所以不会成环。用它是因为「测试连接」必须和下单走**同一个**
 * 私钥解析 / 签名函数——自己另写一套，就会出现「探测通过、下单签名失败」。
 */
import { WAFFO_API_BASE, WAFFO_CHECKOUT_PATH, loadPrivateKey, privateKeyPem, signRequest } from "./waffoApi";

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
   * ⚠️ **这是旧键，2026-12-10 拆成下面两个按环境分开的键**。它现在只剩一个身份：
   * 「Test 那把的历史存放处」。拆键时库里已有的那一把实测就是 Test 的公钥，
   * 所以 `getWaffoWebhookPublicKey("test")` 在新键没配时会回退到它；
   * **prod 永不回退**（回退就等于把 Test 的钥匙当正式环境用，正是这次拆键要修的错）；
   * 来龙去脉见 `docs/ledger/HISTORY.md` 里 2026-12-10「Waffo 双公钥」那条。
   * 它**不进** SETTING_KEYS 之外任何地方，也不出现在 API 响应里，只以布尔形式露脸。
   * 保留这个常量只是为了别让老数据变成孤儿，键名不能改——改了就读不到了。
   */
  waffoWebhookPublicKey: "waffo_webhook_public_key",
  /**
   * Waffo Webhook 验签公钥 · Test 环境（PEM，明码存）。2026-12-10 拆键。
   * 为什么必须拆、为什么 prod 不回退，见 `docs/ledger/HISTORY.md` 里同日那条。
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
  /*
   * ── Waffo 收款渠道（2026-12-10，C1）────────────────────────────────
   *
   * 键名与 docs/future/W2-CONTRACT.md 第五节**逐字一致**，一个字母都不许改：
   * 那一段是数据契约，改了之后老库里配好的值就读不到了（而且是静默读不到）。
   *
   * ⚠️ 渠道开关和运行环境是**两个正交的键**，不是一个三态：
   * 原来设计成单个 `off`/`test`/`prod` 是错的——它把「给用户看哪条充值路径」
   * 和「Waffo 走哪套密钥」压成了一维，切到 `test` 就等于把爱发电一起关掉，
   * 而爱发电此刻还在收真钱。两条线现在是各自独立的两件事。
   */

  /**
   * 充值渠道开关：用户点「去付款」时走哪一条。
   *
   * `"afdian"` = 走爱发电（**默认值**，也就是加这个开关之前的行为）；
   * `"waffo"` = 跳 Waffo 收银台。**没有 `both`**，页面上永远只有一个按钮。
   *
   * 默认 `afdian` 而不是 `waffo`：开关默认值必须是「什么都不变」，
   * 这样漏配、库读不到、配置写坏了，都退回现状而不是突然换一条收款线。
   */
  waffoChannelMode: "waffo_channel_mode",
  /**
   * Waffo 的运行环境：用哪一套平台密钥、哪个 product_id。
   *
   * `"test"` / `"prod"`，**默认 `"test"`**。绝不可以默认成 prod——
   * 那是真钱：配错一次就是「管理员以为在联调、用户真的被扣款」。
   * 和上面的渠道开关**正交**：`waffo` + `test` 与 `both` + `prod` 都是合法组合。
   */
  waffoEnvironment: "waffo_environment",
  /** Waffo 商户号（`MER_…`，两环境相同）。明码：不是秘密，后台要回显核对 */
  waffoMerchantId: "waffo_merchant_id",
  /** Waffo 店铺号（`STO_…`，两环境相同）。明码 */
  waffoStoreId: "waffo_store_id",
  /** 商品 ID · Test 环境（`PROD_…`）。明码；**两环境不同，别混** */
  waffoProductIdTest: "waffo_product_id_test",
  /** 商品 ID · Production 环境（`PROD_…`）。明码；填错这一项就是「测试价收真钱」或反过来 */
  waffoProductIdProd: "waffo_product_id_prod",
  /** 出站 API 私钥 · Test 环境（PKCS#8 PEM / 裸 base64）。**加密存储**，见 SECRET_KEYS */
  waffoApiKeyTest: "waffo_api_key_test",
  /** 出站 API 私钥 · Production 环境。**加密存储**——拿到它能替商户签单 */
  waffoApiKeyProd: "waffo_api_key_prod",
  /*
   * ---- 告警邮件（2026-12-10，拒付提醒）----
   *
   * 用途：Waffo 推来 `chargeback.*` / `dispute.*` 时发信提醒运营者。
   * 这几项**全部可选**：一个都没配 = 整个告警通道关闭，
   * 主流程（收 webhook、入账）**完全不受影响**。
   */
  /** SMTP 服务器主机名。阿里企业邮箱是 `smtp.mxhichina.com`（不是 `smtp.aliyun.com`） */
  mailSmtpHost: "mail_smtp_host",
  /** SMTP 端口。只支持 465（隐式 TLS），见 lib/smtp.ts 文件头 */
  mailSmtpPort: "mail_smtp_port",
  /** SMTP 登录名（完整邮箱地址，如 `note@example.com`）。明码：不是秘密 */
  mailSmtpUser: "mail_smtp_user",
  /** SMTP 登录密码。**加密存储**——拿到了就能拿这个邮箱发任意信 */
  mailSmtpPass: "mail_smtp_pass",
  /** 发件人地址，省略则用 `mailSmtpUser` */
  mailFrom: "mail_from",
  /** 收件人，多个用逗号分隔。**告警发到这里**，建议是运营者的个人邮箱而不是客服信箱 */
  mailTo: "mail_to",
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
  /*
   * Waffo 出站 API 的两把私钥（2026-12-10，C1）。
   *
   * 必须是密文：拿到它 + merchant_id 就能**以本站商户身份签建会话请求**，
   * 也就是能替我们开单、能查我们的订单。这跟 webhook 那两把公钥正相反
   * （公钥只验签、伪造不了，所以故意不登记）。
   *
   * 和 r2_secret_key 一样，**漏登记不会报错**，只会在后台保存那一刻
   * 静悄悄明文落库——备份、误贴日志、Supabase 表格页里全都看得到。
   */
  SETTING_KEYS.waffoApiKeyTest,
  SETTING_KEYS.waffoApiKeyProd,
  /*
   * SMTP 密码（2026-12-10）。拿到它就能用这个邮箱发任意信——
   * 包括冒用客服信箱给用户发钓鱼邮件。必须密文。
   */
  SETTING_KEYS.mailSmtpPass,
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
export const SETTINGS_CACHE_MS = 60_000;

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
   * 告警邮件（2026-12-10，拒付提醒）。后台「告警邮件」卡片用它回显。
   *
   * 密码只有打码预览（`SecretView`），明文永远不出后端——
   * 拿到它就能用这个邮箱发任意信，包括冒用客服信箱。
   *
   * `configured` 是四样齐全的判定（主机 / 登录名 / 密码 / 收件人），
   * 跟 `lib/notify.ts` 的 `loadMailConfig()` **同一个口径**：
   * 后台显示「已配齐」而实际发不出去，是最难查的那种不一致。
   */
  mail: {
    smtp_host: string | null;
    smtp_port: string | null;
    smtp_user: string | null;
    smtp_pass: SecretView;
    from: string | null;
    to: string | null;
    /** 四样齐不齐。false = 告警通道关闭，Webhook 照常工作只是不发信 */
    configured: boolean;
  };
  /**
   * Waffo webhook 验签公钥的配置状态（2026-12-10 拆成两把，见 SETTING_KEYS）。
   *
   * **只有布尔，两把公钥连同打码预览都不给**：公钥本身不是秘密，但这里的目的只是
   * 「让管理员知道还差哪一把」。真要看内容去 `relay_settings` 表里读——
   * 一旦这个对象里能拿到明文，前后端的边界就守不住了（总有人会把它直接回显到页面上，
   * 而那页面的 HTML 会被缓存、被截图、被贴进 issue）。
   *
   * `legacy` 单独列出来是为了让拆键的收尾可见：Test 环境正靠旧键兜底时，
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
    /**
     * 收款渠道（2026-12-10，C1）。跟上面的 `webhook_keys`（收事件）是**两条线**：
     * 那边管「Waffo 付完款能不能通知到我们」，这边管「用户能不能从 Waffo 下单」。
     *
     * 两个开关正交，界面上是两个独立控件，不是一个三选一：
     *   - `channel_mode` 决定 `/orders` 页面给用户看哪条充值路径；
     *   - `environment` 决定 Waffo 那条线用哪套密钥 / 哪个 product_id。
     *
     * 回显的规则：
     *   - `channel_mode` / `environment` 回**生效值**（非法 / 没配都是兜底值，
     *     跟运行时实际行为一致），另外各给一个 `*_configured` 区分「库里显式配过」
     *     和「没配、用的是默认值」——后台要能提示「你现在用的是默认的 afdian」；
     *   - 明文几项（merchant / store / 两个产品 ID）**完整回显**：不是秘密，
     *     而且 product_id test / prod 填反是最容易犯的错，回显才能人眼比对；
     *   - **两把私钥只有打码预览**（`maskSecret`），任何情况下都不回明文。
     */
    channel: {
      /** 页面上给用户看哪条充值路径（生效值） */
      channel_mode: WaffoChannelMode;
      /** 库里显式配过没有；false = 用的是默认值 `afdian` */
      channel_mode_configured: boolean;
      /** Waffo 走哪套密钥（生效值） */
      environment: WaffoEnv;
      /** 库里显式配过没有；false = 用的是默认值 `test` */
      environment_configured: boolean;
      merchant_id: string | null;
      store_id: string | null;
      product_id_test: string | null;
      product_id_prod: string | null;
      /** 两把私钥的打码状态。**只给 preview，明文永远不出后端** */
      api_key_test: SecretView;
      api_key_prod: SecretView;
      /** 两个环境各自配齐没有（merchant + store + 该环境 product + 该环境私钥） */
      ready: { test: boolean; prod: boolean };
      /** **当前生效环境**还缺哪几项（键名）；齐全时为空数组 */
      missing: string[];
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
  /*
   * 收款渠道（C1）：**每个开关都单独读一次原始值**，而不是只用 parse 后的生效值。
   * parse 会把「没配」和「配了非法值」一起压成默认值，后台就没法区分该提示
   * 「你现在用的是默认的 afdian」还是「你配的东西被当成默认值了、去检查一下」。
   */
  const waffoChannelRaw = (await getSetting(SETTING_KEYS.waffoChannelMode))?.trim() || null;
  const waffoEnvRaw = (await getSetting(SETTING_KEYS.waffoEnvironment))?.trim() || null;
  /*
   * 告警邮件：四项**先各读一次**再判齐，而不是先判齐再各读一次——
   * 两次读之间万一有人保存了配置，会出现「判齐了但回显是空」这种自相矛盾的响应。
   */
  const mailHost = (await getSetting(SETTING_KEYS.mailSmtpHost))?.trim() || null;
  const mailPort = (await getSetting(SETTING_KEYS.mailSmtpPort))?.trim() || null;
  const mailUser = (await getSetting(SETTING_KEYS.mailSmtpUser))?.trim() || null;
  const mailFrom = (await getSetting(SETTING_KEYS.mailFrom))?.trim() || null;
  const mailTo = (await getSetting(SETTING_KEYS.mailTo))?.trim() || null;
  const mailPass = await secretView(SETTING_KEYS.mailSmtpPass);
  // 与 loadMailConfig() 同口径：主机 / 登录名 / 密码 / 收件人 四样齐全才算配好
  const mailConfigured = Boolean(mailHost && mailUser && mailPass.configured && mailTo);
  // 就绪判定复用 getWaffoReadiness：保证「后台显示配齐了」和「下单能不能过」是同一个口径
  const waffoReady = await getWaffoReadiness();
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
      channel: {
        channel_mode: parseWaffoChannelMode(waffoChannelRaw),
        channel_mode_configured: waffoChannelRaw != null,
        environment: parseWaffoEnvironment(waffoEnvRaw),
        environment_configured: waffoEnvRaw != null,
        // 明文几项完整回显（不是秘密；product_id 的 test / prod 填反要靠人眼比对）
        merchant_id: (await getSetting(SETTING_KEYS.waffoMerchantId))?.trim() || null,
        store_id: (await getSetting(SETTING_KEYS.waffoStoreId))?.trim() || null,
        product_id_test: (await getSetting(SETTING_KEYS.waffoProductIdTest))?.trim() || null,
        product_id_prod: (await getSetting(SETTING_KEYS.waffoProductIdProd))?.trim() || null,
        // 两把私钥走 secretView：只给打码预览 + 更新时间，明文不出后端
        api_key_test: await secretView(SETTING_KEYS.waffoApiKeyTest),
        api_key_prod: await secretView(SETTING_KEYS.waffoApiKeyProd),
        ready: { test: waffoReady.test, prod: waffoReady.prod },
        missing: waffoReady.missing,
      },
    },
    /*
     * 告警邮件：明码项完整回显（管理员要核对配置对不对），密码只给打码预览。
     * `configured` 与 `loadMailConfig()` 用同一套判据，见 notify.ts。
     */
    mail: {
      smtp_host: mailHost,
      smtp_port: mailPort,
      smtp_user: mailUser,
      smtp_pass: mailPass,
      from: mailFrom,
      to: mailTo,
      configured: mailConfigured,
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
 * "test" 或 "prod"：给个默认值等于替攻击者选了一把钥匙，而那次拆键的教训恰恰是
 * 「默认落到 Test」这件事被当成无害的便利，结果正式付款全部验签失败
 * （见 `docs/ledger/HISTORY.md` 2026-12-10 那条）。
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

/* ---------------- Waffo 收款渠道开关 + 出站凭据（2026-12-10，C1） ---------------- */

/*
 * ⚠️ 这一节是**两个开关的唯一事实源**：白名单、解析规则、默认值只在这里一份。
 *
 * lib/waffoCredentials.ts 曾经自己写过一份 `parseWaffoChannelMode`（旧三态
 * `off`/`test`/`prod`），那是必须消灭的东西——两份白名单一起改、改漏一处就分叉，
 * 正是项目里 `esc()` 被拷了五份的老毛病。**别处不许再定义同名解析器**，
 * 需要就 `import { parseWaffoChannelMode } from "@/lib/settings"` 或原样 re-export。
 *
 * 这一节**只放「配置的定义与读取」**，不放业务组装：
 * 下单要用的一整套（模式 + 环境 + 凭据 + 缺哪几项）由 lib/waffoCredentials.ts 组装，
 * 这里再导出一个竞争性的 getWaffoChannelConfig 只会让「到底以哪份为准」说不清。
 */

/**
 * 充值渠道开关：**用户点「去付款」时走哪一条**。
 *
 * 只有两个取值，而且**永远是二选一**：
 *
 *   - `afdian`（默认）= 走爱发电（没接 Waffo 之前的样子）
 *   - `waffo` = 跳 Waffo 收银台
 *
 * ## 为什么没有 `both`
 *
 * 曾经有过一版 `both`（页面上两个按钮并排、用户自己选），**2026-12-10 被用户否掉**：
 * 两条充值线同时对外开放，订单要对两张表、客服要认两种单号、退款要问两套流程，
 * 运营上会出乱子。**页面上永远只有一个按钮，文案固定「去付款」**，
 * 走哪条由这个开关决定，用户不需要知道。
 *
 * ## 为什么也没有 `off`
 *
 * 关掉整个充值入口是另一件事（爱发电有自己的 `afdian_enabled`）。把「全关」
 * 混进这个键会让「Waffo 关不关」和「爱发电关不关」又变成一维——那正是这次修掉的错。
 *
 * ## 历史值兼容
 *
 * 库里万一还留着旧值 `both`（或任何不认识的值），`parseWaffoChannelMode` 一律落
 * `afdian` —— **退回用户本来就能用的那条**，不会因为一个脏值把充值入口关掉。
 */
export type WaffoChannelMode = "afdian" | "waffo";

/** 合法取值，顺序固定（默认值 `afdian` 在前）；后台下拉和错误文案都照这个顺序 */
export const WAFFO_CHANNEL_MODES: readonly WaffoChannelMode[] = ["afdian", "waffo"];

/** 没配过 / 配坏了时生效的渠道开关：**加这个开关之前的行为**（只走爱发电） */
export const DEFAULT_WAFFO_CHANNEL_MODE: WaffoChannelMode = "afdian";

/** Waffo 运行环境的合法取值。复用上面 webhook 那一节的 `WaffoEnv`，不另造一个同名概念 */
export const WAFFO_ENVIRONMENTS: readonly WaffoEnv[] = WAFFO_ENVS;

/** 没配过 / 配坏了时生效的环境：**test**。落 prod 就是真钱，绝不能当默认值 */
export const DEFAULT_WAFFO_ENVIRONMENT: WaffoEnv = "test";

/**
 * 解析渠道开关。
 *
 * **非法值 / 未配置 / 空白一律 → "afdian"（fail-closed）**：退回「只有爱发电」，
 * 也就是没接 Waffo 之前的样子。方向是「少开一条线」，不是「多开一条口子」。
 *
 * 和 `parseIpTrustMode` 不一样：这里**也接受大小写不敏感**（`AFDIAN` / `WAFFO` 都认）。
 * 理由是这条校验发生在**保存时由 API 拦截**（见 `setWaffoChannelMode` 里抛错的路径），
 * 运行时这个函数只是兜底；宽松大小写不会扩大攻击面——取值域是封闭的，
 * 不认识的仍然是 `afdian`。webhook 验签那边不吃宽松，那是另一回事（看 parseWaffoEnv）。
 *
 * 纯函数、无 I/O：解析规则就是安全规则，单测直接覆盖。
 */
export function parseWaffoChannelMode(raw: string | null | undefined): WaffoChannelMode {
  const v = (raw ?? "").trim().toLowerCase();
  return (WAFFO_CHANNEL_MODES as readonly string[]).includes(v)
    ? (v as WaffoChannelMode)
    : DEFAULT_WAFFO_CHANNEL_MODE;
}

/**
 * 解析 Waffo 运行环境。
 *
 * **非法值 / 未配置 / 空白一律 → "test"（fail-closed）**。
 *
 * 这条默认值方向特别要紧，单独说清楚：这里**绝不能**像别处那样「落回生产」。
 * 配错一个词就切到 `prod` 等于「管理员以为还在联调，用户真的被扣钱」——
 * 少收一笔测试单没有任何代价，误收一笔真钱是不可撤销的。
 *
 * 大小写口径与上面 `parseWaffoChannelMode` 一致（保存时 API 会拦非法值，这里是运行时兜底）。
 */
export function parseWaffoEnvironment(raw: string | null | undefined): WaffoEnv {
  const v = (raw ?? "").trim().toLowerCase();
  return (WAFFO_ENVIRONMENTS as readonly string[]).includes(v) ? (v as WaffoEnv) : DEFAULT_WAFFO_ENVIRONMENT;
}

/**
 * 当前生效的渠道开关。读不到（没配 Supabase / 读库失败 / 表里没有）→ `afdian`，不抛。
 *
 * 走 `getSetting`，所以带 60 秒内存缓存：`/orders` 每个请求都要读它，
 * 不值得每请求查一次库（代价是多实例下最多 60 秒才会全站看到切换，见 SETTINGS_CACHE_MS）。
 */
export async function getWaffoChannelMode(): Promise<WaffoChannelMode> {
  return parseWaffoChannelMode(await getSetting(SETTING_KEYS.waffoChannelMode));
}

/** 当前生效的 Waffo 环境。读不到 → `test`，不抛（理由见 parseWaffoEnvironment） */
export async function getWaffoEnvironment(): Promise<WaffoEnv> {
  return parseWaffoEnvironment(await getSetting(SETTING_KEYS.waffoEnvironment));
}

/**
 * 管理员改渠道开关。**非法值抛错**（让调用方有回 400 的机会），而不是悄悄写成 `afdian`：
 * 后台点了保存、回 200 一片绿，实际配置没写进去——那是更难查的一类故障。
 *
 * 传 null / 空串 = 清除这一项（回落到未配置，生效值同样是 `afdian`）。
 * 写法照抄 `setIpTrustMode`。
 *
 * **生效范围（两个开关都适用）**：写成功后 `setSetting` 内部会 `invalidateSetting`，
 * 所以**本实例立刻生效**（不用等 60 秒 TTL）。多实例部署下别的实例收不到通知，
 * 最坏 `SETTINGS_CACHE_MS`（60 秒）后才看到新值——「切到 prod 后头一分钟仍可能按
 * test 建会话」就是这段窗口，后果和提醒见 `waffoEnvironmentSwitchWarning`。
 */
export async function setWaffoChannelMode(mode: string | null): Promise<void> {
  const raw = (mode ?? "").trim();
  if (!raw) {
    await setSetting(SETTING_KEYS.waffoChannelMode, null);
    return;
  }
  const v = raw.toLowerCase();
  if (!(WAFFO_CHANNEL_MODES as readonly string[]).includes(v)) {
    throw new Error(`waffo_channel_mode 非法：${raw}（可选 ${WAFFO_CHANNEL_MODES.join(" / ")}）`);
  }
  await setSetting(SETTING_KEYS.waffoChannelMode, v);
}

/**
 * 管理员改 Waffo 环境。**非法值抛错**，语义与理由同 `setWaffoChannelMode`。
 *
 * 传 null / 空串 = 清除（回落到未配置，生效值同样是 `test`，也就是**不会**变成 prod）。
 *
 * 本实例写成功后立刻生效；**多实例下有最坏 60 秒的窗口**，这段时间里别的实例仍按旧环境
 * 建会话——从 test 切到 prod 时，后果是「用户付了真钱、订单却标成 test，入账时
 * environment 对不上被拒」，钱会卡在待处理。所以：
 *   1. 后台在切换成功的提示里明确写了「等一分钟再开始收款」（见 `waffoEnvironmentSwitchWarning`）；
 *   2. 入账侧遇到环境不匹配必须记 anomaly 并报警，**不能静默丢掉**（那是 task-2 的写域）。
 */
export async function setWaffoEnvironment(env: string | null): Promise<void> {
  const raw = (env ?? "").trim();
  if (!raw) {
    await setSetting(SETTING_KEYS.waffoEnvironment, null);
    return;
  }
  const v = raw.toLowerCase();
  if (!(WAFFO_ENVIRONMENTS as readonly string[]).includes(v)) {
    throw new Error(`waffo_environment 非法：${raw}（可选 ${WAFFO_ENVIRONMENTS.join(" / ")}）`);
  }
  await setSetting(SETTING_KEYS.waffoEnvironment, v);
}

/**
 * 切换 Waffo 环境之后要提醒管理员的那句话，**只在这一个地方定义**。
 *
 * 为什么要放到后端：这段文案描述的是服务端的缓存行为（`SETTINGS_CACHE_MS`），
 * 写死在前端脚本里就等于「后端改 TTL、前端还说着 60 秒」，两边迟早对不上。
 * 前端只负责把它显示出来，不自己拼这个数字。
 *
 * 内容分两种，因为「切到 prod」和「切回 test」的危险方向完全不同：
 *   - 切到 **prod**：最坏 60 秒窗口内，别的实例仍按 **test** 建会话。
 *     后果是**用户付了真钱、订单却标成 test**，入账时环境对不上会被拒——钱卡住。
 *     所以必须等满一个窗口再开始收款。这个方向是「钱真的收进了一个没被认领的地方」。
 *   - 切回 **test**：窗口内别的实例仍按 **prod** 建会话。后果是用户按 test 的预期
 *     付了一笔**真钱**（本质是误收），要退款。同样要等窗口过去。
 *
 * @param to 切换后的目标环境
 * @returns 给 `tip()` 用的一句话；调用方负责显示，不要自己改写数字部分
 */
export function waffoEnvironmentSwitchWarning(to: WaffoEnv): string {
  const seconds = Math.round(SETTINGS_CACHE_MS / 1000);
  if (to === "prod") {
    return (
      `已切到 prod。**本机立刻生效，但全站最多要 ${seconds} 秒**（多实例各自缓存）。` +
      `这段窗口里别的实例仍可能按 test 建会话：用户付了真钱、订单却标成 test，` +
      `入账时环境对不上会被拒。**建议等满一分钟再对外开始收款。**`
    );
  }
  return (
    `已切回 test。**本机立刻生效，但全站最多要 ${seconds} 秒**：` +
    `窗口内别的实例仍可能按 prod 建会话，用户可能付出一笔真钱。建议等满一分钟再公开下单入口。`
  );
}

/**
 * Waffo 出站凭据的明文部分 + 两把私钥的**内容**。
 *
 * **这是服务端内部类型**，两把 `apiKey*` 是解密后的私钥明文：
 * 绝不能回给前端、不能进日志、不能进审计 detail。后台要看「配没配」走 `waffoSettingsView`。
 *
 * 两份私钥一起返回（而不是像 waffoCredentials 那样只给当前环境那一把）是**有意为之**：
 * 这个函数只给「配没配齐」和后台状态用，两把都解出来才能分别回答
 * 「Test 那把能不能签」「Prod 那把能不能签」。下单链路请用 lib/waffoCredentials.ts
 * 的 `getWaffoApiKey(env)`，它只碰当前环境那一把。
 */
export interface WaffoSettings {
  channelMode: WaffoChannelMode;
  environment: WaffoEnv;
  merchantId: string;
  storeId: string;
  productIdTest: string;
  productIdProd: string;
  apiKeyTest: string;
  apiKeyProd: string;
}

/** 这几个字段是 WaffoSettings 的明文项，和 SETTING_KEYS 一一对应（顺序就是后台卡片的顺序） */
const WAFFO_PLAIN_FIELDS = {
  merchantId: SETTING_KEYS.waffoMerchantId,
  storeId: SETTING_KEYS.waffoStoreId,
  productIdTest: SETTING_KEYS.waffoProductIdTest,
  productIdProd: SETTING_KEYS.waffoProductIdProd,
} as const;

/** 这两个是加密项，读的时候必须走 getSecret（getSetting 拿到的是密文） */
const WAFFO_SECRET_FIELDS = {
  apiKeyTest: SETTING_KEYS.waffoApiKeyTest,
  apiKeyProd: SETTING_KEYS.waffoApiKeyProd,
} as const;

/** 读一项明文配置：trim 过，空串归一成空串（不是 null——这个类型里空 = 没配） */
async function readWaffoPlain(key: string): Promise<string> {
  return (await getSetting(key))?.trim() || "";
}

/**
 * 读 Waffo 的全部配置（含两把私钥明文）。
 *
 * 渠道开关和环境**也一起读**：后台那一张卡片要同时显示「开关在哪一档、用的哪套密钥」，
 * 分两次读会让界面出现「开关已经是 prod、密钥还显示 test」这类中间态闪一下。
 *
 * 私钥解析失败（换了 SETTINGS_SECRET）返回空串，等价于「没配」——
 * 不是抛错：一个解不开的私钥应该让渠道整体不可用（fail-closed），而不是把后台设置页打挂。
 */
export async function getWaffoSettings(): Promise<WaffoSettings> {
  const [channelMode, environment, merchantId, storeId, productIdTest, productIdProd, apiKeyTest, apiKeyProd] =
    await Promise.all([
      getWaffoChannelMode(),
      getWaffoEnvironment(),
      readWaffoPlain(WAFFO_PLAIN_FIELDS.merchantId),
      readWaffoPlain(WAFFO_PLAIN_FIELDS.storeId),
      readWaffoPlain(WAFFO_PLAIN_FIELDS.productIdTest),
      readWaffoPlain(WAFFO_PLAIN_FIELDS.productIdProd),
      getSecret(WAFFO_SECRET_FIELDS.apiKeyTest),
      getSecret(WAFFO_SECRET_FIELDS.apiKeyProd),
    ]);
  return {
    channelMode,
    environment,
    merchantId,
    storeId,
    productIdTest,
    productIdProd,
    apiKeyTest: apiKeyTest?.trim() || "",
    apiKeyProd: apiKeyProd?.trim() || "",
  };
}

/**
 * 管理员改 Waffo 凭据。字段不传 = 不动；传空串 = 清除这一项。
 *
 * **只写凭据，不写两个开关**：开关有各自的 setter，混进来会让「保存凭据」
 * 顺手把运营开关也改了（而且非法值该抛错还是该忽略，两种语义搅在一起）。
 *
 * 私钥走 `setSetting` 即可：加密与否由 `SECRET_KEYS` 决定，这里不做加密。
 */
export async function setWaffoSettings(input: {
  merchantId?: string | null;
  storeId?: string | null;
  productIdTest?: string | null;
  productIdProd?: string | null;
  apiKeyTest?: string | null;
  apiKeyProd?: string | null;
}): Promise<void> {
  if (input.merchantId !== undefined) await setSetting(WAFFO_PLAIN_FIELDS.merchantId, input.merchantId);
  if (input.storeId !== undefined) await setSetting(WAFFO_PLAIN_FIELDS.storeId, input.storeId);
  if (input.productIdTest !== undefined) await setSetting(WAFFO_PLAIN_FIELDS.productIdTest, input.productIdTest);
  if (input.productIdProd !== undefined) await setSetting(WAFFO_PLAIN_FIELDS.productIdProd, input.productIdProd);
  if (input.apiKeyTest !== undefined) await setSetting(WAFFO_SECRET_FIELDS.apiKeyTest, input.apiKeyTest);
  if (input.apiKeyProd !== undefined) await setSetting(WAFFO_SECRET_FIELDS.apiKeyProd, input.apiKeyProd);
}

/**
 * 某一个环境「配齐了没有」的判定 —— 和运行时下单的判定**必须同一个口径**。
 *
 * 一个环境要能建会话，需要这四项齐全：
 *   merchant_id + store_id（两环境共用）+ 该环境的 product_id + 该环境的私钥。
 *
 * 私钥只回布尔：这里只回答「缺不缺」，回答不了「对不对」（对不对要去后台点「测试连接」）。
 */
export interface WaffoEnvReadiness {
  test: boolean;
  prod: boolean;
  /** 当前生效环境实际缺哪几项（键名，可直接拼进提示）；齐全时是空数组 */
  missing: string[];
  /** 当前生效环境能不能建会话（= missing 为空 && 渠道开关不是 afdian） */
  usable: boolean;
}

/**
 * 「测试连接」的本地探测结果。
 *
 * 分两层验：
 *
 *   **本地层（永远做）**：四把凭据齐不齐、私钥能不能解析成 RSA PKCS#8、
 *   用这把私钥算出一份真实的 RSA-SHA256 签名是否成功。这一层不联网、不花钱。
 *
 *   **远程只读层（`probeRemote: true` 时做）**：用同一把私钥签名，去打 Waffo 的
 *   **GraphQL 读接口** `POST /v1/graphql`，发一条纯查询 `query { stores { id name status } }`。
 *   - 这是**读查询**，不建会话、不建订单、不改任何数据（官方架构说明：REST `/v1/actions/*`
 *     是写，GraphQL `/v1/graphql` 是读）；
 *   - 因此它能真正回答「**Waffo 认不认这把钥匙**」——签名不对会 401，
 *     而本地层永远验不出这一点。
 *   - **为什么不用 `create-session` 做探针**：那个是写接口，调一次就往商户后台扔一张
 *     订单，在 prod 环境还可能被真的付掉。在「检查一下配置」这个场景里，那是不可接受的。
 *
 * **拿到店铺信息后的处理**：只用于判断「成功 / 失败」，响应体里的 `name` 之类
 * **不返回给前端、不进日志**（它属于商户的经营信息，和这个探测的目的无关）。
 * 返回结果里只留「查到了几条」这种计数。
 *
 * 界面上必须把这个边界讲明白：远程层通过 = 钥匙被 Waffo 认了，
 * 但仍**不等于**「一定能收款」（商品配置、环境、风控都还可能在更后面拦）。
 */
export interface WaffoCredentialCheck {
  /** 目标环境（就是当前生效的 `waffo_environment`） */
  env: WaffoEnv;
  /**
   * 远程只读层跑没跑成（`probeRemote: false` 时恒为 false）。
   *
   * 单独一个字段是因为它和 `ok` 是两件事：`ok` 说的是「本地能力齐了」，
   * 这个说的是「Waffo 到底认不认这把钥匙」。界面要能分开显示。
   */
  remote: boolean;
  /** 整体是否可用（缺项为空 && merchant/store 都在 && 私钥能解析能签名） */
  ok: boolean;
  /** 缺哪几项（键名）；齐全时为空数组 */
  missing: string[];
  /**
   * 每一项的检查结果，按「缺项 → 格式 → 签名」的顺序，好让人逐条看。
   *
   * `level` 而不是单纯的 `ok`：因为「ID 前缀不像 Waffo 的写法」是**提醒**不是失败
   * （Waffo 换生成规则时不该卡死合法配置）。界面按 level 分色：
   * `ok` 绿、`warn` 黄（不影响 ok 结论）、`fail` 红（并说明 Ok 为什么是 false）。
   */
  steps: { name: string; level: "ok" | "warn" | "fail"; detail: string }[];
}

/**
 * 检查当前（或指定）环境的 Waffo 出站凭据是否**在本地**可用。
 *
 * 永远不抛：任何异常都折进 `steps` 里那条的 `detail`，因为这是一个「给人看结果」的接口，
 * 抛出去只会变成 500 把人引去查数据库。
 *
 * ⚠️ 返回值里**绝不能带私钥内容或它的片段**：`detail` 只描述「能不能解析」，
 * 不描述「它长什么样」。
 */
export async function checkWaffoCredentials(
  env: WaffoEnv,
  opts: { probeRemote?: boolean } = {},
): Promise<WaffoCredentialCheck> {
  const s = await getWaffoSettings();
  const targetEnv = env;
  const steps: WaffoCredentialCheck["steps"] = [];

  /*
   * 第 1 步：四个 ID 类凭据齐不齐。
   * 这里**不判渠道开关**：开关是「给用户看哪条路」，和「凭据配得对不对」是两件事，
   * 混进来会让「waffo 还没上线，所以测试连接一直红」变成误导。
   */
  const missing: string[] = [];
  if (!s.merchantId) missing.push(SETTING_KEYS.waffoMerchantId);
  if (!s.storeId) missing.push(SETTING_KEYS.waffoStoreId);
  const productId = targetEnv === "prod" ? s.productIdProd : s.productIdTest;
  const apiKey = targetEnv === "prod" ? s.apiKeyProd : s.apiKeyTest;
  if (!productId) missing.push(targetEnv === "prod" ? SETTING_KEYS.waffoProductIdProd : SETTING_KEYS.waffoProductIdTest);
  if (!apiKey) missing.push(targetEnv === "prod" ? SETTING_KEYS.waffoApiKeyProd : SETTING_KEYS.waffoApiKeyTest);
  steps.push({
    name: "凭据齐全",
    level: missing.length ? "fail" : "ok",
    detail: missing.length ? `缺少：${missing.join(" / ")}` : "merchant / store / 商品 ID / 私钥 都在",
  });
  if (missing.length) {
    return { env: targetEnv, ok: false, remote: false, missing, steps };
  }

  /*
   * 第 2 步：ID 的形状。
   *
   * **只做「前缀 + 长度」这种粗检，不硬验格式**：Waffo 换了 ID 的生成规则时，
   * 这里卡死就成了「合理的配置存不进去」，比放过去更糟。所以形状不对只算「警告」，
   * 不参与 ok 判定——但要说出来，因为把 test 的商品 ID 填进 prod 那一格
   * 是这个面板最常见的错，而它恰好表现为前缀一样、内容不对。
   */
  const shapeWarn: string[] = [];
  if (!/^MER_/.test(s.merchantId)) shapeWarn.push("merchant_id 不以 MER_ 开头");
  if (!/^STO_/.test(s.storeId)) shapeWarn.push("store_id 不以 STO_ 开头");
  if (!/^PROD_/.test(productId)) shapeWarn.push(`product_id_${targetEnv} 不以 PROD_ 开头`);
  steps.push({
    name: "ID 形状",
    // 永远不是 fail：前缀不对只是提醒（见上面那段注释），不影响 ok 结论
    level: shapeWarn.length ? "warn" : "ok",
    detail: shapeWarn.length ? `注意：${shapeWarn.join("；")}（只是提醒，不阻止使用）` : "前缀符合 Waffo 的写法",
  });

  /*
   * 第 3 步：私钥能不能解析成 RSA PKCS#8。
   *
   * 用 `waffoApi` 里那份**同一个** `loadPrivateKey`，不在这里另写一套解析——
   * 「测试连接通过、下单却签名失败」是这里最不能出现的结果，两边用同一个函数才能保证不漂。
   * 异常文案原样转出去：它已经排除了密钥内容（见 lib/waffoApi.ts 的说明）。
   */
  let pemForSign = "";
  try {
    const key = loadPrivateKey(apiKey);
    // 能解析出 key 之后仍然走一遍 privateKeyPem：签名用的就是它，保持同一条路径
    pemForSign = privateKeyPem(apiKey);
    steps.push({
      name: "私钥可解析",
      level: "ok",
      detail: `${targetEnv} 环境的私钥是合法的 ${String(key.asymmetricKeyType).toUpperCase()} PKCS#8 私钥`,
    });
  } catch (e) {
    steps.push({ name: "私钥可解析", level: "fail", detail: (e as Error).message });
    return { env: targetEnv, ok: false, remote: false, missing: [], steps };
  }

  /*
   * 第 4 步：真算一次签名。
   *
   * 用一个**假的** path 和 body 签，不指向任何真实端点——目的是验证「这段私钥材料
   * 能完整走完 RSA-SHA256 签名」，而不是发出请求。签名结果本身也不回给前端
   * （它不是秘密，但也没用处，回了只会让人以为「这是要拿去用的」）。
   */
  try {
    signRequest({
      method: "POST",
      path: WAFFO_CHECKOUT_PATH,
      timestamp: Math.floor(Date.now() / 1000),
      bodyStr: JSON.stringify({ probe: true }),
      privateKeyPem: pemForSign,
    });
    steps.push({ name: "签名自检", level: "ok", detail: "已用这把私钥成功算出一次 RSA-SHA256 签名" });
  } catch (e) {
    steps.push({ name: "签名自检", level: "fail", detail: (e as Error).message });
    return { env: targetEnv, ok: false, remote: false, missing: [], steps };
  }

  /* ---- 远程只读层：Waffo 认不认这把钥匙（需要 probeRemote） ---- */
  if (!opts.probeRemote) {
    steps.push({
      name: "Waffo 侧验签",
      level: "warn",
      detail: "本次没有联网探测，所以只能确认本地能力；「Waffo 认不认这把钥匙」未验证",
    });
    return { env: targetEnv, ok: true, remote: false, missing: [], steps };
  }

  const remote = await probeWaffoReadOnly(s.merchantId, pemForSign);
  steps.push({ name: "Waffo 侧验签", level: remote.ok ? "ok" : "fail", detail: remote.detail });
  return { env: targetEnv, ok: remote.ok, remote: remote.ok, missing: [], steps };
}

/** 远程只读探针的超时。它是「点一下按钮」的交互，不能把人吊太久 */
const WAFFO_PROBE_TIMEOUT_MS = 10_000;

/**
 * 用签名去打 Waffo 的 GraphQL **读**接口，只发一条纯查询。
 *
 * 这条 query 是官方文档里的认证示例（`query { stores { id name status } }`）：
 * **纯读**，不建会话、不建订单、不改数据。用 API Key 签名时不需要 `X-Environment`
 * （环境由「哪把钥匙签成功」决定，和下单那条线同一个口径）。
 *
 * 返回值里**只有结论和计数**：响应体里的店铺名之类一律不往外带——
 * 那是商户的经营信息，跟「钥匙能不能用」无关，没必要让它进入响应 / 日志 / 截图。
 *
 * 分类要能让管理员分清修法：
 *   - 401 → 签名不被接受（钥匙错了 / 环境不对：test 的钥匙签 prod 的单）；
 *   - 403 → 钥匙有效但没权限；
 *   - 网络 / 超时 → 不是配置问题，是该稍后再试；
 *   - 200 且带 errors → 签名过了，但查询本身有问题（这时 Waffo 已经认了钥匙）。
 */
export async function probeWaffoReadOnly(
  merchantId: string,
  privateKeyPemStr: string,
): Promise<{ ok: boolean; detail: string }> {
  const path = "/v1/graphql";
  /*
   * body 只序列化一次，**同一个字符串**既算摘要又当请求体——
   * 分两次 stringify 会得到内容相同但字节未必一致的串，而签名认的是字节。
   * 口径与下单那条线（waffoOrders 的 ensureSessionFor）完全一致。
   */
  const bodyStr = JSON.stringify({
    query: "query { stores { id name status } }",
    variables: {},
  });
  let res: Response;
  try {
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = signRequest({ method: "POST", path, timestamp, bodyStr, privateKeyPem: privateKeyPemStr });
    res = await fetch(`${WAFFO_API_BASE}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Merchant-Id": merchantId,
        "X-Timestamp": String(timestamp),
        "X-Signature": signature,
        "User-Agent": "olysad-relay/1.0",
      },
      body: bodyStr,
      signal: AbortSignal.timeout(WAFFO_PROBE_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch (e) {
    // 网络层失败（DNS / 超时 / 连接被拒）：**不是配置错**，文案要说清楚，免得人去重配凭据
    const msg = (e as Error).message ?? String(e);
    return { ok: false, detail: `请求 Waffo 失败（不是凭据问题，稍后重试）：${msg}` };
  }

  if (res.status === 401) {
    return {
      ok: false,
      detail:
        "Waffo 拒绝了签名（401）：这把私钥不被接受。常见原因是把 Test 的钥匙填进了 Prod（或反过来），" +
        "或者私钥已经在该环境的 Waffo 后台被删除。",
    };
  }
  if (res.status === 403) {
    return { ok: false, detail: "Waffo 认了签名但拒绝访问（403）：这把钥匙的权限不够，去 Waffo 后台检查 API Key 的角色" };
  }
  if (!res.ok) {
    return { ok: false, detail: `Waffo 返回 ${res.status}，未能确认凭据是否可用` };
  }

  /*
   * 200：签名已经通过（网关层过了才会走到查询）。
   * 下面只是确认查询本身没报错——**这一步失败不影响「钥匙被认了」这个结论**，
   * 但要说出来，否则一条 GraphQL 报错会被误读成「签名没过」。
   */
  let count: number | null = null;
  let gqlError = "";
  try {
    const body = (await res.json()) as { data?: { stores?: unknown }; errors?: { message?: string }[] };
    if (Array.isArray(body?.data?.stores)) count = body.data.stores.length;
    if (Array.isArray(body?.errors) && body.errors.length) gqlError = String(body.errors[0]?.message ?? "");
  } catch {
    /* 响应不是 JSON：签名已经过了，这里不追究 */
  }
  if (gqlError) {
    return { ok: true, detail: `签名已被 Waffo 接受；查询返回了错误（${gqlError.slice(0, 120)}），不影响凭据可用性` };
  }
  return {
    ok: true,
    detail:
      count === null
        ? "Waffo 已接受这把私钥的签名（只读查询通）"
        : `Waffo 已接受这把私钥的签名，只读查询返回 ${count} 个店铺`,
  };
}

/**
 * 当前配置的就绪情况。**永远不含私钥明文，也不含打码预览**。
 *
 * 注意 `usable` 的口径：「渠道开关是 afdian」时 Waffo 那条线本来就不对外，
 * 所以 `usable` 为 false —— 但这不代表凭据坏了。界面必须把这两件事分开说，
 * 否则管理员切到 `waffo` 之前会一直看到「不可用」的红字。
 */
export async function getWaffoReadiness(): Promise<WaffoEnvReadiness> {
  const s = await getWaffoSettings();
  const missing: string[] = [];
  if (!s.merchantId) missing.push(SETTING_KEYS.waffoMerchantId);
  if (!s.storeId) missing.push(SETTING_KEYS.waffoStoreId);
  if (s.environment === "prod") {
    if (!s.productIdProd) missing.push(SETTING_KEYS.waffoProductIdProd);
    if (!s.apiKeyProd) missing.push(SETTING_KEYS.waffoApiKeyProd);
  } else {
    if (!s.productIdTest) missing.push(SETTING_KEYS.waffoProductIdTest);
    if (!s.apiKeyTest) missing.push(SETTING_KEYS.waffoApiKeyTest);
  }
  return {
    // 两个环境各自齐不齐：后台卡片要能同时显示「Test 配好了、Prod 还没」
    test: Boolean(s.merchantId && s.storeId && s.productIdTest && s.apiKeyTest),
    prod: Boolean(s.merchantId && s.storeId && s.productIdProd && s.apiKeyProd),
    missing,
    usable: s.channelMode !== "afdian" && missing.length === 0,
  };
}
