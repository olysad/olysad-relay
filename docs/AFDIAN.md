# 爱发电充值（V1 已实施）

> **状态：2026-12-03 V1 已实施，同日真实支付端到端验证通过**（迁移 `20261210`、`src/lib/afdian.ts` + `orderStore.ts`、
> `/orders` 页面、后台「收费管理 → 爱发电充值」配置块都在仓库里了）。
>
> **真实支付已验证（2026-12-03）**：`test` 账号充 $1 → 报价 ¥7.33（服务费 10% + 汇率 6.6605）
> → 真实付款 → 点「我已支付」→ 查单回填爱发电单号、订单 `credited`、到账 $1.0000、限额 $0 → $1，
> 没有重复入账。详见「[实测记录](#实测记录)」的 L4。
>
> **V1 的关键取舍：不做 Webhook。** 爱发电的订单回调（Webhook）只有**已认证创作者**才能配，
> 当前账号还没认证（2026-12-02 实测被拒），所以第一版改成
> **「用户点『我已支付』→ 服务端主动查单」**：不依赖回调、不用公网接收地址、
> 也不用验签。等认证通过再补 Webhook（见文末「未来设想」）。
>
> 渠道：爱发电（`afdian.com`），「自定义金额发电」+ 开放 API 查单。
> 官方文档：<https://guide.afdian.com/creator/developer.md>。
>
> 相关：[支付方案](future/PAYMENT.md)（天一支付，**已放弃**）、[兑换码方案](future/REDEEM.md)、
> [限额模型](QUOTA.md)、[站点接口](WEB.md)。

## 一句话

用户在 `/orders` 输入**想充到的美元本金** → 页面展示报价（服务费美元 + 应付人民币）→
跳爱发电付款页（**应付人民币和归户码已预填**）→ 付完回 `/orders` 点「我已支付」→
relay 调爱发电 `query-order` 查单，确认这笔付款（`status=2` 且留言码对得上）后，
按「实付 / 应付」比例折算目标本金，原子加到账号限额里。

## 为什么是这条路（取舍）

| 方案 | 卡在哪 | 结论 |
| --- | --- | --- |
| 天一支付（[PAYMENT.md](future/PAYMENT.md)） | 支付域名授权未过、平台无牌照，风险高 | **放弃** |
| 金数据小金商户 | 有收款、有表单，但 API/Webhook **不提供支付状态**，分不清付没付 | 只能人工核对 |
| **爱发电** | 个人可入驻；开放 API 能按订单号/分页查单，订单里有留言字段可归户 | **采用** |

关键差异只有一条：**爱发电的开放 API 能查到「这笔付没付」**，不需要我们猜。
V1 用「用户点一下 + 服务端查单」把这件事做出来，不用等 Webhook 认证。
代价是用户必须手动回来点「我已支付」，且到账依赖那一次查单（有延迟就多等一会儿）；
订单过期（`expired`）或已取消（`cancelled`）之后仍可点「我已支付（补查）」补入账。

## 前端交互：/orders 的付款引导弹窗（2026-12-03 加）

为什么要有：用户付完款从爱发电切回本页时，经常不知道下一步干什么，也找不到「我已付款」在哪点。
页面用「遮罩 + 居中模态」把订单信息和下一步按钮直接怼到眼前。

流程：

```
点「去爱发电支付」
  → 当前页弹模态「稍等，正在为您创建订单…」（转圈加载态，至少 2.5 秒）
  → 建单成功 → 模态切换成订单信息（订单号 / 目标额度 / 服务费 / 应付 / 留言码 +
     按钮：去这里付款 / 我已付款 / 取消）
  → 用户点「去这里付款」→ 新窗口打开爱发电付款页
  → 付完切回原标签页：模态还在 → 点「我已付款」查单入账（成功后自动关模态）
```

三条必须守住的约束（都踩过坑）：

1. **不在异步回调里自动 `window.open`**：非用户手势的开窗会被 Chrome / Safari 当弹窗拦掉，
   用户点「去爱发电支付」后可能永远打不开付款页。所以跳转交给用户点「去这里付款」
   （同步手势，一定放行）。
2. **不预开 `about:blank` 占位窗口**：先开空白窗口、再延迟导航，会把焦点切到一个空白页上；
   用户不手动切回原标签页，就既看不到模态、也看不到爱发电页面（实测卡在这里）。
3. **模态不自动消失**：只有入账成功、取消、删除或用户手动关闭才关。用户从爱发电切回来时
   还能看到它——这正是它存在的意义。

模态里「取消」= 调取消接口把订单置为 `cancelled`（**保留记录，不删库**）并关闭模态；
要真正删掉记录，用订单卡片上的「删除订单」（见「接口」与「失败处理」里的删除规则）。

点「我已付款」后按钮进入 **30 秒冷却**（`COOLDOWN_MS = 30_000`）：查询中、查询成功、
**查询失败**都进冷却，列表卡片和弹窗里的两个按钮一起锁成「稍后可再查」。
冷却既是防连点，也给「付款到账延迟」留时间——刚付完立刻查往往还查不到。

> **已知限制**：原标签页被刷新 / 浏览器回收内存时页面会重新加载、模态消失。
> 目前没做「页面加载时用 sessionStorage 恢复模态」的兜底（代码里没有任何 `sessionStorage` 用法），需要时再加。

## V1 流程（无 Webhook）

```
用户在 /orders 填目标本金（美元）
   │
   ├─（输入时）GET /api/pay/afdian/quote?usd=10
   │     → { usd_amount, fee_usd, fee_percent, total_usd, cny, rate }
   │     页面实时展示：服务费 $X、应付 ¥Y（用户确认「充 $10 一共要付多少人民币」）
   │
   ├─ POST /api/pay/afdian/orders { usd_amount: 10 }
   │    ├─ 校验：登录、启用、凭据配齐、本金 > 0、应付人民币在 ¥1–¥30000
   │    ├─ 读服务费阶梯（relay_settings；默认 0 起 10%、$10 起 8%、$30 起 5%）
   │    │    → fee_usd = 分段累进(usd_amount)
   │    ├─ 查汇率（frankfurter，5 分钟缓存）→ 快照写进订单行
   │    ├─ 应付人民币 amount_cny = (usd_amount + fee_usd) × rate（四舍五入到分）
   │    ├─ 生成 order_no = remark = REL-XXXXXXXX（一次性归户码）
   │    ├─ insert relay_afdian_orders（status=pending，usd_amount / fee_usd /
   │    │    amount_cny / rate_* 全部快照）
   │    └─ 返回 { order, pay_url }
   │
   ├─ 前端 window.open(pay_url)  → 爱发电付款页
   │     pay_url = https://afdian.com/order/create
   │               ?user_id=<创作者>&custom_price=<amount_cny>&remark=REL-XXXXXXXX
   │     （应付人民币、留言都已预填；用户可改金额，留言码是归户凭证不要改）
   │
   ├─ 用户在爱发电用微信 / 支付宝付款
   │
   └─ 回 /orders 点「我已支付」
        └─ POST /api/pay/afdian/orders/[id]/check
             ├─ 校验订单归属；已 credited / ignored 直接返回当前状态
             │  （pending / expired / cancelled 都允许查单，见「状态机」）
             ├─ queryOrders 翻页拉最近订单（最多 5 页 / 250 单，够覆盖下单后的新单）
             ├─ 找 Number(status)===2 且 remark===order.remark 的那笔
             │  （status 先 Number() 归一化再比 2：线上可能返回字符串 "2"）
             │    ├─ 找不到 → result 保持原状态（前端提示「可能延迟」）
             │    ├─ 找到但实付 ≤ 0 → 标 ignored（回填单号 / 实付 / 时间 / raw），不入账
             │    └─ 找到 → 到账额度 = usd_amount × min(1, 实付 / 应付)（向下取整 4 位）
             │         （旧订单 usd_amount 为空时回退「实付 ÷ 汇率快照」= cnyToUsd）
             │         → 调 RPC relay_afdian_credit_order(订单, 实付, 到账额度, 原始单)
             │            └─ **一个事务里**：CAS 订单置 credited（回填 out_trade_no /
             │               paid_* / credited_*）+ 原子加额度；任一步失败整体回滚
             └─ 返回 { order, result }
```

> **入账为什么必须是一个事务**：拆成「先 update 订单、再调加额度函数」两步的话，
> 中间任何失败（超时 / 服务重启 / 加额度报错）都会留下「订单已 credited 但钱没加」
> 或「钱加了订单没标」的半截状态；前者用户付了钱没到账，后者重试会**重复加钱**。
> 现在整段在数据库函数 `relay_afdian_credit_order` 里完成，PostgreSQL 保证要么全成、
> 要么全回滚——所以 RPC 报错时「重试」永远安全，不需要任何补偿/回退逻辑。

**归户靠「订单留言」（`remark`）**：不依赖 `custom_order_id`（它是否随下单提交、
是否在查单里回传都还没有可靠实测），只用官方字段 `remark`，预填进付款页的订单留言框，
`query-order` 一定能读回来。`remark` 同时是 relay 的订单号（`REL-XXXXXXXX`），一单一码、唯一约束。

> 归户码不是凭证，只是路由：钱已经付了，别人填了你的码只会把钱充到你账上。
> 真正防伪靠「API 查单」，不靠留言。

## 状态机

```
                 创建订单
                    │
                    ▼
                ┌────────┐   查单查到已支付（status=2 且 remark 匹配）
                │pending │ ───────────────────────────────→ credited
                └────────┘                                  （已入账，终态）
                  │   │  │
                  │   │  └─ 查单找到但实付 ≤ 0（兑换码抵扣等）→ ignored
                  │   │
                  │   └── 用户点「取消订单」→ 先查单：
                  │        查到已支付 → 先入账，变 credited（不能取消）
                  │        查不到      → cancelled
                  │
                  └── 创建后超 24h 仍未支付 → expired（读列表时顺手改，展示用）

  「我已支付」不只看 pending：expired / cancelled 也能补查补入账（见下表），
  这样「到账延迟 / 取消与付款竞态」都有自助修复入口，钱不会永久悬空。
```

| 状态 | 含义 | 还能做什么 |
| --- | --- | --- |
| `pending` | 已建单，等付款 / 等查单 | 打开付款页、我已支付、取消 |
| `credited` | 已入账（额度已加） | 无（终态） |
| `cancelled` | 用户取消（**取消前已查单，确认未支付**） | **我已支付（补查）**、重新下单、**删除订单** |
| `expired` | 超 24h 未支付 | **我已支付（补查）**、重新下单、**删除订单** |
| `ignored` | 实付为 0 / 非有效订单，不入账 | 重新下单、**删除订单** |

**取消规则：先查单，只有未支付能取消。** 用户点取消时服务端会先拉一次最近订单：

- 查到这笔已支付 → **先按正常路径入账**（返回 `result=credited`），订单不能取消；
  若查到的是一笔实付 ≤ 0 的单，会被标成 `ignored`，取消接口统一回 `not_available`；
- 查不到 → CAS 把 `pending` / `expired` 改成 `cancelled`；并发下 CAS 失败就重读返回真实状态
  （已是 `cancelled` / `ignored` / `expired` 的单，取消一律回 `not_available`）。

这条规则的意义：防止「用户付完钱立刻点取消，订单被标 cancelled，钱却到了平台」——
那样用户就白付了。宁可取消失败，也不能退掉一笔已付款的订单。

取消**只改状态、不删记录**：订单保留为 `cancelled`，用户在订单卡片上点「删除订单」
才真正删掉。删除前服务端会**再查一次单**——`cancelled` / `expired` / `pending` 都可能
其实已经付过款（晚付款、竞态），直接删会让这笔钱永远无法入账；查到已付款会先入账，
这张单就删不了了。`credited` 单一律不能删（对账依据）。

删除用的是**带状态条件的 DELETE**（`status in ('pending','expired','cancelled','ignored')`）：
从「取消」到「删除」之间如果被并发入账了，DELETE 命中 0 行，接口改为返回
`result=credited` +「不能删」——不会出现「额度加了但订单记录没了」的悬空。
删除接口的 `result` 是 `deleted` / `credited` / `not_allowed`。

**竞态自愈（重要）**：查单和 CAS 之间有窗口——用户在「查单返回空」之后、
「CAS 改 cancelled」之前完成了付款，这笔钱就会落在平台而订单是 cancelled。
所以**入账 RPC 的 CAS 允许从 `pending` / `expired` / `cancelled` 三种状态补入账**；
用户再点一次「我已支付（补查）」就能把钱救回来。重复入账仍由 `out_trade_no` 唯一约束兜底，
不会加两次钱。

## 接口

全部要求登录（Cookie `relay_session`），错误体统一 `{ error, detail? }`。
**未启用或凭据没配齐时，`quote` / 建单都直接 403**（`quote` 返回「充值暂未开启」），
不会出现「看得到价、点支付才 403」。

| 方法 | 路径 | 权限 | 作用 |
| --- | --- | --- | --- |
| `GET` | `/api/pay/afdian/quote?usd=10` | 登录 | **充值报价**：`{usd_amount, fee_usd, fee_percent, total_usd, cny, rate}`。本金 + 服务费按后台阶梯算，× 实时汇率得应付人民币；`usd` 非正数或 > 1000000 → 400，汇率源失败 → 500；限流 60 次/分钟（页面输入 debounce 调它） |
| `POST` | `/api/pay/afdian/orders` | 登录 | `{usd_amount:number}`（**目标本金，美元**，只收 `1–1000000`，不收旧的 `amount_cny`）建单 → `{order, pay_url}`。未启用/未配置 403，参数不合法 400，限流 10 次/分钟；成功记审计 `afdian.order_created` |
| `GET` | `/api/pay/afdian/orders?page=1` | 登录 | 我的订单列表 → `{orders, total, page, page_size:20}`，按创建时间倒序（同一秒按 id 倒序）；`pending` 订单每笔附带 `pay_url`（其它状态为 `null`），「打开付款页」不用重新建单；`page` 非正整数 → 400 |
| `POST` | `/api/pay/afdian/orders/[id]/check` | 登录 | 「我已支付」（`pending` / `expired` / `cancelled` 都可查，含补查补入账；`credited` / `ignored` 直接回当前状态、不查单）：查单并尝试入账 → `{order, result}`，限流 20 次/分钟；**只有 `result === "credited"` 才记审计** |
| `POST` | `/api/pay/afdian/orders/[id]/cancel` | 登录 | 「取消订单」：先查单，未支付才取消 → `{order, result}`，限流 20 次/分钟；`cancelled` 记 `afdian.order_cancelled`，`credited` 记 `afdian.order_credited` |
| `DELETE` | `/api/pay/afdian/orders/[id]` | 登录 | **删除订单**：先查单（查到已付款会先入账，返回 `credited`、不能删）；未付款的 `pending` / `expired` 单先取消再删；`credited` 不能删 → `{result, order}`（删除成功时 `order` 为 `null`），限流 20 次/分钟；记 `afdian.order_deleted`（顺带入账时记 `afdian.order_credited`） |
| `POST` | `/api/admin/afdian/test` | **admin** | 后台「测试连接」：用库里凭据请求一次开放 API `ping` → `{ok, ec?, em?}`；**未配置也返回 200**，只给 `ok:false` |

**响应形状**

- `quote`：`{ usd_amount: 10, fee_usd: 1, fee_percent: 10, total_usd: 11, cny: 78.32, rate: 7.12 }`
  （按默认阶梯、汇率 7.12 举例；`fee_percent` 是平均费率，`cny` 是应付人民币，`rate` 是本次报价用的实时汇率）
- `order`（`OrderView`）：`{ id, orderNo, usdAmount, feeUsd, amountCny, paidAmountCny,
  creditedUsd, rateUsdCny, status, createdAt, paidAt, creditedAt, outTradeNo, remark }`
  （`amountCny` = 应付人民币；`paidAmountCny` = 实际付款人民币；
  **`usdAmount` / `feeUsd` / `paidAmountCny` / `creditedUsd` / `rateUsdCny` 都可能为 `null`**
  ——旧订单（20261211 之前的 V1 人民币口径）`fee_usd = 0`、`usd_amount` 是回填的，
  从未查过单的订单上面这些付款字段全是 `null`）
- `check` 的 `result`：`credited` / `pending` / `cancelled` / `expired` / `ignored`
- `cancel` 的 `result`：`cancelled` / `credited` / `not_available`
- `delete` 的 `result`：`deleted` / `credited` / `not_allowed`
- 订单不存在或不属于当前账号：**404**（不区分「没有」和「不是你的」）；路径 id 非正整数：**400**。

> 后台「测试连接」不返回明文凭据，只回 `ok` / 错误码 `ec` / 错误文案 `em`。
> 未配置时直接回 `ok:false` +「未配置：请先在「收费管理」里填写创作者 user_id 与 API Token」。

## 配置：全部存 `relay_settings`，零新增环境变量

**与早期草案的根本区别：不再用环境变量。** 凭据存数据库（`relay_settings` key/value 表），
管理员在 `/admin` → 「收费管理」→「爱发电充值」里填一次就生效，改凭据**不用重新部署**。

| 键名 | 含义 | 存储 | 后台回显 |
| --- | --- | --- | --- |
| `afdian_user_id` | 创作者 user_id | 明码（不是秘密，要能核对） | 完整回显 |
| `afdian_token` | 开放 API Token | **AES-256-GCM 加密**（列入 `SECRET_KEYS`，密钥来自 `SETTINGS_SECRET`） | 只回打码预览（前 4 位 + `…` + 后 4 位，如 `abcd…wxyz`；长度 ≤ 8 时整串打成 `••••`） |
| `afdian_enabled` | 充值入口开关 | `"1"` 开启 / `"0"` 关闭；**库里没有这一项时默认开启**（`DEFAULT_AFDIAN_ENABLED = true`） | 勾选框 |

后台交互（`/admin` →「收费管理 → 爱发电充值」）：

- **保存**：user_id 明码回显，清空后保存 = 清除（会二次确认）；Token 输入框**留空 = 不修改**
  （打码回显没法编辑，只能覆盖），Token 少于 8 个字符时前端拦一道「看起来没粘全」；
  启用开关随保存提交。
- **测试连接**：真去请求一次爱发电开放 API（`/api/open/ping`），当场确认凭据通不通
  （不用等用户下单失败才发现）。
- **清除 Token**：单独按钮 + 二次确认，走 `POST /api/admin/settings { afdian_token: "" }`。
- 保存成功会记一条审计（`settings.update`，`detail.fields` 只记字段名，**不记值**）。
- 配置没加载成功时「保存」按钮不可用（避免把库里已有配置覆盖成空）。

> **服务费阶梯**也在「收费管理」里（同一个 Tab 的「服务费计算器」），存在
> `relay_settings.service_fee_tiers`。它**不是试算工具**——`/orders` 的报价和订单快照
> 就按这张阶梯算，保存后立刻影响新订单。

**API 层规则（`POST /api/admin/settings`）**：字段不传 = 不动，传空串 = 清除，
`afdian_enabled` 只收布尔值。GET 通过 `settingsSummary()` 返回 `settings.afdian`
（`user_id`、`token: {configured, preview}`、`enabled`、`configured`），**任何情况下不回明文 token**。

## 迁移与上线顺序

迁移有**两个**，都要按顺序跑（都可重复执行）：

**`supabase/migrations/20261210_afdian_orders.sql`**：

1. 建 `relay_afdian_orders`（订单表，`out_trade_no` 唯一 = 幂等依据，`remark` 唯一）；
2. 建 RPC `relay_credit_limit_add(p_user_id, p_delta)`（通用原子加额度；`quota.ts` 的
   `addUserLimit()` 包着它，**目前没有业务调用方**——爱发电入账走下面那个事务函数，
   它留给以后的兑换码）；
3. 建 RPC `relay_afdian_credit_order(p_order_id, p_user_id, p_out_trade_no, p_paid_amount,
   p_credited_usd, p_paid_at, p_raw)`（**事务化入账**：一个事务里完成
   「CAS 订单置 credited + 回填付款字段」和「账户加额度」，任一步失败整体回滚）；
4. `notify pgrst, 'reload schema';`。

**`supabase/migrations/20261211_afdian_usd_amount.sql`**（充值口径改美元本金）：

1. 订单表加 `usd_amount`（目标本金，美元）/ `fee_usd`（服务费，美元）两列；
2. `amount_cny` 语义变为**应付人民币**（= (usd + fee) × 汇率）；
3. 回填旧订单：`usd_amount = round(amount_cny / nullif(rate_usd_cny, 0), 4)`、`fee_usd = 0`
   （旧单是人民币口径，当时服务费没进链路）；只回填 `usd_amount is null` 且
   `rate_usd_cny > 0` 的行，**可重复执行**，已回填过的不再动；
4. `notify pgrst, 'reload schema';`。

> 没跑 **20261210** 时，订单相关的**全部接口**都会 500（`relay_afdian_orders` 表不存在）。
> 没跑 **20261211** 时：**建单**必然 500（`insert` 里显式带了 `usd_amount` / `fee_usd`）。
> 列表和查单（都用 `select("*")`）**接口不会 500**，但会表现为「读不到新列」——
> `toNumber(undefined)` 返回 `null`，于是新单在页面上显示成「目标本金 / 服务费为空」，
> 查单入账时 `usd_amount` 为空会走**旧单回退分支**按汇率快照折算。**账口径会悄悄退化。**
> 只有 `quote` 完全不受影响（它只读 `relay_settings` + 汇率）。
> **先跑迁移、再部署，顺序不能反。**

**`relay_afdian_credit_order` 的 CAS 条件**：`id + user_id` 匹配且 `status in
('pending','expired','cancelled')`。允许 `expired` / `cancelled` 补入账有两个原因：

- `expired` 只是「超 24h 未支付」的展示态，用户晚付款回来点「我已支付」要能到账；
- `cancelled` 是取消与查单竞态的自愈口——查单返回空之后、CAS 之前用户付了款，
  订单会被标 cancelled，允许从 cancelled 补入账才能把这笔钱救回来
  （`out_trade_no` 唯一约束仍保证同一笔只入账一次）。

CAS 没抢到（订单已是 credited / ignored）时函数**只回真实状态、绝不加钱**，
并发双击、RPC 超时后重试都只会入账一次。

**上线顺序（不能乱）**：

```
① 跑迁移 20261210          —— 订单表 + 事务化入账 RPC
② 跑迁移 20261211          —— usd_amount / fee_usd 两列（代码会 select，没列直接 500）
③ 部署代码                 —— /orders、quote + 建单 / 列表 / check / cancel / 删除 这 5 个 route
                               （pay/afdian 下共 5 个 route：quote、orders、orders/[id] 的
                                DELETE 与 check / cancel 两个子路由），外加后台配置块
④ /admin「收费管理」填配置 —— 创作者 user_id + API Token，勾上启用，点「测试连接」确认 ok
⑤ 验证                     —— 输入 $10 → 报价里的服务费 = 阶梯算出来的美元数、应付人民币
                               =（本金+服务费）× 汇率 → 付款页金额/留言已预填 → 付 ¥x →
                               点「我已支付」→ 订单 credited、到账 $10 → 再点一次不会重复加
```

第 ④ 步之前，充值入口对用户是「未配置」状态（下单 403），不影响别的功能。

## 金额换算（美元本金 + 服务费 + 汇率，2026-12-03 起）

充值不是「输入一个人民币数字」，而是**用户输入想充到的美元额度**，服务费按后台阶梯算，
最后一步才乘汇率得到应付人民币：

```
用户输入：目标本金 USD（用户想要到账的额度）
   ↓
服务费 fee_usd = 后台「收费管理 → 服务费阶梯」分段累进（美元口径）
   默认阶梯：$0 起   每 $10 收 $1.00（10%）
             $10 起  每 $10 收 $0.80（8%）
             $30 起  每 $10 收 $0.50（5%）
   ↓
总美元 total_usd = 本金 + 服务费
   ↓
应付人民币 cny = total_usd × 下单时汇率（四舍五入到分）
   ↓
爱发电付款页预填 cny，用户实际付的就是这个数
```

**例：充 $10**（默认阶梯，汇率按 7.12 举例）

| 项 | 值 |
| --- | --- |
| 目标本金 | $10.00 |
| 服务费（$0–$10 段 × 10%） | $1.00 |
| 应付美元 | $11.00 |
| **应付人民币** | **¥78.32** |
| 到账额度 | $10.00 |

**例：充 $35**（分段累进：1.00 + 1.60 + 0.25 = 2.85）

| 项 | 值 |
| --- | --- |
| 目标本金 | $35.00 |
| 服务费（$0–$10 ×10% + $10–$30 ×8% + $30–$35 ×5%） | $2.85 |
| 应付美元 | $37.85 |
| **应付人民币** | **¥269.49** |
| 到账额度 | $35.00 |

### 用户改了付款金额怎么办

到账额度 = `usd_amount × min(1, 实付 / 应付)`，**向下取整到 4 位小数**，最多等于目标本金。

- 实付 = 应付 → 到账 = 目标本金（正常情况）；
- 用户付少（比如把 ¥78.32 改成 ¥39.16）→ 按比例到账 $5；
- 用户多付 → 比例封顶 1，最多到账目标本金，不额外送。

为什么按比例而不是拿实付重新走阶梯：订单快照里已经有 `fee_usd`，按比例折算和快照自洽；
重新算会让服务费随用户改价而变，对账时说不清。

### 其它规则

- **本金范围 $1–$1,000,000**（`MAX_AMOUNT`，服务端硬校验：`POST /orders` 超出即 400，
  `quote` 对 > 1000000 也回 400）；但**能否下单**还受应付人民币限制：
  应付人民币 ≥ ¥1（本金太小换算后不足 1 元，付款页/手续费没意义）、
  应付人民币 ≤ ¥30000（`AFDIAN_MAX_CNY`，爱发电自定义金额上限）。页面默认填 $10。
- 汇率**实时联网查**（frankfurter，1 USD = ? CNY，8 秒超时），模块内 5 分钟缓存，
  **不落库**；**下单时把汇率快照写进订单行**（`rate_usd_cny` / `rate_source` / `rate_at`），
  入账用快照而不是查单时的实时汇率——否则付款前后汇率一动，账对不上。
- 报价接口 `/api/pay/afdian/quote` 和下单 `createOrder` 走同一个 `calcQuote`；
  但两次调用各自取一次汇率（5 分钟模块缓存，多实例各缓存各的），极端情况下
  建单价可能和预览差几分到几毛钱。建单响应会回显最终 `order.amountCny`，
  页面发现与预览不一致时会提示「汇率刚刚更新，以付款页金额为准」。
- **服务费阶梯就是后台「收费管理 → 服务费计算器」那张表**（存在 `relay_settings`），
  保存后立刻影响 `/orders` 的报价——它不再是「只算给你看」，而是充值链路实际在用的规则。
- 定价时要把**爱发电抽成**算进去，否则服务费只够覆盖平台成本。

> 汇率只在服务端取，**绝不能让前端传**。用户看到的只是预览，入账金额以订单行快照为准。

## 数据模型（已建，迁移 20261210 + 20261211）

```sql
create table public.relay_afdian_orders (
  id              bigserial     primary key,
  order_no        text          not null unique,      -- relay 订单号 / 归户码 REL-XXXXXXXX
  user_id         bigint        not null references relay_users(id) on delete cascade,
  usd_amount      numeric(12,4),                      -- 目标本金（美元），20261211 新增
  fee_usd         numeric(12,4),                      -- 服务费（美元），20261211 新增
  amount_cny      numeric(12,2) not null check (amount_cny > 0),  -- **应付人民币** =（本金+服务费）× 汇率
  paid_amount_cny numeric(12,2),                      -- 查单回来的实付金额（人民币）
  credited_usd    numeric(12,4),                      -- 实际入账的美元额度
  rate_usd_cny    numeric(10,6),                      -- 下单时汇率快照
  rate_source     text,
  rate_at         timestamptz,
  out_trade_no    text          unique,               -- 爱发电订单号（同一笔只能入账一次）
  remark          text          not null unique,      -- 归户码，同时预填到订单留言
  status          text          not null default 'pending'
                  check (status in ('pending','credited','cancelled','expired','ignored')),
  raw             jsonb,                              -- 最近一次查单原始返回，排障用
  created_at      timestamptz   not null default now(),
  paid_at         timestamptz,
  credited_at     timestamptz
);
```

- 索引：`(user_id, created_at desc)`（列表）、`(status)`（查单 / 对账）。
- `out_trade_no` **唯一**：同一笔爱发电订单重复入账会撞约束，这是幂等的兜底。
- 旧订单（迁移 20261211 之前）`usd_amount` 已按 `amount_cny / rate_usd_cny` 回填、
  `fee_usd = 0`：它们当时是人民币口径，服务费没进链路。
- RLS 开启；两个额度相关 RPC 都 `revoke all ... from public / anon / authenticated`，
  只 `grant execute ... to service_role`（`relay_afdian_credit_order` 与
  `relay_credit_limit_add` 同一套写法）。**迁移里没有给这张表建行级策略**——
  订单的读写全部走服务端的 service_role 客户端（`adminClient()`），
  不经过用户会话，所以 RLS 对用户侧等于全关。
- **表级权限也收回了**（`20261213_afdian_orders_revoke_public.sql`，2026-12-04）：
  `revoke all on table ... from anon, authenticated`。背景：Supabase 建表时会默认给这两个
  角色授上全表 7 项权限，而 20261210 只 revoke 了 RPC 函数、没管表权限，于是数据安全
  完全押在「RLS 一直开着」上。实测关掉 RLS 后 `authenticated` 能读到全部订单（当时 3 条）。
  现在即使 RLS 被误关，这两个角色也会因没有表权限被直接拒绝——双层防护。
  `service_role` 的权限不动（应用全部走它）。
  **2026-12-05 已扩展到全部表**：`20261214_revoke_public_all_tables.sql` 遍历 public schema
  把所有表（含 `relay_users` / `relay_keys` / `relay_settings`）和所有 SECURITY DEFINER 函数的
  public 授权一并收回。生产库已执行并做了反证（关掉 RLS 后 `authenticated` 仍被
  permission denied）。现在这 10 张表都是**双层**防护：RLS + 表权限。

## 幂等与并发

- **入账只走一个数据库事务**：`relay_afdian_credit_order` 在同一个事务里先 CAS
  （`id + user_id + status in ('pending','expired','cancelled')` → credited，回填
  `out_trade_no / paid_amount / credited_usd / paid_at / credited_at / raw`），
  CAS 抢到才在同一事务里加额度；任何一步失败整体回滚。
  **不要**拆回「先 update 订单、再调加额度函数」的两步式——那中间的失败窗口
  会留下「订单已 credited 但钱没加」（用户付了没到账）或导致重试时**重复加钱**。
- **重复点「我已支付」是常态**（网络慢、用户连点）：CAS 没抢到就只回真实状态、
  绝不再加钱；`out_trade_no` 唯一约束再兜一层。
- **RPC 报错 = 事务已回滚**：订单状态没变，直接抛给前端让用户重试即可，
  不需要（也不能）再写「把订单改回 pending」的补偿逻辑。
- **取消与查单竞态**：取消先查单，查到已支付就走入账；纯取消只 CAS `pending → cancelled`，
  CAS 失败说明同时被入账了，重读返回真实状态。竞态窗口内付款的那笔，
  事后还能靠 cancelled 补入账救回（见「状态机 → 竞态自愈」）。
- 额度自增用数据库函数 `update ... set x = x + d`（行锁内原子），
  **禁止**服务端 read-modify-write——并发下会丢更新。
- **入账不查余额（故意的）**：`relay_afdian_credit_order` 只做 CAS + 原子加额度，
  不调用 `checkAllocation` / `remainingBudget`——用户已经付过钱，不能因为
  「估算余额不够」被卡，先垫资、后补仓。余额校核只属于管理员手动分配额度
  （见 [QUOTA.md](QUOTA.md) 与 `tests/allocation-guard.test.ts`）。

## 失败处理

| 情况 | 处理 |
| --- | --- |
| 用户没付款就点「我已支付」 | 查不到（`list` 为空）→ 订单保持原状态，前端提示「可能到账延迟，1 分钟后再试」 |
| 查单接口报错 / 网络失败 | 接口回 500（`{ error: "查单失败" \| "取消失败" \| "删除失败", detail }`），订单保持原状态，用户可再点；不写脏状态 |
| 只翻到最近 250 单之外的老付款 | 查单上限是 5 页 × 50 条，更早的单查不到 → 订单保持原状态；V1 没有对账任务兜底，需人工核对 |
| 实付金额与下单金额不一致 | 以**实付**为准入账（金额以爱发电页面为准，前端已提示） |
| 实付 ≤ 0（兑换码抵扣等） | 标 `ignored` 并回填 `out_trade_no` / `paid_amount_cny`（取 max(实付,0)）/ `paid_at` / `raw`，**不入账**；`cancelled` 单也被允许这样标（不会再加钱） |
| 同一订单重复查单 | 已 `credited` → 直接返回，不重复加钱 |
| 取消已支付订单 | 先查单，查到就先入账（`credited`），取消失败 |
| 超 24h 未支付 | 读列表时顺手改 `expired`（展示用，记录保留）；之后付款仍可点「我已支付（补查）」入账 |
| 取消后才发现其实已付款 | 订单点「我已支付（补查）」：入账 CAS 允许 `cancelled` 补入账，钱能救回来 |
| 未配置 / 未启用时下单 | 403（前端提示去后台配），不影响其他功能 |
| 删除已取消 / 过期 / 忽略的单 | 先查单确认未付款 → 删除；查到已付款先入账，返回 `credited`、不能删 |
| 删除未支付的 pending 单 | 等于「先取消、再删除」：CAS 抢到 cancelled 之后才删，没抢到按真实状态返回 |
| 删除已到账的单 | 拒绝（`credited`），对账要用；删除请求不会改动额度 |

## 用户与账号怎么对上（归户）

回调里的 `user_id` 是爱发电的，不是 relay 账号。V1 用**备注码**一路：

1. relay 建单时生成 `remark = REL-XXXXXXXX`（`order_no` 同值，唯一约束）；
2. 付款页 URL 把 `remark` 预填进「订单留言」（已实测：打开页面后留言框显示该值）；
3. 查单返回的每笔订单都带 `remark`，服务端按 `remark === order.remark` 找到对应订单。

> **为什么不用 `custom_order_id`**：L3 实测前端会提交它，但「查单接口是否回传」没有可靠实测，
> 而 `remark` 是官方字段、`query-order` 一定有。V1 只依赖确定性最高的那条。

## 自己给自己充值（创作者本人）

创作者本人可能同时是 relay 的付费用户，但**不能用自己的爱发电账号给自己发电**
（2026-12-02 实测被拒）。三种场景分开处理：

| 场景 | 做法 |
| --- | --- |
| 创作者想给自己的 relay 账号加额度 | **不走爱发电**：直接 `/admin` 改限额——省平台手续费，也不绕一圈 |
| 需要一笔真实订单来测试 | 借第二账号（小号 / 朋友）付 ¥1 |
| 外部用户充值 | 正常走爱发电，不受影响 |

> 归户按 relay 的 `user_id`，付款人是谁不影响；「自充」没有技术障碍，
> 纯粹是平台不允许同一人付款。

## 实测记录

> 2026-12-02 完成 L1–L3（只读探测：签名 / 接口结构 / 付款页预填）；
> 2026-12-03 完成 L4 真金实付（真实付款 → 查单 → 入账，端到端闭环）。

凭据：`/root/workspace/secrets/afdian.ini`（`user_id`）+ `ifd.token.toml`（API Token）。
探测脚本 `/tmp/afdian_probe.py`，**只读查单，不写任何数据**。

### L1 签名与凭据 ✅

`POST /api/open/query-order`，`params={"page":1}`，签名
`md5(token + "params" + params + "ts" + ts + "user_id" + user_id)`：

```json
{"ec":200,"em":"order","data":{"list":[],"total_count":0,"total_page":0}}
```

结论：token 有效、签名规则与文档一致、当时 **0 笔**订单。

### L2 接口结构 ✅

| 项 | 实测结果 |
| --- | --- |
| 每页条数 | **50 条**，`page` 从 1 起，按订单创建时间倒序 |
| `out_trade_no` | 支持，多个用英文逗号分隔 |
| `page_size` | **传了不报错但不生效**——不要指望它 |
| 查不到订单 | **`ec=200` + `list: []`**，不是错误。回查代码必须判 `list.length`，只看 `ec` 会把「查无此单」当成功 |
| `data.request` | 回显本次请求（含 params / ts / sign），排障时对签名有用 |

### L3 付款页预填 ✅

测试链接（2026-12-02 打开实测）：

```
https://afdian.com/order/create?user_id=<创作者user_id>
  &custom_price=1.00&remark=REL-TEST
```

**肉眼结果：金额栏显示 `￥1.00`、订单留言栏显示 `REL-TEST`，都与 URL 参数一致。**

前端代码证据（线上 chunk `static.afdiancdn.com/js/orderCreate.185af549.js`）：

| 参数 | 代码行为 |
| --- | --- |
| `custom_price` | `custom_price: this.$route.query.custom_price \|\| ""`，绑定到金额输入组件 `p-level` 的 `value`（**预填，可改**） |
| `remark` | `l = this.$route.query.remark \|\| ...`，绑定留言 textarea（**预填**） |

**三处对原方案的关键修正**：

1. **自定义金额下单走的是 `per_month` 字段**：`if(this.is_custom){ e.per_month = this.custom_price; e.user_id = this.user.user_id }`。
   不是 `total_amount`——原文档里按 `total_amount` 理解是错的。
2. **金额上限 ¥30000**（`custom_price_max: 30000`）。
3. **URL 不带 `plan_id` 且非购物车 → 自动进自定义金额模式**：
   `is_custom(){ return !this.is_cart && !this.cart_order_no && (!this.plan || !this.plan.plan_id) }`。
   所以「自选金额」链接就是 `order/create?user_id=<创作者>`，**不需要 plan_id**。

### L4 真金实付 ✅（2026-12-03）／ 回调 ⏸（未认证不能配）

**真实付款已打通**：用 `test` 账号（relay 普通用户，不是创作者本人）走完整链路付了 ¥7.33。

| 项 | 值 |
| --- | --- |
| relay 订单 | `id=6`（`test` 账号，目标本金 $1 档） |
| 报价 | 本金 $1.00 + 服务费 $0.10（默认阶梯首档 10%）= $1.10 |
| 汇率快照 | 6.6605（frankfurter，下单时写入订单行） |
| 应付人民币 | ¥7.33（1.10 × 6.6605 = 7.32655，四舍五入到分） |
| 实付（爱发电查单） | ¥7.33，`status=2`，`total_amount` / `show_amount` 都是 7.33 |
| 到账 | $1.0000（实付 = 应付，按比例不折损） |
| 限额变化 | `test` 从默认 $0 → $1.00（该账号仅这一笔入账） |

时间线（UTC）：03:06:48 建单 → 03:07:36 爱发电生成订单（`create_time`）→ 03:08:07 用户登录
→ 03:09:05 查单入账（`paid_at` 03:09:05.83 / `credited_at` 03:09:05.92，同一事务）。
归户码（订单留言）匹配、`out_trade_no` 已回填、`raw` 已存档；订单表 `out_trade_no` 唯一约束
保证同一笔不会再入一次。

同一时段另有 6 笔管理员账号的测试单（全部 `cancelled`，取消前都查过单确认未支付），
其中 1 笔是 V1 人民币口径旧单，`20261211` 回填后 `usd_amount=1.5014 / fee_usd=0`
（= ¥10 ÷ 6.6605）——旧单回填逻辑在真实数据上生效。

**回调（Webhook）仍然做不了**，两条路都不是技术问题，是平台规则：

| 尝试 | 结果 |
| --- | --- |
| 用创作者本人账号给自己发电 ¥1 | **被拒**：爱发电禁止自己给自己发电 |
| 未认证状态下配置 Webhook 通知地址 | **被拒**：未认证创作者不能配 Webhook |

所以 V1 继续用「用户点按钮 + 服务端查单」，Webhook 等创作者认证通过再补（见文末「未来设想」）。
真实付款的端到端验证这次已经补完，不再需要等第二账号。

## 未来设想：Webhook 自动回调（未实施）

> 本节保留最初的设计，**代码一行没写**，不要照着它当「已实现」用。
> 认证通过后的目标：用户付完款不用回来点按钮，平台主动推送，自动到账。

```
用户 ──→ 爱发电创作者主页 ──→ 自定义金额发电 ──→ 微信/支付宝付款
                                                        │
                                                        ▼
                                        爱发电 Webhook（只推 status=2）
                                                        │ POST
                                                        ▼
                                     relay /api/pay/afdian
                                     ① 解析 order
                                     ② 用 API 按 out_trade_no 回查
                                        （status=2、金额一致才认）
                                     ③ 幂等：out_trade_no 已入账 → 直接 200
                                     ④ 人民币 → 美元额度换算（用订单快照汇率）
                                     ⑤ 入账：复用 relay_afdian_credit_order（订单 + 额度同一事务）
                                     ⑥ 返回 {"ec":200,"em":""}
```

**兜底**：每小时（Vercel Cron）用 `query-order` 分页拉最近订单，补漏单 /
补用户没点「我已支付」的单。

> ⚠️ **仓库里现在没有 Cron 配置**：`vercel.json` 只给 `[...path]/route.ts` 配了
> `maxDuration: 300`，没有 `crons` 段。真要做对账，得先加一个受保护的定时路由
> 再登记到 `vercel.json`。

**Webhook 处理顺序（不能乱）**：

```
① 解析 body → data.type 必须为 "order"，否则直接 200（不是错误）
② 取 data.order.out_trade_no / total_amount / user_id / remark
③ 查本地表：已 credited → 直接 200（幂等）
④ 调 API 回查：status != 2 或金额不一致 → 写 pending，返回非 200（让平台重试或人工处理）
⑤ 换算额度 → 事务内：写订单(credited) + 原子加额度
⑥ 返回 {"ec":200,"em":""}
```

> **验签 + 回查，两道都要**：
>
> - **2025-07-01 起，Webhook 推送携带 `sign`**，RSA-SHA256（PKCS#1 v1.5）。
>   签名原文 = `out_trade_no + user_id + plan_id + total_amount` 直接拼接，
>   平台公钥公开（nonebot 适配器内置了官方公钥），可本地验签。
> - 有 `sign` 时验签就能防伪造；**但旧版推送没有 `sign`**，仍必须回查。
> - 两者不冲突：验签防伪造，回查防漏单、对账用。上线后都做。

## 风险与限制

- **用户侧门槛**：需要手机号/邮箱验证（自动建号）+ 微信/支付宝付款；
  海外用户只能走爱发电官方管理员代付，**不纳入自动链路**。
- **不能自付**：创作者本人账号无法给自己发电（2026-12-02 实测被拒），
  测试和自充都得另找账号；自充直接走 `/admin`。
- **到账靠用户点按钮**：V1 没有自动回调，用户付完不回来点「我已支付」就不会到账；
  `/orders` 文案要写清楚。补充手段（未来规划）：定时对账 / Webhook。
- **时间窗口**：创建后 24h 未支付标 `expired`（只是展示，用户仍可回来点「我已支付」查单）。
- **平台抽成**：具体费率以爱发电后台为准，定价时必须算进去。
- **服务费口径**：服务费按「后台服务费阶梯 + 目标本金」算成美元，再乘汇率变应付人民币；
  **改阶梯立刻影响新报价**。用户改了付款金额，到账按「实付/应付」比例缩水（最多到目标本金）。
- **平台风险**：爱发电是第三方平台，有备案（琼ICP备18001024号-1），
  但仍有平台侧改规则/冻结/提现 delay 的可能；**资金在平台侧，不在我们这**。
- **退款**：赞助退款规则以平台为准。V1 不做自动退款；若发生退款，
  同步扣减额度属于人工处理，**可能变成负数**，规则同 [PAYMENT.md 风险](future/PAYMENT.md#风险)。
- **商品定性**：页面文案不要出现「美元 / 外汇 / 充值 / 代币」，
  统一写「API 用量套餐 / 技术服务支持」，避免触发平台审核。
- **汇率波动**：应付人民币按**下单时汇率快照**算、到账按目标本金（或实付比例）给，
  付款前后汇率变动不追溯；用户看到的人民币价格在下单那一刻就定死了。

## 与现有方案的关系

- 和 [兑换码](future/REDEEM.md)：**两条都保留**。爱发电是「线上支付后查单到账」；
  兑换码是「线下转账后管理员发凭证」。两条路都走原子的额度自增，不另开口径
  （爱发电走事务函数 `relay_afdian_credit_order`，兑换码计划复用
  `relay_credit_limit_add`；两者都**不跑 `checkAllocation`**）。
- 和 [天一支付](future/PAYMENT.md)：**替代它**，该方案已在 2026-12-03 标记为**已放弃**
  （无牌照 + 支付域名授权没过）。天一支付那套代码一行没写，直接作废即可，
  密钥文件可以留着备查。
- 和 `/admin` 手工改限额：并行存在，不冲突。

## 上线前逐条确认

- [x] **迁移 `20261210` 已写**（订单表 + 事务化入账 RPC，可重复执行）
- [x] **迁移 `20261211` 已写**（`usd_amount` / `fee_usd` 两列 + 旧单回填）
- [x] **代码已写**：`lib/afdian.ts`（签名 / 查单 / 付款页 / 汇率）、`lib/serviceFee.ts`（阶梯 + `calcQuote` / `proRateUsd`）、
      `lib/orderStore.ts`（建单 / 列表 / 查单入账 / 取消 / 删除）、`/orders` 页面、`quote` + 4 个 pay 路由
      （`orders`、`orders/[id]` 的 DELETE、`check`、`cancel`，共 5 个 route）、
      后台「收费管理 → 爱发电充值」与服务费阶梯
- [x] **凭据已验（2026-12-02）**：token + user_id 签名请求 `query-order` 返回 `ec=200`
- [x] **付款页预填已验（2026-12-02）**：金额 + 留言均正确预填
- [x] **迁移已跑到线上库（2026-12-03 核实）**：`relay_afdian_orders` 表、`usd_amount` / `fee_usd` 两列、
      事务化入账 RPC 都在
- [x] **代码已部署**：真实订单由线上接口创建、线上页面触发查单入账
- [x] **/admin 配置已填**：`relay_settings` 里 `afdian_user_id` / `afdian_token` / `afdian_enabled` 都在，
      真实建单成功说明凭据可用
- [x] **报价核对**：$1 → `fee_usd = 0.10`（阶梯首档 10%）、`total_usd = 1.10`、
      `cny = 7.33`（× 汇率快照 6.6605）
- [x] **端到端真实支付（2026-12-03）**：`test` 账号付 ¥7.33 → 订单 `credited`、到账 $1.0000、
      限额 $0 → $1，`out_trade_no` 回填、`raw` 存档
- [x] **端到端取消未支付**：6 笔测试单取消前都查过单确认未支付 → `cancelled`
- [ ] 端到端：`credited` 后再点「我已支付」→ 不重复加钱（设计上由 CAS + `out_trade_no`
      唯一约束保证，未做真实重复点击复测）
- [ ] 端到端：付款时**改小金额**（付一半）→ 到账 = 目标本金 × 实付/应付（向下取整 4 位，不超过本金）
- [ ] 端到端：取消一笔已支付订单 → 被拒（变 `credited`）
- [ ] 端到端：付款后**不点**「我已支付」，等订单超 24h 变 `expired` 再点「我已支付（补查）」→ 能补入账
- [x] **「测试连接」按钮修好（2026-12-06）**：之前点它报
      `{"ec":400003,"em":"params was not valid json string","data":{"explain":"params must be json string"}}`。
      根因是 `pingAfdian()` 传了**空的 params `{}`**，而 ping 接口要求 params 里必须有 `user_id`。
      那句报错文案极具误导性——看着像 JSON 序列化坏了，实际是「内容缺字段」。
      修完实测返回 `{"ok":true,"ec":200}`。
      **凭据和签名本身一直没问题**，真正的查单链路（`query-order`）也没受影响。
- [ ] 爱发电创作者认证（认证后做 Webhook，可去掉「点按钮」这一步）

> 👉 **本文件末尾那 4 项未实测的端到端场景，已登记为
> [TECH-DEBT.md 的 F1](TECH-DEBT.md#f1)。修没修以 TECH-DEBT.md 为准。**

## 一句话总结

> **爱发电负责收钱；relay 负责报价（本金 + 阶梯服务费 × 汇率）、查单、归户（订单留言）、按比例折算、原子入账。**
>
> **查单是安全底线**（钱到没到只信开放 API），
> **单事务 RPC `relay_afdian_credit_order` 是幂等底线**（CAS 与加额度同一事务，重复点击 / 重试都不能重复加钱），
> **`out_trade_no` 唯一约束**是第二道闸；**配置全在 `relay_settings`**（零新增环境变量，后台改完立即生效）。
>
> **V1 不做 Webhook**（未认证配不了），用户手动点「我已支付」触发查单；
> 取消订单必须先查单、只有未支付能取消；`expired` / `cancelled` 仍可补查补入账。
>
> **口径**：用户输入目标美元本金 → 服务费（后台阶梯）→ 应付人民币 =（本金 + 服务费）× 汇率；
> 到账 = 目标本金，改付款金额则按实付/应付比例折算。
