# 换收款渠道：Waffo Pancake（第一步已上线，入账未做）

> **状态：第一步已完成，入账未做。** 2026-12-09 落档，2026-12-10 开工。
>
> **已做**：`/api/pay/waffo/webhook` 收事件 → 验签 → 落库去重 → 回 2xx，**不入账**。
> 表 `relay_pay_webhook_events` 只存事件，不是订单表；契约见 [ref/api.md](../ref/api.md)。
> 测试环境真实推送 20 条已全部收到（`order.completed`、11 种 `subscription.*`、
> `refund.*`、`chargeback.*`、`dispute.*`），字段核对结果见下面「实测样本比文档多了什么」。
>
> **已验**：API Key 签名、`priceSnapshot` 建会话与锁价、CNY 金额精度、支付方式筛选、
> **真实付款两笔（国内 + 保加利亚 IP）扣款与快照逐分一致**。结果写在各节「实测」里。
> **未做**（逐项登记在[技术债总账](../ledger/TECH-DEBT.md)的 W 节）：
> 本地订单表 / 下单 / 入账 / 退款拒付争议处置（W2）、测试数据与 ¥3 实付款清理（W3）。
> **2026-12-10 另做完了 KYB 要的网站侧素材**：公开定价页 `/pricing`、服务条款 `/terms`、
> 隐私政策 `/privacy`、可接受使用政策 `/aup`，以及全站站脚——见下面「审核要求」。
> **还欠 Prompt Sift**（AI 类应用的硬门槛）。
>
> **为什么现在写它**：爱发电的创作者资质审核一直没出结果（2026-12-02 实测被拒一次，
> 之后一直在审核中）。等待没有时限，**「不做 Webhook、靠用户点『我已支付』查单」这个
> V1 妥协就永远不会被消掉**。Waffo Pancake 是记录商（Merchant of Record）方案，
> 能把这层妥协整个拿掉。
>
> 相关：[爱发电充值](../AFDIAN.md)（现在的唯一充值路径）、[金额结算](../BILLING.md)、
> [限额模型](../QUOTA.md)、[接口契约](../ref/api.md)、[表与迁移](../ref/schema.md)。
> 官方文档：<https://docs.waffo.ai/zh>。

> 本文是**还没做的设计方向**，不是「已实现」。下面出现的字段名、函数名都是**提议**，
> 真动手时以官方文档当时的最新版本为准。

## 一句话

用户点「充值」→ 我们服务端算好人民币金额 → 用 `priceSnapshot` 建一个锁定这个价的
收银台会话 → 用户跳过去付款（支付宝 / 微信 / 卡都行）→ 平台推 `order.completed`
Webhook → 我们在事务里入账。**用户不再需要手动点「我已支付」，也不需要查单。**

## 换掉的是什么

| | 爱发电（现状） | Waffo Pancake |
| --- | --- | --- |
| 谁收钱 | 爱发电，我们去查 | 记录商代收，我们是「商户」 |
| 怎么知道付了 | **用户点「我已支付」→ 我们 `query-order`** | **Webhook 主动推** |
| 金额 | 跳转链接上预填，**用户可改** | `priceSnapshot` 锁定，**用户改不了** |
| 归户 | 留言里塞归户码 `REL-XXXXXXXX` | `orderMerchantExternalId` 带回 |
| 到账 | 平台侧的钱 | 以 **USD** 结算，提到大陆银行卡 / 支付宝 |
| 付费方式 | 爱发电余额 / 微信 / 支付宝 | 卡、Apple Pay、Google Pay、**支付宝、微信** |

**最值钱的一条**：金额由我们锁死。现在爱发电那条路用户可以在付款页把金额改小，
入账时要按「实付 / 应付」比例折算（`proRateUsd`），这条折算逻辑可以一起退役。

## 已核实的接口事实（对着官方文档核过，不是推断）

写代码前**必须重新核一遍**，官方文档在改（2026-12 就改过金额字段含义）。

### 1. 自定义金额：`priceSnapshot`

`POST /v1/actions/checkout/create-session` 的请求体里有 `priceSnapshot`：

```json
{
  "productId": "PROD_xxx",
  "currency": "CNY",
  "priceSnapshot": { "amount": "73.30", "taxIncluded": false, "taxCategory": "saas" },
  "orderMerchantExternalId": "REL-XXXXXXXX",
  "expiresInSeconds": 1800,
  "includePaymentMethods": ["alipay", "wechat"]
}
```

| 规则 | 后果 |
| --- | --- |
| **只有 API Key 能用** | Store Slug（浏览器端那条路）传了会被**静默忽略**，不报错 |
| 必须先有 `productId` | 得先建一个一次性商品当「槽位」，快照只换金额不换商品 |
| 金额格式很严 | 非负小数字符串；**小数位不能超过币种精度**，超了 400，**平台不替你四舍五入** |

**实测（2026-12-10，Test 环境真建会话，11 组金额）**：

| 输入 | 结果 |
| --- | --- |
| `"73.30"` / `"73.3"` / `"73"` / `"73.00"` | ✅ 都接受 —— 尾零可有可无，**不要求补齐两位** |
| `"73.345"` | ❌ 400 `CNY allows at most 2 decimal places` —— **CNY 是两位，不是零位** |
| `"73.30"` 配 `JPY` | ❌ 400 `JPY does not allow decimal places` —— 精度随币种变，**不能写死两位** |
| `"-73.30"` / `"1,073.30"` / `"7.33e1"` | ❌ 400 `must be a non-negative decimal string` |

**结论**：`calcQuote` 出来的 `cny` 本来就是「四舍五入到分」（两位小数），
`toFixed(2)` 直接能填进快照，**不用再补取整**；但换成别的币种就必须按币种精度输出。
| 整个会话期锁价 | 默认锁 24 小时；按需传 `expiresInSeconds`（建议 1 分钟 ~ 7 天） |

### 2. 微信 / 支付宝

| | 微信支付 | 支付宝 |
| --- | --- | --- |
| 定价货币 | **仅 USD 或 CNY** | **仅 USD 或 CNY** |
| 单笔 / 累计上限 | USD 订单 $140；CNY 订单 **每人每自然月 ¥1,000 累计** | USD 约 $40,000；CNY ¥300,000 |
| 支付类型 | **仅一次性** | **仅一次性** |
| 手续费 | 3.9%、无固定费 | 3.9%、无固定费、退款不收费 |
| 开通 | **审核通过后自动开通，不用自己申请商户号** | 同左 |

用 `includePaymentMethods` / `excludePaymentMethods`（取值 `card` / `applepay` /
`googlepay` / `wechat` / `alipay`）可以只显示其中一种；传了该组合不支持的方式会 400。

**实测（2026-12-10，CNY + 一次性商品）**：

| 传法 | 结果 |
| --- | --- |
| `includePaymentMethods: ["alipay"]` / `["wechat"]` / `["alipay","wechat"]` | ✅ 200 都能建会话 |
| `includePaymentMethods: ["card"]` | ❌ 400 `Payment methods not supported for CNY (onetime): card` |
| `includePaymentMethods` 与 `excludePaymentMethods` 同时传 | ❌ 400 `mutually exclusive` |
| `["paypal"]` 这种无效值 | ❌ 400，**错误信息里直接列出全部合法取值**（拿到这份清单就不用猜） |

**关键**：**CNY 一次性商品只支持 `alipay` / `wechat`**，`card` 不行。
草案里写的「卡、Apple Pay、Google Pay 都能付」在 CNY 定价下**不成立**——
这条直接推翻了「换个收银台而已」的判断，也影响「海外用户怎么充值」这个产品问题。

**另一条**：店铺商品锚定的价格是 `CNY 1.00`（`onetimeProducts.prices`），
**不传 `priceSnapshot` 也能建会话**（回落到商品价）。所以快照是「改价」不是「定价」，
`productId` 那个商品的底价要设成一个**不会被误用**的值。

### 3. Webhook

- 验签：请求头 `X-Waffo-Signature: t=<ms>,v1=<base64>`，用**原始 body** 验，
  签名输入是 `${t}.${rawBody}`，RSA-SHA256。**时间窗要放到 45 分钟**——
  重试会重放最初的签名头，最后一次在首发 31 分钟后到达，5 分钟窗会把合法重试全拒掉。
  `v1` 的 base64 变体（标准 / url-safe / 省 padding）实现时**三种都试**，否则静默解出错字节。
- 去重键：`(eventType, eventId)`。**单次投递可能多次到达**，必须幂等。
- 响应：**10 秒内**回 2xx，否则重试（最多 3 次，间隔 12 秒 / 2 分 28 秒 / 30 分 8 秒）。
  **先落盘再回 2xx**：先回 200 再异步写，写失败就是丢事件而对方已认为送达。
- 事件信封：`{ id, timestamp, eventType, eventId, storeId, storeName, mode, data }`，
  顶层没有签名、没有通知 id，**签名只在请求头里**。`mode` 是 `test` / `prod`，
  **验签通过之后才可信**。
- 环境是**两套平台级公钥**（Test / Prod，所有店铺共用同一对）。选钥**不看 `X-Environment`
  头**——真实推送不保证带它。现在是两把都验、验中的那把所属环境必须等于 body 的 `mode`。
  配错的表现仍是验签恒失败。
- `includePaymentMethods` 里的**支付方式取值必须被「产品类型 × 货币」组合支持**，
  否则建会话直接 400。

### 4. 实测样本比文档多了什么（2026-12-10，测试环境真实推送 20 条）

**下面每一条都是实测出来的，和官方文档不一致时以实测为准。**

| 发现 | 后果 |
| --- | --- |
| **`eventId` 两种形状**：带 `-<ISO时间戳>` 后缀的是「可重复发生」的事件（`past_due` / `canceling` / `*.updated`），不带的是「一个对象一个号」 | 说明 `(eventType, eventId)` 去重键是对的；别按 id 前缀猜「是不是同一条」 |
| **`order.completed` 的 `listPrice` 里没有 `listTotal` / `discountAmount`** | 官方表格说「总是带」，实测没带（文档自己留了「引入前的付款不带」）。**代码不能假定这两项存在** |
| **`amount` 字段官方标了 Deprecated**，实测里和 `chargedAmount` 并存 | 一律读 `chargedAmount` 或 `listPrice.total`，**不要读 `amount`** |
| **退款有两个金额**：`originalChargedAmount`（原支付实收）与 `originalPayment.total`（原支付应收） | 退款的金额上限是 `originalChargedAmount`，不是 `originalPayment` |
| **退款有自己的业务号** `refundTicketMerchantExternalId`，和 `orderMerchantExternalId` 不是一回事 | 退款归户用退款单号，订单号只能用来找原订单 |
| **订阅退款在测试推送里不带 `periodNumber`**（生产会带） | 别用测试样本断言「退款没有 `periodNumber`」 |
| **`chargeback.*` 的字段在 `data.chargeback` 块里**（`chargebackId` / `deadline` / `lifeCycle` / `chargebackFee`），费率为 `null` | 拒付有响应时限，不能当通知看完就扔 |
| **`dispute.*` 是全新的一类**：`data.dispute`，微信支付投诉会带 `source: "wechat"` 与 `respondBy` 响应时限 | **原方案完全没考虑**。微信投诉有监管响应时限，不处理是合规风险 |
| **测试推送金额恒为 0、商品名 `[TEST] Webhook Verification`、`buyerEmail` 是 `test-webhook@waffo.com`** | 测试推送永远验不出「真实扣款 vs 本地快照」这类金额问题，必须走 Test 模式真实下单 |
| **`orderMerchantExternalId` 只在结算时设置过才出现** | 真实建会话必须填本地订单号，否则归户找不到 |
| **`checkout.completed` / `checkout.expired` 在测试推送里可发，但本次没测** | 建会话 → 跳转那条流程要用它判断会话是否过期，做那步时补测 |

### 5. 真实付款验到了什么（2026-12-10，Test 环境实付两笔）

测试推送金额恒为 0，这一节是**真走了一遍收银台**才拿到的。两笔：¥1 用国内 IP、¥2 用保加利亚 IP。

| 项目 | #23（国内） | #24（保加利亚） |
| --- | --- | --- |
| `billingDetail.country` | `CN` | **`BG`** |
| `chargedAmount` | `1.00` | **`2.00`** |
| `currency` / `amount` | `CNY` / `1.00` | **`CNY`** / `2.00` |
| `paymentMethod` / `Brand` | `ewallet` / `wechatpay` | 同左 |

**结论**：**CNY 定价 + 境外 IP 没有被按当地币种扣款**，`chargedAmount` 与下单快照逐分一致。
`priceSnapshot` 锁价是真的，用户改不了金额。

另外三条只在真实付款里才出现：

- **`billingDetail` 只有真实付款才带**（测试推送里没有），里面是 `{country, isBusiness}`。
- **真实付款的 `listPrice` 带 `listTotal` 和 `discountAmount`**；测试推送里没有（见上一节）。
  所以「不能假定这两个字段存在」这条**同时适用于真实付款**，只是旧订单才缺。
- **`billingDetail.country` 是账单地址、不是 IP**，只影响税务预览和地址表单，
  **不影响收银台提供的支付方式**。收银台显示什么币种由「打开收银台那一刻的 IP」决定。

> ⚠️ **这条结论的边界**：两笔的 `billingDetail.country` 都记录正确（`CN` / `BG`），
> 但支付方式都是微信（`wechatpay`）。所以验到的是「境外账单地址 + CNY 定价 → 扣款仍是 CNY」，
> **没有单独验证「收银台页面本身报价成什么币种」**——那要看付款前页面上显示的数字，
> Webhook 里拿不到。要彻底闭环得在境外 IP 下**付款前**看一眼收银台。

## 定下来的方案：CNY 定价

**决定用 CNY 定价，不用 USD。** 理由三条：

1. 用户群体是中国大陆，支付宝/微信是主力。CNY 定价时，买家看到的价、扣的款、
   我们算的价**是同一个数**，不会出现「页面报价 ¥73.3、收银台显示 ¥75」这种对不上；
2. 微信支付在 **USD 定价**时要经 HKD 中转两次换汇，买家实付会更飘；
3. 我们的服务费阶梯本来就是按人民币感受设计的（`serviceFee.ts`）。

**代价**：CNY 定价的订单，如果买家 IP 在境外，平台可能按当地货币扣款
（本地币种定价默认开着）。**这一条本文没法从文档确认，测试模式里必须实测**——
见下面「动手前必须验证的第 1 条」。

## 钱怎么算：一个函数，两条渠道共用

**不能有第二套算法。** 现在的 `calcQuote(usdAmount, rate, tiers)` 算出来已经是
「人民币、精确到分」（`Math.round(totalUsd * rate * 100) / 100`），正好就是
`priceSnapshot.amount` 要的格式。

改动只有一处：把最后那步取整从 `calcQuote` 里**挪成显式的一步**，让两条渠道都拿到
同一份「已经取整、可以直接印在页面上、也可以直接填进快照」的数值：

```
目标本金 usd ──calcServiceFee──► 服务费 fee_usd
                                   │
                                   ▼
                    应付人民币 cny = round2((usd + fee) × rate)
                                   │
                    ┌──────────────┴──────────────┐
                    ▼                             ▼
           爱发电：预填到跳转链接        Waffo：塞进 priceSnapshot.amount
                    │                             │
                    ▼                             ▼
           用户可改 → proRateUsd 折算      用户改不了 → 全额入账
```

**只让 `calcQuote` 一个地方做取整**，别让 Waffo 那条线再写一次
`Math.round(x * 100) / 100`——两份取整迟早会差一分钱。

## 本地订单表：新建 `relay_pay_orders`，不动爱发电的表

**不改造 `relay_afdian_orders`。** 它是爱发电专用、跑着真实付费流程的表，
为了兼容两套渠道去改它的语义，风险远大于收益。新渠道用新表，爱发电那条线一行不动。

`relay_pay_orders` 的列（提议，最终以 [ref/schema.md](../ref/schema.md) 为准）：

| 列 | 类型 | 含义 |
| --- | --- | --- |
| `id` | `bigserial` | 主键 |
| `channel` | `text not null`，`check in ('waffo')` | 走哪个渠道。留成文本是为以后加渠道，不是现在就加 |
| `user_id` | `bigint not null → relay_users` | 谁付的 |
| `order_no` | `text not null unique` | 本地订单号，同时填进 `orderMerchantExternalId` |
| `usd_amount` / `fee_usd` | `numeric(12,4)` | 目标本金、服务费，**下单时快照** |
| `amount_cny` | `numeric(12,2) not null`，`check > 0` | 应付人民币，**下单时快照** |
| `rate_usd_cny` / `rate_source` / `rate_at` | `numeric(10,6)` / `text` / `timestamptz` | 汇率快照 |
| `external_id` | `text unique` | 平台侧订单号（`ORD_…` / 支付号 `PAY_…`），去重靠它 |
| `environment` | `text not null`，`check in ('test','prod')` | **测试和正式必须分得开**，否则测试单会污染正式额度 |
| `status` | `text not null` | 复用爱发电那五个状态 |
| `raw` | `jsonb` | 最近一次 Webhook 载荷，排障用 |
| `created_at` / `paid_at` / `credited_at` | `timestamptz` | 时间线 |

**状态机直接沿用爱发电那套五态**（`pending` / `credited` / `cancelled` / `expired` /
`ignored`），语义一模一样，页面和用户心智都不用改。区别只有一个：**入账由 Webhook 触发，
不再有「我已支付」这个按钮。**

## 入账：按本地快照，绝不按回调金额

**这是全方案最容易错钱的一条。**

Webhook 的 `order.completed` **不带我们下单时传的 `priceSnapshot`**，只有
`chargedAmount`（实际扣款，含本地币种换算的可能）。所以：

```
Webhook 到 → 用 orderMerchantExternalId 找回本地订单行
          → 读订单行里的 amount_cny / usd_amount / fee_usd（下单快照）
          → 事务里 CAS status: pending → credited + 原子加额度
          → 不碰 chargedAmount 的数值
```

`chargedAmount` 只用来**对账告警**（和快照对不上就记日志、进总账），**绝不参与折算**。
理由：一旦用回调金额反推额度，本地快照就失去意义，「用户该得多少」就有了两个来源。

**幂等**沿用爱发电同样三层：数据库事务函数里 CAS 订单置 `credited` + 加额度；
`external_id` 唯一约束是最后一道闸；额度加法在 SQL 里做自增，不 read-modify-write。
另外再加一层：**`(eventType, eventId)` 先去重表**，因为同一投递会重试到达
（已在第一步落地：`relay_pay_webhook_events` 的 `event_key` 唯一约束）。

**退款 / 拒付 / 争议不是入账的补充，是必须一并设计的另一半**（2026-12-10 实测补）：

| 事件 | 必须做的事 | 不做的后果 |
| --- | --- | --- |
| `refund.succeeded` | 冲减已给的额度（可退成负）；金额上限取 `originalChargedAmount` | 用户付了又退，额度还在 |
| `refund.failed` | 只记录，不冲减 | 误冲减会把没退成的钱退掉 |
| `chargeback.filed` / `updated` | 立刻停用相关额度 + **盯 `deadline`**，逾期不响应直接判输并加 $25 拒付费 | 钱和额度双输 |
| `dispute.*` | 微信支付投诉有 `respondBy` 监管响应时限；转人工处理 | **合规风险**，不是技术问题 |

退款的另一个硬约束：**退款金额不能超过账户当前可提款余额**，钱还在 10 个工作日清算期里时退不了，
这条必须写进退款政策，否则会变成客服事故（见「钱上的代价」）。

## 和爱发电的共存与切换

**不硬切。** 现有爱发电链路（`/orders`、`/api/pay/afdian/*`、`orderStore.ts`、
`relay_afdian_orders`）**一行不动**，Waffo 走独立的 `/api/pay/waffo/*`。

后台加一个「充值渠道」开关（沿用 `relay_settings` 那套）：

- `afdian`（默认，现状）：`/orders` 走现在这条路；
- `waffo`：`/orders` 走新路；
- `both`：页面上让用户选，两条都在。

切换开关是**运营动作**，不是部署动作——KYB 没通过、或者线上出问题，
改一个设置就退回爱发电，不需要发版。这也是为什么两条线必须能同时存在。

**开关配好之后，老订单列表要能同时展示两种渠道的订单**——这是唯一需要动到
`orderStore.listOrders` 的地方：改成「两张表 UNION 后分页」。这一步留在最后做，
前面几步都不需要。

## 分四步走，每步都能独立回滚

| 步 | 做什么 | 状态 |
| --- | --- | --- |
| 0 | Webhook 收事件 + 验签 + 去重落库（`relay_pay_webhook_events`），**不入账** | ✅ 2026-12-10 上线，已用测试环境真实推送验收 |
| 1 | 建 `relay_pay_orders` + 写 `waffo.ts`（建会话、验签） | 未做 |
| 2 | Webhook 路由接入账事务函数；**测试模式**跑通一次真实付款 | 未做 |
| 3 | `/orders` 加渠道开关和 Waffo 分支 | 未做 |
| 4 | 订单列表合并展示；老渠道降级为备用 | 未做 |

**每一步都只在测试环境验证之前，不碰真钱。** KYB 通过前 `prod` 环境建会话会直接
403（`Store is not approved for production payments`），这条正好当安全网。

## 审核要求（KYB）：动手前必须先补齐的东西

| 要求 | 现状 | 说明 |
| --- | --- | --- |
| **公开定价页** | ✅ 2026-12-10 有了（`/pricing`） | 免登录、列出阶梯费率 / 代表金额实付价 / 一次性付费不续费 / 限额 / 退款。价格从费率与实时汇率算出来，不写死 |
| **服务条款 + 隐私政策** | ✅ 2026-12-10 有了（`/terms`、`/privacy`） | 免登录、页脚可达。正文按**代码事实**写，不是模板照抄 |
| **公开 AUP** | ✅ 2026-12-10 有了（`/aup`） | 六类禁止内容逐条 + 举报渠道 + 处置机制 + 平台侧审核现状 |
| **域名验证** | ✅ 已完成（用户侧） | 走「邮箱域名自动匹配」那条路：客服邮箱与站点同域 |
| 客服邮箱一致 | ✅ | `support@olysad-relay.site`（阿里云企业邮箱）。站点展示、KYB 提交、收据三处必须一致——邮箱只在 `_components/site.ts` 定义一处 |
| 无商标冲突、如实营销 | ⚠️ | 站名是「某某的 relay」，文案别把自己写成「代购上游」。条款里已如实写「本站不是模型提供方」 |
| **AI 应用合规** | ◐ 部分 | 模型披露（点名系列）与 AUP 已做；**Prompt Sift 仍未接**，见下 |

**AI 类应用是硬门槛**（官方原文：所有 AI 类应用都必须接入）。站点只要有对话式
AI 产品（`/chat`），就要做到：

- 接 **Prompt Sift** 审核用户输入，**每次生成都要存下对应的 `requestId`**（❌ 未做）；
- 输出也要过一遍审核再展示；
- 公开 **AUP 页面**，逐一列出六类禁止内容 + 举报渠道 + 违规处置机制；
- **披露底层模型**（具体名字，不能写「30+ 模型」）；
- 审核通过后还有**持续监测**，停止调用会被暂停收款。

> ⚠️ 如果只做 `/v1` 转发、不暴露对话界面，这一块可能轻很多——**但审核员看的是网站**。
> 这条要在提交 KYB 前想清楚，别等被要求修改才补。

## 钱上的代价（比爱发电贵，必须算进报价）

| 项目 | 费用 |
| --- | --- |
| 每笔成功交易 | **3.9% + $0.50**（微信 / 支付宝：3.9%，无固定费） |
| 退款 | 卡每笔 $1.00；微信 / 支付宝 **$0** |
| 提现 | **1%，最低 $10 / 次** |
| 拒付 | $25 起 |
| 清算 | 约 **10 个工作日** |

**这几条会改变定价模型**，不是「换了个收银台」那么简单：

1. **$0.50 固定费吃掉小额充值**。用户充 $1，卡支付光固定费就是 50%；
   支付宝没有固定费，但 3.9% 一样在。现在服务费阶梯是按「爱发电免费」设计的，
   换过去要重新算。
2. **退款受可提款余额限制**：文档硬性规定「退款金额不超过账户当前的可提款余额」。
   用户刚充值、钱还在 10 天清算期里时，**退款是退不了的**。这条必须写进退款政策，
   否则会变成客服事故。
3. **提现最低 $10 / 次**：小额充值攒够再提，否则手续费比利润还高。

## 动手前必须验证的三件事（测试模式就能做）

| # | 要验的 | 状态 |
| --- | --- | --- |
| 1 | **CNY 定价 + 境外 IP 会不会被按当地币种扣**。会的话 `chargedAmount` 就和本地快照对不上 | ✅ **已验**：BG 账单国家实付 ¥2，`chargedAmount` 仍是 `CNY 2.00`（边界见上面第 5 节） |
| 2 | **微信 ¥1,000 月度累计怎么表现**：收银台不显示微信，还是显示后付款失败 | ⚠️ **验了一半**：`["wechat"]` 能建会话（预筛这条路通），额度用完时的表现没验 |
| 3 | **`priceSnapshot` 的小数位规则** | ✅ **已验**：CNY 两位，`"73.30"` / `"73.3"` / `"73"` 都收，三位 400 |

> 上面三条**没有任何一条能靠 Webhook 测试推送验出来**：测试推送金额恒为 0、
> 支付方式是 `test`、`chargedAmount` 永远是 `"0.00"`（2026-12-10 实测 20 条）。
> 必须走 **Test 模式的真实下单**，跑一次收银台。

## 已知的、否掉的选项

- **继续等爱发电认证**：没有时限，且就算认证通过，也只是补上 Webhook，
  「用户手动点我已支付」这个妥协仍在。**不选**。
- **只开微信、不开支付宝**：微信有按月累计 ¥1,000 的硬顶，重充值用户在月中会付不了。
  **两个都开着，靠 `includePaymentMethods` 预筛**。
- **改 `relay_afdian_orders` 兼容两套渠道**：会把一个正在跑真钱的表改出语义分叉。
  **新建表**。
- **用 Store Slug 建会话**：那样 `priceSnapshot` 会被静默忽略，等于没做动态金额。
  **必须用 API Key，金额必须服务端算。**

## 待定

- ~~**公开定价页怎么表达**~~ → **2026-12-10 定了方案 A：动态充值阶梯。**
  页面展示阶梯费率 + 几个代表金额的实付价，价格实时算（费率 + 汇率），不做固定面值套餐——
  所以 `priceSnapshot` 仍是「按用户填的金额锁价」，与定价页一致。
- KYB 用哪个主体提交（个人 / 公司），站点要不要为审核单独做一个落地页。
- **CNY 定价下海外/卡用户怎么充值**：实测 CNY 一次性商品只支持 `alipay` / `wechat`，
  `card` 直接 400。要么接受「只有支付宝微信」，要么对海外用户另开 USD 定价会话
  （那要处理汇率和 `chargedAmount` 差异）。
- **生产模式怎么验证，还没有答案（2026-12-10 提出，未决）**。
  生产密钥与测试密钥是两套，而生产模式下**没有「不付款就造一条 prod 事件」的入口**：
  要伪造 prod 事件得有 Waffo 手里的 Prod 私钥，我们没有。所以「prod 那把公钥配得对不对」
  没有任何免费手段可以预演，只能等第一笔真实付款去暴露。
  **要找入口的三件事**：生产后台有没有「发测试推送」、能不能建 ¥0 / 极小金额订单、
  投递记录页能不能看到历史投递的原始 body。三样都没有的话，就得接受
  「第一笔真付款即验收」，此时至少要做到：日志能定位问题（已加 `body.mode` /
  验中钥匙的原值日志）、失败不丢事件（401 不落库、Waffo 重试约 33 分钟，可手动重放）。
  未决部分登记在 [技术债总账](../ledger/TECH-DEBT.md) 的 W5。
