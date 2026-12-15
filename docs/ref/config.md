# 事实清单 · 配置与阈值

> **本文件是这些事实的唯一出处。** 有哪些环境变量、`relay_settings` 有哪些键、哪些数字是写死的——
> 别的地方需要这些，**指过来，不要抄**。
>
> 改配置前先看这里，改完只改这里。

## 环境变量

分两类：**部署时必须在 Vercel 配的**，和**代码会读但一般不用配的**。

### 部署要配的

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `SUPABASE_URL` | **必填** | Supabase 项目地址。账号、密钥、用量全靠它 |
| `SUPABASE_SERVICE_ROLE_KEY` | **必填** | service_role 密钥。权限很大，**只能放服务端**，绝不能进 `NEXT_PUBLIC_` |
| `SESSION_SECRET` | 强烈建议 | 会话签名密钥。不配会退回用 service_role 派生；**多实例部署必须配** |
| `SETTINGS_SECRET` | 可选 | 加密库里密钥的密钥。不配从 `SESSION_SECRET` 派生 |
| `RELAY_TARGET` | 可选 | 上游地址，默认 `https://api.aihubmix.com` |
| `BILLING_TARGET` | 可选 | 查账单的地址，默认跟 `RELAY_TARGET` 一样 |

### 应急 / 迁移用

| 变量 | 说明 |
| --- | --- |
| `AIHUBMIX_API_KEY` | **仅首次迁移用**。库里还没有上游密钥时，第一次读设置会把它加密写进库，之后只读数据库，这个变量可以删 |
| `AIHUBMIX_BILLING_HEADER` | 老字段。早期「计费请求头」只能配一条时的兜底，现在走 `/admin` 的多条请求头 |
| `RELAY_TOKEN` | 老机制，全局令牌，一般留空。**留空不会因此放行任何人** |
| `RATE_LIMIT_BACKEND` | 只有填 `memory` 时生效：强制共享计数的限流退回进程内。**管不到「无效密钥」那条**，它本来就固定用进程内 |
| `R2_ACCOUNT_ID` / `R2_BUCKET` / `R2_ENDPOINT` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` | 图片存储的兜底来源。**主来源是管理面板**，这五个只在面板没配时生效 |
| `NEXT_PUBLIC_BUILD_TIME` | **不要手配**，构建时自动写死，首页底部「最后更新」就是它 |

**重要原则：新增配置一律放管理面板（`relay_settings`），不要让部署方去改 Vercel 环境变量。**
上游密钥、单价、充值额、爱发电凭据、IP 信任模式、R2 都是这么做的，环境变量只做首次迁移的跳板。

## `relay_settings` 的键

键名的定义在 `settings.ts` 的 `SETTING_KEYS`。**加密的白名单是 `SECRET_KEYS`**，两份要对得上。

| 键 | 加密 | 说明 |
| --- | --- | --- |
| `aihubmix_api_key` | ✅ | 上游密钥。库里有就只读库，`AIHUBMIX_API_KEY` 只是首次迁移的跳板 |
| `aihubmix_billing_header` | ✅ | 自定义上游请求头（JSON，多条）。存的全是密钥类值，不登记会被当明文落库 |
| `pricing_source_url` | — | 模型单价数据源地址，默认 `https://llm24.net/provider/aihubmix`。服务端会去 fetch 它，所以写库前要过 SSRF 校验 |
| `service_fee_tiers` | — | 充值服务费阶梯（JSON）。**这张阶梯就是 `/orders` 充值的实际收费规则**，不只是试算工具 |
| `afdian_user_id` | — | 创作者 user_id。不是秘密，后台完整回显方便核对 |
| `afdian_token` | ✅ | 开放 API Token，后台只回打码预览（前 4 位 + … + 后 4 位） |
| `afdian_enabled` | — | `"1"` 开 / `"0"` 关。**库里没有这一项时默认开启** |
| `ip_trust_mode` | — | 信哪个头取客户端 IP。见下节 |
| `origin_verify_key` | ✅ | CF 注入的共享密钥，用来判定「请求确实经过 CF」。**必须和 `ip_trust_mode` 一起配** |
| `web_model_whitelist` | — | 网页对话的模型白名单（JSON 数组）。模型名不是秘密，加密了反而让管理员读不出来 |
| `web_search_key` | ✅ | 联网搜索的 Key（DeepSeek Search）。**站长付钱**，所以必须加密 |
| `r2_account_id` / `r2_bucket` / `r2_endpoint` / `r2_access_key_id` | — | 图片存储。管理员要能看见自己配的是什么。**`r2_endpoint` 的例外**：没填时按 account id 拼成 `https://<account>.r2.cloudflarestorage.com`（Cloudflare 的固定规则，不算猜）；其余四项没有默认值，少一个就算没配 |
| `r2_secret_key` | ✅ | S3 签名私钥。拿到它 + access key id 就能读写整个桶 |
| `waffo_webhook_public_key_test` / `waffo_webhook_public_key_prod` | — | Waffo webhook 验签公钥（PEM），**按环境各一把**，平台级、所有店铺共用。公开信息，只能验签、伪造不了请求，所以明码存。`prod` 那把**没有回退**，没配就是没配 |
| `waffo_webhook_public_key` | — | 旧的单键，**只剩兼容作用**：Test 那把没配时拿它当 Test 用（并在日志里警告一次），**永不用于 Prod**。拆键时库里只有它，所以它实测就是 Test 那把；补好 Test 新键后应当清掉 |
| `waffo_channel_mode` | — | 充值渠道开关：用户点「去付款」时走哪条线。`afdian` / `waffo`，默认 `afdian`。**故意没有 `off`**——关掉充值入口是另一件事，另有开关管，混进来就又多了一维。**也没有 `both`**：两条线同时对外开放会让订单分两表、客服认两种单号、退款走两套流程 |
| `waffo_environment` | — | Waffo 运行环境：`test` / `prod`，默认 `test`。和上面那个**是两个独立开关**：一个说「对外给哪条线」，一个说「这次用哪套密钥」 |
| `waffo_merchant_id` / `waffo_store_id` | — | 商户号 `MER_…` / 店铺号 `STO_…`。**两环境相同**，不按环境分 |
| `waffo_product_id_test` / `waffo_product_id_prod` | — | 建会话挂靠的一次性商品 `PROD_…`。**两环境不同，别填反**——填反等于拿测试商品收真钱 |
| `waffo_api_key_test` / `waffo_api_key_prod` | ✅ | 建会话用的**私钥**，两环境各一把。走加密存储那套，后台只回打码预览 |
| `mail_smtp_host` | — | 告警邮件的 SMTP 主机。阿里企业邮箱是 `smtp.mxhichina.com`（**不是** `smtp.aliyun.com`，那个不认企业账号） |
| `mail_smtp_port` | — | SMTP 端口，默认 465。**只支持 465**（隐式 TLS），见 `lib/smtp.ts` |
| `mail_smtp_user` | — | SMTP 登录名，通常是完整邮箱地址 |
| `mail_smtp_pass` | ✅ | SMTP 登录密码。**加密存储**——拿到它就能用这个邮箱发任意信，包括冒用客服信箱。⚠️ 阿里企业邮箱**没有授权码**，登录密码就是发信密码 |
| `mail_from` | — | 发件人地址，省略则用 `mail_smtp_user`。**必须与登录账号一致**，否则阿里报 553 |
| `mail_to` | — | 告警收件人，多个用逗号分隔。建议填运营者个人邮箱，别用客服信箱（内部告警会把客服收件箱搞乱） |

**告警邮件「配齐」判定**：`mail_smtp_host` / `mail_smtp_user` / `mail_smtp_pass` / `mail_to`
四项都非空才算配了。**不配 = 整个告警通道关闭，Webhook 照常工作**（`notify.ts` 里
`loadMailConfig()` 返回 null 时静默跳过，不算错误）。

**R2 的「配齐」判定**：`account_id` / `bucket` / `endpoint` / `access_key_id` / `secret_key`
五项都非空才算配了（fail-closed，和 `statsEnabled()` 同款）。

> **新增密钥类配置时第一件事：登记进 `SECRET_KEYS`。** 漏登记不报错、只静悄悄明文落库。
> 这是踩过的坑，不是理论风险。

### Waffo 的两个开关：为什么分开，降级往哪边落

口径只有一条，但要写清**方向**，因为两条降级方向相反、都不是拍脑袋：

| 开关 | 合法值 | 非法 / 未配置 | 为什么是这个方向 |
| --- | --- | --- | --- |
| `waffo_channel_mode` | `afdian` / `waffo` | **`afdian`**（保持现状） | 读不出来就退回「用户本来就能用的那条」，不让一个配置故障把充值入口整条关掉。库里若留着已下线的旧值 `both`，同样落 `afdian` |
| `waffo_environment` | `test` / `prod` | **`test`** | **绝不能落 `prod`**。落生产等于一个配置故障就让测试单进真账 |

**这两个键不能合并成一个。** 原来有过一个三态写法（`off` / `test` / `prod`），它把「哪条线对外」
和「用哪套密钥」压成了一维——想关 Waffo 就得把手伸进环境，想换环境又会动到对外表现。
拆开后两条轴各走各的：`afdian` 时环境随便配也不影响用户，`waffo` 时才看环境。

大小写、首尾空白在解析时都归一（存的时候后台接口会拦非法值，解析是运行时兜底）。
**别处不许再写第二份解析**——这是 `esc()` 被拷五份那类老毛病，配置白名单分叉会静默出错。

## 可信客户端 IP

客户端 IP 只有四个落点：登录路由（IP 限流桶 + 采样）、`lib/forward.ts`（写 `relay_usage.client_ip`）、
`lib/audit.ts`（写审计）、`/api/ping`（只回模式名，不取 IP）。

`ip_trust_mode` 的四个值，**未配置 / 非法值 = `none`**（fail-closed）：

| 模式 | 信任谁 | 结果 |
| --- | --- | --- |
| `cloudflare` | 先校验 `origin_verify_key` 对得上，才信 `CF-Connecting-IP`；否则退回 XFF 首段 | 正常应配这个 |
| `vercel` | XFF 首段 | 直接用 Vercel 时配 |
| `direct` | **明确声明谁都不信** | 返回 null，IP 桶关闭 |
| `none` | 没声明 | 返回 null，IP 桶关闭 |

`direct` 和 `none` 效果一样、**语义不同**，写文档时别混成一种。

**背景**：前置 CF 之后 XFF 首段变成 CF 节点 IP，登录 IP 桶被摊成无数个桶、限流彻底失效，
而且完全静默。所以「信哪个头」改成部署时声明，代码照声明取，拿不到就不信。

**三种能再次踩空的配法**：
① 选了 `cloudflare` 但没配密钥 → 退回 XFF = 原 bug 原样回来；
② 密钥超过 512 字符 → 取 IP 时被当成「没给」，**恒定退回 XFF**，后台却显示已配置；
③ 数据库抖动时读不到配置 → 当 `none`，IP 桶临时关闭（方向是失效不是误封）。

**换部署架构（加 CDN / 加反向代理 / 迁出 Vercel）时必须重新确认这个配置**，
配错不报错、只静默降级。验证办法：`/api/ping` 的 `ipTrust` 对不对，
以及同一台机器连续登录几次、审计里的 `client_ip` 是不是同一个真实 IP。

## 写死的阈值

**限流阈值故意不做成环境变量**：防护闸门一旦可配，一次误配置就能把线上限流悄悄关掉，而且没任何迹象。

### 限流

| 常量 | 值 | 效果 | 计数存在哪 |
| --- | --- | --- | --- |
| `KEY_RATE_PER_MINUTE` | 300 / 分钟 | 已验证密钥的转发 | 数据库共享 |
| `INVALID_KEY_RATE_PER_MINUTE` | 100 / 分钟 | 无效密钥的转发（全局一个桶） | **进程内**（攻击面路径，不写库） |
| 登录限流 | 20 次 / 5 分钟 | **用户名 + IP 双桶**，任一超限即拒 | 数据库共享 |
| `WINDOW_MS` | 60 000 | 分钟级窗口 | — |
| `/api/balance` | 60 / 分钟 | 免登录查余额 | 数据库共享 |
| `/api/chat` | 300 / 分钟 | 网页对话，桶按**账号**（`relay:user:<id>`） | 数据库共享 |
| `/api/pay/afdian/quote` | 60 / 分钟 | 充值报价 | 数据库共享 |
| 爱发电建单 | 10 / 分钟 | 建单 | **进程内**（和下面那条一样，不是数据库共享） |
| 爱发电查单 / 取消 / 删除 | 20 / 分钟 | — | 数据库共享 |
| Waffo 建单 | 10 / 分钟 | 桶按**账号**，和爱发电同口径 | **进程内** |

**登录限流拒绝时回 401 + `Retry-After`，不是 429**——429 会让客户端当成限流重试，
而用户会以为是密码错了。两句话故意不同，`Retry-After` 是唯一的差别。

**为什么登录必须走数据库共享**：第一版用进程内 Map，Vercel 把请求分散到多个实例，
实测**攻击没被拦住**，实际放行量 ≈ 20 × 实例数。拦不住的限流没有任何意义。

**进程内计数的后果**：多实例下实际放行量 ≈ 实例数 × 阈值。
`SPENT_TTL_MS` 这类进程内缓存同理——多实例的超额量级是「实例数 × 单笔花费」，不是「2 秒内花的钱」。

### 计费

| 常量 | 值 | 含义 |
| --- | --- | --- |
| `DEGRADED_FETCH_TIMEOUT_MS` | 5 000 | 调用结束后降级结算查上游的短超时 |
| `DEGRADED_FETCH_MIN_INTERVAL_MS` | 30 000 | 同一实例两次查上游的最小间隔（**进程内**，多实例各算各的） |
| `DELTA_MAX_PER_ROW_USD` | 2 | 差值分配的单条上限。超过的**顺延给后面的记录**，整轮分完还剩才丢弃 |
| 分不出去的钱判定 | 0.000001 | 小于这个数算没有余量 |
| `STALE_ESTIMATE_MS` | 7 天 | 估算占额转正的期限 |
| `FETCH_TIMEOUT_MS` | 20 000 | 管理员刷新账单查上游的超时 |
| `USAGE_TIMEOUT_MS` / `HARD_LIMIT_MS` | 3 000 / 5 000 | 算剩余余额的两层时限：前者传给 fetch，后者是外层硬时限（`budget.ts`） |
| `SPENT_TTL_MS` | 2 000 | 已花金额的进程内缓存 |
| 上游用量精度 | ~0.0001 | 与本地 6 位小数可能有极小负差 |

### 限额与账号

| 常量 | 值 | 含义 |
| --- | --- | --- |
| `DEFAULT_LIMIT_USD` | 0 | **读不到限额就按 0 拦**（用可用性换钱，故意的） |
| `KEY_LIMIT` | 5 | 每个账号最多几把密钥 |
| `ALLOC/HARD_CAP` 等翻页常量 | 1000 / 200 万 | 分页求和时一页 1000 条，硬上限 200 万行 |
| `SESSION_TTL_MS` | 7 天 | 会话有效期（配合 `session_version` 撤销） |

**翻页三铁律**：结束条件用「读到空页」不是「这页不满」；步进用实际拿到的行数；
必须 `.order("id")`。缺一个就静默漏钱——PostgREST 的 max-rows 默认 1000，超出静默丢弃。

### 转发与体积

| 常量 | 值 | 含义 |
| --- | --- | --- |
| `FORWARD_MAX_BODY_BYTES` | 30 MB | 请求体上限，超了 413。先看 `content-length` 不读 body |
| 上游硬超时 | 290 000 ms | 给 Vercel Hobby 300 秒函数上限留 10 秒余量 |
| `SETTINGS_CACHE_MS` | 60 000 | `relay_settings` 的进程内缓存。**多实例下改配置最晚 60 秒全站生效** |
| 单价缓存 | 5 分钟 | 与上面是**两个不同的数**，别混 |
| `upstream_error_body` 截断 | 2048 字节 | 落库的上游错误正文上限 |

### 网页对话

| 常量 | 值 | 含义 |
| --- | --- | --- |
| `MAX_HISTORY_MESSAGES` | 40 条 | 每轮最多带多少条历史（**2026-12-15 起 `trimHistory` 停用，不再生效**） |
| `MAX_HISTORY_CHARS` | 40 000 字符 | 字符预算（同上，停用） |
| `IMAGE_MAX_BYTES` | 4 MB | 单张图片 |
| `IMAGE_MAX_PER_MESSAGE` / 每次 | 4 张 / 6 张 | 每条 / 每轮 |
| `HISTORY_IMAGE_BYTES_BUDGET` | 24 MB | 追问时带的历史图总字节预算，对齐 30MB 闸门留 6MB 余量 |
| `IMAGE_CHAR_WEIGHT` | 2 000 | `trimHistory` 里一张图折算多少字符（**低估两千多倍**，是已知债；**2026-12-15 起裁剪停用，暂不生效**） |
| `LIST_LIMIT` | 200 | 会话列表条数上限，超出静默截断、没有分页 |
| `MAX_MARKDOWN_CHARS` | 20 000 | 超了整条消息退回纯文本 |
| `MAX_HIGHLIGHT_CODE_CHARS` | 4 096 | 超了这块代码不高亮 |

**2026-12-15 起 `trimHistory()` 停用，全量历史照发**；`MAX_HISTORY_*` / `IMAGE_CHAR_WEIGHT`
仍只在 `chatLimits.ts` 定义一处（恢复裁剪时照旧生效）。

**估算占额**：无 usage 的成功调用按字节粗估（`ceil(bytes/4)`），**字节按 64KB 封顶**。
带图请求的 base64 能有几 MB，不封顶会估出上百万 token、一次把用户顶到 402。
**只有对话接口才估**（`estimateForRow` 要求路径是 `/v1/chat/completions`）。

### 联网搜索

| 常量 | 值 | 含义 |
| --- | --- | --- |
| `WEB_SEARCH_DAILY_LIMIT` | 50 | 每人每日，固定窗口（边界可双倍，实际上界接近 100） |
| `WEB_SEARCH_MAX_CALLS_PER_ROUND` | 2 | 单批最多几个搜索调用 |
| 最多轮数 | 3 | — |
| `WEB_SEARCH_TIMEOUT_MS` | 8 000 | — |
| `WEB_SEARCH_COST_CNY_PER_CALL` | ¥5 | 估算成本，用于判断最坏情况 |

三道成本闸门缺一不可，**搜索费由站长承担、不进用户额度**。
`WEB_MODEL_WHITELIST_MAX` = 50 个模型。

### 爱发电与充值的金额边界

| 常量 | 值 | 含义 |
| --- | --- | --- |
| `MAX_AMOUNT` | 1 000 000 USD | 目标本金上限 |
| 本金下限 | $1 | — |
| `AFDIAN_MAX_CNY` | ¥30 000 | 爱发电自定义金额上限 |
| 应付人民币下限 | ¥1 | — |
| 汇率缓存 | 5 分钟 | 下单时把汇率快照写进订单行，入账用快照不用实时汇率 |

**汇率只在服务端取，绝不能让前端传。**
