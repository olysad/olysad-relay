/**
 * Waffo Pancake **出站 API**（下单侧）的签名与建会话请求体（纯函数，无 IO）。
 *
 * 和 `waffo.ts` 分开的两个理由：
 *   1. `waffo.ts` 是**入站**验签（Webhook 公钥）+ 事件解析，语义完全不同；混在一起
 *      以后谁改入站都得先读一遍出站；
 *   2. 这里要 `createPrivateKey` / `sign`，是唯一摸私钥的模块。私钥只在服务端内存里
 *      过一道，**绝不进日志、不进审计 detail、不回任何响应**。
 *
 * ## 口径（官方文档 + 契约第四节，逐字）
 *
 *   canonical   = `${method}\n${path}\n${timestampSeconds}\n${base64(sha256(bodyStr))}`
 *   X-Signature = base64(RSA-SHA256(canonical, privateKey))
 *
 * 头：`X-Merchant-Id` / `X-Timestamp`（**秒**）/ `X-Signature` / `Content-Type: application/json`。
 * **API Key 方式不加 `X-Environment`** —— 环境由「哪把钥匙签的」决定
 * （两把私钥各自属于一个环境，Test 私钥签出来的就是测试单）。
 *
 * ## 私钥是 PKCS#8 裸 base64
 *
 * `relay_settings` 里存的是**不带 BEGIN/END** 的 base64（PEM 正文那一段）。
 * 所以这里必须自己包 PEM 头再 `createPrivateKey`：
 *
 *     -----BEGIN PRIVATE KEY-----
 *     <base64，按 64 字符折行>
 *     -----END PRIVATE KEY-----
 *
 * 直接拿裸 base64 去 `createPrivateKey` 会报 `DECODER routines::unsupported`，
 * 而那个报错看起来像「密钥内容错了」，实际只是格式没包——所以 `privateKeyPem()`
 * 单独处理这一步，并且**兼容已经是 PEM 的输入**（有人直接把 PEM 粘进后台）。
 *
 * ## `bodyStr` 必须是**将要发出去的那一个字符串**
 *
 * 签名原文里含 `base64(sha256(bodyStr))`，所以调用方必须把 `JSON.stringify(obj)`
 * 的结果**存进变量**，既拿去签名、又当 fetch 的 body。分两次 stringify 在 JS 里
 * 理论上等价、实践上迟早出事（属性顺序、`undefined`、NaN 都会变），
 * 和入站验签「必须用原始字节」是同一个坑的两面。
 *
 * 依赖方向：waffoApi → node:crypto，单向。不 import supabase / settings / 路由，
 * 所以单测里自造一对 RSA 密钥就能把签名整条链路验到底（见 tests/waffo-orders.test.ts）。
 */
import { createHash, createPrivateKey, sign, type KeyObject } from "node:crypto";

/** Waffo Pancake 的出站 API 根地址（官方文档：https://docs.waffo.ai/zh） */
export const WAFFO_API_BASE = "https://api.waffo.ai";

/**
 * 建会话的路由路径。**签名用的 path 就是这个字符串**，不含域名、不含 query。
 *
 * 单独定义而不是在调用处 `new URL(...)` 取 pathname：签名口径要的是「原样的路径」，
 * 从 URL 对象里取会经过一次规范化（大小写、`%20` 之类），两边一旦不一致就是恒 401。
 */
export const WAFFO_CHECKOUT_PATH = "/v1/actions/checkout/create-session";

/**
 * 建会话会话的有效期（秒）。官方建议范围 1 分钟 ~ 7 天，默认 24 小时。
 *
 * 取 30 分钟：这是「下单 → 跳收银台 → 付款」的现实时长，过期后就该重新下单换一个新的
 * 锁价（汇率会动）。给太长等于让用户拿着一个汇率已经过时的价去付。
 */
export const WAFFO_SESSION_TTL_SECONDS = 1800;

/**
 * 成功页的**基础地址**（不带查询串）。
 *
 * 必须是线上真实地址：Waffo 收银台在买家付款后「点完成」时把它当作 `successUrl` 用，
 * 而它是在**买家的浏览器**里打开的，不是我们的服务器。所以本地开发时它仍然指向线上
 * ——本地跑 dev 想验跳转，得另外想办法（见 `successUrlFor` 的注释）。
 */
export const WAFFO_SUCCESS_URL = "https://olysad-relay.site/pay/success";

/**
 * 拼出这一单的成功页地址：**带上 `order_no`**。
 *
 * ## 为什么必须带单号（2026-12-10 补，原先漏了）
 *
 * `/pay/success` 页靠 `?order_no=` 去查订单状态——URL 里没有单号，那个页面只能显示
 * 「没拿到单号」，买家付完钱落地到一片空白。而成功与否**不由 URL 决定**：
 * 页面拿着单号回库查 `status`，`credited` 才说「已到账」，`pending` 只说「正在确认」。
 *
 * 所以这里只是**传递查询键**，不是传递"成功"这个结论——改 URL 改不出到账。
 *
 * ## 为什么不直接返回 `WAFFO_SUCCESS_URL`
 *
 * 官方口径：`successUrl` 原样使用、不做占位符替换。所以必须在这里拼好查询串。
 */
export function successUrlFor(orderNo: string): string {
  const no = (orderNo ?? "").trim();
  // 单号是我们自己生成的（WAF- + 16 位），只有大写字母数字和连字符；
  // 仍然走一次 encodeURIComponent：这个值会进第三方页面，不让它有拼接余地
  return no ? `${WAFFO_SUCCESS_URL}?order_no=${encodeURIComponent(no)}` : WAFFO_SUCCESS_URL;
}

/**
 * CNY 一次性商品支持的支付方式。
 *
 * 实测（2026-12-10）：CNY + 一次性商品**只支持 alipay / wechat**，传 `card` 直接
 * 400 `Payment methods not supported for CNY (onetime): card`。所以这里写死两个，
 * 别「顺手把卡也加上」——那会让每一次下单都失败。
 */
export const WAFFO_PAYMENT_METHODS = ["alipay", "wechat"] as const;

/** 建会话收银台语言 */
export const WAFFO_LANGUAGE = "zh-Hans";

/** 税务分类。saas：我们卖的是订阅制的软件服务，不是实物也不是数字内容下载 */
const WAFFO_TAX_CATEGORY = "saas";

/* ---------------- 私钥 ---------------- */

/**
 * 把从**后台输入框**粘进来的文本洗干净。
 *
 * ## 为什么必须有这一步（2026-12-10 实测，不是假想）
 *
 * 管理员是在**手机**上粘私钥的。实测把一个 1624 字符、单行的 PKCS#8 裸 base64
 * 按真实粘贴行为复现（混入零宽字符 `\u200b`、全角空格 `\u3000`、CRLF）之后，
 * 解析直接失败：`error:1E08010C:DECODER routines::unsupported`。
 * ⚠️ 这三种脏字符里**只有零宽那类是真凶**，另两种旧代码本来就能清掉（见下面的实测表）——
 * 记清楚这一点，免得以后有人「优化」时把零宽那条删掉。
 *
 * 根因是那条报错**完全不提真因**：`createPrivateKey` 真正卡住的是「base64 体里混进了
 * 非 base64 字符」，而它只肯说 DECODER 不行。管理员看到这句话只会以为「密钥填错了」，
 * 于是重新复制、重新粘贴，反复几次都过不去——跟 commit `4e6d822` 那次
 * 「合法公钥被判格式错误」是**同一个 bug 的第二次出现**，只是这回轮到私钥。
 *
 * 那次给公钥写了 `normalizePem()`（在 `/api/admin/settings` 的 route 里）。
 * 这里没有 import 它，有两个理由：
 *   1. 那个函数识别的是 `BEGIN PUBLIC KEY` / `BEGIN RSA PUBLIC KEY` 的头尾，
 *      对私钥的 `BEGIN PRIVATE KEY` 不生效，直接调只会返回没清洗的高度相似结果；
 *   2. 路由文件里的非导出函数本来也不该被 lib 反向依赖（依赖方向会成环）。
 * 所以这里按**同一套清洗口径**重写一份私钥版，顺序逐条照抄：
 *
 *   ```
 *   CRLF/CR → LF
 *   去零宽/BOM/行段分隔符
 *   制表符、全角空格 → 普通空格
 *   再去掉所有空白
 *   ```
 *
 * ## 「顺序很重要」这句话要修正（2026-12-10 在 Node 里逐个字符实测过）
 *
 * 真正的问题是**旧代码根本没处理零宽那一类**，不是顺序。实测 `\s` 的匹配范围：
 *
 *   | 字符 | `\s` 匹配？ |
 *   | --- | --- |
 *   | `\u3000` 全角空格 / `\t` / `\r\n` / `\ufeff` BOM / `\u00a0` NBSP / `\u2028` `\u2029` | ✅ 旧逻辑本来就能清掉 |
 *   | **`\u200b` 零宽空格 / `\u200c` ZWNJ / `\u200d` ZWJ / `\u200e` `\u200f`** | ❌ **`\s` 匹配不到** |
 *
 * 复现：1624 字符的裸 base64、每 200 字符插一个 `\u200b`，旧逻辑洗完仍是 1632 字符、
 * 含零宽，`createPrivateKey` 当场 `error:1E08010C:DECODER routines::unsupported`。
 * 所以**真凶只有零宽那一类**；全角空格与 CRLF 是陪跑的（旧代码早能清掉）。
 *
 * 至于三条清洗之间的**先后**：零宽与空白是不相交的两批字符，谁先删结果都一样
 * （实测两种顺序输出逐字节相同）。下面按「换行 → 不可见 → 空白」写只是为了读起来顺，
 * **不要**据此以为调换顺序会出错；真正不能少的是**那一条零宽清洗**。
 * 哪天有人觉得它多余想删——先去看 A-1b 那条用例和这段实测表。
 *
 * ## 为什么不干脆「宽容地猜」
 *
 * 只删**对 base64 无意义**的字符（空白与不可见字符），绝不做「看起来像 base64 就截取」
 * 之类的猜测——猜错的方向是「用一把错的钥匙去签名」，那比报错严重得多。
 */
function cleanPastedText(raw: string): string {
  return (raw ?? "")
    // CRLF / CR 统一成 LF
    .replace(/\r\n?/g, "\n")
    // 零宽 / BOM / 行段分隔符：对 PEM 与 base64 都没有任何意义，直接删
    // （这一步**必须**在剔空白之前，见函数头注释）
    .replace(/[\u200b-\u200f\u2028\u2029\ufeff]/g, "")
    // 制表符与全角空格当普通空格处理，后面会被剔掉
    .replace(/[\t\u3000]/g, " ")
    // 所有空白（空格 / 换行 / NBSP / 其它 Unicode 空白）一律删掉：
    // 裸 base64 里它们只是排版，PEM 里的换行后面会按 64 列重新折
    .replace(/\s+/g, "");
}

/**
 * 把「PKCS#8 裸 base64」（或已经是 PEM 的）规范成可用的 PKCS#8 PEM。
 *
 * - 已经是 PEM：**先洗干净再折行**（不原样返回！粘贴带进来的零宽字符把头尾之外的
 *   每一行都污染了，原样返回等于没修）；
 * - 裸 base64：洗完按 64 字符折行，包上 `-----BEGIN PRIVATE KEY-----` / `-----END PRIVATE KEY-----`；
 * - 空串：返回空串，交给调用方判「没配」（这里不抛，配置缺失有自己的错误话术）。
 *
 * **为什么不顺手支持 PKCS#1（`BEGIN RSA PRIVATE KEY`）**：Waffo 后台给的就是 PKCS#8，
 * 支持第二种格式只是多一条没人走的路径，而「猜格式」猜错时报错更难读。
 */
export function privateKeyPem(raw: string): string {
  const v = (raw ?? "").trim();
  if (!v) return "";

  /*
   * 已经是 PEM：把**正文**（头尾之间）洗干净再按 64 列重排。
   *
   * 不能整段 `cleanPastedText` —— 那会把 `-----BEGIN PRIVATE KEY-----` 里的空格也删掉。
   * 也不能原样返回 —— 手机粘贴进 PEM 的零宽字符会留在正文每一行里，
   * `createPrivateKey` 同样报 DECODER 失败（这条正是实测出来的那一格）。
   */
  const pemMatch = v.match(
    /-----BEGIN ([A-Z ]*PRIVATE KEY)-----([\s\S]*?)-----END \1-----/,
  );
  if (pemMatch) {
    const label = pemMatch[1]!;
    const body = cleanPastedText(pemMatch[2]!);
    if (!body) return "";
    const wrapped = body.match(/.{1,64}/g)?.join("\n") ?? body;
    return `-----BEGIN ${label}-----\n${wrapped}\n-----END ${label}-----`;
  }

  // 裸 base64（Waffo 后台给的就是这种）：洗干净后按 64 列折行、包上头尾
  const body = cleanPastedText(v);
  if (!body) return "";
  const wrapped = body.match(/.{1,64}/g)?.join("\n") ?? body;
  return `-----BEGIN PRIVATE KEY-----\n${wrapped}\n-----END PRIVATE KEY-----`;
}

/**
 * 把配置里的私钥文本解析成 `KeyObject`。
 *
 * 解析失败**抛错**（而不是返回 null）：调用方拿到 null 还得再写一遍错误分支，
 * 而「私钥配错了」是最常见的故障之一（多粘了一个换行 / 少粘一段 / 粘成了公钥），
 * 让错误消息说清楚这件事比悄悄降级有用得多。错误消息**不含任何密钥内容**。
 */
export function loadPrivateKey(raw: string): KeyObject {
  const pem = privateKeyPem(raw);
  if (!pem) throw new Error("Waffo API Key 未配置（relay_settings 里没有这把私钥）");
  try {
    const key = createPrivateKey(pem);
    // RSA 才签得动 RSA-SHA256；EC / ed25519 会在 sign() 里报一个难读的错，提前拦下
    if (key.asymmetricKeyType !== "rsa") {
      throw new Error(`Waffo API Key 类型不对：需要 RSA 私钥，实际是 ${String(key.asymmetricKeyType)}`);
    }
    return key;
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    // 抛自己的话术时别把它再包一层
    if (msg.startsWith("Waffo API Key")) throw e as Error;
    // 常见根因写进消息里：这两种报错原文（unsupported / bad base64）对管理员毫无提示性
    /*
     * 错误话术里必须点出最常见的两个真因，否则管理员只看得到
     * `DECODER routines::unsupported` 这种对行动毫无指导的话：
     *   1. **粘错东西**（公钥 / 别的东西）——「别粘成公钥」这句已经在说了；
     *   2. **粘进了不可见字符**（手机上最容易发生，见 cleanPastedText 的实测记录）。
     *      清洗已经做过一遍，走到这里说明正文结构本身就不对（比如少粘了一段），
     *      所以建议「用电脑复制或先存成文件」——那是绕开手机输入法最直接的办法。
     */
    throw new Error(
      `Waffo API Key 解析失败（${msg}）：应当是 PKCS#8 私钥（裸 base64 或完整 PEM），别粘成公钥。` +
        `如果确认内容没错，可能是粘贴时混进了不可见字符（零宽字符 / 全角空格 / 换行被吃掉），` +
        `建议用电脑复制，或先把私钥存成文件再核对一遍`,
    );
  }
}

/* ---------------- 签名 ---------------- */

/**
 * body 的摘要：`base64(sha256(bodyStr))`。
 *
 * 空 body（GET / 无 body 的请求）也照算是 `sha256("")` 的 base64，
 * **不是**空串——官方口径里这一格永远是一段 base64。
 */
export function bodyDigest(bodyStr: string): string {
  return createHash("sha256").update(bodyStr, "utf8").digest("base64");
}

/** 待签名的原文。单独导出是为了测试能直接对着它断言（自己拼一遍再比） */
export function canonicalRequest(input: {
  method: string;
  path: string;
  timestamp: number;
  bodyStr: string;
}): string {
  return `${input.method.toUpperCase()}\n${input.path}\n${input.timestamp}\n${bodyDigest(input.bodyStr)}`;
}

/** 签名输入：`method` 与 `path` 按原样用（method 归一成大写，path 不动） */
export interface SignRequestInput {
  method: string;
  path: string;
  /** 秒级时间戳（**不是毫秒**；毫秒会让对端判超时或签名不匹配） */
  timestamp: number;
  bodyStr: string;
  /** 私钥：PKCS#8 裸 base64 或完整 PEM */
  privateKeyPem: string;
}

/**
 * 算 `X-Signature`：`base64(RSA-SHA256(canonical))`。
 *
 * `timestamp` 由调用方给（不在这里取 `Date.now()`）：同一个时间戳要同时进
 * `X-Timestamp` 头和签名原文，分两处取会差几毫秒——而签名原文里的时间戳
 * 和对端收到的时间戳不一致，就是恒 401。所以调用处先算一次秒，两处都用它。
 */
export function signRequest(input: SignRequestInput): string {
  const ts = Number(input.timestamp);
  if (!Number.isInteger(ts) || ts <= 0) {
    throw new Error(`签名时间戳必须是正整数秒，收到 ${String(input.timestamp)}`);
  }
  const key = loadPrivateKey(input.privateKeyPem);
  return sign("sha256", Buffer.from(canonicalRequest({ ...input, timestamp: ts }), "utf8"), key).toString(
    "base64",
  );
}

/**
 * 生成整套鉴权头（不含 Content-Type：调用方按请求有没有 body 决定要不要加）。
 *
 * **故意没有 `X-Environment`**：API Key 方式下环境由「哪把钥匙签成功」决定，
 * 加了这个头反而暗示我们以为它有用（官方文档明确说 API Key 不需要它）。
 * 把这件事写成「少写一个头」而不是「一个可配的开关」，是为了以后没人顺手加上。
 */
export function buildAuthHeaders(input: {
  merchantId: string;
  timestamp: number;
  signature: string;
}): Record<string, string> {
  const merchantId = (input.merchantId ?? "").trim();
  if (!merchantId) throw new Error("Waffo Merchant ID 未配置");
  return {
    "X-Merchant-Id": merchantId,
    "X-Timestamp": String(input.timestamp),
    "X-Signature": input.signature,
  };
}

/* ---------------- 建会话请求体 ---------------- */

/**
 * 建会话的请求体。字段名与取值**逐字**照契约第四节，少一个 `metadata.order_no` 就归不了户。
 *
 * 金额只有一处来源：调用方传进来的 `amountCny` 必须是 `calcQuote().cny`
 * （已经是「四舍五入到分」的数值），这里**只做 `toFixed(2)` 的格式化**，
 * 不做任何取整——`Math.round` 不出现在这个文件里，是刻意的。
 *
 * 为什么是 `toFixed(2)` 而不是直接传 number：官方口径要求 `amount` 是**十进制字符串**，
 * 且小数位不能超过币种精度（CNY 两位）。传 number 时 `73.3` 序列化成 `"73.3"`，
 * 实测能过，但 `0.1 + 0.2` 那种浮点尾巴会拼出 `73.30000000000001` 直接 400。
 */
export interface CheckoutBodyInput {
  /** 环境对应的商品（PROD_…），两环境不同，别混 */
  productId: string;
  /** 应付人民币，**必须**是 `calcQuote().cny` */
  amountCny: number;
  /** 本地单号：同时进 orderMerchantExternalId 与 metadata.order_no */
  orderNo: string;
  /** 成功页；默认 `WAFFO_SUCCESS_URL` */
  successUrl?: string;
  /** 会话有效期（秒）；默认 `WAFFO_SESSION_TTL_SECONDS` */
  expiresInSeconds?: number;
}

/** 建会话请求体的形状（前端 / 测试都能对着它断言） */
export interface CheckoutBody {
  productId: string;
  currency: "CNY";
  priceSnapshot: { amount: string; taxIncluded: boolean; taxCategory: string };
  orderMerchantExternalId: string;
  metadata: { order_no: string };
  successUrl: string;
  expiresInSeconds: number;
  includePaymentMethods: string[];
  language: string;
}

export function buildCheckoutBody(input: CheckoutBodyInput): CheckoutBody {
  const productId = (input.productId ?? "").trim();
  if (!productId) throw new Error("Waffo 商品 ID 未配置（waffo_product_id_test / _prod）");
  const orderNo = (input.orderNo ?? "").trim();
  if (!orderNo) throw new Error("本地订单号不能为空");

  const amount = Number(input.amountCny);
  // 兜一道：NaN / Infinity / 负数 / 0 都到不了这里（calcQuote 保证 > 0），
  // 但这条函数是纯函数、别处也可能调，宁可自己拦一次也不要把 "NaN" 发给对端
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`应付人民币金额不合法：${String(input.amountCny)}`);
  }

  const expiresInSeconds = input.expiresInSeconds ?? WAFFO_SESSION_TTL_SECONDS;
  if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 60 || expiresInSeconds > 7 * 24 * 3600) {
    throw new Error(`会话有效期必须是 60 ~ ${7 * 24 * 3600} 之间的整数秒，收到 ${String(expiresInSeconds)}`);
  }

  return {
    productId,
    currency: "CNY",
    priceSnapshot: {
      // 只格式化不取整：amount 的来源只能是 calcQuote().cny
      amount: amount.toFixed(2),
      taxIncluded: false,
      taxCategory: WAFFO_TAX_CATEGORY,
    },
    orderMerchantExternalId: orderNo,
    metadata: { order_no: orderNo },
    successUrl: input.successUrl ?? successUrlFor(orderNo),
    expiresInSeconds,
    includePaymentMethods: [...WAFFO_PAYMENT_METHODS],
    language: WAFFO_LANGUAGE,
  };
}

/**
 * 从 create-session 的回包里取 `{ sessionId, checkoutUrl, expiresAt }`。
 *
 * 官方回包是 `{ data: { sessionId, checkoutUrl, expiresAt } }`。`expiresAt` 在实测样本里
 * 一直是 ISO 字符串，但这里接受字符串 / 毫秒数两种（换一种形状就当「没给」，
 * 不给整个下单流程添一次崩溃）——它只是展示用的过期时间，缺了不影响收钱。
 */
export interface CheckoutSession {
  sessionId: string;
  checkoutUrl: string;
  /** ISO 字符串；回包里没有就是 null */
  expiresAt: string | null;
}

export function parseCheckoutSession(payload: unknown): CheckoutSession {
  const root = payload as { data?: unknown } | null | undefined;
  const data = (root?.data ?? payload) as Record<string, unknown> | null | undefined;
  const sessionId = typeof data?.sessionId === "string" ? data.sessionId.trim() : "";
  const checkoutUrl = typeof data?.checkoutUrl === "string" ? data.checkoutUrl.trim() : "";
  if (!sessionId) throw new Error("Waffo 建会话回包里没有 sessionId");
  if (!checkoutUrl) throw new Error("Waffo 建会话回包里没有 checkoutUrl");
  // 收银台地址要拿去跳转，只认 http(s)：别的协议（javascript: / data:）一律不收
  if (!/^https?:\/\//i.test(checkoutUrl)) {
    throw new Error(`Waffo 建会话回包的 checkoutUrl 不是 http(s) 地址：${checkoutUrl.slice(0, 80)}`);
  }

  const rawExpires = data?.expiresAt;
  let expiresAt: string | null = null;
  if (typeof rawExpires === "string" && rawExpires.trim()) {
    const t = Date.parse(rawExpires);
    expiresAt = Number.isFinite(t) ? new Date(t).toISOString() : null;
  } else if (typeof rawExpires === "number" && Number.isFinite(rawExpires)) {
    expiresAt = new Date(rawExpires).toISOString();
  }

  return { sessionId, checkoutUrl, expiresAt };
}
