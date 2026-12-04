# 支付接入（已放弃，未实施）

> **状态：2026-12-02 草案；2026-12-03 起「已放弃」，代码一行没写，也不打算再写。**
> 放弃理由：无支付牌照 + 支付域名授权未过，风险不可控；线上充值改走爱发电，
> 见 [../AFDIAN.md](../AFDIAN.md)。
>
> 下面保留的是当时的设计与实测记录，**不要照着它当「待实施」用**；
> 密钥文件 `secrets/pay.ssl.key` / `secrets/pay.open.key` / `secrets/pay.set.ini`
> 可以留着备查，但已无代码引用。
>
> 渠道当时定的是**天一支付**（`ty.waf0.cn`），文档已通读，接入要点见
> 「[渠道：天一支付](#渠道天一支付)」。
> **密钥三件套已齐**（2026-12-02）：商户私钥 `secrets/pay.ssl.key`、
> 平台公钥 `secrets/pay.open.key`、商户号 `pid=1251`（`secrets/pay.set.ini`），
> 都已本地验证可解析。代码本可以写，但审核没过就放弃了。
>
> **当时的卡点**：商户后台的「支付域名授权」**审核中**——
> 不通过的话下单接口直接报「域名没过白」，见
> 「[验证记录](#验证记录2026-12-02)」。
>
> 相关：[future 目录](README.md)、[限额模型](../QUOTA.md)、[兑换码方案](REDEEM.md)。

## 一句话

用户在网页上输入想充的美元本金 → 页面显示「本金 + 服务费」换算成人民币 →
调渠道下单 → 用户付人民币 → 渠道回调 → **入账：加这个人的额度（充值流水等管理员补仓时再记）**。

## 已定决策（2026-12-02 用户拍板；**本方案 2026-12-03 已放弃，以下仅存档**）

| 项 | 定论 |
| --- | --- |
| 渠道类型 | **天一支付**（`ty.waf0.cn`，第三方聚合 / 个人收款，RSA 签名） |
| 用户输入 | **美元本金**（到账额度也是美元，和限额 `credit_limit_usd` 同单位） |
| 服务费 | **按现有阶梯**（`lib/serviceFee.ts`，admin 可改），用户实付 = 本金 + 服务费 + 5% 平台费（**5% 按人民币金额算**），**到账 = 本金** |
| 结算货币 | 渠道实收**人民币**；美元 → 人民币用**实时汇率** |
| 兑换码（未来规划） | **保留、以后做**，本次不动 |
| 到账动作 | **支付成功立即加限额**（用户马上能用）；充值流水由管理员补仓时记，两者是两个时点 |
| 单笔限额 | 渠道：**¥1 ~ ¥10 万**（2026-12-02 用户确认）。业务层自己再设：本金 ≤ **$500**（实付约 ¥3500），超了前端直接拦，不给渠道报错 |

## 金额模型

```
用户输入本金 P = $10.00
  ↓ 服务费阶梯（分段累进，复用 lib/serviceFee.ts）
我们的服务费 F = $1.00
  ↓ 订单金额（美元）
M = P + F = $11.00
  ↓ × 汇率（服务端取，下单时锁定；这里按 7.0500 举例）
订单金额（人民币）C = M × 汇率 = ¥77.55
  ↓ 平台费率 5%，**按人民币金额算**，用户承担
用户实付（人民币）B = C × 1.05 = ¥81.43
  ↓ 平台代收
到账额度 = P = $10.00（只加本金）
```

> **顺序很重要**：5% 是**人民币金额**的 5%，不是美元金额的 5%。
> 先算人民币 `C = M × 汇率`，再 `B = C × 1.05`。
> （数学上 `M × 1.05 × 汇率` 和 `M × 汇率 × 1.05` 数值相同，
> 但实现时要先落到人民币分，再在分上加 5%——这样不会在美元阶段被取整，
> 也符合平台实际按人民币订单收 5% 的规则。）

四条硬规矩：

1. **服务费只算一次、只在一处**：直接 import `lib/serviceFee.ts` 的 `calcServiceFee`。
   现在 admin 页的「服务费计算器」用的就是它，**收款不能另写一份**——两份实现迟早对不上。
2. **汇率只由服务端算**：前端传的汇率一律不认。用户看到的只是预览，下单金额以后端为准。
3. **汇率锁进订单**：下单那一刻的汇率和人民币金额写进 `relay_orders`。
   用户付款时汇率再跳，也按订单里的金额核对。
4. **5% 平台费是渠道收的，不进我们的账**：按**人民币订单金额**的 5% 收，
   只影响用户实付，不影响到账额度和充值流水。

> ⚠️ **5% 的扣法联调时必须核对**：天一 `fee_mode=1` 表示「买家承担」，但传参有两种可能
> （下面 `C` 都是**人民币**商家应收）：
> - **A（大概率）**：我们传 `money = C`，用户在支付页多付 5%；
> - **B**：我们传 `money = C × 1.05`，渠道把这 5% 一起收走再结算。
>
> 两种情况用户实付一样，但**传参不同**。用一笔真实订单核对商户到账金额再定。

### 人民币取整

内部存两个整数（分），**顺序是「先人民币、再加 5%」**：

- `cny_cents`：**商家应收**（不含 5% 平台费）= `Math.round((P + F) * 汇率 * 100)`；
- `buyer_total_cents`：**用户实付**（含 5%）= `Math.round(cny_cents * 1.05)`。

5% 直接在**分**上算，全程整数，不经过「美元 × 1.05」这种浮点中间态。

展示和对账都用整数分，不用浮点直接比金额，避免 `77.55000000001` 这种尾巴。
调天一接口时再转成元字符串 `(cents / 100).toFixed(2)`——它要「单位元、最多 2 位小数」的字符串。

## 资金链路与人工上游充值

> 2026-12-02 用户补充，这是**业务模式的核心**，比接口细节重要。
> 不是「用户付款 = 自动充上游」，而是「管理员先垫资，用户付款后管理员人工补仓」。

### 链路

```
管理员先在上游（AIHubMix）预充一笔，比如 $100
        │
        ▼
在后台给用户分配额度 → 用户马上能调 API（用的就是预充池子）
        │
用户在下游平台发起充值 ──付款(人民币)──→ 天一支付 ──结算──→ 我们
        │
        ▼
管理后台显示：用户实付 ¥、本金 $（剥离服务费后）
        │
管理员/客服拿这笔钱去 AIHubMix 后台充对应本金
        │
        ▼
池子补回来 → 循环
```

### 预充与周转（用户原话的落地）

1. 管理员先在上游预充，例如 **$100**；
2. 用这笔钱给用户分配额度，用户立即能调 API；
3. 用户在下游充值付款，钱经天一结算到管理员；
4. 管理员收到钱后**再去上游充本金**，把池子补回；
5. 循环。

关键：**用户付完钱，额度立即加，不等管理员去上游补仓**——预充池子先垫着。
所以「加额度」和「记充值流水」是两个时点，详见下面「入账」。

### 上游余额是共享池（2026-12-02 用户澄清）

上游（AIHubMix）只有一个余额池，**全站用户共用**。所以：

- 用户 A 支付成功后，`credit_limit_usd += P`，A 马上能花；
- 但 `relay_charge_ledger`（充值额）**不跟着加**，上游余额没变；
- A 花掉的每一美元，扣的都是**池子里别人预充的钱**；
- 除非管理员马上补仓，否则池子净流出、余额持续下降。

这不是 bug，是「先垫资、后补仓」模式的必然结果。要配套三件事：

1. **总校核要把「已支付未补仓」算成应收账款**（见下面「对校核的影响」），
   否则用户充值后，管理员再给任何人分配额度都会被 `checkAllocation` 拒绝；
2. **后台显眼位置显示「待补仓本金合计」**，提醒管理员尽快去充；
3. **监控上游余额**：余额太低时告警、必要时暂停接受新充值。
   长期不补仓，池子会被掏空，**所有用户（包括没充值的）都会 402**。

### 管理后台要显示什么

订单列表每行至少这些，方便一眼认出「该去上游充多少」：

| 字段 | 用途 |
| --- | --- |
| 用户 / 订单号 / 时间 | 认单、找用户 |
| **本金 `P`（美元）** | **要去上游充多少，最重要的字段** |
| 我们的服务费 `F`（美元） | 这单的毛利 |
| 平台费 5%（人民币，用户承担） | 对账时知道用户多付了多少 |
| **用户实付（人民币）** | 天一实际结算金额 |
| 汇率 | 换算依据 |
| 状态 | `pending` / 已支付 / 额度已加 / 已上游充值 |
| **「已上游充值」标记** | 防同一笔重复充，月底好对账 |

### 管理员操作流程

1. 在后台看到「额度已加、未上游充值」的订单；
2. 按订单里的**本金 `P`** 去 AIHubMix 后台充值；
3. 回管理后台标记「已上游充值」；
4. 标记时顺手在「记一笔」里记一条充值流水（金额 = `P`，备注带订单号）——
   这样 `relay_charge_ledger` 和订单能对上；
5. 定期核对：所有「已上游充值」订单的本金之和 ≈ 上游充值流水之和。

> **为什么订单要有「已上游充值」这个独立状态**：
> 用户付钱、管理员充上游是两个动作，中间有时差。
> 如果只有一个「已支付」状态，过几天就分不清「这单我充过上游没有」——月底对账一定漏。
> 状态拆开，看起来麻烦一点，但这是唯一能对平账的方式。

### 对现有「充值流水 / 总额校核」的影响

- `relay_charge_ledger`（充值额）表示**已经充进上游的钱**，由管理员在「标记已上游充值」时记；
  **用户付款不自动记流水**。
- 总额校核 `checkAllocation` **要改**：右边加上「待补仓本金」。

  ```
  已分配限额之和  ≤  (充值额 − 上游已用)  +  待补仓本金
  ```

  其中 `待补仓本金 = Σ 所有 status='delivered' 且 upstream_charged_at is null 的订单 principal_usd`。

  不加这一项会出死结：用户 A 充值 $10、额度 +$10，但流水没加，
  「已分配」涨、「剩余」没涨，管理员再给任何人分配额度都会被拒——**被自己用户充的钱卡死**。
  把待补仓当成应收账款加回去，口径就平了。
- **用户自己付钱的加额度不走这道校核**：钱是用户真金白银付的，校核只防管理员手滑分配超额。
- 时间差期间「上游余额」会偏保守（流水还没加）——这是对的，它反映的就是真实上游余额。

## 渠道：天一支付

> 文档：<https://ty.waf0.cn/doc/>（V2 接口，RSA 签名）。
> 2026-12-02 通读 index / sign_note / pay_create / pay_query / pay_notify /
> pay_refund / pay_close / merchant_info 后整理的接入要点。**以官方文档为准，本节只是摘要。**

### 接口一览

| 用途 | 地址（base `https://ty.waf0.cn`） | 说明 |
| --- | --- | --- |
| 统一下单 | `POST /api/pay/create` | 返回 `pay_type` + `pay_info`（二维码 / 跳转 URL 等） |
| 页面跳转支付 | `GET/POST /api/pay/submit` | 直接跳收银台；本方案不用，用 create 更可控 |
| 订单查询 | `POST /api/pay/query` | `status`：0 未付 / 1 已付 / 2 已退款 / 3 冻结 / 4 预授权 |
| 退款 | `POST /api/pay/refund` | **需商户后台打开「退款 API」开关** |
| 关闭订单 | `POST /api/pay/close` | 只有部分支付插件支持 |
| 商户信息 | `POST /api/merchant/info` | 查余额、订单数，可做对账 |

### 表单格式

`application/x-www-form-urlencoded`，返回 JSON，UTF-8。

统一下单必填：`pid`、`method=web`、`type`（`alipay` / `wxpay`）、`out_trade_no`、
`notify_url`、`name`、`money`、`clientip`、`timestamp`、`sign`、`sign_type=RSA`。

- `money`：**单位元、最多 2 位小数、字符串**。我们内部存分，调接口前转成元（`cents / 100`，格式化两位）。
- `timestamp`：10 位秒级时间戳，必填。
- `method=web` 会按 `device` 自动返回跳转 URL / 二维码 / 小程序参数；
  不确定展示方式就传 `jump`，只会返回跳转 URL。
- 支付方式只有两种：`alipay`（支付宝）、`wxpay`（微信支付）。

### 签名（SHA256WithRSA）

1. 取**所有非空参数**（不含数组 / 字节类型），**剔除 `sign`、`sign_type`**；
2. 按键名 **ASCII 升序**排序；
3. 拼成 `k1=v1&k2=v2&...`（值取原值，不做二次 URL 编码）；
4. 用**商户私钥**做 `SHA256WithRSA` 签名，base64 结果赋给 `sign`。

验签反过来：用**平台公钥**对同一待签串验 `sign`。

> ⚠️ **验签必须支持扩展字段**（官方原话：平台可能增加回调字段）。
> 不能只取白名单字段重算——渠道哪天加个字段，白名单验签就全挂。
> 正确做法：拿收到的**全部非空参数**（剔 `sign` / `sign_type`）重建待签串。

> ⚠️ **空值参数要剔除**：渠道回调里可能有空字段，带不带 `k=` 会改变待签串。
> 签名和验签两边都先统一「值为空一律不参与签名」。

### 密钥与商户号

| 东西 | 从哪来 | 现状 |
| --- | --- | --- |
| 商户私钥 | 商户后台 → 个人资料 → API 信息 →「生成商户 RSA 密钥对」 | ✅ `secrets/pay.ssl.key`（PKCS#8 裸 base64，已验证可解析） |
| 平台公钥 | 同一页面 | ✅ `secrets/pay.open.key`（SPKI 裸 base64，已验证可解析） |
| 商户 ID `pid` | 同一页面 | ✅ `pid=1251`（`secrets/pay.set.ini`） |

`pay.ssl.key` 是**裸 base64 的 PKCS#8 私钥**（1625 字节，无 PEM 头）。Node 里两种用法：

```js
// 直接喂 DER
const key = createPrivateKey({ key: Buffer.from(b64, "base64"), format: "der", type: "pkcs8" });
// 或者套上 PEM 头再用
const pem = `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`;
sign = crypto.sign("sha256", data, pem).toString("base64"); // 默认 PKCS#1 v1.5，符合 SHA256WithRSA
```

> 文件名里的 `ssl` 和 SSL 证书无关，它是纯 RSA 签名私钥。
>
> 平台公钥的 Node 解析方式：
> `createPublicKey({ key: Buffer.from(b64, "base64"), format: "der", type: "spki" })`。
>
> ✅ **2026-12-02 本地验证过**：
> - `pay.ssl.key` → RSA 2048 PKCS#8，Node 可解析，SHA256WithRSA 签名/验签通过；
> - `pay.open.key` → SPKI 公钥，Node 可解析；
> - **两者不配对**：平台公钥验商户私钥签名会 `false`，商户公钥验才 `true`。
>   这正好证明两个文件用途没搞反——**私钥签请求、平台公钥验回调**。

### 回调

- **GET** 请求到 `notify_url`（**不是 POST**，和常见支付不同，路由要按 GET 写）；
- 关键字段：`out_trade_no`（我们给的订单号）、`trade_no`（平台单号）、
  `trade_status`（固定 `TRADE_SUCCESS`）、`money`（元）、`timestamp`、`sign`、`sign_type`；
- **必须验签 + 校验 `trade_status === "TRADE_SUCCESS"`**，两条缺一不可；
- 处理完**返回纯文本 `success`**；返回别的内容渠道会重试。

### 待确认

- 单笔限额：**最小 ¥1、最大 ¥10 万**（2026-12-02 用户确认）。业务层自己再设上限，见「已定决策」；
- 单日限额：用户暂未说，先按单笔规则处理；
- 退款 API 开关是否已打开；
- 回调来源 IP 是否固定（能不能做白名单）。

## 汇率

| 项 | 方案 |
| --- | --- |
| 主源 | `https://api.frankfurter.dev/v1/latest?base=USD&symbols=CNY`（实测 0.68s，免费无 key） |
| 备源 | `https://api.exchangerate-api.com/v4/latest/USD`（实测 7.4s，慢，只当降级） |
| 缓存 | 进程内存 **10 分钟**；同一次部署内共享，不每单都打外部 |
| 降级 | 主源失败用备源；都失败用**最后一次成功值**，并在响应里标 `stale: true`，前端提示「汇率可能不是最新」 |
| 兜底 | 从没成功过（冷启动就全挂）→ 下单接口直接 503，**不允许猜一个汇率收钱** |

> ⚠️ 说清楚：frankfurter 是欧洲央行日牌价，**每天更新一次**。
> 「实时联网」的真实含义是「每次请求实时去取、有缓存」，不是分钟级行情。
> 如果用户要分钟级，得换付费源，先记下这个差别。

## 数据模型：新表 `relay_orders`

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | bigserial | 自增主键 |
| `order_no` | text unique | 我们生成的订单号，给渠道和用户看 |
| `user_id` | bigint → relay_users | 谁付的；**入账入到这个账号**，不认回调里带的用户 |
| `principal_usd` | numeric(12,4) | 本金（到账额度，也是要去上游充的金额） |
| `fee_usd` | numeric(12,4) | 我们的服务费（毛利） |
| `fx_rate` | numeric(12,6) | 下单时锁定的汇率 |
| `cny_cents` | bigint | **商家应收**人民币（分），不含 5% 平台费 |
| `buyer_total_cents` | bigint | **用户实付**人民币（分），含 5% 平台费 |
| `platform_fee_cents` | bigint | 平台 5% 手续费（分），用户承担 |
| `status` | text | `pending` / `paid` / `delivered` / `failed` / `closed` |
| `channel` | text | 渠道标识，以后可能换渠道 |
| `channel_trade_no` | text | 渠道那边的交易号，对账用 |
| `upstream_charged_at` | timestamptz | **管理员已去上游充值的时间**；`null` = 还没充 |
| `upstream_charged_by` | bigint → relay_users | 谁标记的（管理员/客服） |
| `created_at` / `paid_at` / `delivered_at` | timestamptz | 时间线 |
| `raw_payload` | jsonb | 回调原文，**脱敏后**存，排查用 |

约束：

- `order_no` 唯一；`(channel, channel_trade_no)` 唯一（同一笔交易不能挂两个订单）。
- `principal_usd > 0`；`cny_cents > 0`；`buyer_total_cents >= cny_cents`。
- 状态机只允许单向走：`pending → paid → delivered`，`pending → closed`，`paid → failed`（入账重试也失败）。
- **`upstream_charged_at` 独立于 `status`**：订单 `delivered` 了也可能还没去上游充；
  管理员补仓后单独打这个时间戳，和「额度已加」是两回事。

### 为什么 `paid` 和 `delivered` 要分开

`paid` = **渠道确认收到钱了**；`delivered` = **额度已经加进账号**。
中间任何一步失败（Supabase 抽风、限额更新失败），订单停在 `paid`，
后台看得到、可以重试入账；**钱不会丢，额度也不会凭空多**。
合成一个状态的话，入账失败就分不清「没付钱」还是「付了没加额度」。

## 链路

### 1. 下单 `POST /api/pay/order`

```
登录用户 → 输入本金（美元）
  → 校验：本金 > 0，≤ 单笔上限，服务费阶梯算得出来
  → 取汇率（缓存/降级）→ 算 cny_cents → 转成元字符串 money
  → INSERT relay_orders (status='pending')
  → POST 天一 /api/pay/create：
       pid, method=web, type=alipay|wxpay, out_trade_no=order_no,
       notify_url=https://www.olysad-relay.site/api/pay/notify,
       return_url=https://www.olysad-relay.site/console?pay=return,
       name="olysad-relay 充值 $10", money=元, clientip=用户 IP,
       param=order_no（原样回传，对账用）, timestamp, sign, sign_type=RSA
  → 拿返回的 pay_type / pay_info：
       qrcode → 前端渲染二维码；jump → 直接 302 跳转；
  → 把平台 trade_no 存进 relay_orders.channel_trade_no
```

### 2. 异步回调 `GET /api/pay/notify`

```
天一 GET 过来（参数见「渠道」一节）
  → 验签：平台公钥 + 收到的全部非空参数（剔 sign/sign_type）→ SHA256WithRSA
  → 校验 trade_status === "TRADE_SUCCESS"
  → 按 out_trade_no 查订单，查不到 → 记录并返回非 success
  → 核对金额：回调 money（元→分）== 订单 cny_cents，不一致 → 拒绝入账、告警
  → 幂等：UPDATE relay_orders SET status='paid' WHERE order_no=? AND status='pending'
  → 入账（见下）→ status='delivered'
  → 返回纯文本 "success"
```

> 回调是 **GET**，不是 POST。写 Fastify/Next 路由时别忘了 `export async function GET`，
> 只写 POST 会一直 405、渠道一直重试、额度一直不到账。

**不信任回调里的任何业务字段**：用户 id、金额、面额全都用订单表里的。
回调只提供「哪个订单号、付了没有、渠道交易号」三件事。

### 3. 主动查单兜底 `GET /api/pay/order/[id]/sync`

回调可能丢（渠道重试次数有限、Vercel 冷启动、网络抖动）。
用户点「我付过了」→ 后端调天一 `POST /api/pay/query`（传我们自己的 `out_trade_no`）：

- `status=1`（已支付）→ 走同一套入账逻辑（幂等，重复调用无害）
- `status=0`（未支付）→ 告诉用户「还没收到，请稍后再点」
- 查单接口也挂了 → 返回「稍等，系统会自动补」，**不假装成功**

再加一个定时兜底（Vercel Cron，可选）：每 5 分钟扫 `pending` 且超过 10 分钟的订单去查一次。

## 入账：必须原子

**支付成功时只做两件事**（2026-12-02 按「先垫资、后补仓」模式修正）：

1. `relay_orders` 状态 `paid → delivered`
2. `relay_users.credit_limit_usd` 加上本金 `P`

**不记 `relay_charge_ledger`**——那条流水表示「钱已经充进上游」，用户付钱时钱还在天一→我们手里，
没进 AIHubMix。记了它会让「上游余额」虚高。

**Supabase REST 没有跨表事务**，分开调会出现「订单 delivered 了、额度没加」。
所以写一个 Postgres 函数 `relay_settle_order(p_order_no text)`，在**一个事务里**做两件事：

```sql
-- 示意，真正实现写迁移里
create or replace function public.relay_settle_order(p_order_no text)
returns table (ok boolean, reason text) as $$
declare v_order relay_orders%rowtype;
begin
  select * into v_order from relay_orders where order_no = p_order_no for update;
  if v_order is null then return query select false, 'not_found'; end if;
  if v_order.status = 'delivered' then return query select true, 'already'; end if; -- 幂等
  if v_order.status <> 'paid' then return query select false, 'not_paid'; end if;

  -- 加额度（不改 checkAllocation，用户自己的钱不走那道校核）
  update relay_users
     set credit_limit_usd = credit_limit_usd + v_order.principal_usd
   where id = v_order.user_id;

  update relay_orders set status = 'delivered', delivered_at = now()
   where order_no = p_order_no;

  -- 注意：这里不插 relay_charge_ledger，等管理员补仓时再记
  return query select true, 'ok';
end $$ language plpgsql security definer;
```

用 `for update` 行锁 + 状态判断，**并发两个回调也只会入账一次**。

### 管理员补仓时记流水

入账之后，订单停在「`delivered` 但 `upstream_charged_at is null`」。管理员去 AIHubMix 充完钱后：

1. 标记订单 `upstream_charged_at = now()`、`upstream_charged_by = 管理员 id`；
2. 记一条 `relay_charge_ledger`（金额 = 本金 `P`，备注带订单号）。

最好做成**一个按钮「确认已上游充值」**，一次做两件事，避免「标记了忘了记流水」或「记了忘标记」
（两个都做才平；只做一半，对账就歪）。

> ⚠️ 这里**不做** `checkAllocation` 总额校核。
> 那道校核是「管理员分配额度时防止超额分配」，而用户自己付的钱是**刚到账**的，
> 天然有对应充值额，不存在超额分配。两件事别混。

## 安全

| 项 | 做法 |
| --- | --- |
| 私钥 | 直接读 Vercel 环境变量 `PAY_PRIVATE_KEY`（裸 base64 即可），代码里不落盘、不打印 |
| 平台公钥 | 环境变量 `PAY_PLATFORM_PUBLIC_KEY`，只用来验签 |
| 商户号 | 环境变量 `PAY_PID`（当前 `1251`） |
| 渠道地址 | 环境变量 `PAY_BASE_URL`（当前 `https://ty.waf0.cn`），**别写死**，平台换域名时只改配置 |
| 签名 | 商户私钥 `SHA256WithRSA` 签请求（PKCS#1 v1.5；Node `crypto.sign("sha256", ...)` 默认就是这个） |
| 回调验签 | 平台公钥验，验不过一律拒绝 + 记录，**绝不入账**；再校验 `trade_status` |
| 扩展字段 | 验签用收到的全部非空参数，**不用白名单**（渠道会加字段） |
| 金额 | 回调 `money` 转分后必须等于订单 `cny_cents`，不等就拒绝并告警 |
| 用户 | 入账对象取订单的 `user_id`，不取回调里的 |
| 幂等 | 订单号唯一 + 状态条件更新 + 数据库函数行锁 |
| 限流 | 下单接口按用户限（例如 5 次/分钟），防止刷单 |
| 登录 | 下单、查单必须登录（Cookie 会话），回调不需要登录但要验签 |
| 私钥泄露 | 只存 Vercel env + `secrets/pay.ssl.key` 本地；**不进 git**（`secrets/` 不在仓库里） |

> `pay.ssl.key` 的名字容易误会：它**不是** SSL 证书私钥，是 RSA 签名私钥。
> 如果渠道说配套还有证书/公钥文件，一定要一起拿到，否则没法验签。

## 接口草案

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/pay/quote` | 报价：本金 → 服务费、平台费、汇率、实付（前端预览用） |
| `POST` | `/api/pay/order` | 创建订单，返回支付链接/二维码 |
| `GET` | `/api/pay/order/[id]` | 查订单状态（前端轮询） |
| `GET` | `/api/pay/notify` | 天一异步回调（不登录，验签；**GET 不是 POST**） |
| `GET` | `/api/pay/order/[id]/sync` | 主动查单兜底 |

## 前端

充值入口放在 `/console`（用户管密钥的地方）或 `/dashboard` 顶部，二选一，别两处都放。

交互：

```
┌─────────────────────────┐
│ 充值本金（美元）          │
│ [ 10.00 ]  预设 $1 $5 $10 │
│                          │
│ 服务费        $1.00      │
│ 汇率          7.0500     │
│ ─────────────────────    │
│ 订单金额      ¥77.55     │
│ 平台费 5%     ¥3.88      │
│ 实付          ¥81.43     │
│ [ 去支付 ]               │
└─────────────────────────┘
```

- 输入框失焦/改动即重算，**服务费、汇率、平台费都来自后端**（`GET /api/pay/quote`），
  前端不用自己算，避免第三个实现。
- 平台费显示**人民币**（¥3.88），因为它是在人民币订单金额上算的 5%，不是美元。
- 到账说明写清楚：「到账额度 **$10.00 本金**；服务费 $1.00、平台费 ¥3.88 不转成额度」。
- 支付后轮询订单状态，`delivered` 后提示成功并刷新余额。

## 与兑换码方案（[REDEEM.md](REDEEM.md)）的关系

- 兑换码**保留、以后做**，本次不实现。两套方案在 [future 目录](README.md) 里并列。
- 两者都会「加额度」，但入口不同：在线支付是自己付，兑换码是管理员确认收款后发凭证。
- **共用同一条加额度路径**：入账一律走数据库原子函数加 `credit_limit_usd`，别各写一套。
  现在的实现是 [../AFDIAN.md](../AFDIAN.md) 里的 `relay_afdian_credit_order`
  （一个事务里 CAS 订单 + 加额度）；本文设想的 `relay_settle_order` **不在仓库里**，
  真要再上在线支付时按爱发电那套重写，不要另起一套。
  充值流水都要等管理员补仓时再记——兑换码同样遵循「先垫资、后补仓」。
  兑换码以后实现时直接复用。

## 验证记录（2026-12-02）

真实调用过天一接口（金额 ¥1，**没有付款**），结果如下：

| 步骤 | 结果 |
| --- | --- |
| 密钥解析 | ✅ 私钥 PKCS#8、平台公钥 SPKI，Node 都能直接读 |
| 签名 | ✅ 平台没报签名错误，校验直接走到业务层——说明待签串构造和 SHA256WithRSA 是对的 |
| 下单 `/api/pay/create` | ❌ `code:-1`，「该域名不可发起支付，原因：域名没过白，请前往支付平台授权支付域名」 |
| notify/return 改成 `127.0.0.1` | ❌ 同样报错（说明它不校验 notify_url 的域名） |
| notify 改成裸域名 `olysad-relay.site` | ❌ 同样报错 |
| 带 `Referer` / `Origin: www.olysad-relay.site` | ❌ 同样报错（说明它不校验 Referer） |

**结论**：拦截发生在**商户后台的「支付域名授权」**这一层，不是请求参数的问题。
后台当前状态是「审核中」，等结果；通过后重新下单，拿到 `pay_type/pay_info` 即可联调。

> 测试留下了几笔 `TEST` 开头的 ¥1 未支付订单，后台看到不用管，别手动关。

## 剩下的确认项（不阻塞写代码）

> ✅ **2026-12-02 已齐**：`pid=1251`、商户私钥、平台公钥，三件都本地验证过，可以开始写。

1. 单日限额（单笔已确认 ¥1~¥10 万；单日未说，先按单笔处理）
2. **支付域名白名单（已踩，审核中）**：商户后台要授权支付域名，否则下单接口直接返回
   `{"code":-1,"msg":"该域名不可发起支付，原因：域名没过白…"}`。
   要加：`www.olysad-relay.site`（线上）、本地联调用的域名/IP（如果后台支持）。
   **这是下单的前置条件，比限额重要。** 2026-12-02 后台已提交、审核中。
3. 回调来源 IP 是否固定（能白名单就白名单）
4. 渠道是否要求先把**商户公钥**传给他们（一般不用，问客服确认一下）
5. 退款 API 开关是否打开（不开就退不了款）

> 退款：天一**支持**退款（`/api/pay/refund`），但需后台开开关。
> 第一期不做用户自助退款入口——退款涉及「额度可能已经花掉」，规则太绕；
> 管理员线下处理，需要时手工调限额并调渠道退款接口。见「[风险](#风险)」。

## 风险

- **补仓不及时，池子被掏空（这个模式的核心风险）**：用户充值后额度立即生效，
  但上游余额要管理员补仓才涨。没补的那段时间，用户花的是**其他用户预充的钱**。
  补仓一拖，上游余额会被掏光，**全站所有用户（包括没充值的）都会 402**。
  对策：后台显眼位置显示「待补仓本金合计」，低余额告警；必要时暂停接受新充值。
- **合规**：天一支付属第三方聚合 / 个人收款，不是持牌收单机构。资金先进平台、
  再结算给商户，平台跑路、被冻结、被风控时用户的钱可能追不回。
  对外文案别写「官方支付」，充值页写清「由第三方支付平台代收」。
- **渠道域名不是我们的**：`ty.waf0.cn` 是平台域名，可能换域名、被封、证书过期。
  所以接口地址全部走配置（`PAY_BASE_URL`），不要散落在代码里写死。
- **回调可达性**：Vercel 国内访问不稳定（README 里的已知坑）。
  必须用自定义域名 `www.olysad-relay.site`，回调地址走 HTTPS，并靠「主动查单」兜底。
- **退款和额度已花**：用户付 $10 到账后花掉 $8 再要求退款——额度要不要扣成负数？
  第一期不做自助退款，只留管理员手工处理：先调渠道退款，再手工把额度调回去（可能变负，
  需要允许 `credit_limit_usd` 为负或按「已花部分不退」解释）。规则等真遇到再定。
- **汇率波动**：锁定汇率后如果用户隔很久才付，渠道收的是锁定金额，不会有差价问题；
  但用户看到的预览和最终可能差几分钱，文案要说明「以下单时为准」。
- **对账**：每月拿渠道流水和 `relay_orders` 对一遍，`paid` 但长期 `delivered` 失败的订单要处理；
  渠道有 `/api/merchant/info` 能查余额和订单数，可以用来对账。
