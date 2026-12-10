/**
 * Waffo Pancake 的凭据与渠道开关：**只从 `relay_settings` 读**。
 *
 * ## 为什么不读环境变量、更不读文件
 *
 * 用户明确要求：新配置一律进管理面板（`relay_settings`），改凭据不用重新部署。
 * 而且这个仓库**不许**出现 `/root/workspace/secrets/*.ini` 这类路径，私钥也绝不
 * 能写进任何文件或测试——所以这里没有任何 `readFileSync`，没有 `process.env` 的
 * Waffo 分支，只有 `getSetting` / `getSecret` 两个入口。
 *
 * ## 符号的来源：**定义归 `settings.ts`，这里只组装**
 *
 * 两个开关的白名单、解析规则、默认值**唯一出处是 `settings.ts` 的
 * 「Waffo 收款渠道开关 + 出站凭据」那一节**，本文件只 re-export 那几个名字，
 * 不另写一份（两份白名单一起改、改漏一处就分叉，是这个项目踩过的老毛病）。
 *
 * ## 为什么是**两个独立开关**（2026-12-10 契约修正）
 *
 * | 键 | 取值 | 默认 | 非法/缺失 |
 * | --- | --- | --- | --- |
 * | `waffo_channel_mode` | `afdian` / `waffo` / `both` | `afdian` | → `afdian` |
 * | `waffo_environment` | `test` / `prod` | `test` | → `test`（**绝不能落 prod**） |
 *
 * 旧设计把「走哪个渠道」和「用哪个环境」压成了一维三态 `off`/`test`/`prod`，
 * 切到 `test` 就等于把爱发电一起关掉——而爱发电此刻还在收真钱。
 * 现在两件事正交：`waffo` + `test` 与 `both` + `prod` 都是合法组合。
 *
 * ## 环境与商品/私钥的对应（**别混**）
 *
 *   `waffo_environment = prod` → `waffo_product_id_prod` + `waffo_api_key_prod`
 *   `waffo_environment = test` → `waffo_product_id_test` + `waffo_api_key_test`
 *
 * 只读**当前环境**那一套：多读一把等于多一个「拿错钥匙签出测试单」的机会。
 */

import {
  getSecret,
  getSetting,
  getWaffoChannelMode,
  getWaffoEnvironment,
  SETTING_KEYS,
  type WaffoEnv,
} from "./settings";

/*
 * 两个开关的符号原样从 settings.ts 转出去：调用方（下单 / 后台 / 测试）只认
 * 这一个来源，所以本文件的导出名和 settings.ts 完全一致。
 */
export {
  DEFAULT_WAFFO_CHANNEL_MODE,
  DEFAULT_WAFFO_ENVIRONMENT,
  WAFFO_CHANNEL_MODES,
  WAFFO_ENVIRONMENTS,
  getWaffoChannelMode,
  getWaffoEnvironment,
  parseWaffoChannelMode,
  parseWaffoEnvironment,
  type WaffoChannelMode,
} from "./settings";

/*
 * `WaffoEnv` 同样从 settings 转出去：本文件**不另起名字**。
 * （曾经想叫 `WaffoEnvironment`，但那是同一个概念的第二个名字——环境类型在
 * settings.ts 里就叫 `WaffoEnv`，多一个别名只会让「到底用哪个」说不清。）
 */
export type { WaffoEnv };

/**
 * 读一项明文配置：trim 过，空串归一成 null。
 * 读库失败返回 null（`getSetting` 自己吞了异常并记日志），和「没配」等价——
 * 调用方只关心「能不能下单」，读不到就不能。
 */
async function readPlain(key: string): Promise<string | null> {
  return (await getSetting(key))?.trim() || null;
}

/**
 * 读一项加密配置（私钥）。**只走 `getSecret`**：用 `getSetting` 拿到的是
 * `v1:iv:tag:body` 那串密文，拿去签名会得到 401，而且看起来像「密钥错了」。
 */
async function readSecret(key: string): Promise<string | null> {
  return (await getSecret(key))?.trim() || null;
}

/**
 * 判断一项加密配置**配没配**：只看库里有没有值，**不解密**。
 *
 * 为什么不复用 `readSecret`（它走 `getSecret` 会真的做一次 AES-GCM 解密）：
 * `getWaffoChannelConfig()` 的用途是「能不能下单」这个**布尔判断**，
 * 而解密会把私钥明文在内存里多铺一份、多过一次 GCM 路径，没有任何收益——
 * 判断存在性只需要知道「这一行在不在、是不是空串」。
 *
 * 为什么用 `getSetting` 而不是直接查库：`getSetting` 带 60 秒内存缓存，
 * 后台/`/orders` 每请求都要问一次「配齐没有」，不值得每请求打一次库。
 *
 * ⚠️ 有一个**刻意的取舍**：密文存在但解不开（换了 `SETTINGS_SECRET`）时这里会算
 * 「配了」，而下单时 `getWaffoApiKey()` 拉到 null（`getSecret` 解不开给 null），
 * 于是 `assertChannelUsable` 的 missing 是空的、真正签名那一步才失败。
 * 这个取舍是刻意的：那种情况下**后端仍然拒绝下单**（错误来自 `createWaffoOrder`
 * 里 `if (!privateKey)` 那一行，话术同样是「waffo 未配置」、路由照样 403），
 * 只是错误发现得晚一步。反过来为了早知道而去解密，等于每个请求都白解一次私钥。
 * 后台要看「解不解得开」有自己的入口（`settings.getWaffoReadiness` 会真读私钥），
 * 不在下单热路径上做。
 */
async function secretConfigured(key: string): Promise<boolean> {
  return Boolean((await getSetting(key))?.trim());
}

/** 按环境选键名。**两环境各一个商品、各一把私钥，绝不共用** */
const PRODUCT_KEY: Record<WaffoEnv, string> = {
  test: SETTING_KEYS.waffoProductIdTest,
  prod: SETTING_KEYS.waffoProductIdProd,
};
const API_KEY: Record<WaffoEnv, string> = {
  test: SETTING_KEYS.waffoApiKeyTest,
  prod: SETTING_KEYS.waffoApiKeyProd,
};

/**
 * 下单要用的一整套配置（**不含私钥明文**，只有布尔：调用方不需要碰私钥）。
 *
 * 两个开关**分开两个字段**、各有自己的类型：`mode` 说的是「哪条充值线对外」，
 * `env` 说的是「这次建会话用哪套密钥」。把两者合成一个字段，就是这次修掉的那个错。
 */
export interface WaffoChannelConfig {
  /** 充值渠道开关：给用户看哪条路 */
  mode: "afdian" | "waffo" | "both";
  /** Waffo 运行环境（我这边实际提交的那种）；`off` 这个概念已经不存在了 */
  env: WaffoEnv;
  /** 两环境相同 */
  merchantId: string | null;
  storeId: string | null;
  /** **当前环境**对应的商品 */
  productId: string | null;
  /** **当前环境**那把私钥配了没有（不给预览、不给内容） */
  hasApiKey: boolean;
  /** 当前环境还差哪些没配（键名，可直接拼进错误信息） */
  missing: string[];
}

/**
 * 读当前要用的凭据：开关 + 环境 + 明文项 + 当前环境那把私钥的**有无**。
 *
 * 不接受「只有开关 afdian 就连明文项都不读」这种省法：后台和 `/orders` 都要
 * 在 `afdian` 档下也能如实回答「Waffo 那边配好没有」，这是展示口径，不是放行判断。
 * 放行判断由调用方用 `missing` + `mode` 两个字段**分开**做（见 `waffoOrders.ts`
 * 的 `assertChannelUsable`）：切到 `afdian` 时凭据齐全但没有对外，界面该说「没对外」
 * 而不是「坏了」。
 */
export async function getWaffoChannelConfig(): Promise<WaffoChannelConfig> {
  /*
   * 先读两个开关：`env` 决定后面读哪一组商品 / 私钥，所以它必须先落地。
   * 两个开关并行读（互不依赖），商品 / 私钥状态再按 `env` 并发。
   */
  const [mode, env] = await Promise.all([getWaffoChannelMode(), getWaffoEnvironment()]);

  const [merchantId, storeId, productId, hasApiKey] = await Promise.all([
    readPlain(SETTING_KEYS.waffoMerchantId),
    readPlain(SETTING_KEYS.waffoStoreId),
    readPlain(PRODUCT_KEY[env]),
    // **不解密**：这里只要「有没有配」（理由见 secretConfigured 的注释）
    secretConfigured(API_KEY[env]),
  ]);

  const missing: string[] = [];
  if (!merchantId) missing.push(SETTING_KEYS.waffoMerchantId);
  if (!storeId) missing.push(SETTING_KEYS.waffoStoreId);
  if (!productId) missing.push(PRODUCT_KEY[env]);
  if (!hasApiKey) missing.push(API_KEY[env]);

  return { mode, env, merchantId, storeId, productId, hasApiKey, missing };
}

/**
 * 读**当前环境那把私钥的原文**（裸 base64 或 PEM 都有可能，`loadPrivateKey` 两种都收）。
 *
 * 单独一个函数、**不进 `WaffoChannelConfig`**：私钥明文只在真正要签名的那一刻存在，
 * 不跟着配置对象满地跑，也就不会被顺手塞进日志或响应。
 * 没配 / 解不开返回 null，不抛。
 */
export async function getWaffoApiKey(env: WaffoEnv): Promise<string | null> {
  return readSecret(API_KEY[env]);
}

/** 指定环境对应的商品 ID（后台只读展示用；下单请用 `getWaffoChannelConfig`） */
export async function getWaffoProductId(env: WaffoEnv): Promise<string | null> {
  return readPlain(PRODUCT_KEY[env]);
}
