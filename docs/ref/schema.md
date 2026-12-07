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

状态机 `pending` / `credited` / `cancelled` / `expired` / `ignored`：

| 状态 | 含义 | 还能做什么 |
| --- | --- | --- |
| `pending` | 已建单，等付款 / 等查单 | 打开付款页、我已支付、取消 |
| `credited` | 已入账（额度已加） | 无（终态） |
| `cancelled` | 用户取消（**取消前已查单，确认未支付**） | **我已支付（补查）**、重新下单、**删除订单** |
| `expired` | 超 24h 未支付，读列表时顺手改（只用于展示） | **我已支付（补查）**、重新下单、**删除订单** |
| `ignored` | 实付为 0 / 非有效订单，不入账 | 重新下单、**删除订单** |

入账 RPC 的 CAS 允许从 `pending` / `expired` / `cancelled` 三种状态补入账
（「查单返回空」到「CAS 改状态」之间用户付款的竞态靠它自愈）。

两个唯一约束是幂等底线：`out_trade_no`（同一笔只能入账一次）、`remark`（归户码）。
入账走事务函数 `relay_afdian_credit_order`，CAS 与加额度在同一个事务里。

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
| `status` | `text not null default 'pending'`，`check in (...)` | 五个状态见上 |
| `raw` | `jsonb` | 最近一次查单的原始返回，排障用 |
| `created_at` / `paid_at` / `credited_at` | `timestamptz` | 时间线 |

索引：`(user_id, created_at desc)` 给列表、`(status)` 给查单 / 对账。
旧订单（20261211 之前）`usd_amount` 按 `amount_cny / rate_usd_cny` 回填、`fee_usd = 0`——
它们当时是人民币口径，服务费没进链路。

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

## 权限模型

每张表都是**双层**防护：

1. RLS 开启、**零 policy**，`anon` / `authenticated` 显式 revoke；
2. 表级权限也收回（`20261214` 遍历 public schema，将来新表自动覆盖）。

应用全部走 `service_role`。**新加表时按这个模式来**，别只靠 RLS 一层——
实测关掉 RLS 后 `authenticated` 能读到全部订单，那一次才发现单层不够。
