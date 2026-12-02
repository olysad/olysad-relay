# 爱发电赞助充值（V2 草案，未实施）

> **状态：2026-12-02 草案，代码一行没写；API 与付款页已实测。**
> 渠道已定：**爱发电**（`afdian.com`），走「自定义金额发电」+ Webhook 回调。
> 官方文档已通读并核对：<https://guide.afdian.com/creator/developer.md>。
>
> **实测进度**：L1 签名/凭据 ✅、L2 接口结构 ✅、L3 付款页预填 ✅、
> **L4 真金实付与回调 ⏸（缺能付款的第二账号）**。见「[实测记录](#实测记录2026-12-02)」。
>
> 相关：[支付方案](PAYMENT.md)（天一支付，**已放弃**）、[兑换码方案](REDEEM.md)、
> [限额模型](../QUOTA.md)、[站点接口](../WEB.md)。

> 这一节记的是**还没做的设计方向**，不要照着它当「已实现」用。
> 目的：把为什么选它、回调长什么样、最容易错在哪写清楚，动手时照着做。

## 一句话

用户在爱发电用**自定义金额发电**（赞助）付人民币，爱发电把「支付成功」的订单
POST 到 relay 的 Webhook，relay 回查确认后按金额换算成美元额度，自动加到用户账号。

## 为什么是这条路（取舍）

| 方案 | 卡在哪 | 结论 |
| --- | --- | --- |
| 天一支付（[PAYMENT.md](PAYMENT.md)） | 支付域名授权未过、平台无牌照，风险高 | **放弃** |
| 金数据小金商户 | 有收款、有表单，但 API/Webhook **不提供支付状态**，分不清付没付 | 只能人工核对 |
| **爱发电** | 个人可入驻；Webhook **只推 `status=2` 的已支付订单** | **采用** |

关键差异只有一条：**爱发电的回调天生只推「支付成功」**，不需要我们再去猜
「这笔到没到」——这正好是金数据卡死我们的地方。

## 官方文档核对结果（2026-12-02）

| 事实 | 官方原话 / 出处 |
| --- | --- |
| 自定义金额发电时 `plan_id` 为空 | 字段说明：「plan_id 方案ID，如自选，则为空」 |
| Webhook 只推已支付 | 「status 2 为交易成功。目前仅会推送此类型」 |
| 金额字段 | `total_amount`：真实付款金额；`show_amount`：折扣前显示金额 |
| 不保证及时推送 | 「如果服务器异常，可能不保证能及时推送，因此建议结合 API 一起使用」 |
| API 回查可用 | `POST /api/open/query-order`，参数 `page` / `out_trade_no` |
| API 签名 | `sign = md5(token + "params" + params + "ts" + ts + "user_id" + user_id)`，`ts` 允许 3600s 延迟 |
| 用户不需要事先注册 | 用户 FAQ：「给创作者赞助时，都用手机/邮箱进行了验证，此时已自动生成了账号」 |
| 支付方式 | 只支持微信支付 / 支付宝；海外用户只能走管理员代付（不纳入自动链路） |

来源：<https://guide.afdian.com/creator/developer.md>、
<https://guide.afdian.com/faq/faq-for-users.md>。

## 实测记录（2026-12-02）

凭据：`/root/workspace/secrets/afdian.ini`（`user_id`）+ `ifd.token.key`（API Token）。
探测脚本 `/tmp/afdian_probe.py`，**只读查单，不写任何数据**。

### L1 签名与凭据 ✅

`POST /api/open/query-order`，`params={"page":1}`，签名
`md5(token + "params" + params + "ts" + ts + "user_id" + user_id)`：

```json
{"ec":200,"em":"order","data":{"list":[],"total_count":0,"total_page":0}}
```

结论：token 有效、签名规则与文档一致、当前 **0 笔**订单。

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
  &custom_price=1.00&custom_order_id=relay:1:test123&remark=REL-TEST
```

**肉眼结果：金额栏显示 `￥1.00`、订单留言栏显示 `REL-TEST`，都与 URL 参数一致。**

前端代码证据（线上 chunk `static.afdiancdn.com/js/orderCreate.185af549.js`）：

| 参数 | 代码行为 |
| --- | --- |
| `custom_price` | `custom_price: this.$route.query.custom_price \|\| ""`，绑定到金额输入组件 `p-level` 的 `value`（**预填，可改**） |
| `custom_order_id` | `custom_order_id: this.$route.query.custom_order_id \|\| ""`；下单时 `if(""!=this.custom_order_id) e.custom_order_id = ...`（**会提交**） |
| `remark` | `l = this.$route.query.remark \|\| ...`，绑定留言 textarea（**预填**） |

**三处对原方案的关键修正**：

1. **自定义金额下单走的是 `per_month` 字段**：`if(this.is_custom){ e.per_month = this.custom_price; e.user_id = this.user.user_id }`。
   不是 `total_amount`——原文档里按 `total_amount` 理解是错的。
2. **金额上限 ¥30000**（`custom_price_max: 30000`）。
3. **URL 不带 `plan_id` 且非购物车 → 自动进自定义金额模式**：
   `is_custom(){ return !this.is_cart && !this.cart_order_no && (!this.plan || !this.plan.plan_id) }`。
   所以「自选金额」链接就是 `order/create?user_id=<创作者>`，**不需要 plan_id**。

### L4 真金实付 + 回调 ⏸

**未完成**。卡点：爱发电不允许自己给自己发电，需要一个能付款的第二账号。

已就绪的部分：

- 接收端：本机 `cloudflared` 临时隧道 + 只记录不处理的小 HTTP 服务，
  公网自检通过（`GET /healthz` 经 Cloudflare 回源正常，能收 POST 并记原始 headers/body）。
- 仍有待实测的：真实回调体的 `ext` / `custom_order_id` / `sign` 有没有；
  `query-order` 回查能不能带回归户信息；`per_month` 换算成 `total_amount` 的实际结果。

## 链路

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
                                        （status=2、total_amount 一致才认）
                                     ③ 幂等：out_trade_no 已入账 → 直接 200
                                     ④ 人民币 → 美元额度换算
                                     ⑤ 原子加额度（复用 addUserLimit + checkAllocation）
                                     ⑥ 返回 {"ec":200,"em":""}
```

**兜底**：每小时（Vercel Cron）用 `query-order` 分页拉最近订单，补漏单。
Webhook 丢了也不会丢钱。

## 用户与账号怎么对上（归户）

回调里的 `user_id` 是爱发电的，不是 relay 账号。三种做法，**优先第 1 种，兜底第 2 种**：

1. **`custom_order_id`（顺滑版，首选）**：relay 生成链接时把
   `custom_order_id=relay:<uid>:<nonce>` 拼进去，回调带回后直接解析出用户。
   用户完全无感，不用另外填备注。
   > **L3 已确认前端会提交它**（URL 参数 → 下单接口 `create-order`）；
   > **但爱发电后端是否把它存下来、webhook / `query-order` 是否带回，仍待 L4 实测**。
   > 不带回就退回第 2 种（备注码）。
2. **备注码（兜底）**：用户在 `/console` 看到专属备注码（如 `REL-8X2K`），
   发电时填进「订单留言」（`remark`），回调里带回来归户。
   > **`remark` 已实测可用**：URL 里的 `remark` 会预填留言框（L3），
   > 而 `remark` 是官方字段，webhook 和 `query-order` 都有——**这条兜底比
   > `custom_order_id` 更稳**，第一版可以先用它。
3. **待认领**：`custom_order_id` 和 `remark` 都对不上 → 订单进 `pending` 列表，
   用户凭订单号在 relay 认领，管理员也可手动指定。

> **归户码不是凭证，只是路由**：钱已经付了，别人填了你的码只会把钱充到你账上，
> 不构成资金风险。真正的防伪靠「API 回查」，不靠这两个字段。
>
> `custom_order_id` 的 `nonce` 要**一次性**：和订单行一起落库，用过即作废，
> 防止有人拿旧链接反复下单（虽然每笔都要真金白银，但归户会乱）。

## 顺滑版：从 relay 直达付款页（预填已实测）

目标：用户**不用先打开爱发电主页**，在 relay 网页里填好金额，点一下，
直接落到爱发电的付款页，金额和归户信息都已带上。

**做法**：用 `/order/create` 路由 + URL 参数拼链接：

```
https://afdian.com/order/create
  ?user_id=<创作者 user_id>               # 自选金额页只需要创作者 ID，不需要 plan_id
  &custom_price=10.00                     # 预填金额（元），上限 30000，可改
  &remark=REL-8X2K                        # 预填订单留言（兜底归户码，官方字段）
  &custom_order_id=relay:<uid>:<nonce>    # 归户码（前端会提交，回传待 L4 验）
```

> **注意不是 `plan_id`**：自选金额页是 `order/create?user_id=<创作者>` 这种形态；
> 带 `plan_id` 会被当成方案购买页。金额在页面上以 `per_month` 字段提交给
> `/api/order/create-order`（见「实测记录 → L3」）。

**依据（2026-12-02 从前端代码核对）**：

- `/order/create` 是公开路由，页面组件不要求登录（`meta` 里没有 `requiresAuth`）；
- 前端允许的 URL 参数列表里有 **`custom_price`**、`custom_order_id`、`remark`、
  `plan_id`、`product_type`、`sku`、`month` 等（`app.js` 里的参数白名单）；
- 下单接口 `POST /api/order/create-order` 的参数里也有 `custom_order_id`；
  自定义金额实际以 `per_month` 提交（金额），`user_id` 是创作者 ID（见 L3 实测）。

> **证据边界（2026-12-02 已实测）**：`custom_price` 与 `remark` 打开付款页后
> 都会被预填（肉眼验证过）；`custom_order_id` 前端会随下单提交。
> 剩下的问号只剩「回调/查单是否带回 `custom_order_id`」，那要 L4 实付才验得了。

**两种形态的取舍**：

| 形态 | 链接 | 用户操作 | 金额 |
| --- | --- | --- | --- |
| 自由金额 | `order/create?user_id=<创作者>&custom_price=X&remark=...&custom_order_id=...` | 点开 → 确认 → 付款 | 预填，可改 |
| 固定档位 | `order/create?product_type=1&plan_id=X&sku=[...]&custom_order_id=...` | 点开 → 付款（零填写） | 方案定价 |

第一期用**自由金额**（用户要的），`custom_price` 传 `toFixed(2)` 的字符串。

**relay 侧实现**：

1. `/console` 加「充值」区域：输入金额（¥）→ 选微信/支付宝 → 点「去支付」。
2. 服务端生成 `custom_order_id = relay:<user_id>:<随机 nonce>`，**nonce 一次性**
   （和订单表一起存，防止有人拿旧链接重复用）。
3. 服务端拼 `order/create` 链接并 302 跳转（不要在前端拼，参数由服务端算死）。
4. 回调按 `custom_order_id` 解析 `user_id` 归户；对不上就进 `pending` 认领。

**降级预案（L4 实测失败时）**：

- `custom_price` **已实测生效**（2026-12-02），这条不用再考虑；
- `custom_order_id` 不回传 → 退回「remark 备注码」归户
  （`remark` 已验可预填，又是官方字段，是**最稳的兜底**）；
- 个别创作者不支持自选金额 → 固定档位方案 + `order/create` 直达（金额不自由）。

## 金额换算

- 用户付**人民币**，入账是**美元额度**（`credit_limit_usd`）。
- 汇率是**服务端常量**：`AFDIAN_CNY_PER_USD`（例如 `7.2`）。
- 到账额度 = `total_amount_cny / AFDIAN_CNY_PER_USD`，**向下取整到 4 位小数**
  （给用户的数量宁少勿多，避免浮点误差多送）。
- 定价时要把**爱发电抽成**算进去（以平台实际费率为准），否则收 ¥7.2 到账 1 美元
  实际净收不足 1 美元，越充越亏。
- 最小金额：建议设 **¥10 起**（小额手续费不划算，退款也麻烦）。

> 汇率写死在服务端，**绝不能让前端传**。用户看到的只是预览，入账金额以回调为准。

## 数据模型（预估，未建）

```sql
create table if not exists public.relay_afdian_orders (
  id              bigserial primary key,
  out_trade_no    text        not null unique,      -- 爱发电订单号，幂等的唯一依据
  afdian_user_id  text,                              -- 爱发电 user_id（不是 relay 用户）
  user_id         bigint      references public.relay_users(id) on delete set null,
  remark          text,                              -- 订单留言（归户码）
  total_amount_cny numeric(12,2) not null,           -- 真实付款金额
  credited_usd    numeric(12,4),                     -- 换算后的美元额度
  status          text        not null default 'pending'
                  check (status in ('pending','credited','ignored','refunded')),
  raw             jsonb,                             -- 原始回调，排障用
  created_at      timestamptz not null default now(),
  credited_at     timestamptz
);
```

- `out_trade_no` **唯一索引**：同一订单重复推送只能成功一次。
- `status='pending'`：收到但归户失败 / 金额异常 / 回查失败，进人工处理。
- `status='ignored'`：非订单类型、金额为 0、测试单。

## 接口

| 环节 | 位置 | 说明 |
| --- | --- | --- |
| Webhook | `POST /api/pay/afdian` | 接收爱发电回调，**必须是 POST**，返回 `{"ec":200,"em":""}` |
| 回查 | 服务端调 `https://afdian.com/api/open/query-order` | 用 `out_trade_no` 查，签名见上；确认 `status=2` 且金额一致 |
| 用户查询 | `GET /api/pay/afdian/order/[out_trade_no]` | 登录用户查自己的订单状态与到账额度 |
| 后台补单 | `POST /api/admin/afdian/resync` | 管理员手动触发一次对账（或后台「重新同步」按钮） |
| 定时对账 | Vercel Cron（每小时） | `query-order` 分页，补 Webhook 漏掉的单 |
| 认领 | `POST /api/pay/afdian/claim` | 登录用户凭订单号认领一笔 `pending` 订单 |

**Webhook 处理顺序（不能乱）**：

```
① 解析 body → data.type 必须为 "order"，否则直接 200（不是错误）
② 取 data.order.out_trade_no / total_amount / user_id / remark
③ 查本地表：已 credited → 直接 200（幂等）
④ 调 API 回查：status != 2 或金额不一致 → 写 pending，返回非 200（让平台重试或人工处理）
⑤ 换算额度 → 事务内：写订单(credited) + 原子加额度
⑥ 返回 {"ec":200,"em":""}
```

> **先回查、再入账**是硬要求。Webhook 请求本身没有签名（官方示例里没有 `sign`），
> 伪造一个 POST 很容易；但 API 回查需要 md5 签名，伪造不了。
> 社区适配器提到 2025-07 起回调带 `sign`（RSA-SHA256），如果线上确实带了，
> 可以再加一道验签，但**不能省掉回查**。

## 幂等与并发

- **唯一约束就是幂等**：`insert ... on conflict (out_trade_no) do nothing`，
  插入成功才继续加额度；插入冲突说明已处理过，直接返回 200。
- **加额度必须原子自增 + 总额校核**：复用 `addUserLimit()` + `checkAllocation`
  （和 [REDEEM.md](REDEEM.md) 同一条入账路径，**不允许另写一套**）。
- **重复推送是常态**：官方明说「不排除以后异常时会重复请求」，所以幂等不是可选项。

## 失败处理

| 情况 | 处理 |
| --- | --- |
| `data.type != "order"` | 返回 200，忽略（避免平台无限重试） |
| 订单已入账 | 返回 200，什么都不做 |
| 回查不到订单 | 写 `pending`，返回 500（让平台重试）；同时告警 |
| `status != 2` | 写 `pending`/`ignored`，返回 200 |
| 金额 ≤ 0 | 写 `ignored`，返回 200 |
| 归户码对不上 | 写 `pending`，用户可凭订单号认领 |
| 加额度失败（余额不足等） | 写 `pending`，返回 500，告警；**不能吞掉** |

> **「余额不足」要写清楚**：和兑换码一样，保留 `pending` 让用户/管理员补足后再处理，
> 不要把订单作废。

## 环境变量

```
AFDIAN_USER_ID=...            # 开发者后台的 user_id
AFDIAN_TOKEN=...              # 开发者后台生成的 API Token
AFDIAN_CNY_PER_USD=7.2        # 人民币→美元的固定换算常量
AFDIAN_WEBHOOK_PUBLIC_KEY=... # 可选：若回调带 sign，填平台 RSA 公钥
```

> 本地凭据在 `/root/workspace/secrets/afdian.ini`（`user_id` + 付款页 URL + 汇率）
> 和 `ifd.token.key`（API Token），已登记进 `secrets/README.md` 的文件清单。
> 线上部署时从这两个文件取值填 Vercel。
>
> `AFDIAN_TOKEN` 只用于服务端签名，**不能进前端、不能进 git**。
> 和 `SERVICE_ROLE_KEY` 一起放 Vercel 环境变量。

## 风险与限制

- **用户侧门槛**：需要手机号/邮箱验证（自动建号）+ 微信/支付宝付款；
  海外用户只能走爱发电官方管理员代付，**不纳入自动链路**。
- **平台抽成**：具体费率以爱发电后台为准，定价时必须算进去。
- **平台风险**：爱发电是第三方平台，有备案（琼ICP备18001024号-1），
  但仍有平台侧改规则/冻结/提现 delay 的可能；**资金在平台侧，不在我们这**。
- **退款**：赞助退款规则以平台为准。第一期不做自动退款；若发生退款，
  同步扣减额度属于人工处理，**可能变成负数**，规则同 [PAYMENT.md 风险](PAYMENT.md#风险)。
- **商品定性**：页面文案不要出现「美元 / 外汇 / 充值 / 代币」，
  统一写「API 用量套餐 / 技术服务支持」，避免触发平台审核。
- **汇率波动**：常量汇率，用户付人民币、到账美元额度，汇率变了就调常量重部署；
  买家看到的是「人民币价格」，不存在汇率损失争议。

## 与现有方案的关系

- 和 [兑换码](REDEEM.md)：**两条都保留**。爱发电是「线上自动到账」；
  兑换码是「线下转账后管理员发凭证」。加额度路径共用 `addUserLimit + checkAllocation`。
- 和 [天一支付](PAYMENT.md)：**替代它**。天一支付那套代码一行没写，直接作废即可，
  密钥文件可以留着备查。
- 和 `/admin` 手工改限额：并行存在，不冲突。

## 上线前逐条确认

- [ ] 爱发电创作者主页已认证（未认证的搜不到）
- [ ] 已开启「自定义金额发电」
- [x] **付款页预填已验（2026-12-02）**：打开
      `order/create?user_id=...&custom_price=1.00&remark=REL-TEST`
      → 金额显示 ￥1.00、留言显示 REL-TEST，均正确
- [x] **凭据已验（2026-12-02）**：token + user_id 签名请求 `query-order` 返回 `ec=200`
- [ ] **真实回调未验（L4）**：需要一个能付款的第二账号付 ¥1，
      确认回调里带 `custom_order_id` / `ext` / `sign`，以及 `query-order` 回查能带回归户信息
- [ ] 开发者后台配置 Webhook 地址：`https://www.olysad-relay.site/api/pay/afdian`
- [ ] `AFDIAN_USER_ID` / `AFDIAN_TOKEN` 已配进 Vercel
- [ ] 迁移已跑（`relay_afdian_orders` 表存在）
- [ ] Cron 已配（每小时对账）
- [ ] 手工验一遍：**用另一个账号**发电 ¥10 → 回调到达 → 订单入账 → 额度 +$1.39 →
      再手动重推一次回调 → **不能重复加**
      （注：爱发电不允许自己给自己发电，只能借第二账号或人工退款）
- [ ] 验一次漏单：手动停 Webhook → 发电 → 恢复 → Cron 对账能补上
- [ ] 验一次直达：relay 输入 ¥10 → 跳转 → 付款页金额已填 → 付完额度到账

## 一句话总结

> **爱发电负责收钱和「只推已支付」的回调，relay 负责回查、归户、换算、原子入账。**
>
> **回查是安全底线**（Webhook 无签名可伪造，API 有 md5 签名），
> **`out_trade_no` 唯一约束是幂等底线**（官方明说会重复推），
> **加额度必须走和兑换码同一条 `addUserLimit` 路径**（不允许两套口径）。
>
> **保留兑换码做线下兜底**；海外用户和退款走人工，不追求 100% 自动化。
