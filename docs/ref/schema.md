# 事实清单 · 数据库

> **本文件是这些事实的唯一出处。** 表长什么样、每列什么意思、哪次迁移加的——
> 别的地方需要这些，**指过来，不要抄**。
>
> 写法要求：一条一段话，写清「是什么 + 为什么」。**不要写行号**，不要指向别的文档的章节。

## 全量建表与增量迁移

新库跑一次 `supabase/schema.sql` 就建完。**老库**按文件名顺序跑 `supabase/migrations/` 里的增量，
每条都可重复执行。

**铁律：加列时 `schema.sql` 和迁移要一起改。**
迁移管老库、schema 管新库，少一处就是一次「新部署直接起不来」。
这是踩过两次的坑（`status`、`allocated_usd`）。

没配 Supabase 时整个统计功能关闭（`statsEnabled()` 为 false），转发照常但限额不走。

### 迁移清单

| 迁移 | 加什么 | 漏跑的症状 |
| --- | --- | --- |
| `20261201_usage_cost` | `relay_usage` 的 `cost_usd` / `cost_kind` / `settled_at`；新建 `relay_pricing`、`relay_usage_snapshot` | 金额与单价功能不可用 |
| `20261202_accounts_keys` | 新建 `relay_users` / `relay_keys` / `relay_settings`；`relay_usage` 加 `key_id` | **登录接口 500**（账号体系地基） |
| `20261203_user_limits` | `relay_users` 加 `credit_limit_usd` | 限额功能不生效 |
| `20261204_limit_no_unlimited` | 回填 null → 0，列改 `not null default 0` | 新语义不生效（旧行为是「不限」） |
| `20261205_user_ban` | `relay_users` 加 `status` + 约束 + 部分索引 | 封禁封不住 |
| `20261206_usage_user_estimate` | `relay_usage` 加 `user_id`、`estimated_usd` + 限额用部分索引；回填 `user_id` | 限额按 `user_id` 查不到记录 → **等于全站放开** |
| `20261207_session_version` | `relay_users` 加 `session_version` | 代码 select 这列会 **500，登录都进不去** |
| `20261208_audit_log` | 新建 `relay_audit_log` + 索引 | 审计写失败被吞，只是没日志 |
| `20261209_rate_limits` | 新建 `relay_rate_limits` + 原子计数函数 `relay_rate_limit_hit` | 数据库限流降级回进程内 |
| `20261210_afdian_orders` | 新建 `relay_afdian_orders`；`relay_credit_limit_add`；**事务化入账** `relay_afdian_credit_order` | `/orders` 和充值接口 500 |
| `20261211_afdian_usd_amount` | 订单表加 `usd_amount` / `fee_usd`，`amount_cny` 语义改为应付人民币；旧单回填 | 建单 500；列表不 500 但账口径**静默退化** |
| `20261212_usage_snapshot_baseline` | 快照加 `allocated_usd` / `baseline_initialized_at`（**只加列不初始化**） | 差值结算**直接报错**、没配单价的调用永远待定 |
| `20261213_afdian_orders_revoke_public` | 收回 `anon` / `authenticated` 对订单表的表级权限 | 不跑不坏，少一层防护 |
| `20261214_revoke_public_all_tables` | 收回 public schema 全部表 + 全部 SECURITY DEFINER 函数的权限 | 不跑不坏，少一层防护 |
| `20261215_relay_chats` | 新建 `relay_chats` / `relay_chat_messages` | `/chat` 的会话接口全部 500 |
| `20261216_usage_upstream_error` | `relay_usage` 加 `error_body` + 部分索引 | 写库静默失败，下次出 400 仍只能猜 |
| `20261217_web_search_log` | 新建 `relay_web_search_log` | 联网搜索的额度统计写不进去 |
| `20261218_chat_images` | `relay_chat_messages` 加 `images jsonb`（**不回填**） | 打开任意会话 **500**、发消息静默不落库 |
| `20261219_waffo_webhook_events` | 新建 `relay_pay_webhook_events`（Waffo 事件表，`event_key` 唯一约束） | **Webhook 验签后没地方落库 → 接口 500**，钱付了收不到任何通知 |
| `20261220_waffo_pay_orders` | 新建 `relay_pay_orders`（Waffo 订单表） | Waffo 下单 / 入账接口 500 |
| `20261221_w2_credit_state` | `relay_pay_webhook_events` 加 `credit_state` / `credit_note` / `credited_at` + 索引；新增入账事务函数 `credit_pay_order` | 入账永远无法判定「入没入」，重试到达会被当成重复而不再尝试 → **钱付了额度不加** |

跑完记得 `notify pgrst, 'reload schema';`（PostgREST 缓存不刷会报 `column does not exist`）。

## 表

### `relay_users` —— 网站账号

账号、密码哈希（scrypt，库里有且只有哈希）、角色、限额、状态、会话版本。
所有账号查询都 select `status` 和 `session_version`，所以这两列缺了就是登录全挂。

| 列 | 含义 |
| --- | --- |
| `credit_limit_usd` | 账号累计花费上限，`not null default 0`。**留空 = $0 = 一律拦**，没有「不限」这一档 |
| `status` | `active` / `banned`。封禁走 `isBanned()` 判定，不删密钥 |
| `session_version` | 签进 Cookie，回库不一致就作废。改密 / 强制下线 / 退出所有设备都会 +1；**封禁不走它** |

### `relay_keys` —— API 密钥

每人的 `sk-oly-*`，只存 sha256 哈希 + 前后缀，明文只在创建时显示一次。
一人最多 5 把（数据库触发器强拦，并发也拦得住）。

**密钥是入口，不是归属**：金额记在 `relay_usage.user_id` 上，删密钥不清零已花额度。

### `relay_usage` —— 每次调用

调用的原始记录。字段与几个容易搞混的语义：

| 列 | 含义 |
| --- | --- |
| `key_id` | 调用用的密钥。**网页对话恒为 null**（它没有密钥）。`on delete set null` |
| `user_id` | 金额归属的账号。限额按它求和，不按 `key_id` |
| `cost_usd` | 正式金额。结算完成才写 |
| `estimated_usd` | 拿不到 usage 时的**占额估算**，只占限额、不是正式金额。结算时清掉 |
| `cost_kind` | 金额来源；`estimate` 表示超过 7 天仍未结算、按估算转正 |
| `settled_at` | 结算时间。null = 还在「待定」 |
| `error_body` | 上游 4xx / 5xx 的响应正文，截断到 2048 字节。**只有它能证明 400 的真实原因** |
| `client_ip` | 可信客户端 IP，写入点随转发逻辑在 `lib/forward.ts`（两个入口共用） |

`key_id is null` 的行**不止一种**：网页对话的，以及全局令牌时代的老记录（`user_id` 也是 null）。
所以「网页版」筛选对普通用户必须是「`key_id is null` **AND** `user_id = 我`」，只按前者会越权看到别人的老记录。

### `relay_usage_snapshot` —— 上游累计花费的基线

单行表，带 `seq` 乐观锁。**记的是一对基线，不是单个绝对值**：

| 列 | 含义 |
| --- | --- |
| `used_usd` | 上次对齐时上游的整站累计花费 |
| `allocated_usd` | 上次对齐时本地已登记到各条记录的金额总和 |
| `baseline_initialized_at` | null = 还没对齐过，服务端会先同刻对齐一次、**本轮不分配** |

两个数**必须同一时刻采样**，所以初始化只能由服务端做，迁移只加列不填基线。
拿旧 `used_usd` 配新 `allocated_usd`，中间那段上游花费会被重复分配一次——这正是那次 $15 错账的模式。

### `relay_pricing` —— 模型单价

美元 / 百万 tokens（`prompt_per_mtok` / `completion_per_mtok`）。
从 llm24.net 抓取，**不是上游的模型列表**——所以「表里有价」只证明我们会算钱，不证明上游认这个模型。
读的时候另有 5 分钟缓存。

### `relay_charge_ledger` —— 充值 / 扣减流水

**充值额 = 流水求和**，没有「当前充值额」这个字段。这样每次调整都能撤回、也能看出谁改过。
列表只显示最近 100 条，但合计**必须用全量分页求和**——用列表数据求和会漏掉第 101 笔之后的。

### `relay_settings` —— 站点设置

key/value 表。具体有哪些键见 [config.md](config.md)。
**加密存储的白名单在 `settings.ts` 的 `SECRET_KEYS`**，新增密钥类配置必须登记进去——
漏登记不会报错，只会静悄悄地明文落库。

### `relay_audit_log` —— 管理操作审计

旁路记录，写失败只打日志，绝不影响业务响应。

| 列 | 类型 | 含义 |
| --- | --- | --- |
| `id` | `bigserial` | 主键 |
| `created_at` | `timestamptz not null default now()` | 写这条的时间 |
| `actor_id` / `actor_username` | `bigint` / `text` | 谁做的。username 是**快照**，账号删了也认得出。登录失败那条都是 `null` |
| `action` | `text not null` | 动作名，白名单在 `lib/audit.ts` 的 `AUDIT_ACTIONS` |
| `target_type` / `target_id` | `text` | 对什么做的。`target_id` 是 text，兼容非数字（模型名 / 订单号） |
| `detail` | `text` | JSON 字符串，超 4000 字符截断（`MAX_DETAIL_CHARS`） |
| `client_ip` | `text` | 做这件事时的可信客户端 IP |

索引：`created_at desc`、`(action, created_at desc)`。
**隐私红线：绝不写密码、上游密钥、请求头值、用户密钥明文。**

### `relay_rate_limits` —— 跨实例限流计数

`bucket`（主键）/ `count`（`integer not null default 0`）/ `reset_at`，配合原子函数 `relay_rate_limit_hit`。
固定窗口不是滑动窗口，所以窗口末尾可能双倍。RPC 失败或没配 Supabase 时会**静默退回进程内计数**。

### `relay_afdian_orders` —— 爱发电充值订单

状态机四个值 `pending` / `credited` / `cancelled` / `unexpected`
（`check in ('pending','credited','cancelled','unexpected')`，两张订单表同一条约束。
迁移 `20261222` 把 `expired` 并入 `cancelled`、`ignored` 改名 `unexpected`，
旧值已从约束里去掉，写进去会撞约束）：

| 状态 | 含义 | 还能做什么 |
| --- | --- | --- |
| `pending` | 已建单，等付款 / 等查单 | 打开付款页、我已支付、取消 |
| `credited` | 已入账（额度已加） | 无（终态，不可删） |
| `cancelled` | 订单作废。**查单确认未支付后取消**，或**超 24h 未支付由系统替用户取消**——两者是同一个状态 | **我已支付（补查）**、重新下单；**不能再取消**（取消只对 `pending` 生效）；删除接口允许删，但页面没有删除入口 |
| `unexpected` | 异常：订单走到了系统没预期的状态（例如查到实付为 0 的单），**需要人工看**，不入账 | **页面上没有任何操作按钮**（补查对异常单没有意义）；**不可补查**；删除接口允许删，页面没有入口 |

`cancelled` 与 `unexpected` 都是「没到账」，但**分界是还有没有救**：
`cancelled` 能补查入账（取消与付款撞车、超时之后才付款，钱都还能认回来），
`unexpected` 不能——再跑一遍自动化结论不变，只会刷日志。

**库里分不清「谁取消的」**：自动超时和用户点取消写的是同一个 `cancelled`，没有「取消来源」列。
后台将来要区分触发者，**另加一列**，**不要加回 `expired`**——`expired` 和 `cancelled`
的差别本来就只是触发者，而状态要回答的是「这笔单现在算什么」。

入账 RPC 的 CAS 允许从 `pending` / `cancelled` 补入账
（「查单返回空」到「CAS 改状态」之间用户付款、以及超时自动取消之后才付款的竞态都靠它自愈）。

两个唯一约束是幂等底线：`out_trade_no`（同一笔只能入账一次）、`remark`（归户码）。
入账走事务函数 `relay_afdian_credit_order`，CAS 与加额度在同一个事务里。

迁移 `20261222b_afdian_credit_cas_align` 是 `20261222` 的**补丁**：上一份只重建了 Waffo 的
`credit_pay_order`，漏了爱发电这个函数，导致 `schema.sql`（已改成收口后的口径）和库里的
定义不一致。行为上没差别（`expired` 行已经不可能存在），改的是**定义要跟 `schema.sql` 一致**。
漏跑的症状是**没有症状**——只是有人照库里的定义推断行为时会推断错。两个迁移要一起跑。

| 列 | 类型 | 含义 |
| --- | --- | --- |
| `id` | `bigserial` | 主键 |
| `order_no` | `text not null unique` | relay 自己的订单号 / 归户码，格式 `REL-XXXXXXXX` |
| `user_id` | `bigint not null → relay_users` | 谁付的，`on delete cascade` |
| `usd_amount` | `numeric(12,4)` | **目标本金**（美元）。20261211 加。到账时按实付 / 应付比例折算 |
| `fee_usd` | `numeric(12,4)` | 下单时按阶梯算出的服务费（美元），随订单快照。20261211 加 |
| `amount_cny` | `numeric(12,2) not null`，`check > 0` | **应付人民币** =（`usd_amount` + `fee_usd`）× `rate_usd_cny`。20261211 起语义从「用户输入的人民币」改成这个 |
| `paid_amount_cny` | `numeric(12,2)` | 查单回来的实付人民币（用户可在爱发电页面改金额） |
| `credited_usd` | `numeric(12,4)` | 实际入账的美元额度 |
| `rate_usd_cny` | `numeric(10,6)` | 下单时汇率快照 |
| `rate_source` / `rate_at` | `text` / `timestamptz` | 那个汇率取自哪、什么时候取的 |
| `out_trade_no` | `text unique` | 爱发电订单号。付款前未知，查单成功后回填 |
| `remark` | `text not null unique` | 归户码，同时是预填到订单留言的值 |
| `status` | `text not null default 'pending'`，`check in (...)` | 四个状态见上 |
| `raw` | `jsonb` | 最近一次查单的原始返回，排障用 |
| `created_at` / `paid_at` / `credited_at` | `timestamptz` | 时间线 |

索引：`(user_id, created_at desc)` 给列表、`(status)` 给查单 / 对账。
旧订单（20261211 之前）`usd_amount` 按 `amount_cny / rate_usd_cny` 回填、`fee_usd = 0`——
它们当时是人民币口径，服务费没进链路。

### `relay_pay_orders` —— Waffo 充值订单

**和 `relay_afdian_orders` 是两张表，不是一张表的两套状态。** 爱发电那张的每一条语义都是
爱发电专属的（归户靠留言归户码、到账按「实付 / 应付」比例折算），改它等于把一张跑着真钱的
表改出语义分叉。为什么这么定见 [HISTORY](../ledger/HISTORY.md)；两条线的金额口径谁说了算见
[PAY.md](../PAY.md)（另有规定的，从其规定）。

**金额全是「下单快照」**：`usd_amount` / `fee_usd` / `amount_cny` 三个数都在下单那一刻
由 `calcQuote()` 算好落库，入账只读它们、不重算。平台的推送金额**不参与**折算，
`paid_amount_cny` 只做对账。这条和爱发电相反——Waffo 的金额被 `priceSnapshot` 锁死，
用户改不了，再折算反而会算错。

状态机沿用爱发电那四态（语义见上一节，**不重复**），区别只有入账由平台推送触发，
没有「我已支付」这个按钮。

| 列 | 类型 | 含义 |
| --- | --- | --- |
| `channel` | `text not null default 'waffo'`，`check in ('waffo')` | 走哪个渠道。建成文本而不是写死在表名里，是为以后加渠道不加表 |
| `user_id` | `bigint not null → relay_users` | 谁付的，`on delete cascade` |
| `order_no` | `text not null unique` | 本地单号，格式 `WAF-` + 16 位（字符集去掉 `0/O/1/I`）。**同时写进建会话的 `orderMerchantExternalId` 和 `metadata.order_no`**，平台推送会原样带回，归户靠它 |
| `usd_amount` | `numeric(12,4)` | 目标本金（美元），来自 `calcQuote().usd` |
| `fee_usd` | `numeric(12,4)` | 服务费（美元），来自 `calcQuote().fee` |
| `amount_cny` | `numeric(12,2) not null`，`check > 0` | 应付人民币，来自 `calcQuote().cny`，直接填进 `priceSnapshot.amount` |
| `rate_usd_cny` / `rate_source` / `rate_at` | `numeric(10,6)` / `text` / `timestamptz` | 汇率快照：取到多少、取自哪、何时取的 |
| `waffo_product_id` | `text` | 建会话挂靠的一次性商品（`PROD_…`）。两环境各一个商品，**必须随订单落下来**，否则排障时不知道这单挂的是哪个环境的价 |
| `session_id` / `checkout_url` / `session_expires_at` | `text` / `text` / `timestamptz` | 建会话的回包：会话号 `cs_…`、收银台地址、过期时间 |
| `external_id` | `text unique`（可空） | 平台侧单号（`ORD_…` / `PAY_…`），**去重最后一道闸**。付款前必为 null，而唯一约束对 null 不生效——所以多张未付款的 `pending` 单可以同时存在，这正是想要的 |
| `environment` | `text not null`，`check in ('test','prod')` | 测试单永不入真额度。**这一列缺失等于让测试单污染正式额度**，所以 `not null` + check |
| `status` | `text not null default 'pending'`，`check in (...)` | 四态见上一节 |
| `credited_usd` | `numeric(12,4)` | 实际入账额度，**恒等于下单时的 `usd_amount`** |
| `paid_amount_cny` | `numeric(12,2)` | 平台回报的实付人民币，**只做对账**，不参与折算 |
| `paid_at` / `credited_at` | `timestamptz` | 时间线 |
| `raw` | `jsonb` | 最近一次入账用的推送载荷，排障用 |
| `created_at` / `updated_at` | `timestamptz not null default now()` | |

索引：`(user_id, created_at desc)` 给列表、`(status)` 给补账、`(environment, status)` 给
「测试单和正式单分开对账」。

**这张表比别的表多收一条 `public` 的权限**：Postgres 对**新建表**默认授权给 `PUBLIC`，
而 `20261214` 那次遍历只覆盖它执行时已存在的表，对后来才建的表**管不到**——
只按「将来新表自动覆盖」的说法做，这张表会一直挂着 `PUBLIC` 的表级权限。
所以这里连 `public` 一起显式收回（三层都收），应用只走 `service_role`，多收不影响任何调用方。

### `relay_chats` / `relay_chat_messages` —— 网页对话

会话 + 消息，全部归 `user_id`。
`sent_payload` 是**发送时快照**（只写在 user 行），存的是最终发出去的内容。
`images jsonb` 存 R2 引用，**不存字节**；null = 这条没图（老数据全是这样，不回填）。

| 列 | 值 |
| --- | --- |
| `key` | R2 对象 key，形状 `u<userId>/c<chatId>/<uuid>.<ext>`，**带 `user_id` 前缀**（对象存储本身不鉴权，前缀用来判归属和按用户批量清理） |
| `mime` | `image/jpeg` / `image/png` / `image/webp` / `image/gif` |
| `bytes` | 实际字节数，用于配额和展示 |
| `w` / `h` | 可选（落库前不解码就不要）。写了就当提示，读的时候不能依赖它在 |

数组里一项 = 一条消息里的一张图；写入前已按 `IMAGE_MAX_PER_MESSAGE` 等常量截过。
`deleted_at` 这一列**代码不读不写**——删除是硬删，没有回收站。
消息靠 `(chat_id, seq)` 唯一，`seq` 是「会话内当前最大 + 1」，**不用时间戳**（同毫秒会乱序）。

### `relay_web_search_log` —— 联网搜索用量

站长付钱，所以必须有硬上限。每人每日 50 次（固定窗口，边界可双倍，已写进常量注释）。
搜索费**不进用户额度**。

### `relay_pay_webhook_events` —— 平台推送事件

**只存「收到过什么」，不是订单表。** 订单在 `relay_pay_orders` 里，两张表靠单号关联。
推送是「先落库、再回 2xx」——顺序反了就是「对端以为送达、我们什么都没存」。

| 列 | 类型 | 含义 |
| --- | --- | --- |
| `event_key` | `text not null unique` | 去重键（`(eventType, eventId)` 拼成）。**同一投递会重试到达**，靠它幂等 |
| `event_type` / `event_id` | `text not null` | 事件类型与 ID |
| `store_id` | `text not null` | 哪个店铺推的 |
| `mode` | `text` | `test` / `prod`。**验签通过之后才可信**，验中的那把公钥所属环境必须等于它 |
| `event_time` | `timestamptz` | 事件自己的时间戳 |
| `raw` / `raw_body` | `jsonb` / `text` | 原始载荷（解析后 / 原文）。**验签必须用原文**，所以两个都留 |
| `received_at` | `timestamptz not null default now()` | 我们收到它的时刻 |
| `credit_state` | `text`（可空） | **这条事件到底入没入账**。见下 |
| `credit_note` | `text` | 一句话说明：失败原因、撞单说明、对账差额。**只给人看，不参与任何判断** |
| `credited_at` | `timestamptz` | 入账完成时刻。**不是事件到达时刻**——补账时两者会差好几天 |

**为什么 `credit_state` 是独立一列，而不是靠「订单有没有 credited」推断**：
去重撞上唯一约束时只说明**事件存过了**，说明不了**钱加上了**。首次投递入账失败回了 503、
对端重试时若只看见 duplicate 就回 200，这笔钱就永远悬着。这一列就是让「重试到达」能重新尝试。

`credit_state` 的六个值：

| 值 | 含义 |
| --- | --- |
| `pending` | 已落库，入账还没成功（首次写入的默认值，失败后也停在这） |
| `credited` | 已经入账，含「本来就是我这一条入的」幂等命中 |
| `awaiting_order` | 事件先到、订单行还没落。**等补账**，不是坏账 |
| `anomaly` | 撞单 / 状态对不上 / 环境不符，**需要人工** |
| `unattributable` | 连归户键都没有，重试也没用 |
| `recorded_only` | 退款 / 拒付 / 争议：按口径**只记录、不动额度**，见 [PAY.md](../PAY.md) |

**`null` 不是漏填**：`subscription.*` 这类非入账事件从未尝试过入账，留 null 表示「没有入账这回事」。

**终态**（`credited` / `anomaly` / `unattributable` / `recorded_only`）重复到达直接幂等返回；
**其余**（`null` / `pending` / `awaiting_order`）每次都重新尝试。各状态回给平台什么码见
[ref/api.md](api.md)。

**取值域故意不加 check 约束**：状态是代码侧联合类型管的事，库上再加一条约束，
以后加状态要同时改迁移和代码、改漏一处就是运行时才炸；而这一列不参与任何 SQL 判断。

索引 `(event_type, credit_state)` 给补账入口翻「还有哪些在等订单 / 在等重试」。

### `credit_pay_order` 函数 —— 订单入账（事务）

`credit_pay_order(p_order_id, p_environment, p_external_id, p_paid_amount, p_paid_at, p_raw)`
返回文本，五种结果之一：

| 返回 | 含义 |
| --- | --- |
| `credited` | 这次抢到了 CAS，入账成功 |
| `already` | 已经 `credited` 且 `external_id` 相同——**就是这一笔**，幂等命中 |
| `missing` | 订单行不存在 |
| `env_mismatch` | 订单的环境和传入的环境不一致（例如 test 单收到了 prod 事件） |
| `wrong_status` | 状态不允许入账（`unexpected`），或订单已 `cancelled` 但 `external_id` 已有别的值（CAS 里的 `external_id is null or = p_external_id` 不成立），或已 `credited` 但 `external_id` 是**另一笔**（撞单） |

**三条口径写死在这个函数里，调用方绕不过去**（这也是它不复用爱发电那个入账函数的原因）：

1. **`credited_usd = usd_amount` 由 SQL 自己取，不接受调用方传额度**。传得进来就有
   「按平台报的金额折算」的口子——入账额度只能有「下单快照」一个来源。
2. **只有 `p_environment = 'prod'` 才动 `relay_users.credit_limit_usd`**。test 单只改订单状态，
   永远不占真额度。这是环境隔离的**唯一实现点**。
3. **幂等靠三层**：状态 CAS（`pending` / `cancelled` → `credited`）、`external_id` 唯一约束、
   额度在 SQL 里自增（不做读-改-写）。缺一层都会重复加钱。

**金额快照坏了（空或非正数）整段回滚并抛错**，宁可让对端重试、我方回 503，
也不把一张金额坏掉的单按 0 入账——那等于用户付了钱什么都没得到，而订单已经翻成
`credited` 再也补不回来。

权限：`security definer` + `set search_path`，revoke 三层 + 显式 grant 给 `service_role`。
**只 revoke 不 grant 就会变成「谁都调不动」**，症状是每次入账都 permission denied。

## 权限模型

每张表都是**双层**防护：

1. RLS 开启、**零 policy**，`anon` / `authenticated` 显式 revoke；
2. 表级权限也收回（`20261214` 遍历 public schema）。

**别指望「新表会被自动覆盖」——不存在这回事。** 迁移是一次性快照，遍历范围只到
**执行那一刻**已存在的表。Postgres 对**新建表默认授权给 `PUBLIC`**，所以每张新表都必须在
自己的迁移里把三层权限显式收一遍，否则它在 RLS 万一被误关时是裸的，且不会报错。
为什么这条特别要紧、已经踩过几次，见 [PITFALLS.md](../ledger/PITFALLS.md)。

应用全部走 `service_role`。**新加表时按这个模式来**，别只靠 RLS 一层——
实测关掉 RLS 后 `authenticated` 能读到全部订单，那一次才发现单层不够。
