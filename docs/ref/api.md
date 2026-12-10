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

**响应**：SSE 原样透传、不做任何包装，额外带两个头：

| 头 | 含义 |
| --- | --- |
| `x-chat-id` | 这一轮落库的会话 id。**存库失败时不带**，前端据此提示「这一轮没存上」 |
| `x-chat-truncated` | 被裁掉的历史条数，`0` 或省略 = 没裁 |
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

## 爱发电

| 方法 | 路径 | 限流 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/pay/afdian/quote?usd=10` | 60/分 | `{usd_amount, fee_usd, fee_percent, total_usd, cny, rate}`。充值未开启 / 凭据没配 → **403**；汇率源失败 → 500 |
| `POST` | `/api/pay/afdian/orders` | 10/分 | `{usd_amount}`（**目标本金美元**，1–1 000 000）→ `{order, pay_url}` |
| `GET` | `/api/pay/afdian/orders?page=1` | — | `{orders, total, page, page_size:20}`。非 `pending` 或未配置时 `pay_url` 为 null |
| `POST` | `/api/pay/afdian/orders/<id>/check` | 20/分 | 「我已支付」→ `{order, result}`，`result` ∈ `credited`/`pending`/`cancelled`/`expired`/`ignored` |
| `POST` | `/api/pay/afdian/orders/<id>/cancel` | 20/分 | **先查单**，只有未支付能取消 → `result` ∈ `cancelled`/`credited`/`not_available` |
| `DELETE` | `/api/pay/afdian/orders/<id>` | 20/分 | **先查单**；查到已付款会先入账、不能删 → `result` ∈ `deleted`/`credited`/`not_allowed` |
| `POST` | `/api/admin/afdian/test` | — | 测试连接。**未配置也回 200**，只给 `ok:false` |

- **未启用或凭据没配齐时 `quote` / 建单直接 403**，不会「看得到价、点支付才 403」。
- 订单不存在或不属于当前账号 → **404**；路径 id 非正整数 → **400**。

**`quote` 的字段**：`{usd_amount, fee_usd, fee_percent, total_usd, cny, rate}`。

## Waffo

| 方法 | 路径 | 限流 | 说明 |
| --- | --- | --- | --- |
| `POST` | `/api/pay/waffo/webhook` | 60/分（进程内） | 公开接口，**不认 Cookie / 密钥**，只认 `X-Waffo-Signature`。首次与重试都回 `200 {ok, duplicate}` |

状态码按处理顺序：

| 状态码 | 什么时候 |
| --- | --- |
| `429` | 进程内限流 |
| `503` | 两把公钥都没配，或配了但解析不了 |
| `401` | 验签不通过、缺签名头，**或**验中的那把钥匙所属环境与 body 的 `mode` 不符（含没有 `mode`） |
| `400` | 验签通过但 body 不是合法事件 |
| `503` | 统计未启用、落库失败——**让对端重试，不是丢事件** |
| `200` | 已落库（重试撞唯一约束也算，`duplicate: true`） |

- 选钥**不看 `X-Environment` 头**：两把都验，验中的那把所属环境必须严格等于 body 的 `mode`。
  环境头的原值只进日志，不参与判断。
- 验签口径、时间窗、去重键见 [Waffo 方案](../future/WAFFO.md)与 `lib/waffo.ts` 的文件头；
  公钥怎么配见 [config.md](config.md)。
- 当前**只收、验、存**（落 `relay_pay_webhook_events`），**不入账**——方案第一步。

- `usd_amount` = 目标本金（美元）；`fee_usd` = 服务费（美元）；`total_usd` = 两者之和。
- `fee_percent` = **平均费率**（`fee_usd / usd_amount`），不是某一档的费率。
- `cny` = 应付人民币；`rate` = **这次报价用的实时汇率**。前端拿到的 `cny` 只是预览，
  入账以订单行里的汇率快照为准。

**`OrderView` 的字段**：`{id, orderNo, usdAmount, feeUsd, amountCny, paidAmountCny, creditedUsd, rateUsdCny, status, createdAt, paidAt, creditedAt, outTradeNo, remark}`。

- `amountCny` = 应付人民币；`paidAmountCny` = 实际付款人民币。
- `usdAmount` / `feeUsd` / `paidAmountCny` / `creditedUsd` / `rateUsdCny` **都可能为 null**，
  原因是两拨老数据：20261211 之前的 V1 人民币口径（`fee_usd = 0`、`usd_amount` 是回填出来的），
  以及从未查过单的订单（上面那几个付款字段全是 null）。
- `status` 的五个取值见 [schema.md](schema.md)。

**三个接口的 `result` 分别是什么**：

| 接口 | `result` 取值 |
| --- | --- |
| `check` | `credited` / `pending` / `cancelled` / `expired` / `ignored`（回查单后的订单状态） |
| `cancel` | `cancelled`（真取消了）/ `credited`（其实已付、先入了账）/ `not_available`（当前状态不允许取消） |
| `DELETE` | `deleted`（删成了，此时 `order` 为 `null`）/ `credited`（其实已付、先入了账、删不了）/ `not_allowed`（`credited` 单不许删） |

## 健康检查

`GET /api/ping` 公开 → `{ok:true, stats:"enabled"|"disabled", time, ipTrust}`。
**不含上游地址，也不含 `origin_verify_key` 或其任何派生信息**。
`ipTrust` 是生效的模式名（`none` = 没配 / 配错 / 读配置失败），`ping` 自己也把异常兜成 `none`。

## 站点静态资源

`/robots.txt`（放行首页，屏蔽 `/admin` `/console` `/dashboard` `/api/` `/v1/` `/v1beta/`）、
`/icon.png`、`/apple-icon.png`、`/favicon.ico` 都必须可达——
以前会被 catch-all 网关拦成 401。

**`robots.txt` 的 disallow 只是「请别爬」，不是访问控制**，真正的门是网关鉴权。
