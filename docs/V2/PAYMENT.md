# 支付接入（V2 草案，未实施）

> **状态：2026-12-02 草案，未实施，代码一行没动。**
> 渠道已定：**天一支付**（`ty.waf0.cn`），文档已通读，接入要点见
> 「[渠道：天一支付](#渠道天一支付)」。
> **密钥三件套已齐**（2026-12-02）：商户私钥 `secrets/pay.ssl.key`、
> 平台公钥 `secrets/pay.open.key`、商户号 `pid=1251`（`secrets/pay.set.ini`），
> 都已本地验证可解析，**可以开始写代码**。
>
> **当前卡点**：商户后台的「支付域名授权」**审核中**——
> 不通过的话下单接口直接报「域名没过白」，见
> 「[验证记录](#验证记录2026-12-02)」。审核期间不写代码，等结果。
>
> 相关：[V2 目录](README.md)、[限额模型](../QUOTA.md)、[兑换码方案](REDEEM.md)。

## 一句话

用户在网页上输入想充的美元本金 → 页面显示「本金 + 服务费」换算成人民币 →
调渠道下单 → 用户付人民币 → 渠道回调 → **入账：记充值流水 + 加这个人的限额**。

## 已定决策（2026-12-02 用户拍板）

| 项 | 定论 |
| --- | --- |
| 渠道类型 | **天一支付**（`ty.waf0.cn`，第三方聚合 / 个人收款，RSA 签名） |
| 用户输入 | **美元本金**（到账额度也是美元，和限额 `credit_limit_usd` 同单位） |
| 服务费 | **按现有阶梯**（`lib/serviceFee.ts`，admin 可改），用户实付 = 本金 + 服务费，**到账 = 本金** |
| 结算货币 | 渠道实收**人民币**；美元 → 人民币用**实时汇率** |
| 兑换码（V2） | **保留、以后做**，本次不动 |
| 到账动作 | 写 1 条充值流水 + 该用户限额加本金，两件事必须一起成功 |
| 单笔限额 | 渠道：**¥1 ~ ¥10 万**（2026-12-02 用户确认）。业务层自己再设：本金 ≤ **$500**（实付约 ¥3500），超了前端直接拦，不给渠道报错 |

## 金额模型

```
用户输入本金 $10.00
  ↓ 服务费阶梯（分段累进，复用 lib/serviceFee.ts）
服务费 $1.00
  ↓ 相加
实付美元 $11.00
  ↓ × 汇率（服务端取，下单时锁定）
实付人民币 ¥77.55
  ↓ 渠道收钱
到账额度 +$10.00（本金，不是实付）
```

三条硬规矩：

1. **服务费只算一次、只在一处**：直接 import `lib/serviceFee.ts` 的 `calcServiceFee`。
   现在 admin 页的「服务费计算器」用的就是它，**收款不能另写一份**——两份实现迟早对不上。
2. **汇率只由服务端算**：前端传的汇率一律不认。用户看到的只是预览，下单金额以后端为准。
3. **汇率锁进订单**：下单那一刻的汇率和人民币金额写进 `relay_orders`。
   用户付款时汇率再跳，也按订单里的金额核对，不会「下单 ¥77.55、回调 ¥77.60」对不上。

### 人民币取整

内部统一用**整数分**存：`cny_cents = Math.round((本金 + 服务费) * 汇率 * 100)`，
不用浮点直接比金额，避免 `77.55000000001` 这种尾巴。

调天一接口时再把分转成元字符串：`(cny_cents / 100).toFixed(2)`——它要的是
「单位元、最多 2 位小数」的字符串，别直接传数字。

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
| `principal_usd` | numeric(12,4) | 本金（到账额度） |
| `fee_usd` | numeric(12,4) | 服务费 |
| `fx_rate` | numeric(12,6) | 下单时锁定的汇率 |
| `cny_cents` | bigint | 实付人民币（分），给渠道的金额 |
| `status` | text | `pending` / `paid` / `delivered` / `failed` / `closed` |
| `channel` | text | 渠道标识，以后可能换渠道 |
| `channel_trade_no` | text | 渠道那边的交易号，对账用 |
| `created_at` / `paid_at` / `delivered_at` | timestamptz | 时间线 |
| `raw_payload` | jsonb | 回调原文，**脱敏后**存，排查用 |

约束：

- `order_no` 唯一；`(channel, channel_trade_no)` 唯一（同一笔交易不能挂两个订单）。
- `principal_usd > 0`；`cny_cents > 0`。
- 状态机只允许单向走：`pending → paid → delivered`，`pending → closed`，`paid → failed`（入账重试也失败）。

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

要同时做三件事：

1. `relay_orders` 状态 `paid → delivered`
2. `relay_charge_ledger` 插一条 `+本金`（钱进了上游账户，`currentCharged` 要算上它）
3. `relay_users.credit_limit_usd` 加上本金

**Supabase REST 没有跨表事务**，分开调会出现「流水记了、额度没加」或反过来。
所以写一个 Postgres 函数 `relay_settle_order(p_order_no text)`，在**一个事务里**做完三件事：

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

  insert into relay_charge_ledger (amount, note)
    values (v_order.principal_usd, '在线充值 ' || v_order.order_no);

  update relay_users
     set credit_limit_usd = credit_limit_usd + v_order.principal_usd
   where id = v_order.user_id;

  update relay_orders set status = 'delivered', delivered_at = now()
   where order_no = p_order_no;

  return query select true, 'ok';
end $$ language plpgsql security definer;
```

用 `for update` 行锁 + 状态判断，**并发两个回调也只会入账一次**。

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
| `GET` | `/api/pay/fx` | 当前汇率 + 是否 stale（前端预览用） |
| `POST` | `/api/pay/order` | 创建订单，返回支付链接/二维码 |
| `GET` | `/api/pay/order/[id]` | 查订单状态（前端轮询） |
| `GET` | `/api/pay/notify` | 天一异步回调（不登录，验签；**GET 不是 POST**） |
| `GET` | `/api/pay/order/[id]/sync` | 主动查单兜底 |

## 前端

充值入口放在 `/console`（用户管密钥的地方）或 `/dashboard` 顶部，二选一，别两处都放。

交互：

```
┌─────────────────────────┐
│ 充值金额（美元）          │
│ [ 10.00 ]  预设 $1 $5 $10 │
│                          │
│ 服务费      $1.00        │
│ 汇率        7.0500       │
│ ─────────────────────    │
│ 实付        ¥77.55       │
│ [ 去支付 ]               │
└─────────────────────────┘
```

- 输入框失焦/改动即重算，**服务费与汇率都来自后端**（`GET /api/pay/fx` + 服务费接口），
  前端不用自己算，避免第三个实现。
- 到账说明写清楚：「到账额度 $10.00，服务费 $1.00 不转成额度」。
- 支付后轮询订单状态，`delivered` 后提示成功并刷新余额。

## 与兑换码方案（[REDEEM.md](REDEEM.md)）的关系

- 兑换码**保留、以后做**，本次不实现。两套方案在 [V2 目录](README.md) 里并列。
- 两者都会「加额度」，但入口不同：在线支付是自己付，兑换码是管理员确认收款后发凭证。
- **共用同一条入账路径**：都往 `relay_charge_ledger` 记流水、都加 `credit_limit_usd`，
  别各写一套。兑换码以后实现时直接复用 `relay_settle_order` 或同级的函数。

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
