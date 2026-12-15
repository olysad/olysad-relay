# 事实清单 · 接口契约

> **本文件是接口契约的唯一出处。** 路径、权限、入参、返回形状、状态码——别的地方需要这些，
> **指过来，不要抄**。前端和后端不对称的时候，以这里为准。
>
> 接口的**安全规则**（为什么要有这道闸）不在这里，那是安全文档的事。

## 通用约定

- 所有接口除非注明，都要求**登录**（Cookie `relay_session`）。
- 错误体统一 `{ error, detail? }`。
- **统计未启用**（没配 Supabase）时，除 `/api/auth/login`、`/api/auth/logout`、
  `/api/auth/register`、`/api/ping`、`/api/balance` 以外一律回 **503** `{error:"统计未启用"}`。
- **「不存在」和「不是你的」一律回 404，响应逐字节一致**——区分等于泄露 id 是否存在。
- 所有 500 一律用 `serverError(label, e)`，**不要自己拼 `(e as Error).message`**：
  生产环境只回 `{error: label}`，原始 message 只进日志。PostgREST 的报错带表名列名，漏出去就是结构泄露。

## 鉴权

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `POST` | `/api/auth/login` | 公开 | `{username,password}` → `200 {ok:true, user}` 种 Cookie。密码错 / 被封 → **401** `用户名或密码不对（如果账号已被停用，请联系管理员）`；限流 → 同样 401 但带 `Retry-After`，文案**不带括注**；body 非 JSON → 400 |
| `POST` | `/api/auth/logout` | 公开 | 清 Cookie → `{ok:true}`。不校验登录态、不需要 body |
| `POST` | `/api/auth/logout-all` | 登录 | `session_version` +1，旧 Cookie 全失效 → `{ok:true}` |
| `POST` | `/api/auth/register` | 公开 | **恒 403**，注册已关闭，连 body 都不解析 |
| `GET` | `/api/me` | 登录 | `{user}`；未登录 401 |
| `GET` | `/api/me/quota` | 登录 | `{limit, spent, remaining, percent, over}`。id 只从会话取，不接受任何参数 |
| `GET` | `/api/me/models` | 登录 | `{models: string[], open}`，`open = models.length > 0`。**名单为空也是 200，不是 503**——这是「读配置」不是「开服务」。顺序即白名单顺序 |

## 密钥

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/keys` | 登录 | `{keys, limit:5}`，不含明文 |
| `POST` | `/api/keys` | 登录 | `{name?}`（≤60 字）→ **201** `{key, plaintext}`，**明文只此一次**；已满 5 把 → **429** |
| `PATCH` | `/api/keys/<id>` | 登录 | `{name?, status?}`，`status` 只收 `active`/`disabled`；id 非法 / body 非法 / 没字段 → 400；不是自己的 → 404 |
| `DELETE` | `/api/keys/<id>` | 登录 | `{ok:true}`；不是自己的 → 404 |

## 用量

`stats` / `calls` / `pricing` 的 `key_id` 语义一致：不传或 `all` = 我的全部；
不是自己的 → 404；非法 → 400。

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/stats?days=7&key_id=N&source=web` | 登录 | 用量聚合（只统计 `/v1/chat/completions`，含最近 10 条）。`days` 默认 7、夹在 1–90。**`source=web` 与 `key_id` 并存 → 400**；认不出的 `source` → **也 400**，不静默忽略 |
| `GET` | `/api/calls?page=1&limit=30&path=&status=&source=web` | 登录 | 分页明细 → `{rows, total, page, pages, limit}`。`limit` 默认 30 夹 1–100，越界页码落到最后一页；未知的 `path`/`status` **静默按 all** |
| `GET` | `/api/pricing?key_id=N` | 登录 | 单价表 `{rows, missing}`。**`missing` 只有管理员拿得到**，普通用户恒为空数组——模型名 + 调用次数是别人业务量的画像 |

> `source=web` 翻译成 `key_id is null`；**普通用户必须再 AND 一个 `user_id`**，
> 因为 `key_id is null` 里混着 64 条全局令牌时代的别人的老记录。管理员不加。

## 转发（catch-all）

| 路径 | 鉴权 | 说明 |
| --- | --- | --- |
| `/v1/*`、`/v1beta/*` 等 | `Authorization: Bearer sk-oly-*` | 转发到上游。鉴权完把调用方的 `Authorization` **整个丢掉**再换成本站那把 |
| `/<sk-oly-…>/v1/...` | 同上 | 老 curl 用法，URL 首段带密钥，转发时扣掉 |

- 密钥不存在 / 被停用 / 被删 / 账号被封 → 一律 `401 {"error":"invalid or missing relay key"}`。
- 旧头 `X-Relay-Key` **彻底取消、不留兼容**，用它也是这个 401。
- 上游不可达 → 502 通用文案，**不含上游地址**。

### 404 页面与 JSON 的分流

`[...path]` 这个 catch-all 几乎吃掉所有没人认领的路径，所以要做分流：

| 请求长什么样 | 回什么 |
| --- | --- |
| 带 `Accept: text/html`、**不带** `Authorization`、且 JSON 没排在 HTML 前面 | **404 + HTML 页面** |
| 带 `Authorization`（不管 Accept） | 401 JSON |
| `Accept` 里 `application/json` 排在 `text/html` 前 | 401 JSON |
| 不带 Accept 或只有 `*/*` | 401 JSON |

**鉴权语义没变**：认成网页也绝不放行，只是把 401 换成 404 页面。
404 页面内容只有一份来源（`_components/notFoundPage.ts` 的纯字符串），
不能用 React 组件统一渲染——route handler 里引用 `react-dom/server` 会被 Next 直接拒绝构建。

## 网页对话 `/api/chat`

只收 POST，其它方法 405。**body 的拒绝顺序是有意义的，第一条命中的就是回给前端的错误**。

| # | 检查 | 不通过 |
| --- | --- | --- |
| — | 请求来源（CSRF） | **403** `请求来源不被接受` |
| — | 登录 | 401 `未登录` |
| — | 模型白名单为空 | **503** `网页对话暂未开放`（连 body 都不读） |
| 1 | 必须是 JSON 对象（数组 / null / 字符串都不行） | 400 `invalid body` |
| 2 | **调用方自带工具字段即拒**：`tools` / `tool_choice` / `search` / `web_search` / `enable_search` / `extra_body` | 400 `unsupported feature` |
| 3 | `model` 非空字符串 | 400 `invalid model` |
| 4 | `messages` 非空数组 | 400 `invalid messages` |
| 5 | `role` 只允许 `user` / `assistant` / `system` | 400 `unsupported role` |
| 6 | `content` 是 string，或只含 `text` + `image_url` 的数组 | 400 `unsupported content` |
| 7 | `chatId` 省略 / null = 新建；给了必须是**正整数** | 400 `invalid chatId` |
| 8 | 模型在白名单里（精确匹配、区分大小写） | 400 `model not allowed` |
| — | 额度用完 | 402（与 `/v1/*` 同一分支，文案一致） |
| — | 限流 | 429 + `Retry-After`，桶 `relay:user:<id>` |
| — | 上游不可达 | 502 |

**响应**：SSE 原样透传、不做任何包装，额外带三个头：

| 头 | 含义 |
| --- | --- |
| `x-chat-id` | 这一轮落库的会话 id。**存库失败时不带**，前端据此提示「这一轮没存上」 |
| `x-chat-truncated` | 被裁掉的历史条数。**2026-12-15 起裁剪停用，该头恒不出现**（代码保留，恢复裁剪后才会再写） |
| `x-chat-images-degraded` | 图没存上（降级），前端提示刷新后看不到 |

**`chatId` 会原样留在 body 里转发给上游**——和「只校验、不改造」的原则一致，上游多半忽略未知字段。

`temperature` / `stream` / `max_tokens` 这类字段**原样放行**，不校验、不删改。

## 会话

id 只认 **`/^[1-9]\d*$/`**（**无前导零**）且不超安全整数，其余一律 404。
`000012` / `0` / `-1` / `1e3` / `0x10` / ` 12 ` 全部 404。

**这是刻意的取舍**：路径参数是字符串标识符不是数值，放行 `000012` 等于同一个会话有两条 URL，
日志 / 缓存 / 审计里的写法会分裂，而前端永远发 `String(chat.id)`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/me/chats` | `{chats:[{id,title,model,created_at,updated_at}]}`，按 `updated_at desc, id desc`，**最多 200 条**（`LIST_LIMIT`，不是接口参数、没有分页） |
| `POST` | `/api/me/chats` | `{model?}`（只认非空字符串，否则当没传；**不校验白名单**）→ **201** `{chat:{...}}`。⚠️ 返回的时间是**应用进程时间，只能当占位**，要排序用 GET 回来的 |
| `GET` | `/api/me/chats/<id>` | `{chat:{..., messages:[{seq,role,content,sent_payload,images,created_at}]}}` |
| `DELETE` | `/api/me/chats/<id>` | **硬删**连消息一起（无回收站、无转储）→ `{ok:true}` + 审计 `chat.delete`。删第二次也是 404 |

## 图片

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` / `HEAD` | `/api/img/<key>` | 鉴权代理读图。未登录 401；**key 不属于当前用户 → 404**（与不存在同一个响应）；对象不存在 404；正常 200 + `content-type` + 长缓存。HEAD 复用 GET 逻辑（RFC 要求一致，405 会让缓存层判定不可缓存） |

**为什么走代理而不是直接给 R2 地址**：聊天图是私密内容，直接暴露等于「拿到链接谁都能看」，
URL 还会进浏览器历史、referer、中间缓存。代理多花的是自己的流量，换的是只有本人能看到。

key 的**两道校验缺一不可**：前缀 `u<userId>/` 判归属 + 完整形状正则判合法性。
只查前缀会被 `u1%2F..%2Fu12` 绕过（S3 的 URL 规范化会吃掉 `..`，实际落到 `u12`）。

**存储配置自检**：

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `POST` | `/api/admin/r2/test` | 仅管理员 | 拿库里（或环境变量兜底）的配置发一次 bucket 级 HEAD → `{ok:true}` / `{ok:false, error}` |

- 它**会拿服务端凭据发一次真实的对外请求**，所以鉴权和其它 admin 接口同规矩：
  `statsEnabled()` 关着 503，未登录 401，非 admin 403。少一道就能被当「出网探针」用。
- 配完当场知道通不通，不用等用户发图失败才发现。

## 拒付 / 争议待办

| 方法 | 路径 | 权限 / 限流 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/admin/payback` | 仅管理员，10/分 | 待办清单 → `{tasks, total, overdue, soon}` |

- 只列 `chargeback.*` / `dispute.*`，**退款不进**（没有要人按时响应的时限）。
- `hoursLeft` 是距时限还有多少小时，**负数 = 已逾期、`null` = 事件里没有时限字段**
  （不能把 `null` 当成 0：0 会被显示成「马上到期」，那是假警报）。
- `overdue` / `soon` 两个计数**由服务端算**，前端不自己判时间——否则两边的「算不算紧急」
  迟早对不上（时区、时钟偏差都会导致不一致）。`soon` 的阈值是 24 小时。
- 数据从 `relay_pay_webhook_events.raw` 的 jsonb 现读，不另建表；
  排序规则见 `lib/payback.ts` 的 `sortTasks()`。

## 告警邮件

| 方法 | 路径 | 权限 / 限流 | 说明 |
| --- | --- | --- | --- |
| `POST` | `/api/admin/mail/test` | 仅管理员，5/分 | 真发一封测试信 → `{ok:true, to:[...]}` / `{ok:false, error}` |

- **失败一律 200**（跟 `/api/admin/r2/test` 同款）：SMTP 认证失败、网络不通、没配齐，
  都是正常的检测结果，不是服务端错误。回 500 的话后台只能弹「网络错误」。
- 每次调用**真的发一封邮件出去**，所以限流 5/分，不让连点。
- 没配齐时 `error` 会列出该填哪四项，并提示阿里企业邮箱的主机名是
  `smtp.mxhichina.com`（配成 `smtp.aliyun.com` 是这个功能最常见的坑）。
- 写一条审计 `admin.mail_test`，只记成功与否 + 收件人数，**不记地址、不记密码**。

## 余额（免登录）

`GET /api/balance?days=7`，用 `Authorization: Bearer sk-oly-*`。`days` 只收 1 / 7 / 30。

返回 `{balance:{key, account, limit_usd, spent_usd, remaining_usd, percent, blocked, scope:"account"}, usage:{...}}`。

- **余额是账号级**：同账号任意一把 key 查到的 `balance` 相同。
- **用量是密钥级**：`usage` 只含这一把 key 自己的记录，SQL 层硬写 `.eq("key_id", key.id)`。
- **绝不返回**：全站账单、充值流水、上游地址、同账号其它 key 的明细。
- 不存在 / 停用 / 账号被封 / 没带 / 格式错 → 一律 `401 {"error":"invalid or missing relay key"}`。
- `limit_usd` 为 0 时 `percent` 是 `null`（没法除），`blocked` 一定是 `true`。
- `blocked` 和转发真的拦不拦是**同一个判断**（`quota.ts` 的 `isOverLimit`），不存在两套口径。

## 账单与单价（管理员）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/billing?recheck=1` | 先 `settleOnce()` 结算待定金额，再查上游 → `{used_usd, charged_usd, remaining_usd, ledger, fallback_initial, usage_source, upstream, billing_enabled}`。`recheck=1` 不缓存，否则 `max-age=60` |
| `POST` | `/api/billing` | `{"amount":20}` 记一笔 / `{"set":30}` 直接调成。差值 < 0.0001 时回 `{ok:true, changed:false}`，**不写流水也不写审计** |
| `DELETE` | `/api/billing?id=12` | 撤回流水 |
| `POST` | `/api/pricing` | `{model, prompt_per_mtok, completion_per_mtok, note?}`，模型名空或超 120 字 / 单价不是非负数字 → 400 |
| `DELETE` | `/api/pricing?model=...` | 缺 `model` → 400 |
| `GET` | `/api/admin/pricing/sync?url=...` | **只读预览，不写库**。抓取失败 → 502 |
| `POST` | `/api/admin/pricing/sync` | `{auto:true}` 或 `{models:[...]}`（最多 5000）。**价格由服务端重新抓一次决定，前端传不了价**——否则就是个绕过确认的改价后门 |

## 管理

### `/api/admin/settings`

`GET` → `{settings, headers}`（密钥只有打码预览）。
`POST` 语义：**不传 = 不动，空串 / null = 清除**，判「传没传」用 `!== undefined`。

可传字段：`aihubmix_api_key`、`headers`（整份覆盖）、`pricing_source_url`（空串 = 恢复默认，过 SSRF 校验）、
`service_fee_tiers`（整份覆盖，`[]`/`null` = 恢复默认）、`afdian_user_id` / `afdian_token` / `afdian_enabled`、
`ip_trust_mode`（只收四个合法值，其它 400）、`origin_verify_key`、`web_models`。

**`web_models: []` 会被 400 拒掉**——它的落库行为是「删除配置 → 回退默认名单 → 全开」，
和「清空 = 关闭」的直觉正好相反。真要关闭就配一个不可能命中的模型名。
`GET` 另带 `web_models: {models, configured, defaults}`：**`configured=false` 而 `models` 非空是正常的**（在吃默认名单），
判断开没开要看 **`models` 是不是空**。

### `/api/admin/users`

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/admin/users` | `{users:[{id,username,role,status,created_at,key_count,credit_limit_usd,spent_usd,over_limit}], quota:{...}}` |
| `POST` | `/api/admin/users` | `{username,password,role?,limit_usd?}` → **201**。**不传限额 = $0**。用户名已存在 → 409；超额 → 400 |
| `PATCH` | `/api/admin/users/<id>` | `{password?,role?,limit_usd?,status?}`。**`limit_usd:""` 或 null = $0**，不传 = 不动。什么都不传 → 400 |
| `DELETE` | `/api/admin/users/<id>` | `{ok:true}` |
| `POST` | `/api/admin/users/<id>/sessions` | 强制下线：会话失效，**不封号、不动密钥** |

**「可用管理员」= `role='admin' and status='active'`**：已封禁的管理员登不进后台、不占这个名额，
删 / 降 / 封他照常放行。最后一个可用管理员降级 / 封禁 / 删除 → 400。

### 审计

`GET /api/admin/audit?limit=50&offset=0&action=user.ban` → `{total, rows}`。
`limit` 默认 50、越界**钳到** 1–200（非整数才 400），`offset` 负数钳成 0。
`action` 只收白名单里的值，其它 **400 不是静默忽略**——静默会让调用方以为筛上了、实际拿到全量。

## 充值订单（统一接口，**前端只认这一组**）

两条渠道（爱发电 / Waffo）在库里是**两张表**，字段语义冲突，物理上没法合成一张。
合并发生在**中介层** `lib/payOrders.ts`，前端只面对下面这几个接口，不知道底下有几张表。

| 方法 | 路径 | 限流 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/pay/orders?page=1` | 30/分 | 统一订单列表 → `{orders, total, page, page_size:20}` |
| `POST` | `/api/pay/orders/<id>/check?channel=` | 20/分 | 补查 → `{order, status, credited, message}` |
| `POST` | `/api/pay/orders/<id>/cancel?channel=` | 20/分 | 取消 → `{order, result}`，`result` ∈ `cancelled`/`credited`/`not_available`（只有 `pending` 能取消） |
| `GET` | `/api/pay/orders/refund?rate=` | 10/分 | **只算不退**：可退款金额 → `{refundableCny, refundableUsd, grossUsd, refundedUsd}` |

> **`GET /api/pay/orders` 就是「另一条」本身**——它是**唯一的订单列表接口**，
> Waffo 与爱发电的订单在它这一个列表里合并展示，前端不再按渠道分开取。
> 下面「Waffo」一节里下单接口写的「本接口不提供订单列表」，指的就是走这里。
>
> 其余几个接口（`/api/admin/r2/test`、`/api/pay/waffo/orders/<orderNo>`）分别在
> 「图片存储」和「Waffo」两节里记。

- `channel` ∈ `afdian` / `waffo`，其余（含缺失）→ **400**。**必须带渠道**：两表的 id 是各自主键、数字会撞。
  渠道走**查询串**而不是路径段，原因见取消路由文件头的说明。
- 订单不存在 / 不属于当前账号 → **404**（两种情况同一个响应，不泄露存在性）。
- `/api/pay/afdian/orders` 的 `GET` 仍保留给爱发电那条线下单流程用，**不再是列表页的数据源**。

### `UnifiedOrder` 字段

`{id, orderNo, channel, channelLabel, status, statusLabel, usdAmount, feeUsd, amountCny,
paidAmountCny, creditedUsd, createdAt, paidAt, creditedAt, canRecheck, payUrl, refund}`

- `channelLabel` / `statusLabel` 是**中文展示名**，页面直接用，不要自己再映射一份。
- `canRecheck` 由后端算好，页面不要自己判断状态——口径见下。
- `refund` = `{state, amountCny, at}`，`state` ∈ `none`/`refunded`/`chargeback`/`dispute`。
  **与 `status` 独立**：`status` 管「入没入账」，`refund` 管「钱还在不在」。
  退款 / 拒付 / 争议**现在只显示、不冲减额度**（详见[充值渠道](../PAY.md)）。

### 可退款金额（只算不退）

`GET /api/pay/orders/refund?rate=<退款时点汇率>` → `{refundableCny, refundableUsd, grossUsd, refundedUsd}`

- `rate` 必传且 > 0，否则 **400**。不替调用方猜汇率——猜出来的数和实际退的对不上。
- 这个接口**不碰订单状态、不调平台、不写库**。退款动作本身还没上线。
- `refundableUsd` / `refundableCny` 是**还能退**的金额（已扣掉退过的部分）；
  `grossUsd` 是累计毛额，`refundedUsd` 是已退金额，两者之差即前者。

**算法（纯函数，`lib/refundQuote.ts`，不查库）**：

```
累计可退(USD) = 总实付 × (1 − 账户已用 / 账户总额度)，下限 0
还能退(USD)   = 累计可退 − 已退金额，下限 0
可退人民币    = 还能退(USD) × 退款时点汇率，分位向下取整
```

- **账户级比例，不按笔**：额度是共享池，分不清哪一笔用了多少。用户已确认这个口径。
- **服务费是总实付的组成部分**，随实付按未用比例退还，不单独分摊。
  客单价模型落地时服务费恒为 0，总实付 = 客单价，**公式与代码零改动**。
- **已退金额从可退额里减，不从总额度里减**。反过来会把已退的钱再算一遍可退（实测会多退近一倍）。
- 取整用 `Math.floor` **直接砍**（用户选定：简单、符合站点利益）。

### 补查能查哪些状态（与爱发电口径一致）

判定只有一份：`lib/payOrders.ts` 的 `CAN_RECHECK_STATUSES`，两条渠道共用，前端拿后端算好的 `canRecheck`。

| 状态 | 能补查 | 为什么 |
| --- | --- | --- |
| `pending` | ✅ | 常规：付完回来点一下 |
| `cancelled` | ✅ | 取消有竞态：查单时还没付、取消后恰好付了；超 24h 系统自动取消的单，用户几天后才付款也要能认回来 |
| `credited` | ❌ | 幂等返回当前状态，不重复动钱 |
| `unexpected` | ❌ | 系统没预期的状态，再跑一遍自动化结论不变，只能人工处理 |

**底层动作两条渠道不同**：爱发电是主动去平台查单；Waffo 入账由 Webhook 驱动，
这里做的是「拿该单对应的事件行重放一次入账事务」，幂等由事务函数的 CAS 保证。

## 爱发电

| 方法 | 路径 | 限流 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/pay/afdian/quote?usd=10` | 60/分 | `{usd_amount, fee_usd, fee_percent, total_usd, cny, rate}`。充值未开启 / 凭据没配 → **403**；汇率源失败 → 500 |
| `POST` | `/api/pay/afdian/orders` | 10/分 | `{usd_amount}`（**目标本金美元**，1–1 000 000）→ `{order, pay_url}` |
| `GET` | `/api/pay/afdian/orders?page=1` | — | `{orders, total, page, page_size:20}`。非 `pending` 或未配置时 `pay_url` 为 null |
| `POST` | `/api/pay/afdian/orders/<id>/check` | 20/分 | 「我已支付」（页面已改走统一接口，这条只为兼容旧调用）→ `{order, result}`，`result` ∈ `credited`/`pending`/`cancelled`/`unexpected` |
| `POST` | `/api/pay/afdian/orders/<id>/cancel` | 20/分 | **先查单**，只有 `pending` 能取消（`cancelled` / `unexpected` 再取消回 `not_available`）→ `result` ∈ `cancelled`/`credited`/`not_available` |
| `DELETE` | `/api/pay/afdian/orders/<id>` | 20/分 | **先查单**；查到已付款会先入账、不能删 → `result` ∈ `deleted`/`credited`/`not_allowed` |
| `POST` | `/api/admin/afdian/test` | — | 测试连接。**未配置也回 200**，只给 `ok:false` |

- **未启用或凭据没配齐时 `quote` / 建单直接 403**，不会「看得到价、点支付才 403」。
- 订单不存在或不属于当前账号 → **404**；路径 id 非正整数 → **400**。

**`quote` 的字段**：`{usd_amount, fee_usd, fee_percent, total_usd, cny, rate}`。

- `usd_amount` = 目标本金（美元）；`fee_usd` = 服务费（美元）；`total_usd` = 两者之和。
- `fee_percent` = **平均费率**（`fee_usd / usd_amount`），不是某一档的费率。
- `cny` = 应付人民币；`rate` = **这次报价用的实时汇率**。前端拿到的 `cny` 只是预览，
  入账以订单行里的汇率快照为准。

**`OrderView` 的字段**：`{id, orderNo, usdAmount, feeUsd, amountCny, paidAmountCny, creditedUsd, rateUsdCny, status, createdAt, paidAt, creditedAt, outTradeNo, remark}`。

- `amountCny` = 应付人民币；`paidAmountCny` = 实际付款人民币。
- `usdAmount` / `feeUsd` / `paidAmountCny` / `creditedUsd` / `rateUsdCny` **都可能为 null**，
  原因是两拨老数据：20261211 之前的 V1 人民币口径（`fee_usd = 0`、`usd_amount` 是回填出来的），
  以及从未查过单的订单（上面那几个付款字段全是 null）。
- `status` 的四个取值见 [schema.md](schema.md)。

**三个接口的 `result` 分别是什么**：

| 接口 | `result` 取值 |
| --- | --- |
| `check` | `credited` / `pending` / `cancelled` / `unexpected`（回查单后的订单状态） |
| `cancel` | `cancelled`（真取消了）/ `credited`（其实已付、先入了账）/ `not_available`（当前状态不允许取消） |
| `DELETE` | `deleted`（删成了，此时 `order` 为 `null`）/ `credited`（其实已付、先入了账、删不了）/ `not_allowed`（`credited` 单不许删） |

## Waffo

爱发电那条线的**报价字段口径、订单视图、`result` 三张表同样适用**（金额怎么算不分渠道，
另有规定的，从其规定）。这里只写 Waffo 独有的部分。

| 方法 | 路径 | 权限 / 限流 | 说明 |
| --- | --- | --- | --- |
| `POST` | `/api/pay/waffo/orders` | 登录，10/分（进程内，按账号） | `{usd_amount}`（**目标本金美元**，1–1 000 000）→ `{order, checkout_url}` |
| `POST` | `/api/admin/waffo/test?env=test\|prod&remote=0\|1` | 仅管理员 | 测试连接。**一律回 200**，见下 |
| `POST` | `/api/admin/waffo/reconcile?limit=N` | 仅管理员，20 秒 3 次（进程内） | 补录入账 → 全是计数，见下 |
| `POST` | `/api/pay/waffo/webhook` | 公开，60/分（进程内） | 平台推送。**不认 Cookie / 密钥**，只认 `X-Waffo-Signature` |

### 下单

- **金额由服务端算死**：用户填的是目标美元本金，应付人民币由服务端算好后锁进收银台会话，
  **用户改不了**。所以 Waffo 订单的 `creditedUsd` **恒等于下单时的 `usdAmount`**，
  不像爱发电那样按「实付 / 应付」折算。`paidAmountCny` 只做对账。
- **回的是 `checkout_url`，不是 `pay_url`**，前端必须用 `window.location.href` 或 `<a>` 跳——
  `window.open` 在 Safari / 移动端会被拦。
- **渠道开关关着（`afdian`）或凭据没配齐 → 403**，由服务端判定，**不信任前端隐藏按钮**。
- 本接口**不提供订单列表**，列表走统一接口 `GET /api/pay/orders`（见「充值订单」一节）。

### 按单号查状态

| 方法 | 路径 | 限流 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/pay/waffo/orders/<orderNo>` | 20/分 | 按本地单号查当前状态 → `{order}`。`/pay/success` 页面轮询它 |

- **付没付款不能由 URL 判定**：成功页只拿单号轮询这个接口，把**库里的真实状态**念给用户听。
  真正的入账只有一个来源——Webhook 验签通过后的事务入账。
- 必须登录，查询条件带 `user_id`：别人的单号一律 **404**，不泄露金额 / 会话号 / 收银台地址。

状态码：

| 状态码 | 什么时候 |
| --- | --- |
| `400` | body 不是合法 JSON / `usd_amount` 越界或类型不对 |
| `401` | 没登录 |
| `403` | 渠道没开，或凭据没配齐 |
| `429` | 建单限流（进程内，多实例下实际放行量 ≈ 实例数 × 10） |
| `500` | 查汇率、写库这类**我们自己**的失败 |
| `502` | **订单已落库但平台建会话失败**——带可读原因，**订单保留 `pending`** |

**`502` 和 `500` 故意分开**：500 是我们的问题，502 是对方的问题。502 时本地已经留了一条
`pending` 行，用户可以对该行重试，**不会多出废单**——前端据此提示「收银台暂时打不开，订单已保存」，
比笼统的「服务器错误」有用。

**`WaffoOrderView` 的字段**：`{id, orderNo, usdAmount, feeUsd, amountCny, rateUsdCny, status, environment, checkoutUrl, sessionId, sessionExpiresAt, paidAmountCny, creditedUsd, createdAt, paidAt, creditedAt}`。

- 比爱发电的 `OrderView` **多 `environment` / `checkoutUrl` / `sessionId` / `sessionExpiresAt`，
  没有 `outTradeNo` / `remark`**（那是爱发电的归户方式，Waffo 靠单号归户）。
- `checkoutUrl` 在还没建会话、或建会话失败时为 `null`。
- 状态值未知时按 `pending` 返回，环境值未知时按 `test` 返回（失败安全侧）。

### 测试连接

`POST /api/admin/waffo/test?env=test|prod&remote=0|1` → `{ok, env, remote, missing, steps:[{name, level, detail}]}`。

- **一律回 200**。凭据错、没配置、私钥坏了都是**正常的检测结果**，用 `ok:false` + `steps` 表达；
  回 4xx/5xx 会让后台只剩一句「网络错误」，把「该去补哪个字段」这个最有用的信息弄丢。
  只有「没登录 / 不是管理员」和「没配 Supabase」才不是 200。
- `level` 是 `ok` / `warn` / `fail`；**`warn` 只表示「看着不像但有可能是对的」，不影响 `ok`**。
- **两层检测**：
  - **本地层**：凭据齐不齐 → ID 形状 → 私钥能否解析 → 能否算出签名。验签函数和下单用的是
    同一份，所以「这里通过、下单却签名失败」不会发生。
  - **远程层**：只读探针，验「平台认不认这把钥匙」。**默认开**，`?remote=0` / `false` 关掉
    只跑本地层（平台维护中、或只想快速确认私钥格式时用）。
    `remote: false` 表示远程层没过，`steps` 里会说明是跳过还是失败。
- **远程层通了也只代表「钥匙被认了」，不等于一定能收款**——商品配置、环境、风控都可能在后头拦。
- **不建会话、不花钱、不写库**。想验「平台认不认」只能调建会话，那等于往商户后台扔一张订单，
  prod 之下还可能真被付掉；所以远程探针只用只读接口，宁可少验一步。
- `?env` 非法 / 不传 → 按当前生效的环境；**非法值按 `test`，绝不落 `prod`**。
- **凭据内容任何情况下不出现在响应里**，`detail` 只描述「能不能解析」，不描述「它长什么样」。

### 补录入账

`POST /api/admin/waffo/reconcile?limit=N` → `{scanned, credited, stillAwaiting, needsAttention, skipped, errors, limit, em?}`。

**补的是什么**：`order.completed` 比本地订单行先到时会标 `awaiting_order` 并回 200——
对方认为送达、不会再推。这类事件**只能靠这个入口重走一遍入账**，否则永久堆积。
「钱付了、额度没加」是这条链路上最不能留死角的状态，所以它不是锦上添花。

- **除鉴权和限流外一律回 200**，结果全在 body 里。鉴权不通过才回 401 / 403——
  用 200 表达会让后台把「没登录」显示成「补账完成 0 条」。
- `needsAttention` = `anomaly` + `unattributable` 的**合计**，**不拆**。要细节去看事件行的
  `credit_note`，那里写着每条的具体原因。
- `errors` = 这次没补成的条数 + 「整次查询失败」记的那一条。
  `skipped` 单独给：被别的补账占着而跳过的，**不是错误**（多人同时点很正常）。
- `limit` 默认 50、硬上限 200，非法值按默认不报错，超上限**夹到上限**。
  库侧另有更低的一道扫描上限，所以传 200 实际也可能只处理更少的条数。
- **每次调用都写一条审计**，包括「点了但一条没补」和「跑挂了」——那同样是运维事实。
  detail 只有计数和 limit，**不记事件内容、订单号、凭据**。
- 撞限流也回 200 + `em`，和「补账没跑成」用同一个表达。

### Webhook

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/api/pay/waffo/webhook` | 首次与重试都回 `200 {ok, duplicate}` |

状态码按处理顺序：

| 状态码 | 什么时候 |
| --- | --- |
| `429` | 进程内限流 |
| `503` | 两把公钥都没配，或配了但解析不了 |
| `401` | 验签不通过、缺签名头，**或**验中的那把钥匙所属环境与 body 的 `mode` 不符（含没有 `mode`） |
| `400` | 验签通过但 body 不是合法事件 |
| `503` | 统计未启用、落库失败，**或入账没成功**——**让对端重试，不是丢事件** |
| `200` | **已落库且已处理完**（重试撞唯一约束也算，`duplicate: true`） |

- 选钥**不看 `X-Environment` 头**：两把都验，验中的那把所属环境必须严格等于 body 的 `mode`。
  环境头的原值只进日志，不参与判断。
- 验签口径、时间窗、去重键见 [Waffo 方案](../WAFFO.md)与 `lib/waffo.ts` 的文件头；
  公钥怎么配见 [config.md](config.md)。

**收到之后做什么**，按事件行自己的 `credit_state` 决定（六态的完整语义见 [schema.md](schema.md)）：

| 事件形态 | 落库后 | 处理结果 | 回给对端 |
| --- | --- | --- | --- |
| `order.completed`，入账成功或幂等命中 | `pending` | `credited` | `200` |
| `order.completed`，订单行还没落 | `pending` | `awaiting_order`（等补账） | `200` |
| `order.completed`，连归户键都没有 | `pending` | `unattributable` | `200`（重试无用） |
| `order.completed`，撞单 / 状态不对 / 环境不符 | `pending` | `anomaly`（要人工） | `200`（重试无用） |
| `order.completed`，入账抛异常 | `pending`（**不动**） | 保持 `pending` | **`503`（等重试）** |
| `refund.*` / `chargeback.*` / `dispute.*` | `null` | `recorded_only` | `200` |
| `subscription.*` 及其它 | `null` | **不变** | `200` |

- **`duplicate` 不等于「已入账」**。撞去重键只说明事件存过了；首次投递入账失败回了 503，
  重试到达时**仍然会重新尝试入账**——判据是事件行自己的 `credit_state`，不是重复与否。
- **`503` 是「还没处理完」**，不是错：事件已经落库，对端重试不会重复落库。
- 「入账成功」「异常」「需人工」的完整口径见 [PAY.md](../PAY.md)。

## 健康检查

`GET /api/ping` 公开 → `{ok:true, stats:"enabled"|"disabled", time, ipTrust}`。
**不含上游地址，也不含 `origin_verify_key` 或其任何派生信息**。
`ipTrust` 是生效的模式名（`none` = 没配 / 配错 / 读配置失败），`ping` 自己也把异常兜成 `none`。

## 站点静态资源

`/robots.txt`（放行首页，屏蔽 `/admin` `/console` `/dashboard` `/api/` `/v1/` `/v1beta/`）、
`/icon.png`、`/apple-icon.png`、`/favicon.ico` 都必须可达——
以前会被 catch-all 网关拦成 401。

**`robots.txt` 的 disallow 只是「请别爬」，不是访问控制**，真正的门是网关鉴权。
