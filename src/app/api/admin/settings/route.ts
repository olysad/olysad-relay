import { NextRequest } from "next/server";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { badRequest, jsonError, requireApiAdmin, serverError, statsDisabled } from "@/lib/apiAuth";
import { logAudit } from "@/lib/audit";
import { statsEnabled } from "@/lib/config";
import {
  IP_TRUST_MODES,
  SETTING_KEYS,
  WAFFO_CHANNEL_MODES,
  WAFFO_ENVIRONMENTS,
  getR2Settings,
  getWaffoSettings,
  setAfdianSettings,
  setIpTrustMode,
  setOriginVerifyKey,
  setR2Settings,
  setSetting,
  setPricingSourceUrl,
  setServiceFeeTiersRaw,
  setWaffoChannelMode,
  setWaffoEnvironment,
  setWaffoSettings,
  settingsSummary,
  waffoEnvironmentSwitchWarning,
  type R2SettingsView,
} from "@/lib/settings";
import { getCustomHeaders, normalizeHeaders, publicHeaders, setCustomHeaders } from "@/lib/headers";
import { checkSourceUrl } from "@/lib/priceSync";
import { webSearchSpendSince } from "@/lib/webSearchLog";
import { parseTiers, serializeTiers } from "@/lib/serviceFee";
import { loadPrivateKey, privateKeyPem } from "@/lib/waffoApi";
import {
  getWebModelWhitelistState,
  setWebModelWhitelist,
  WEB_MODEL_WHITELIST_DEFAULT,
  WEB_MODEL_WHITELIST_MAX,
} from "@/lib/modelWhitelist";

export const dynamic = "force-dynamic";

/**
 * 站点设置（仅管理员）。上游密钥这一类东西从这里改，
 * 改完立刻生效，不用重启、不用动环境变量。
 *
 *   GET  → { settings, headers }
 *         settings.upstream_key 是打码预览；headers 是自定义请求头的
 *         `[{name, preview, length}]`，值同样只有打码预览。
 *         settings.afdian 是爱发电充值配置（user_id 完整回显；token 只有打码预览）。
 *         settings.ip_trust 是可信 IP 配置（见下方「可信 IP」一段）。
 *   POST { aihubmix_api_key?, headers?, pricing_source_url?, service_fee_tiers?,
 *          afdian_user_id?, afdian_token?, afdian_enabled?,
 *          ip_trust_mode?, origin_verify_key?,
 *          waffo_webhook_public_key_test?, waffo_webhook_public_key_prod? } → { settings, headers }
 *        - aihubmix_api_key：空串 = 清除，不传 = 不动；
 *        - headers：**整份覆盖**，`[{name, value}]`，传 [] = 全部清掉。
 *          某条 value 留空 = 这条不算数（页面删行用），不想动就别传这个字段。
 *        - pricing_source_url：模型单价的数据源地址，空串 = 恢复默认值。
 *          会过 checkSourceUrl（只允许 https、禁私网），挡 SSRF——见 lib/priceSync.ts。
 *        - service_fee_tiers：充值服务费阶梯，整份覆盖，[] / null = 恢复默认。
 *        - afdian_user_id / afdian_token / afdian_enabled：爱发电充值配置。
 *          不传 = 不动，传空串 = 清除（token 会加密落库）；enabled 只收布尔值。
 *          这三个字段跟环境变量无关，全站只认 relay_settings 里的值。
 *        - ip_trust_mode：可信 IP 取法，只收 cloudflare / vercel / direct / none。
 *          不传 = 不动；空串 / null = 清除（回落到未配置，生效值同样是 none）；
 *          **其它任何值 → 400**，不做大小写宽松、不做 trim 之外的纠正。
 *        - origin_verify_key：CF 注入的共享密钥，用来判定「请求确实经过了 CF」。
 *          不传 = 不动；空串 / null = 清除（清除后 cloudflare 模式不再校验密钥，
 *          整体退回按 XFF 取 IP——这是有意的降级，见 lib/clientIp.ts）。
 *          会加密落库（settings.ts 的 SECRET_KEYS），这里不用管加密。
 *        - waffo_webhook_public_key_test / _prod：Waffo webhook 验签公钥，按环境两把
 *          （语义与校验见下方「Waffo 两把公钥」一段）。不传 = 不动；空串 / null = 清除。
 *
 * 返回里永远只有打码预览，读不回明文。
 *
 * 自定义请求头（2026-12 改）：以前叫「计费请求头」，只能配一条、只用在查账单上。
 * 现在是一组，**加进所有发往上游的请求**（转发对话、查账单、查模型列表都一样），
 * 不按路径区分。别把 relay 自己的密钥配进来——那个头是 Authorization。
 *
 * 安全：值会原样加进**所有**上游请求，包括别的用户触发的转发，
 * 所以这里只收「上游（第三方）要的鉴权头 / 定制头」，绝不能放本站自己的秘密；
 * 校验在 lib/headers.ts 的 normalizeHeaders（头名合法性、长度上限、保留名单）。
 *
 * ## 可信 IP（2026-12-04 新增）
 *
 * 背景：前置 Cloudflare 后 `X-Forwarded-For` 首段变成 CF 节点 IP，
 * 登录 IP 限流和审计来源 IP 一起失真（见 lib/clientIp.ts 顶部）。
 * 「信哪个头」不再由代码猜，而是读库里的 `ip_trust_mode`：
 *
 *   GET  settings.ip_trust = {
 *          mode: "cloudflare" | "vercel" | "direct" | "none",  // 解析后的生效值
 *          configured: boolean,          // 库里有没有显式配过（区分「没配」和「配成 none」）
 *          origin_key_configured: boolean // `origin_verify_key` 配没配；只回布尔
 *        }
 *        mode 报的是**生效值**，不是库里的原始串：表里被塞了乱码时这里回 "none"，
 *        跟运行时取 IP 的实际行为一致。要查「库里到底写了什么」看 configured。
 *
 * 1. `origin_verify_key` 明文**任何情况下都不回**，也不回打码预览 / 长度 /
 *    「值有没有变」——它只用于一次相等比较，泄露一丁点都是在缩小攻击者的试错空间。
 *    管理员只需要知道「配了没有」，所以只有上面那个布尔。旧密钥也不回显：
 *    想「沿用旧密钥」就别传这个字段，别指望先读出来再填回去。
 *
 * 2. `ip_trust_mode` 非法值的处理**故意不交给 setIpTrustMode 抛错**：
 *    它在 lib/settings.ts 里确实会 throw（那是为了不让调用方悄悄写进一个
 *    降级值），但如果让它冒到下面兜底的 catch，就变成「保存设置失败」500——
 *    管理员会以为是数据库挂了，实际是填错了一个词。所以写入前先在这里
 *    用 `IP_TRUST_MODES` 校验，直接给 400 + 可选值清单。
 *    setIpTrustMode 抛错那条路仍然保留 catch 兜底（例如别处约束变严），
 *    绝不能让它变成 500。
 *
 * ## 网页对话的模型白名单（2026-12-05 新增，`web_models`）
 *
 * 背景见 lib/modelWhitelist.ts：网页入口只放行**管理员配过的一批模型**，
 * 查不到单价的模型在限额上等于免费，这是成本闸门。
 *
 *   GET  settings.web_models = {
 *          models: string[],   // **当前生效**的名单（已清洗 / 去重 / 截断）
 *          configured: boolean // 库里配过没有
 *          defaults: string[]  // 代码里的试点默认名单（只读，给界面做「恢复默认」用）
 *        }
 *   POST { web_models: string[] } → 整份覆盖
 *
 * **`configured: false` 时 `models` 非空是正常的**：那是回退到了
 * `WEB_MODEL_WHITELIST_DEFAULT`（试点默认名单）。也就是说「没配过」≠「关闭」，
 * 界面**不能**写成「configured 为 false 就禁用 / 显示为空」。
 * 要判断「现在是不是在关着」，看 `models` 是不是空。
 *
 * ⚠️ **`web_models: []` 会被 400 拒掉**，这是有意的坑位防护：
 * `setWebModelWhitelist([])` 的行为是「删除这条配置」→ 下次读会回退到试点默认名单，
 * 结果上是**把对话重新打开**，正好和管理员「清空 = 关闭」的直觉相反。
 * 想恢复默认名单：别传这个字段就行（或者传 `defaults` 原样回来）。
 * 想真的关闭：配一个不可能命中的模型名（例如 `__disabled__`），
 * `isModelAllowed` 只做精确匹配，任何真实请求都过不了。
 *
 * 写入走 `setWebModelWhitelist()`（它内部做清洗 / 去重 / 截断），**不直接调 setSetting**：
 * 校验只留一份，避免库里出现 `["", null, 123]` 这种脏值。
 *
 * ## 图片存储（Cloudflare R2，2026-12-06 加界面）
 *
 * 网页对话的图片字节落在 R2，配置有五个字段（见 lib/r2.ts 文件头）。它们**不在**
 * `web_models` 那个层级上，而是走 `settingsSummary()` 的 `settings.r2`：
 *
 *   GET  settings.r2 = {
 *          configured: boolean,          // 四项必填齐了没有（fail-closed，跟运行时同一个判定）
 *          account_id, bucket, endpoint, access_key_id: string | null,
 *          secret: { configured: boolean },
 *          source: { accountId, bucket, endpoint, accessKeyId, secretKey }  // 每项来自面板还是环境变量
 *        }
 *
 * 三条界面必须知道的规则：
 *
 * 1. `secret` **只有布尔，连打码预览都没有**（理由见 lib/settings.ts 的 r2SettingsView：
 *    R2 的 secret 只有 32 个随机字符，露头尾就是在帮忙缩小尝试空间）。
 *    所以这个字段只进不出：POST 收 `r2_secret_key`，任何响应都不回。
 *
 * 2. `endpoint` 是**生效值**，不一定是库里存的串：没配时按 account id 拼
 *    `https://<account>.r2.cloudflarestorage.com`，末尾斜杠也会去掉。
 *    面板上「留空 = 用默认」的判断不能用它，要看 `source.endpoint` 是不是 `panel`。
 *
 * 3. `source.X = "env"` 表示这一项是从环境变量兜底的。界面上要提示出来——
 *    否则管理员在面板里清了这一项，值还在生效，看起来像「清除没生效」。
 *
 * 配一半不会 400（管理员本来就该能一项一项填），但图片存储会整体关闭；
 * 保存回包里带 `r2_missing` 告诉界面还差哪几项。
 *
 * ## Waffo 两把 webhook 公钥（2026-12-10 新增）
 *
 * Waffo 的 Test 与 Production 是**两套平台级公钥**，原来只存了一把，
 * 表现是真实付款（`prod` 环境推送）验签必然 401。现在拆成两个键：
 *
 *   GET  settings.waffo.webhook_keys = {
 *          test: boolean,    // waffo_webhook_public_key_test 配了没有
 *          prod: boolean,    // waffo_webhook_public_key_prod 配了没有；false = 正式付款进不来
 *          legacy: boolean   // 旧单键 waffo_webhook_public_key 还在不在（Test 环境拿它兜底）
 *        }
 *   POST { waffo_webhook_public_key_test?, waffo_webhook_public_key_prod? }
 *
 * 三条界面必须知道的规则：
 *
 * 1. 公钥**只进不出**：响应里连打码预览都没有，只有上面三个布尔。想核对「填的是哪一把」
 *    直接去 `relay_settings` 表里读——这里的布尔只回答「缺不缺」，回答不了「对不对」。
 *
 * 2. `test: false` + `legacy: true` 不是错误：选钥时会回退到旧键（见
 *    settings.ts 的 getWaffoWebhookPublicKey），Test 推送照样能验过。
 *    但 `prod: false` **就是错误状态**——prod 永不回退，界面必须提示「真实付款事件会全部失败」。
 *
 * 3. 非空值要过**三道门**，任何一道不过都当场 400，三道按顺序判：
 *    ① **私钥一律拒**，且给一句专门的文案（「检测到这是私钥，不是公钥…私钥请留在
 *       Waffo 后台」）。含糊的「不是合法 PEM」对私钥场景是错的——它确实是合法 PEM。
 *       私钥进了库，界面显示「已配置」一片绿，而验签永远失败，等真实付款进来就是丢钱。
 *    ② **必须恰好是一个公钥块**（`PUBLIC KEY` / `RSA PUBLIC KEY`），不多不少。
 *       `createPublicKey` 会跳过不认识的块只解析第一个能认的，所以证书在前、公钥在后
 *       时它照样成功——「文本里包含 BEGIN PUBLIC KEY」这条口径拦不住「整份 .pem 贴进来」。
 *       数块才能拦住：多出证书 / 另一把公钥 / 私钥都算粘贴范围错了。
 *    ③ 最后才 `createPublicKey()` 试解析，确认密钥材料本身完好（复制不完整会在这里现形）。
 *       顺序不能换：私钥先被 `createPublicKey` 「解析成功」就会绕过 ①。
 *
 *    注意这三道**只验「是不是一把能用的公钥」，不验「是不是 Waffo 那一把」**——
 *    后者要把两把钥匙拿去跟实际推送比对，属于上线时的验收步骤，不是保存能判断的
 *    （拆键的来龙去脉见 docs/ledger/HISTORY.md 里 2026-12-10 那条）。
 */

export async function GET(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiAdmin(req);
  if (error) return error;

  try {
    const settings = await settingsSummary();
    return Response.json({
      settings,
      headers: publicHeaders(await getCustomHeaders()),
      // 网页对话模型白名单。注意它**不在 settingsSummary 里**：
      // 那个对象是 settings.ts 的职责（站点密钥 / 单价 / 服务费 / 爱发电 / 可信 IP），
      // 白名单属于 modelWhitelist.ts，硬塞进去会把依赖方向搞反（settings → modelWhitelist）。
      web_models: await webModelsView(),
      /*
       * 搜索花费（2026-12-06）：站长自己出的钱，必须能看见。
       *
       * 统计口径跟供应商一致：只有 `billable` 的行算钱（失败 / 无结果不计费）。
       * 统计失败返回全 0 而不是报错——「看不到今日花费」不该让整个设置页打不开。
       */
      web_search_spend: await webSearchSpendView(),
      // 图片存储还差哪几项（空数组 = 已配齐）。跟 settings.r2 搭配用，见文件头。
      r2_missing: r2Missing(settings.r2),
    });
  } catch (e) {
    return serverError("读取设置失败", e);
  }
}

/**
 * `web_models` 的响应视图。
 *
 * 把 `getWebModelWhitelistState()` 的两个字段摊平，再补一个只读的 `defaults`：
 * 界面上「恢复默认名单」按钮要显示到底会恢复成哪几个，得知道这份名单是什么。
 * `defaults` 从 `modelWhitelist.ts` 的常量来，**不落库、不可改**。
 *
 * GET / POST 两处都调它，保证「保存完的响应」和「刷新后的响应」形状完全一致。
 */
async function webModelsView() {
  const state = await getWebModelWhitelistState();
  return {
    // 当前生效的名单（configured=false 时这就是试点默认名单，非空）
    models: state.models,
    // 库里配过没有。**不要**用它判断「开没开」——没配过时对话是开着的
    configured: state.configured,
    // 代码里的试点默认名单（原样，不做清洗：它就是常量本身）
    defaults: [...WEB_MODEL_WHITELIST_DEFAULT],
    // 读库失败（2026-12-05 加）：此时 models 为空是「读不到」而不是「没配 / 配空」。
    // 界面必须区分，否则管理员会以为是自己关的，去查错的地方。
    read_failed: state.readFailed,
  };
}

/**
 * 图片存储还缺哪几项（空数组 = 配齐了）。
 *
 * 判定口径**必须跟 `getR2Configured` 一致**（四个必填 + 生效的 endpoint）：
 * 两处一旦分叉，就会出现「界面说配齐了、发请求却 403」或者反过来的情况。
 * `configured` 已经在 settings.r2 里，这里只是把它拆开，好告诉管理员「差的是哪一格」。
 *
 * 只回字段名，不回值——这个函数的入参里就带着生效的 endpoint，
 * 而 endpoint 里拼着 account id；回给界面无所谓（面板本来就显示它），
 * 但**不要**在这个函数里碰 secret（R2SettingsView 里根本没有明文）。
 */
function r2Missing(r2: R2SettingsView): string[] {
  const missing: string[] = [];
  if (!r2.account_id) missing.push("account_id");
  if (!r2.bucket) missing.push("bucket");
  if (!r2.endpoint) missing.push("endpoint");
  if (!r2.access_key_id) missing.push("access_key_id");
  if (!r2.secret.configured) missing.push("secret_key");
  return missing;
}

/**
 * 把粘贴进来的 PEM **规范化**成标准形态，再拿去校验和存库。
 *
 * 为什么必须做这一步（2026-12-10 实测踩到的）：管理员从 Waffo 后台复制一把
 * **完全合法**的 2048 位公钥粘进来，却一直报「解析失败」，反复重贴无效。
 * 根因是手机上复制 / 粘贴常会带进东西：
 *   - **行首缩进**：`  -----BEGIN PUBLIC KEY-----`。`openssl` 容忍，Node 的
 *     `createPublicKey` **不容忍**——实测同样的密钥缩进两格就从 OK 变成
 *     `DECODER routines::unsupported`；
 *   - **零宽字符 / BOM**：`\u200b`、`\ufeff`，屏幕上看不见，肉眼查不出来；
 *   - **全角空格**：中文输入法下复制，空格可能变成 `\u3000`；
 *   - **CRLF**：从 Windows 侧复制过来是 `\r\n`。
 *
 * 这些都不是管理员的错，是「复制粘贴」这件事本身不可靠。所以这里做的是
 * **尽力修好**而不是**判他不及格**：去掉不可见字符、统一换行、每行去掉首尾空白、
 * 丢掉空行。修完仍是标准 PEM 形态，存进库里的也是修好的版本——
 * 否则每次验签都要再修一遍，而且库里存的东西跟界面上看到的不是一回事。
 *
 * **修不好的不硬修**：真正丢了换行（整个公钥挤成一行）或者正文被截断，
 * 规范化也救不回来，交给后面三道门去拒。
 */
function normalizePem(pem: string): string {
  const cleaned = pem
    // CRLF / CR 统一成 LF
    .replace(/\r\n?/g, "\n")
    // 零宽字符、BOM、行/段分隔符：一律删掉（它们对 PEM 没有任何意义）
    .replace(/[\u200b-\u200f\u2028\u2029\ufeff]/g, "")
    // 制表符与全角空格当普通空格处理，后面 trim 时会被去掉
    .replace(/[\t\u3000]/g, " ")
    // 每行去掉首尾空白（这一步消掉缩进），并丢掉空行
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join("\n");

  /*
   * 关键补救：**换行被吃掉**的情况（2026-12-10 实测，手机上最容易发生）。
   *
   * `<input>` 是单行控件，把多行 PEM 粘进去时，浏览器会把中间的换行**变成空格**，
   * 于是在服务端收到的是一整行：
   *     -----BEGIN PUBLIC KEY----- MIIBIjANBgkq...（全部挤在一起）-----END PUBLIC KEY-----
   * 这串东西**逐字符都合法**，只是没有换行；`openssl` 能读，Node 的
   * `createPublicKey` 直接 DECODER 失败。管理员在界面上看到的就是「正文解析失败」，
   * 可他在别处（文件、终端）看这段内容明明是好的——这正是反复重贴也过不去的原因。
   *
   * 补救方式：认出「头 + 一堆空白包围的 base64 + 尾」这种结构后，
   * 把 base64 之间的所有空白**全部删掉再按 64 列重新折行**。PEM 的换行本来
   * 就只是排版，删掉重排不改变密钥内容（RFC 7468 明确允许）。
   *
   * 只在**头尾之间不含换行**时才走这条路：正常的多行 PEM 原样保留，
   * 免得把本来有额外结构的输入（比如带注释块）也重排掉。
   */
  const oneLine = cleaned.match(
    /^(-----BEGIN (?:RSA )?PUBLIC KEY-----)([^\n]*)(-----END (?:RSA )?PUBLIC KEY-----)$/,
  );
  if (oneLine) {
    const body = oneLine[2].replace(/\s+/g, "");
    if (body) {
      const wrapped = body.match(/.{1,64}/g)?.join("\n") ?? body;
      return `${oneLine[1]}\n${wrapped}\n${oneLine[3]}`;
    }
  }

  return cleaned;
}

/**
 * 这段输入能不能当私钥解析。**只用于「拒绝」，不用于「接受」**：
 * 返回 true 就 400，返回 false 什么也不说明（还得继续往下验公钥）。
 *
 * 为什么需要它：PEM 文本层面的 `PRIVATE KEY` 字样只挡得住带标准头尾的私钥。
 * 有人把私钥换成别的包装（或者只是改了注释行）塞进来时，`createPublicKey`
 * 照样能从里面拎出公钥部分并成功返回——然后这个值就带着「已配置」的绿灯进了库，
 * 而验签永远失败。等真实付款进来才发现，那就是丢钱。
 *
 * 用 `createPrivateKey` 而不是自己判 `asymmetricKeyType`：前者就是「这段东西
 * 能不能当私钥用」的标准答案，而自己判类型还得维护一份算法清单，
 * Node 以后加了新算法这里就漏了。
 */
function canBePrivateKey(pem: string): boolean {
  try {
    createPrivateKey(pem);
    return true;
  } catch {
    return false;
  }
}

/**
 * 「今日搜索花费」视图。
 *
 * 时间按**本地自然日**算（从今天 0 点起），因为管理员问的是「今天花了多少」，
 * 而不是「最近 24 小时」。注意这和限流桶的固定窗口不是一回事——
 * 那个只管「能不能搜」，这里只管「花了多少」。
 */
async function webSearchSpendView() {
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const spend = await webSearchSpendSince(dayStart.toISOString());
  return {
    ...spend,
    since: dayStart.toISOString(),
  };
}

export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user: actor, error } = await requireApiAdmin(req);
  if (error) return error;

  let body: {
    aihubmix_api_key?: unknown;
    headers?: unknown;
    pricing_source_url?: unknown;
    service_fee_tiers?: unknown;
    afdian_user_id?: unknown;
    afdian_token?: unknown;
    afdian_enabled?: unknown;
    ip_trust_mode?: unknown;
    origin_verify_key?: unknown;
    web_models?: unknown;
    /** 联网搜索 API Key（DeepSeek Search）。null / 空串 = 清除；加密落库 */
    web_search_key?: unknown;
    /** 图片存储（Cloudflare R2）的五个配置项，语义同其它字段：不传 = 不动，空串 / null = 清除 */
    r2_account_id?: unknown;
    r2_bucket?: unknown;
    r2_endpoint?: unknown;
    r2_access_key_id?: unknown;
    /** S3 签名的私钥：**只进不出**，任何响应里都不会回它（见 lib/settings.ts 的 r2SettingsView） */
    r2_secret_key?: unknown;
    /**
     * Waffo webhook 验签公钥（PEM），按环境两把。只进不出，响应里只有
     * `settings.waffo.webhook_keys` 那三个布尔（见文件头「Waffo 两把公钥」一段）。
     */
    waffo_webhook_public_key_test?: unknown;
    waffo_webhook_public_key_prod?: unknown;
    /**
     * Waffo 收款渠道的两个开关（2026-12-10，C1）。**正交的两个字段，不是一个三选一**：
     *   - `waffo_channel_mode`：给用户看哪条充值路径，只收 afdian / waffo / both；
     *   - `waffo_environment`：Waffo 用哪套密钥，只收 test / prod。
     * 非法值 → 400，**不悄悄写成默认值**（见下方「Waffo 收款渠道」一段）。
     */
    waffo_channel_mode?: unknown;
    waffo_environment?: unknown;
    /** Waffo 凭据：**不传 = 不动，空串 / null = 清除**。两把私钥加密落库 */
    waffo_merchant_id?: unknown;
    waffo_store_id?: unknown;
    waffo_product_id_test?: unknown;
    waffo_product_id_prod?: unknown;
    waffo_api_key_test?: unknown;
    waffo_api_key_prod?: unknown;
    /**
     * 告警邮件（2026-12-10，拒付提醒）。**不传 = 不动，空串 / null = 清除**。
     * `mail_smtp_pass` 加密落库，**只进不出**，响应里只有打码预览。
     */
    mail_smtp_host?: unknown;
    mail_smtp_port?: unknown;
    mail_smtp_user?: unknown;
    mail_smtp_pass?: unknown;
    mail_from?: unknown;
    mail_to?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return badRequest("请求格式不对");
  }

  const tasks: Promise<void>[] = [];
  // 审计只记「本次改了哪些字段名」，**不记值**：这里全是密钥 / 请求头这类东西
  const changedFields: string[] = [];
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

  // 上游密钥：空串表示清除。长度做个下限，防止手滑把「sk-」这种半截存进去
  if (body.aihubmix_api_key !== undefined) {
    if (typeof body.aihubmix_api_key !== "string") return badRequest("aihubmix_api_key 必须是字符串");
    const v = text(body.aihubmix_api_key);
    if (v && (v.length < 8 || /\s/.test(v))) return badRequest("密钥看起来不对（至少 8 位且不含空格）");
    tasks.push(setSetting(SETTING_KEYS.upstreamKey, v));
    changedFields.push("aihubmix_api_key");
  }

  if (body.headers !== undefined) {
    // 校验放在写库前：一条不合法就整份不保存，免得存进半截配置
    const parsed = normalizeHeaders(body.headers);
    if (!parsed.ok) return badRequest(parsed.error);
    tasks.push(setCustomHeaders(parsed.headers));
    changedFields.push("headers");
  }

  // 单价数据源：**写库前必须过 SSRF 校验**。这个地址之后会被服务端 fetch，
  // 配成 http://127.0.0.1:5432 就等于拿服务器当内网跳板。空串 = 恢复默认值。
  if (body.pricing_source_url !== undefined) {
    if (typeof body.pricing_source_url !== "string") return badRequest("pricing_source_url 必须是字符串");
    const v = body.pricing_source_url.trim();
    if (v) {
      const checked = checkSourceUrl(v);
      if (!checked.ok) return badRequest(`数据源地址不合法：${checked.error}`);
      tasks.push(setPricingSourceUrl(checked.url));
    } else {
      tasks.push(setPricingSourceUrl(null));
    }
    changedFields.push("pricing_source_url");
  }

  // 充值服务费阶梯：**整份覆盖**，传 [] / 空 表示恢复默认阶梯。
  // 校验在 lib/serviceFee.ts（起点递增、第一档必须是 0、费率非负…），
  // 坏数据一律 400 拒绝，不能存进库里——存进去的话读的时候还得再兜一次。
  if (body.service_fee_tiers !== undefined) {
    const raw = body.service_fee_tiers;
    // 空数组 / null = 恢复默认（删掉这一条，读的时候回落 DEFAULT_SERVICE_FEE_TIERS）
    if (raw === null || (Array.isArray(raw) && raw.length === 0)) {
      tasks.push(setServiceFeeTiersRaw(null));
    } else {
      const parsed = parseTiers(raw);
      if (!parsed.ok) return badRequest(`服务费阶梯不合法：${parsed.error}`);
      tasks.push(setServiceFeeTiersRaw(serializeTiers(parsed.tiers)));
    }
    changedFields.push("service_fee_tiers");
  }

  // 爱发电充值配置：凭据全部存 relay_settings，**不读环境变量**（见 lib/settings.ts 的
  // getAfdianSettings）。规则跟上游密钥一致：**不传 = 不动，传空串 = 清除**。
  // 页面上 Token 输入框留空表示「不修改」，所以前端不会传空串来清；要清得点「清除 Token」。
  // token 会自动加密落库（SETTING_KEYS.afdianToken 在 SECRET_KEYS 里），这里不用管加密。
  if (
    body.afdian_user_id !== undefined ||
    body.afdian_token !== undefined ||
    body.afdian_enabled !== undefined
  ) {
    const patch: { userId?: string | null; token?: string | null; enabled?: boolean } = {};
    if (body.afdian_user_id !== undefined) {
      if (body.afdian_user_id !== null && typeof body.afdian_user_id !== "string") {
        return badRequest("afdian_user_id 必须是字符串");
      }
      // null / 空串都算「清除这一项」
      patch.userId = body.afdian_user_id === null ? "" : body.afdian_user_id.trim();
      changedFields.push("afdian_user_id");
    }
    if (body.afdian_token !== undefined) {
      if (body.afdian_token !== null && typeof body.afdian_token !== "string") {
        return badRequest("afdian_token 必须是字符串");
      }
      patch.token = body.afdian_token === null ? "" : body.afdian_token.trim();
      changedFields.push("afdian_token");
    }
    if (body.afdian_enabled !== undefined) {
      if (typeof body.afdian_enabled !== "boolean") return badRequest("afdian_enabled 必须是布尔值");
      patch.enabled = body.afdian_enabled;
      changedFields.push("afdian_enabled");
    }
    tasks.push(setAfdianSettings(patch));
  }

  // 可信 IP：模式 + CF 共享密钥。两项一起改（配 cloudflare 得同时有密钥，见 clientIp.ts），
  // 所以合成一个 patch 一次写入，别在两个字段之间留下半截配置。
  //
  // 语义跟上面的密钥类字段一致：**不传 = 不动，空串 / null = 清除**。
  // 判「传没传」一律用 `!== undefined`，不能判真假值——空串恰恰是「清除」这个有意义的指令，
  // 写成 `if (body.ip_trust_mode)` 就会把「清除」静默吞掉，管理员点了没反应。
  if (body.ip_trust_mode !== undefined || body.origin_verify_key !== undefined) {
    const patch: { mode?: string | null; originKey?: string | null } = {};

    if (body.ip_trust_mode !== undefined) {
      const raw = body.ip_trust_mode;
      // null 跟空串一样算清除（跟 afdian 那几个字段的写法保持一致），其余只收字符串
      if (raw !== null && typeof raw !== "string") return badRequest("ip_trust_mode 必须是字符串");
      const v = raw === null ? "" : raw.trim();
      /*
       * 非法值在这里拦成 400，**不指望 setIpTrustMode 抛错来兜**：
       * 它抛的错会落到下面统一的 catch，变成「保存设置失败」500——
       * 管理员填错一个词却看到 500，会以为是库炸了，白白去查错方向。
       * 错误信息里把可选值原样列出来，照着改就行。
       *
       * 注意校验的是「是否在枚举里」，不是 parseIpTrustMode（它对非法值返回 "none"，
       * 拿它来校验会把 "Cloudflare" 这种大小写错法**悄悄存成关掉 IP 桶**）。
       */
      if (v && !(IP_TRUST_MODES as readonly string[]).includes(v)) {
        return badRequest(`ip_trust_mode 不合法：${v}（可选 ${IP_TRUST_MODES.join(" / ")}）`);
      }
      patch.mode = v || null;
      changedFields.push("ip_trust_mode");
    }

    if (body.origin_verify_key !== undefined) {
      const raw = body.origin_verify_key;
      if (raw !== null && typeof raw !== "string") return badRequest("origin_verify_key 必须是字符串");
      const v = raw === null ? "" : raw.trim();
      /*
       * 跟 aihubmix_api_key 同一个道理：太短基本是粘贴不全，存进去之后
       * CF 规则那边的头和库里的值再也对不上，表现是「配了密钥但 IP 一直走 XFF」，
       * 而且从后台看不出来（只回布尔）。宁可当场 400。
       * 不含空格：密钥要原样拼进 HTTP 头，带空白/换行会被头解析吃掉或报错。
       */
      if (v && (v.length < 8 || /\s/.test(v))) {
        return badRequest("origin_verify_key 看起来不对（至少 8 位且不含空白字符）");
      }
      patch.originKey = v || null;
      changedFields.push("origin_verify_key");
    }

    /*
     * 把模式配成 cloudflare 却没顺带给密钥：这不是错误（密钥可以之后单独配，
     * 没配时 clientIp 会整体降级按 XFF 取 IP —— 见 lib/clientIp.ts，那是有意设计），
     * 所以不返回 400。但这是最容易配错、而且配错了**看不出来**的一步，
     * 留一行 warn：后台点完保存之后，运维在日志里能立刻看到「IP 其实没按 CF 头取」。
     * 页面上则靠 settings.ip_trust.origin_key_configured 提示。
     */
    if (patch.mode === "cloudflare" && patch.originKey === undefined) {
      console.warn(
        "[settings] ip_trust_mode 已设为 cloudflare，但本次没提供 origin_verify_key；" +
          "若库里也没有，IP 将退回按 X-Forwarded-For 取（等于按 Vercel 真实 IP，不按 CF 头）",
      );
    }

    tasks.push(
      (async () => {
        // 模式先写：它的校验最严，写失败时密钥那步没必要执行
        if (patch.mode !== undefined) await setIpTrustMode(patch.mode);
        if (patch.originKey !== undefined) await setOriginVerifyKey(patch.originKey);
      })(),
    );
  }

  /*
   * ── 联网搜索凭据（2026-12-06）───────────────────────────────────────
   *
   * 单独一段处理，写法照抄爱发电 token：
   *   - `null` / 空串 = 清除（`/api/chat` 的联网随后 503，不会静默失败）；
   *   - 自动加密落库（`webSearchKey` 已登记在 SECRET_KEYS），这里不用管加密；
   *   - **只做形状粗检**（非空、无空白、长度合理），不校验「这个 key 能不能用」——
   *     那要发一次真实请求，属于额外开销和副作用，不该发生在「保存」按钮里。
   *     配错了的表现是「联网返回 401」，日志里能看到，比保存时联网探测更可预期。
   */
  if (body.web_search_key !== undefined) {
    const raw = body.web_search_key;
    if (raw !== null && typeof raw !== "string") {
      return badRequest("web_search_key 必须是字符串");
    }
    const v = raw === null ? "" : raw.trim();
    if (v) {
      if (/\s/.test(v)) return badRequest("web_search_key 不能包含空白字符");
      if (v.length < 16) return badRequest("web_search_key 看起来太短，请检查是否粘贴完整");
    }
    tasks.push(setSetting(SETTING_KEYS.webSearchKey, v || null));
    changedFields.push("web_search_key");
  }

  /*
   * ── 图片存储（Cloudflare R2，2026-12-06 加界面）───────────────────────
   *
   * 五个字段：r2_account_id / r2_bucket / r2_endpoint / r2_access_key_id / r2_secret_key。
   * 语义跟其它字段一致：**不传 = 不动，空串 / null = 清除这一项**。
   * 判「传没传」一律用 `!== undefined`——空串是「清除」这个有意义的指令，判真假值会把它吞掉。
   *
   * 走 `setR2Settings()` 而不是逐个 `setSetting`：字段名 → SETTING_KEYS 的映射只在
   * lib/settings.ts 里有一份（`readR2Item` 那边是同款映射），这里再抄一遍迟早对不上。
   * `r2_secret_key` 已在 SECRET_KEYS 里登记，写库时自动加密，这里不用管。
   *
   * **这里只校验「形状」，不校验「凭据能不能用」**：验证可用性要发一次真实请求，
   * 那是 POST /api/admin/r2/test（headBucket）的职责，不是「保存」按钮该干的。
   * 但形状得管——secret 带个换行存进去，症状是恒定的 403，从后台完全看不出来
   * （R2 的 secret 连打码预览都不回，见 r2SettingsView）。
   * 同一理由，endpoint 存进去之后会被 `new URL()` 解析、被服务端 fetch，
   * 所以只收 https（R2 自己就是 https，http 一律说明填错了；顺带挡掉一层 SSRF 面）。
   */
  if (
    body.r2_account_id !== undefined ||
    body.r2_bucket !== undefined ||
    body.r2_endpoint !== undefined ||
    body.r2_access_key_id !== undefined ||
    body.r2_secret_key !== undefined
  ) {
    // 字段名 → R2Settings 的键。做成表而不是五个 if：文案里的名字和下面的校验都从这里取
    const R2_FIELDS = {
      r2_account_id: "accountId",
      r2_bucket: "bucket",
      r2_endpoint: "endpoint",
      r2_access_key_id: "accessKeyId",
      r2_secret_key: "secretKey",
    } as const;
    const patch: {
      accountId?: string | null;
      bucket?: string | null;
      endpoint?: string | null;
      accessKeyId?: string | null;
      secretKey?: string | null;
    } = {};

    for (const [field, key] of Object.entries(R2_FIELDS) as [
      keyof typeof R2_FIELDS,
      keyof typeof patch,
    ][]) {
      const raw = body[field];
      if (raw === undefined) continue;
      if (raw !== null && typeof raw !== "string") return badRequest(`${field} 必须是字符串`);
      const v = raw === null ? "" : raw.trim();
      /*
       * 空串 = 清除，写到库里的应当是 null（不是 ""）：
       * `setSetting` 传 null 会删掉这一行，读的时候才会回落到环境变量兜底
       * （setR2Settings / readR2Item 的语义）。传 "" 也行但会留下一行空值，
       * 面板上「配过没有」的判断要靠两个地方各查一遍，没必要。
       */
      patch[key] = v || null;

      // 四项凭据类都不许含空白：它们会被原样塞进 HTTP 头的 Authorization 里
      if (v && /\s/.test(v)) return badRequest(`${field} 不能包含空白字符`);
      // account id 是 32 位十六进制；粘贴成「.r2.cloudflarestorage.com」这种常见错法要当场拦住，
      // 否则拼出来的 endpoint 是个畸形域名
      if (field === "r2_account_id" && v && !/^[0-9a-f]{32}$/i.test(v)) {
        return badRequest("r2_account_id 看起来不对：应该是 32 位十六进制字符（不要带域名后缀）");
      }
      if (field === "r2_bucket" && v && !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(v)) {
        return badRequest(
          "r2_bucket 看起来不对：3–63 位小写字母 / 数字 / 连字符，且不能以连字符开头或结尾",
        );
      }
      if (field === "r2_access_key_id" && v && v.length < 16) {
        return badRequest("r2_access_key_id 看起来太短，请检查是否粘贴完整");
      }
      // R2 的 secret 是 64 位十六进制；这里只查下限不查精确长度——
      // 万一 Cloudflare 以后改了长度，卡死在这里就成了「合理的配置存不进去」
      if (field === "r2_secret_key" && v && v.length < 32) {
        return badRequest("r2_secret_key 看起来太短，请检查是否粘贴完整");
      }
      if (field === "r2_endpoint" && v) {
        let u: URL;
        try {
          u = new URL(v);
        } catch {
          return badRequest("r2_endpoint 不是合法的地址（要 https:// 开头）");
        }
        if (u.protocol !== "https:") return badRequest("r2_endpoint 必须是 https 地址");
        if (u.search || u.hash) {
          // endpoint 会跟 /<bucket>/<key> 拼在一起，带查询串 / 锚点拼出来的是坏 URL
          return badRequest("r2_endpoint 不能带查询串或锚点");
        }
      }
      changedFields.push(field);
    }

    if (patch.endpoint !== undefined) {
      // setR2Settings 存的是原样串，getR2Settings 读的时候才去掉结尾斜杠。
      // 这里先去掉：省得库里存的跟面板上看到的不一致（管理员会以为没生效）。
      if (patch.endpoint) patch.endpoint = patch.endpoint.replace(/\/+$/, "");
    }

    tasks.push(setR2Settings(patch));
  }

  /*
   * 配了一半的 R2：**不是错误**，不 400。
   *
   * 四项必填齐了才算「配好」（getR2Configured 的 fail-closed，见 lib/r2.ts 文件头），
   * 而管理员本来就该能一项一项填——第一次填完 account id 就报错会让人以为没保存。
   * 但「配了一半 = 图片存储整体关闭」这个后果从面板上看不出来（只显示「未配置」），
   * 所以回包时把「还差哪几项」算好给界面（见下方 r2Missing）。
   */

  /*
   * ── Waffo 两把 webhook 公钥（2026-12-10 拆键）─────────────────
   *
   * 两个字段一张表，写法照抄 R2 那段（字段名 → SETTING_KEYS 的映射只在这里一份，
   * 校验文案也从表里取字段名）。语义与其它字段一致：
   * **不传 = 不动，空串 / null = 清除这一项**。
   *
   * 两个关键决定：
   *
   * 1. **非空值要过三道门**（私钥 / 公钥块 / 能解析，见下面那段注释）。
   *    PEM 只是「看起来像一串 base64」，少一行 `-----END PUBLIC KEY-----`、粘贴时混进
   *    两个全角空格，或者干脆贴成私钥，都不会在保存时自己暴露——症状是往后每一次
   *    webhook 都 401，而 401 跟「签名算法写错」长得一模一样，排查要从签名头一路查到
   *    库里的字符串。这里一次验完，把这类故障挡在保存按钮上。
   *    注意：**只验「是不是一把能用的公钥」，不验「是不是 Waffo 那一把」**——
   *    后者要把两把钥匙拿去跟实际推送比对，属于上线时的验收步骤，不是保存能判断的
   *    （拆键的来龙去脉见 docs/ledger/HISTORY.md 里 2026-12-10 那条）。
   *
   * 2. **不走 setWaffoPublicKey 之类的封装**：公钥是明码存的一项，
   *    没有清洗 / 派生规则，多包一层只会让「写进库里的到底是什么」变得要跳两处才看得清。
   *    是否加密由 SECRET_KEYS 决定（公钥不登记，故意不加密，见 SETTING_KEYS 的注释）。
   */
  if (
    body.waffo_webhook_public_key_test !== undefined ||
    body.waffo_webhook_public_key_prod !== undefined
  ) {
    const WAFFO_KEY_FIELDS = {
      waffo_webhook_public_key_test: SETTING_KEYS.waffoWebhookPublicKeyTest,
      waffo_webhook_public_key_prod: SETTING_KEYS.waffoWebhookPublicKeyProd,
    } as const;

    for (const [field, settingKey] of Object.entries(WAFFO_KEY_FIELDS) as [
      keyof typeof WAFFO_KEY_FIELDS,
      string,
    ][]) {
      const raw = body[field];
      if (raw === undefined) continue;
      if (raw !== null && typeof raw !== "string") return badRequest(`${field} 必须是字符串`);
      const v = raw === null ? "" : normalizePem(raw.trim());
      if (v) {
        /*
         * 三道门，顺序不能换：**先判私钥，再判头尾，最后才试解析**。
         * 反过来的话，私钥会先被 `createPublicKey` 成功「解析」——它对任何带密钥
         * 材料的输入都能拎出公钥部分——于是管理员看到「已配置」一片绿，
         * 而每一次验签都会失败。等他发现的时候已经是真实付款丢了。
         *
         * 第 1 道：**私钥一律拒**。命中任一条就拒，宁可误拒不可误存。
         *   - 文本里出现 `PRIVATE KEY`：覆盖 `BEGIN PRIVATE KEY`（PKCS8）、
         *     `BEGIN RSA PRIVATE KEY`（PKCS1）、`BEGIN EC PRIVATE KEY`、
         *     `BEGIN OPENSSH PRIVATE KEY`、`ENCRYPTED PRIVATE KEY` 全部变体；
         *   - `createPrivateKey()` 能成功：防的是「把私钥换个壳塞进来」。
         *     实测：裸 DER base64、以及把私钥 DER 硬包成 `BEGIN PUBLIC KEY` 头尾，
         *     `createPrivateKey` 和 `createPublicKey` 都解不出来，所以这条路挡的是
         *     其它形式的私钥包装，不是万能兜底。
         *
         * 不只校验、还要**专门给一句不同的文案**：含糊的「不是合法 PEM」在私钥场景下是
         * 错的——它确实是合法的 PEM，只是用错了地方。管理员照着「格式不对」去反复
         * 重贴，永远也贴不对。而且私钥**根本不该出现在任何 Web 表单里**：
         * 就算这次被拒，粘贴动作可能已经被浏览器密码管理器接管、被剪贴板历史记下，
         * 所以文案要把「私钥请留在 Waffo 后台」讲明白，而不是只说「格式错了」。
         */
        if (/PRIVATE KEY/i.test(v) || canBePrivateKey(v)) {
          return badRequest(
            `${field} 检测到这是私钥，不是公钥。这里只收公钥（-----BEGIN PUBLIC KEY----- 开头）。` +
              "私钥请留在 Waffo 后台，任何时候都不要粘进本系统。",
          );
        }
        /*
         * 第 2 道：**必须恰好是一个公钥块**，头和身子都得对。
         *
         * 为什么是「恰好一个」而不是「包含一个」：`createPublicKey` 会**跳过不认识的
         * 块**只认第一个能解析的。实测过：证书块在前、公钥块在后，或者公钥块后面
         * 再跟一份证书，它都照样解析成功。也就是说「只要文本里出现过 BEGIN PUBLIC KEY
         * 就放行」这条口径其实拦不住「整份 .pem 文件被粘进来」——文件里既有证书又有
         * 公钥时，两样都会被接受。这里改成数块：除了唯一那个公钥块，多出任何一块
         * （证书 / 另一把公钥 / 私钥）都算粘贴范围错了。
         *
         * 只认 `PUBLIC KEY`（SPKI）和 `RSA PUBLIC KEY`（PKCS1）这两种头：
         * `createPublicKey` 对它们都支持，别的包装形式（证书、PGP、OpenSSH）一律当贴错。
         *
         * 允许块前后有说明文字（有些导出工具会带 `# comment`），只数 `-----BEGIN xxx-----` 头，
         * 所以这类正常输入不会被误拒。
         */
        const pemBlocks = [...v.matchAll(/-----BEGIN ([A-Z0-9 ]+)-----/g)].map((m) => m[1]);
        if (pemBlocks.length !== 1 || (pemBlocks[0] !== "PUBLIC KEY" && pemBlocks[0] !== "RSA PUBLIC KEY")) {
          return badRequest(
            `${field} 不是合法的 PEM 公钥，已拒绝保存。` +
              "请只复制 Waffo 后台那一段 -----BEGIN PUBLIC KEY----- … -----END PUBLIC KEY-----，" +
              "不要整份 .pem 文件贴进来，证书（CERTIFICATE）也不算。",
          );
        }
        /*
         * 第 3 道：真能解析吗。前面两道只按文本判，这一步才验证密钥材料本身完好
         * （混进全角空格、base64 被截断，都到这里才现形）。
         *
         * 报错文案要**分得清两种失败**，这是踩过的坑：2026-12-10 管理员从后台粘贴一把
         * 完全合法的公钥，却看到「内容解析失败，可能是复制不完整」，反复重贴无效——
         * 真正的原因是复制时**漏掉了最后一行 `-----END PUBLIC KEY-----`**。
         * 旧文案把「少了 END 行」和「正文被截断」混成一句，人就无从下手了。
         * 所以先单独判 END 行在不在，再交给 createPublicKey。
         */
        if (!/-----END (PUBLIC KEY|RSA PUBLIC KEY)-----/.test(v)) {
          return badRequest(
            `${field} 缺少结尾那行 -----END PUBLIC KEY-----，已拒绝保存。` +
              "公钥必须是完整的一段：从 -----BEGIN PUBLIC KEY----- 开始、" +
              "到 -----END PUBLIC KEY----- 结束，两行都要复制进来。",
          );
        }
        try {
          createPublicKey(v);
        } catch {
          return badRequest(
            `${field} 不是合法的 PEM 公钥，已拒绝保存（头尾都在，但正文解析失败）。` +
              "多半是中间的 base64 被截断或混进了空格 / 换行以外的字符，请重新完整复制一遍。",
          );
        }
      }
      tasks.push(setSetting(settingKey, v || null));
      changedFields.push(field);
    }
  }

  /*
   * ── Waffo 收款渠道：两个开关 + 凭据（2026-12-10，C1）─────────────────
   *
   * **第一件事：不要把它写成一个三选一。** 这里有两个**正交**的开关：
   *
   *   waffo_channel_mode = afdian | waffo | both   —— 页面上给用户看哪条充值路径
   *   waffo_environment  = test   | prod           —— Waffo 那条线用哪套密钥和商品
   *
   * 为什么必须分开（旧设计错在这里）：把两者压成一个 `off`/`test`/`prod`，
   * 就变成「切到 test = 把爱发电一起关了」。而爱发电此刻**还在收真钱**，
   * 运营想开 Waffo 测试，结果把正在赚钱的那条线关掉——这是不可接受的。
   *
   * 两条 fail-closed 口径，方向都是「少开一条线 / 少收一笔真钱」：
   *   - `waffo_channel_mode` 非法 / 缺失 → 生效值 `afdian`（= 加这个开关之前的行为）；
   *   - `waffo_environment` 非法 / 缺失 → 生效值 `test`（**绝不能是 prod**，那是真钱）。
   * 读取侧的兜底在 `parseWaffoChannelMode` / `parseWaffoEnvironment`（lib/settings.ts）；
   * 这里做的是**写库前**的校验，非法值直接 400，不指望上面的 setter 抛错来兜
   * （那条路会落到统一的 catch 变成 500，管理员填错一个词却看到「保存失败」）。
   *
   * 校验用「是否在枚举里」而不是用 parse 函数：parse 对非法值返回默认值，
   * 拿它当校验就会把 `Afrian` 这种拼错**悄悄写成 afdian**、还回 200 一片绿。
   */
  if (body.waffo_channel_mode !== undefined) {
    const raw = body.waffo_channel_mode;
    if (raw !== null && typeof raw !== "string") return badRequest("waffo_channel_mode 必须是字符串");
    const v = raw === null ? "" : raw.trim();
    if (v && !(WAFFO_CHANNEL_MODES as readonly string[]).includes(v)) {
      return badRequest(`waffo_channel_mode 不合法：${v}（可选 ${WAFFO_CHANNEL_MODES.join(" / ")}）`);
    }
    tasks.push(setWaffoChannelMode(v || null));
    changedFields.push("waffo_channel_mode");
  }

  if (body.waffo_environment !== undefined) {
    const raw = body.waffo_environment;
    if (raw !== null && typeof raw !== "string") return badRequest("waffo_environment 必须是字符串");
    const v = raw === null ? "" : raw.trim();
    if (v && !(WAFFO_ENVIRONMENTS as readonly string[]).includes(v)) {
      return badRequest(`waffo_environment 不合法：${v}（可选 ${WAFFO_ENVIRONMENTS.join(" / ")}）`);
    }
    tasks.push(setWaffoEnvironment(v || null));
    changedFields.push("waffo_environment");
  }

  /*
   * Waffo 凭据六项。字段名 → getWaffoSettings 的键只在这里映射一份
   * （写法照抄 R2 那段），语义跟别处一致：**不传 = 不动，空串 / null = 清除**。
   *
   * 校验口径分两类：
   *   - **ID 类**（merchant / store / 两个 product）：只做形状粗检，不硬卡格式。
   *     Waffo 换了 ID 生成规则时，卡死在这里就成了「合理的配置存不进去」，
   *     比放过去更糟。所以这里只拦「明显贴错」的：带空白、太短。
   *   - **私钥**：必须能解析成 RSA PKCS#8（和下单签名用同一个 `loadPrivateKey`）。
   *     这是**保存时**唯一能验的，也是最值得验的——私钥错了的症状是
   *     「下单那一刻 401」，而那个 401 跟「签名算法写错」长得一模一样。
   *     私钥正文里必然有换行 / 空格，所以**不能**套 ID 那套「不许含空白」的规则。
   */
  if (
    body.waffo_merchant_id !== undefined ||
    body.waffo_store_id !== undefined ||
    body.waffo_product_id_test !== undefined ||
    body.waffo_product_id_prod !== undefined ||
    body.waffo_api_key_test !== undefined ||
    body.waffo_api_key_prod !== undefined
  ) {
    const WAFFO_CRED_FIELDS = {
      waffo_merchant_id: "merchantId",
      waffo_store_id: "storeId",
      waffo_product_id_test: "productIdTest",
      waffo_product_id_prod: "productIdProd",
      waffo_api_key_test: "apiKeyTest",
      waffo_api_key_prod: "apiKeyProd",
    } as const;
    const patch: {
      merchantId?: string | null;
      storeId?: string | null;
      productIdTest?: string | null;
      productIdProd?: string | null;
      apiKeyTest?: string | null;
      apiKeyProd?: string | null;
    } = {};

    for (const [field, key] of Object.entries(WAFFO_CRED_FIELDS) as [
      keyof typeof WAFFO_CRED_FIELDS,
      keyof typeof patch,
    ][]) {
      const raw = body[field];
      if (raw === undefined) continue;
      if (raw !== null && typeof raw !== "string") return badRequest(`${field} 必须是字符串`);
      const v = raw === null ? "" : raw.trim();

      if (field === "waffo_api_key_test" || field === "waffo_api_key_prod") {
        if (v) {
          /*
           * 私钥：先拦「贴成了公钥」这种最常见的错法，再交给真解析。
           *
           * 顺序不能反：`loadPrivateKey` 对公钥也会给一句「解析失败」，但那句话
           * 描述的是「格式不对」，而这里真正的问题是**贴错了一个字段**。
           * 含糊的「解析失败」会让人去反复重贴同一段公钥。
           */
          if (/-----BEGIN (?:RSA )?PUBLIC KEY-----/.test(v)) {
            return badRequest(
              `${field} 检测到这是**公钥**，不是私钥。这里要填 Waffo 后台给出的 API 私钥` +
                "（-----BEGIN PRIVATE KEY----- 或裸 base64），公钥请填到「Waffo 验签公钥」那一块。",
            );
          }
          try {
            const key = loadPrivateKey(v);
            if (key.asymmetricKeyType !== "rsa") {
              // loadPrivateKey 已经判过一次，这里冗余但便宜：防御它以后放宽
              return badRequest(`${field} 类型不对：需要 RSA 私钥`);
            }
          } catch (e) {
            // 文案原样转出去（它已排除密钥内容，见 lib/waffoApi.ts 的说明）
            return badRequest(`${field} 无法解析：${(e as Error).message}`);
          }
          // 存**规范化之后**的 PEM：库里存的和签名时用的必须是同一份内容，
          // 否则「后台看着是好的、下单签名却失败」
          patch[key] = privateKeyPem(v);
        } else {
          patch[key] = null;
        }
      } else {
        // ID 类：空串 = 清除；非空只拦明显贴错的（带空白、太短）
        if (v) {
          if (/\s/.test(v)) return badRequest(`${field} 不能包含空白字符`);
          if (v.length < 4) return badRequest(`${field} 看起来太短，请检查是否粘贴完整`);
        }
        patch[key] = v || null;
      }
      changedFields.push(field);
    }

    tasks.push(setWaffoSettings(patch));
  }

  // 网页对话的模型白名单：**整份覆盖**。
  // 三条规则：
  //   1. 只收真数组。字符串 / 对象 / null 一律 400 —— null 在别处是「清除」，
  //      但这里「清除」= 回退默认名单 = 全开，太危险，不给这条捷径。
  //   2. **空数组 400**（坑位防护）：`setWebModelWhitelist([])` 会删配置 →
  //      读的时候回退到试点默认名单 → 对话重新打开。管理员点「清空」本意是「关掉」，
  //      结果反而全开，必须当场拦住并告诉他怎么才能真正关闭。见上方文件头。
  //   3. 清洗后为空（例如全是空串 / 数字 / 超长名）同样 400：
  //      情况跟 2 一样，落库会变成「删配置」。
  //
  // 校验放在**写库之前**、每条字段的规则都自己判一遍，不依赖 setWebModelWhitelist
  // 的清洗结果反推——它的语义是「清洗」，不是「校验」。
  if (body.web_models !== undefined) {
    if (!Array.isArray(body.web_models)) {
      return badRequest("web_models 必须是字符串数组");
    }
    if (body.web_models.length === 0) {
      return badRequest(
        "不能清空成空数组：清空会回退到试点默认名单（等于全开）。" +
          "要关闭网页对话，请在名单里保留一个不会命中的模型名（例如 __disabled__）；" +
          "要恢复默认名单，请不传 web_models 这个字段。",
      );
    }
    // 清洗之前先粗判一遍，好给出「第几个不对」这种能照着改的文案。
    // 具体长度 / 去重 / 截断仍交给 setWebModelWhitelist（校验只留一份）。
    for (let i = 0; i < body.web_models.length; i++) {
      const m: unknown = body.web_models[i];
      if (typeof m !== "string" || !m.trim()) {
        return badRequest(`web_models[${i}] 必须是非空字符串（模型名）`);
      }
    }
    if (body.web_models.length > WEB_MODEL_WHITELIST_MAX) {
      return badRequest(`web_models 最多 ${WEB_MODEL_WHITELIST_MAX} 个模型`);
    }
    tasks.push(
      (async () => {
        // 用 setWebModelWhitelist 而不是 setSetting：清洗 / 去重 / 截断的规则只在那边一份。
        const saved = await setWebModelWhitelist(body.web_models);
        /*
         * 兜底断言：清洗后为空时，上面那行已经**把库里的配置删掉了**
         * （setWebModelWhitelist 拿到空数组就写 null）。那等于「回退默认名单 → 对话全开」，
         * 正是我们要防的那个后果。上面两道粗判理论上已经拦住这种情况，这里再判一次，
         * 是为了「setWebModelWhitelist 以后变严」时不会静默漏成全开——
         * 真到了这一步，让管理员看到一个明确的失败，好过让一批模型悄悄放开。
         *
         * 为什么抛错而不是回一个 400：此刻写库已经发生了，语义上不再是「输入不合法」，
         * 而是「服务端状态不对」。抛出去落到下面统一的 catch（500 + 日志），
         * 运维能顺着日志找到这条，管理员也知道这次保存没成功。
         */
        if (saved.length === 0) {
          throw new Error("模型名单清洗后为空，已拒绝保存（这会删除配置并回退到默认名单）");
        }
      })(),
    );
    changedFields.push("web_models");
  }

  /*
   * ── 告警邮件（2026-12-10，拒付提醒）───────────────────────────────
   *
   * 六个字段：mail_smtp_host / mail_smtp_port / mail_smtp_user /
   * mail_smtp_pass / mail_from / mail_to。
   * 语义跟其它字段一致：**不传 = 不动，空串 / null = 清除这一项**。
   *
   * **这里只校验「形状」，不验证「能不能发出去」**——后者要真连一次 SMTP，
   * 那是 POST /api/admin/mail/test 的职责，不是保存按钮该干的
   * （和 R2 的「保存」与「测试连接」分开是同一个道理）。
   *
   * 但形状要管：端口写错、主机名带空格，症状是「保存成功但永远发不出信」，
   * 而告警信本来就是「不来才知道坏了」的那种功能，等发现时已经错过拒付时限。
   */
  if (
    body.mail_smtp_host !== undefined ||
    body.mail_smtp_port !== undefined ||
    body.mail_smtp_user !== undefined ||
    body.mail_smtp_pass !== undefined ||
    body.mail_from !== undefined ||
    body.mail_to !== undefined
  ) {
    const MAIL_FIELDS = {
      mail_smtp_host: SETTING_KEYS.mailSmtpHost,
      mail_smtp_port: SETTING_KEYS.mailSmtpPort,
      mail_smtp_user: SETTING_KEYS.mailSmtpUser,
      mail_smtp_pass: SETTING_KEYS.mailSmtpPass,
      mail_from: SETTING_KEYS.mailFrom,
      mail_to: SETTING_KEYS.mailTo,
    } as const;

    for (const [field, key] of Object.entries(MAIL_FIELDS) as [
      keyof typeof MAIL_FIELDS,
      string,
    ][]) {
      const raw = body[field];
      if (raw === undefined) continue;
      if (raw !== null && typeof raw !== "string") return badRequest(`${field} 必须是字符串`);
      const v = raw === null ? "" : raw.trim();

      /*
       * 密码**不许 trim 之后就当真**：这个项目踩过一次真坑——密码结尾是 `;/`，
       * 存进 ini 时被当注释吃掉，认证一直 526。这里 trim 只为去掉粘贴带来的首尾空白，
       * 去掉之后如果中间还有空白，说明是复制时混进来的，直接拒绝比存进去更安全
       * （SMTP 登录名 / 密码带空格几乎都是粘贴事故）。
       */
      if (field === "mail_smtp_pass" && v && /\s/.test(v)) {
        return badRequest("mail_smtp_pass 不能包含空白字符（请检查是否复制时带进了空格或换行）");
      }
      if (field === "mail_smtp_host" && v && (/\s/.test(v) || v.includes("://"))) {
        return badRequest("mail_smtp_host 只填主机名，不要带协议和空格（阿里企业邮箱是 smtp.mxhichina.com）");
      }
      if (field === "mail_smtp_port" && v) {
        const port = Number(v);
        if (!Number.isInteger(port) || port <= 0 || port > 65535) {
          return badRequest("mail_smtp_port 必须是 1–65535 的整数");
        }
      }
      if ((field === "mail_from" || field === "mail_smtp_user") && v && !/^[^\s@]+@[^\s@]+$/.test(v)) {
        return badRequest(`${field} 不是合法邮箱地址`);
      }
      if (field === "mail_to" && v) {
        const list = v.split(/[,;，；\s]+/).map((s) => s.trim()).filter(Boolean);
        if (list.length === 0) return badRequest("mail_to 至少要有一个收件人");
        const bad = list.find((a) => !/^[^\s@]+@[^\s@]+$/.test(a));
        if (bad) return badRequest(`mail_to 里有不合法的地址：${bad}`);
      }

      tasks.push(setSetting(key, v || null));
      changedFields.push(field);
    }
  }

  if (!tasks.length) return badRequest("没有要改的设置");
  try {
    await Promise.all(tasks);
    // 审计只记字段名，**不记值**：origin_verify_key 是密钥，落进审计表等于多开一个
    // 长期留存的泄露面（备份、导出、运维查询都会带着它，见 lib/audit.ts 顶部）。
    // detail 形如 { fields: ["ip_trust_mode", "origin_verify_key"] }，看不出选了哪个模式、
    // 也看不出密钥任何一位——要还原「当时配了什么」，去看库里当前值。
    await logAudit({
      action: "settings.update",
      actor: { id: actor.id, username: actor.username },
      targetType: "settings",
      targetId: null,
      detail: { fields: changedFields },
      req,
    });
    const settings = await settingsSummary();
    return Response.json({
      settings,
      headers: publicHeaders(await getCustomHeaders()),
      // 跟 GET 同形：保存完立刻回显「现在生效的是什么」，
      // 管理员不用再点一次刷新才知道自己改对了没有。
      web_models: await webModelsView(),
      // 同 GET：保存 R2 后界面立刻能显示「还差哪几项」，不用再刷新一次
      r2_missing: r2Missing(settings.r2),
      /*
       * 切换 Waffo 环境之后的缓存提醒（2026-12-10）。
       *
       * **为什么必须回给界面而不是让前端自己拼**：这段文案里的秒数就是
       * `SETTINGS_CACHE_MS`，写在服务端才有唯一出处（见 settings.ts 的
       * `waffoEnvironmentSwitchWarning`）。前端把它当字符串显示，不自己算。
       *
       * 只在「本次确实提交了 waffo_environment」时给，且用**库里生效后的值**判断方向：
       * 传了但没通过校验的请求根本走不到这里。
       */
      waffo_switch_warning:
        body.waffo_environment !== undefined
          ? waffoEnvironmentSwitchWarning(settings.waffo.channel.environment)
          : undefined,
    });
  } catch (e) {
    /*
     * 写库阶段出错要分两种，不能一律 500：
     *   - setIpTrustMode 的「非法值」错误 → 400。它是输入问题不是服务故障，
     *     报 500 会把人引去查数据库。理论上上面写库前已经拦过一遍，
     *     这里是为了「settings 层的约束以后变严」时不至于又变回 500；
     *   - 其余（库连不上、upsert 失败…）→ 500，跟原来一样。
     * 用文案里的「非法」识别，因为 settings.ts 目前只有这一个「为输入而抛」的错误，
     * 而我不允许改它去加错误类型；这段是兜底，正常流程走不到。
     */
    const msg = (e as Error)?.message ?? "";
    if (/非法/.test(msg)) return badRequest(`保存失败：${msg}`);
    return jsonError(500, "保存设置失败", msg);
  }
}
