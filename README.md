# olysad-relay

AIHubMix 反向代理，跑在 Vercel + Next.js 上。带网站账号、分用户密钥、用量统计、
**按账号计费限额**和管理控制台。

> 📋 **技术债去哪了：见 [docs/TECH-DEBT.md](docs/TECH-DEBT.md)。**
> 全项目的技术债、已知问题、待办改进都集中在那份文件里（按「钱 / 安全 / 前端 / 结构」分组，
> 每条有状态和修法）。各专题文档里的技术债只留结论 + 链接。
> **「某个问题修没修」只以 TECH-DEBT.md 为准**——以前同一件事曾在三处写了三个状态。

## 变更史

**README 只讲现在怎么用。** 过去发生过什么、每次大改的来龙去脉、事故复盘，
全部在 **[docs/HISTORY.md](docs/HISTORY.md)**（2026-12-05 从本文件迁出，共 9 条，最近的在前）。

最近几条：网页对话 V2（服务端存储 + 多会话 + 硬删 + Markdown）· 网页对话 `/chat` 上线 ·
计费差值事故 · CF 前置后 IP 限流失效 · 登录端点被爆破 · 爱发电充值 V1。

> ⚠️ **升级前必看**：需要跑哪些数据库迁移、顺序怎么排，见「[部署](#部署)」里的
> 「[已经有库的老项目](#已经有库的老项目按文件名顺序执行增量迁移)」一张表。


## 文档地图

README 只讲到「怎么跑起来」。细节都在 `docs/` 里，按你要改的东西选：

| 你想干什么 | 看哪份 |
| --- | --- |
| 调 API、传图片、接入客户端 | 本文「调用方式」「传图片」 |
| 部署到 Vercel、开管理员、配域名 | 本文「部署」 |
| 改前端页面、加接口 | [docs/WEB.md](docs/WEB.md) |
| **网页对话 `/chat` 的设计与取舍** | [docs/CHAT-UI.md](docs/CHAT-UI.md)（2026-12-05 已实施；V2 加了服务端会话存储、多会话、硬删、Markdown。用户视角的页面说明在 [docs/WEB.md](docs/WEB.md)） |
| 动金额结算、单价、费率刷新 | [docs/BILLING.md](docs/BILLING.md) |
| 动用量限额 | [docs/QUOTA.md](docs/QUOTA.md) |
| 查审计日志 / 加审计动作 | [docs/AUDIT.md](docs/AUDIT.md) |
| **充值 / 订单 / 爱发电** | [docs/AFDIAN.md](docs/AFDIAN.md)（V1 已实施并实付验证） |
| **看以后想做成什么样（未实施）** | [docs/future/](docs/future/)（天一支付已放弃；兑换码规划；网页对话图片存 R2 是草案；爱发电 Webhook 设想在 [docs/AFDIAN.md](docs/AFDIAN.md) 文末） |
| **改鉴权 / 限流 / 转发** | [docs/SECURITY.md](docs/SECURITY.md) **必读** |
| 搞懂代码结构、模块依赖 | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| **看已知技术债 / 打算重构** | **[docs/TECH-DEBT.md](docs/TECH-DEBT.md)**（全项目技术债的唯一汇总处，「修没修」只以它为准） |
| 动手前扫一眼别踩已知的坑 | [docs/PITFALLS.md](docs/PITFALLS.md) |

## 它做什么

```
调用方 ──→ https://你的域名/v1/chat/completions
              │        header: Authorization: Bearer sk-oly-xxxx
              │
              ├─ 校验密钥（查 relay_keys，active 才放行）
              ├─ 丢掉调用方的 Authorization，换上站点后台配的上游密钥
              │  （同一个头：先拿来鉴权，鉴权完整个丢掉再换掉，不转发）
              ├─ 转发给 api.aihubmix.com
              ├─ 顺手记录：模型名、token 数、耗时、状态码、**是哪把密钥调用的**
              └─ 原样返回（流式响应也是边转边返回）

浏览器 ──→ /login → /console（管自己的密钥） / /dashboard（看用量） / /orders（爱发电充值） / /admin（管理员）
```

两个身份体系是**分开的**：

| | 网站账号 | API 密钥 |
| --- | --- | --- |
| 用途 | 登录控制台看用量、管密钥 | 调 relay 转发接口 |
| 谁来发 | **管理员**在 `/admin` 创建并分发 | 账号自己登录后在 `/console` 创建 |
| 数量 | 一人一个 | 每人最多 5 把 |
| 存储 | scrypt 哈希（不可逆，管理员也看不到明文） | sha256 哈希（明文只在创建时显示一次） |

## 已知限制

- **管理页的脚本用「哑标签 + 客户端插入」注入**，不能改成直接写 `<script>` 或 `next/script`。
  见下面「管理页脚本为什么这么注入」。
- **`vercel.app` 域名在国内会被 DNS 污染**（实测连续三次解析出三个不相关的 IP，
  `108.160.165.147` / `162.125.2.5` / `118.107.180.216`，全部不可达）。
  **必须绑自定义域名才能在国内稳定用。**
- 控制台访问用**网站账号登录**（Cookie 会话），没有面板口令。
- 侧边栏（左上角「菜单」）里有一项「首页」，所有页面都能回站点首页。
- 调用方用自己的 `sk-oly-*` 密钥，在控制台自助创建，每人最多 5 把。
- **上游密钥全站共用一把**，调用方不能自带：调用方 `Authorization` 里放的是**自己的 relay 密钥**，
  上游密钥由服务端配置并现场换上，所以调用方依然借不了道。
- **没有「无限额」账号**：以前不设限额就不限，现在一律要分配额度，否则调不动。
  代价是 Supabase 读限额出错的瞬间所有账号都会 402（刻意的取舍，见「读不到限额就一律拦」）。
- **限额依赖金额已结算**：没配单价的模型在调用结束后会当场尝试按上游增量结算
  （5 秒短超时，只在确实有未匹配单价的记录时才查）；上游计费延迟或查询失败时仍可能
  短暂「待定」，这段时间它不占限额，判断会略微宽松（宁可晚拦，不乱拦）。
  配了单价就没有这个延迟。
- **拿不到 usage 的调用按估算占额**：客户端断开、上游不回 usage 时，按
  请求/响应字节粗估一个 `estimated_usd` 先占住限额（字节按 64KB 封顶，图片不会估爆）。
  **只有 `/v1/chat/completions` 且模型配了单价**才会写这个估算（没单价就没法估）；
  响应状态码 ≥ 400 的失败调用不估。调用结束后（或管理员刷新账单时）会用上游差额结出
  正式金额并替换掉估算；超过 7 天仍结算不了的，直接按估算转正（`cost_kind='estimate'`），
  不会永久卡限额。估算期间用户看到的「已花」可能略高于真实值。
- **Vercel Hobby 函数上限 5 分钟**：转发路由 `maxDuration = 300`（`vercel.json` 和
  `src/app/[...path]/route.ts` 两处都写了），内部 `fetch` 上游的超时是 290 秒——
  留 10 秒给记账和回包。正常 LLM 调用远到不了，接特别慢的模型要留意。
- **网页对话 `/chat` 的图片存 R2 私有桶**（2026-12-06 起）：字节进 Cloudflare R2，
  `relay_chat_messages.images` 只存 `{key, mime, bytes}` 引用。重新打开会话能看到图，
  追问历史图片模型也答得上来（**全量携带，不设张数上限**，只配一道真实字节预算
  `HISTORY_IMAGE_BYTES_BUDGET = 24MB` 防顶穿 30MB 体积闸门）。
  - 读图走 `GET /api/img/[...key]` **鉴权代理**，只有本人能看自己的图；桶本身不公开。
  - **R2 没配时自动降级**：图只存 `[N 张图片]`，行为和以前一样，不报错不白屏。
  - 配置在 `/admin` →「网站设置」→「图片存储」；也认环境变量 `R2_ACCOUNT_ID` /
    `R2_BUCKET` / `R2_ENDPOINT` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY`（面板优先）。
  - 迁移 `20261218_chat_images.sql` 已在生产库执行。设计见
    [docs/future/R2-CHAT-IMAGES.md](docs/future/R2-CHAT-IMAGES.md)，
    遗留问题见 [docs/TECH-DEBT.md 的 K1 / K2](docs/TECH-DEBT.md#k1)。

## 调用方式

只用标准 HTTP 头 `Authorization: Bearer <密钥>`，密钥填你在控制台 `/console` 里创建的 `sk-oly-*`
（明文只显示一次）。也接受不带 `Bearer ` 前缀的裸 token（`Authorization: sk-oly-xxxx`），
但**只有 `Authorization` 这一个头、这一条路**。

```bash
curl https://你的域名/v1/chat/completions \
  -H "Authorization: Bearer sk-oly-你创建的密钥" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}'
```

> **`Authorization` 放的就是你自己的 relay 密钥**，和 OpenAI SDK 等标准客户端的惯例一致。
> 上游的密钥由本站服务端统一配置（管理员在 `/admin` 里填，加密存数据库）：
> 转发路由鉴权完会把调用方带来的 `Authorization` **整个丢掉**，再换成本站那把，
> 所以**这个头永远不会被转发给上游**，调用方借不了道，也不必保管别人的密钥。
>
> 头名按 HTTP 规范大小写不敏感（`Request.headers` 会归一化成小写 `authorization`），
> 写 `Authorization` 或 `authorization` 都认。标准客户端直接可用——OpenAI SDK 的 `apiKey`
> 就是 `Authorization: Bearer`。
>
> 旧的自定义头 `X-Relay-Key` **已彻底取消、不留兼容**，用它带密钥一律
> `401 invalid or missing relay key`。密钥放错头、拼错名字，也是这个报错，一眼能看出是头的问题。

另外还有一条**老调用方式**：URL 第一段带密钥（转发时扣掉）。它跟请求头是并行的，
不是「第二种头」，也不受上面「只有 Authorization 一个头」那条限制：

```bash
# 兼容老 curl；新接入一律用上面的头
curl https://你的域名/sk-oly-xxxx/v1/chat/completions ...
```

也就是说，任何 OpenAI 兼容的客户端，把 `baseURL` 换成 `https://你的域名/v1`、
密钥按标准方式填（OpenAI SDK 的 `apiKey` 就是 `Authorization: Bearer`），就能直接用。

**密钥失效的几种情况**：不存在、被停用、被删除 → 一律 `401 {"error":"invalid or missing relay key"}`。
换钥 / 停用后**立即生效**，不用重启。

> **注意**：这里的「你的域名」必须是用**不跳转**的那个。
> 2026-12-01 起 `olysad-relay.site` 和 `www.olysad-relay.site` **都直连、都不跳转**，
> 两个都能填。但**跳转一旦出现，鉴权头会在跳转时丢掉**，报「API Key 无效 / `no key provided`」，
> 所以换域名 / 加域名后仍然要实测确认（方法见下面「绑域名」一节）。

## 传图片（多模态）

**必须用 OpenAI 的 `image_url` 格式，不能用 Anthropic 原生的 `image` + `base64` 格式。**

AIHubMix 这层是 OpenAI 兼容接口。如果把 Anthropic 原生写法（`{"type":"image","source":{"type":"base64",...}}`）发过来，
它**不会报错**，而是把图片那一段悄悄丢掉，然后正常回一句「我没看到图片」——
`prompt_tokens` 会和纯文字请求一模一样，很容易误判成 relay 坏了。实测 `claude-haiku-5-5` 就是这种情况。

```bash
IMG_B64=$(base64 -w0 photo.png)

curl https://你的域名/v1/chat/completions \
  -H "Authorization: Bearer sk-oly-你创建的密钥" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-haiku-5-5",
    "max_tokens": 300,
    "messages": [{
      "role": "user",
      "content": [
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,'"$IMG_B64"'"}},
        {"type": "text", "text": "这张图里有什么？"}
      ]
    }]
  }'
```

`data:image/png;base64,` 里的 `image/png` 按实际格式换成 `image/jpeg`、`image/webp` 等。

**怎么判断图真的进去了**：看响应里的 `usage.prompt_tokens`。同一段提示词，
带图和不带图的 `prompt_tokens` 应该差出几百（图像 token）；
**如果两个数一模一样，就是图片被上游丢了**，先检查是不是用错了格式。

> ⚠️ **上游偶尔会静默丢图**（2026-12-06 实测，不是必现）：同一个会话、同一个模型，
> 上午发的图能识别，隔几分钟再发就说「我看不到图片」，请求体里图是完整的。
> 连测 6 次全部正常，所以触发条件不明。**判断办法就是上面那条**——查 `prompt_tokens`。
> 站内网页对话的这个问题记在 [TECH-DEBT.md 的 K3](docs/TECH-DEBT.md#k3)。

> 注意：这里的「传图」只是把 base64 塞进 JSON body。Vercel 函数对请求体有大小限制，
> 超了直接回 `413 FUNCTION_PAYLOAD_TOO_LARGE`。实测（2026-11-30）：
> 4.2MB 的 body 能过，4.4MB 就被 413 挡掉——**留点余量，按 4MB 以内来发**。
> base64 会让原图变大约 4/3，所以原图最好压在 2.5MB 以下。大图先压一下再发；纯文字的调用完全不受影响。

## 部署

**从头到尾一共五步，照着顺序做**：

| 步骤 | 干什么 | 大约耗时 |
| --- | --- | --- |
| 1. 建 Supabase 项目 | 执行建表 SQL，拿 URL 和 service_role 密钥 | 10 分钟 |
| 2. 开第一个管理员 | 算密码哈希，SQL 插入一个 admin 账号 | 5 分钟 |
| 3. 导入 Vercel | 连仓库、填环境变量、部署 | 10 分钟 |
| 4. 绑域名 | 国内必须绑，`vercel.app` 会被 DNS 污染 | 看 DNS 生效 |
| 5. 验证 | ping、登录、生成密钥、调一次转发 | 5 分钟 |

> 已经有库、只是升级的，先看下面「已经建过表的老项目」那张迁移表。
> **2026-12 这次升级要跑 `20261202` 和 `20261203` 两个**——
> 前一个是账号体系地基（不跑登录不了），后一个是限额列（不跑则限额静默不生效）。
> **2026-12-03 的充值功能还要按顺序再跑 `20261210` + `20261211`**
> （订单表 / 事务化入账 RPC，以及 `usd_amount` / `fee_usd` 两列；不跑充值接口 500），
> 跑完先在 `/admin`「收费管理」填爱发电凭据，充值入口才对用户可见。
> **2026-12-04 的计费修复要先跑 `20261212_usage_snapshot_baseline.sql`，再部署代码**
> （顺序不能反，见顶部那条升级须知）。
> **`20261214_revoke_public_all_tables.sql` 是 20261213 的完整版**，把其余 9 张表也收回，
> 同样是纯加固、不赶时间（应用全走 service_role，不受影响）。
> **`20261213_afdian_orders_revoke_public.sql` 是纯加固、不赶时间**：
> 收回 `anon` / `authenticated` 对订单表的表级权限，跑不跑都不影响功能（应用全走
> `service_role`）。它的意义是给「RLS 被误关」补一层保险——生产库 2026-12-04 已手工执行。

### 1. 建 Supabase 项目

1. 去 [supabase.com](https://supabase.com) 注册，新建一个免费项目
2. 打开 **SQL Editor**，把 [`supabase/schema.sql`](supabase/schema.sql) 整段贴进去执行
3. 进 **Project Settings → API**，抄下三样：
   - `Project URL` → 环境变量 `SUPABASE_URL`
   - `service_role` 密钥 → 环境变量 `SUPABASE_SERVICE_ROLE_KEY`

> **注意**：`service_role` 密钥权限很大，只能在 Vercel 的服务端环境变量里存，**绝对不能**写进 `NEXT_PUBLIC_` 开头的变量或前端代码。

#### 已经有库的老项目：按文件名顺序执行增量迁移

新装的**跳过这一节**，`schema.sql` 已经是全量结构（最新的那张点表 `relay_usage_snapshot`
已经是「一对基线」形状，带 `allocated_usd` / `baseline_initialized_at`）。

**建过表的老项目**要先把 `supabase/migrations/` 里的迁移按文件名顺序各跑一次
（都是可重复执行的，重复跑不会出错）：

| 迁移文件 | 内容 | 谁需要跑 |
| --- | --- | --- |
| `20261201_usage_cost.sql` | `relay_usage` 加 `cost_usd / cost_kind / settled_at`；新建 `relay_pricing`、`relay_usage_snapshot` | 2026-12-01 之前建过库的 |
| `20261202_accounts_keys.sql` | 新建 `relay_users`、`relay_keys`、`relay_settings`；`relay_usage` 加 `key_id` 列 + 索引 | **所有人**（账号体系的地基，不跑就登录不了） |
| `20261203_user_limits.sql` | `relay_users` 加 `credit_limit_usd`（账号累计花费上限） | **所有人**（不跑的话限额功能不生效） |
| `20261204_limit_no_unlimited.sql` | 取消「null = 不限」：回填 null → 0，列改 `not null default 0` | **所有人**（不跑的话新语义不生效；跑了之后所有「不限」账号都会变成 $0） |
| `20261205_user_ban.sql` | `relay_users` 加 `status`（`active` / `banned`）+ 约束 + 部分索引 | **所有人**（不跑的话封禁功能没有这一列；代码会按 `active` 兼容，但封了不生效） |
| `20261206_usage_user_estimate.sql` | `relay_usage` 加 `user_id`（归属账号，删 key 不清零）+ `estimated_usd`（无 usage 占位）+ 限额用的部分索引（`user_id where cost_usd/estimated_usd 非空`），并回填 `user_id` | **所有人**（不跑的话限额按 `user_id` 查不到记录、等同于全站放开；代码写新列会静默丢记录） |
| `20261207_session_version.sql` | `relay_users` 加 `session_version`（改密 / 强制下线让旧会话立即失效） | **所有人**（不跑的话代码 select 这一列会 500，登录都进不去） |
| `20261208_audit_log.sql` | 新建 `relay_audit_log`（管理操作审计）+ 索引 | **所有人**（不跑的话审计写失败被吞，只是没有日志） |
| `20261209_rate_limits.sql` | 新建 `relay_rate_limits` + 原子计数函数 `relay_rate_limit_hit` | **所有人**（不跑的话数据库限流降级回进程内，多实例仍各数各的） |
| `20261210_afdian_orders.sql` | 新建 `relay_afdian_orders`（爱发电充值订单）+ 原子加额度函数 `relay_credit_limit_add` + **事务化入账** `relay_afdian_credit_order` + 订单状态 / 时间索引 | **所有人**（不跑的话 `/orders` 和 4 个充值接口 500，后台配置块也存不进去） |
| `20261211_afdian_usd_amount.sql` | 订单表加 `usd_amount`（目标本金）/ `fee_usd`（服务费），`amount_cny` 语义改为应付人民币；旧单按汇率快照回填 | **所有人**（不跑的话建单 500；列表 / 查单 / 报价只读旧列，不受影响。必须在 `20261210` 之后跑） |
| `20261212_usage_snapshot_baseline.sql` | 快照加 `allocated_usd`（本地已登记金额基线）+ `baseline_initialized_at`（是否对齐过）；**只加列不初始化**，基线由服务端在首次结算时同刻对齐 | **所有人**（不跑的话差值结算报错、没配单价的调用永远「待定」，因为读快照缺列会直接报错而不是静默降级；**必须先跑本迁移再部署代码**） |
| `20261213_afdian_orders_revoke_public.sql` | **收回 `anon` / `authenticated` 对订单表的全部表级权限**（只 revoke，不动 RLS、不动 `service_role`） | **所有人**（不跑不会坏，只是少一层防护：订单表以前只靠「RLS 开启 + 无策略」兜底，一旦 RLS 被误关，这两个角色就能直接读全表订单与支付流水。**已部署的生产库 2026-12-04 已手工执行过**） |
| `20261214_revoke_public_all_tables.sql` | **收回 `anon` / `authenticated` 对 public schema 全部表 + 全部 SECURITY DEFINER 函数的权限**（遍历 pg_tables，将来新表也自动覆盖） | **所有人**（20261213 只救了订单表，其余 9 张是同一个洞——`relay_users` 的密码哈希、`relay_keys` 的密钥哈希、`relay_settings` 里加密的上游密钥都只靠 RLS 单层兜底。**生产库 2026-12-05 已执行并做了反证**：关掉 RLS 后 authenticated 仍是 permission denied） |
| `20261215_relay_chats.sql` | 新建 `relay_chats`（会话）+ `relay_chat_messages`（消息），RLS 开启 + 零 policy + 显式 revoke `anon` / `authenticated` | **所有人**（不跑的话 `/chat` 的会话列表 / 新建 / 读取 / 删除四个接口全部 500，对话无法落库；旧 localStorage 历史已按决定直接丢弃，**不迁移**） |
| `20261216_usage_upstream_error.sql` | `relay_usage` 加 `error_body`（上游 4xx / 5xx 响应正文截断快照，2048 字节）+ 只收非空行的部分索引 | **所有人**（不跑的话 `error_body` 那列不存在，写库会静默失败、下次再出 400 仍然只能猜原因——见 TECH-DEBT.md 的 A5） |
| `20261217_web_search_log.sql` | 新建联网搜索的用量记录表（站长付钱，必须有硬上限） | **所有人**（不跑的话联网搜索的额度统计写不进去） |
| `20261218_chat_images.sql` | `relay_chat_messages` 加 `images jsonb`（图片的 R2 引用，**不回填**） | **所有人**（不跑的话 `getChat` 的 `select ... images` 直接报「列不存在」：打开任意会话 500、发消息静默不落库） |

> ⚠️ **`20261202` 漏跑的症状**：登录接口 500、`/api/keys` 报错、
> 后台设置读不出来。因为它建的是 `relay_users` 表——没有表就没有账号。
> 跑完记得 `notify pgrst, 'reload schema';`（Supabase 的 PostgREST 缓存要刷一下，
> 不然新列可能报 `column does not exist`）。

> ⚠️ **快照初值不用再手工对齐了（2026-12-04 改）**。`schema.sql` 里
> `insert ... values (1, 0, 0)` 只是占位：`baseline_initialized_at` 为 null 时，
> 服务端第一次做差值结算会先把**两条基线**（上游累计花费 / 本地已登记金额和）
> **同一时刻**对齐到当前值、本轮不分配任何金额；之后按「上游增量 − 本地已登记增量」
> 结算，上游历史花费不会算给新调用。
>
> **对齐故意不写进迁移 SQL**：一对基线必须同刻采样，而 SQL 里拿不到上游当前累计
> （要调上游账单接口）。迁移（`20261212_usage_snapshot_baseline.sql`）只加列，
> 初始化交给服务端。拿旧 `used_usd` 配新 `allocated_usd` 会把中间那段花费重复分配。
> 上游当前已用金额仍可以打开 `/admin` 的「上游账单」看，或者用管理员身份
> `curl` 一次 `/api/billing`。

### 2. 开第一个管理员

**没有自助注册**（`POST /api/auth/register` 恒返回 403），账号一律由管理员在 `/admin` 创建。
但「第一个管理员」没法自己开通自己，所以要在 SQL 里手工建一次：

**第 1 步：算密码哈希**（直接用明文密码会被登录接口拒绝，因为库里只认 scrypt 哈希）

```bash
node scripts/hash-password.mjs '你的密码'
# → scrypt$16384$8$1$<盐>$<哈希>
```

脚本会拒绝**少于 8 位**的密码（和后端校验一致），位数上限 128。

**第 2 步：把账号插进库**（Supabase SQL Editor）

```sql
insert into public.relay_users (username, password_hash, role)
values ('你的用户名', '把上一步整串粘这里', 'admin');
```

**第 3 步**：去 `/login` 用这个账号登录，之后所有账号都在 `/admin` →「用户管理」里创建，
**再也不用碰 SQL**。管理员可以给账号设密码、重置密码、改角色、删账号；
密码只存哈希，**管理员也看不到别人的密码**，朋友忘了密码就给他重置一个新的。

> 密码不可逆是有意的设计：数据库万一泄露，别人的密码不会跟着泄露。
> 代价是「查看原密码」做不到，只能重置。

### 3. 导入 Vercel

1. Vercel → **Add New → Project** → 选 `olysad/olysad-relay` 仓库
2. Framework 会自动识别成 Next.js，**不用改构建配置**
3. 在 **Environment Variables** 里加下面这些（Production / Preview 都勾上）

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `SUPABASE_URL` | 必填 | Supabase 项目地址（账号、密钥、用量都靠它） |
| `SUPABASE_SERVICE_ROLE_KEY` | 必填 | Supabase service_role 密钥 |
| `SESSION_SECRET` | 强烈建议 | 登录会话的签名密钥。不配会退回用 service_role 派生，多实例部署**必须**配 |
| `SETTINGS_SECRET` | 可选 | 加密数据库里上游密钥的密钥。不配从 `SESSION_SECRET` 派生 |
| `RELAY_TARGET` | 可选 | 上游地址，默认 `https://api.aihubmix.com` |
| `BILLING_TARGET` | 可选 | 查账单 / 上游用量的地址，默认跟 `RELAY_TARGET` 一样 |
| `AIHUBMIX_API_KEY` | **仅首次迁移用** | 库里还没有上游密钥时，启动后第一次读设置会把这里的值加密写进数据库，之后**只读数据库**，这个变量可以删 |
| `AIHUBMIX_BILLING_HEADER` | 老字段 | 早期「计费请求头」只能配一条时的兜底。现在在 `/admin`「请求头」里配（可多条），库里配过就用库里的 |
| `RELAY_TOKEN` | 可选 / 老机制 | 全局令牌，一般留空。**留空不会因此放行任何人** |

4. 点 **Deploy**

> **这张表之外，代码还会读这三个环境变量**（都是可选 / 应急用，普通部署不用配）：
>
> | 变量 | 什么时候用 |
> | --- | --- |
> | `RATE_LIMIT_BACKEND` | 只有填 `memory` 时生效：强制所有走共享计数的限流退回进程内实现（本地调试 / 应急）。不填 = 走数据库 |
> | `NEXT_PUBLIC_BUILD_TIME` | **不要手配**。`next.config.ts` 在构建时自动写死一个时间戳，首页底部「最后更新」就是它 |
> | `AIHUBMIX_BILLING_HEADER` | 见上表「老字段」那条 |
>
> 注意 `RATE_LIMIT_BACKEND=memory` **管不到无效密钥那一条**——它本来就固定用进程内计数。

> **上游密钥、单价、充值额都存数据库**（`relay_settings`），登录管理员后在 `/admin` 改，
> 改完不用重新部署。环境变量 `AIHUBMIX_API_KEY` 只是「第一次把老密钥搬进库」的跳板。
>
> **生效延迟（2026-12-03 加缓存后）**：`relay_settings` 带 60 秒进程内缓存
> （`src/lib/settings.ts` 的 `SETTINGS_CACHE_MS`，转发链路上游密钥 / 自定义请求头要用），
> 所以**本实例保存后立刻生效，其它实例最多晚 60 秒**。多实例部署下排查
> 「改了没生效」时，先等一分钟再下结论，或者直接看新实例的行为。
> 单价表另有 5 分钟缓存（`src/lib/pricing.ts`），那是另一个数。

### 4. 绑域名（**这步不能省**）

`xxx.vercel.app` 在国内访问不稳定。要国内稳定访问，必须绑自己的域名：

1. Vercel 项目 → **Settings → Domains → Add**
2. 填你的域名，按提示去 DNS 商加记录
3. 等证书签发（一般几分钟）

> 域名要一个正常买来的域名。`eu.org` 之类的免费二级域名虽然免费，但申请要人工审核、时间不确定。

#### ⚠️ 填 baseURL 前先确认这个域名「不跳转」

跳转是这里最容易踩的坑：很多 HTTP 客户端在跳转时会把鉴权头（包括 `Authorization`）一起丢掉，
于是到了 relay 那边等于没带密钥，回 `401 {"error":"invalid or missing relay key"}`，
调用方界面上往往显示成「API Key 无效或已过期」，很容易误判成密钥坏了。

**当前状态（2026-12-01 实测）：根域名和 `www` 都直连，都不跳转，两个都能填。**

> | 域名 | 结果 |
> | --- | --- |
> | `https://olysad-relay.site/api/ping` | `HTTP/2 200`，无跳转，`{"ok":true,"stats":"enabled"}`（2026-12-01 实测，当时还没有 `time` / `ipTrust`；现在实际返回 4 个字段，见「5. 验证」第 8 条） |
> | `https://www.olysad-relay.site/api/ping` | `HTTP/2 200`，无跳转 |
> | `https://olysad-relay.site/v1/models`（不带密钥） | `401 invalid or missing relay key` —— 说明请求真的打到了转发路由，头没在跳转里丢 |
>
> 更早（2026-11-30）情况不是这样：根域名 308 跳到 `www.`，跳完变成 `{"error":{"message":"no key provided"}}`。
> 两种情况都出现过，说明**这个状态会变**（改 Vercel 域名设置 / 加域名都会动它），所以别靠记。

**判断方法**（绑完域名、换域名、加域名之后都跑一遍）：

```bash
curl -sI https://你的域名/api/ping | head -3
```

- 返回 `HTTP/2 200` → 这个域名能直接填
- 返回 `HTTP/2 308`（或 301 / 307）且带 `location:` → **这个不能填**，换成 `location` 里那个，
  或者去 Vercel 把主域名改成它

再补一脚「真的到没到转发路由」的验证——只有 200 的首页 / ping 还不够：

```bash
curl -s -o /dev/null -w '%{http_code} redirects=%{num_redirects}\n' \
  https://你的域名/v1/models
```

期望输出 `401 redirects=0`。**`redirects` 不是 0 就说明中间有跳转**，那 `Authorization` 大概率已经被丢了。

**两头的规则**：

- 调用方（App / SDK / 客户端）的 `baseURL` 填哪个域名，就照那个**一字不差**填，`www` 该有就有；
- 想换主域名，去 **Vercel → Settings → Domains** 改，
  **不要**自己在 DNS 面板里手改 CNAME / A 记录 —— 那样 Vercel 侧的跳转规则没跟着变，只会更乱。
  改完 DNS 和 Vercel 的域名设置要对得上，两边一起改才算数。

### 5. 验证

```bash
# 1) 健康检查：应该返回 ok:true，且 stats:enabled（disabled = Supabase 没配好）
curl https://你的域名/api/ping

# 2) 注册必须已经关掉：应该返回 403
curl -X POST https://你的域名/api/auth/register \
  -H "content-type: application/json" -d '{"username":"x","password":"12345678"}'

# 3) 没密钥的转发必须 401
curl -o /dev/null -w '%{http_code}\n' -X POST https://你的域名/v1/chat/completions \
  -H "content-type: application/json" -d '{}'

# 4) 头里是假的 / 不存在的密钥，也必须 401
curl -o /dev/null -w '%{http_code}\n' -X POST https://你的域名/v1/chat/completions \
  -H "Authorization: Bearer sk-oly-随便" \
  -H "content-type: application/json" -d '{}'

# 5) 旧的 X-Relay-Key 头不再认：必须 401
curl -o /dev/null -w '%{http_code}\n' -X POST https://你的域名/v1/chat/completions \
  -H "X-Relay-Key: sk-oly-随便" \
  -H "content-type: application/json" -d '{}'
```

第 4 条验的是「密钥不存在 → 401」；第 5 条验的是「旧头已彻底失效 → 401」，两条都输出 `401` 才算对。

```bash
# 6) 安全：无效密钥狂刷应当被限流（100 次/分钟后返回 429）
for i in $(seq 1 110); do
  curl -s -o /dev/null -w '%{http_code}\n' -X POST https://你的域名/v1/chat/completions \
    -H "Authorization: Bearer sk-oly-$(printf '%032d' $i)" \
    -H "content-type: application/json" -d '{}'
done | sort | uniq -c
#   期望：前 100 次 401，第 101 次起 429。
#   注意「快 429」不等于正常：这一桶是**进程内计数**（见文末说明），多实例下
#   429 会晚出现，属预期；真正的共享计数只在数据库不可用时才退回进程内。

# 7) 安全：登录暴力破解应当被限流（20 次/5 分钟）
for i in $(seq 1 25); do
  curl -s -o /dev/null -w '%{http_code}\n' -X POST https://你的域名/api/auth/login \
    -H "content-type: application/json" -d '{"username":"不存在的人","password":"x"}'
done | sort | uniq -c
#   期望：前 20 次 401，第 21 次起 401 且带 Retry-After 头。
#   （被限流时状态码仍是 401、文案与「密码错」完全相同，只靠 Retry-After 分辨，
#     所以看状态码计数是看不出区别的，要加 -D 或 %header{retry-after} 才看得到。
#   这一桶是数据库共享计数，多实例下也不会被摊薄。）

# 8) 安全：公开的 ping 不能泄露上游地址
curl -s https://你的域名/api/ping
#   期望 {"ok":true,"stats":"enabled","time":"<ISO>","ipTrust":"<模式>"} 四个字段：
#   stats 为 disabled = Supabase 没配好；ipTrust 是 cloudflare / vercel / direct / none
#   （none = 没配或读配置失败，IP 限流等于关闭）。绝不能有上游域名，也绝不能有
#   origin_verify_key 或其任何派生信息。

# 9) 站点图标与 robots.txt：必须可达（以前会被 catch-all 网关拦成 401）
for p in /robots.txt /icon.png /apple-icon.png /favicon.ico; do
  curl -s -o /dev/null -w "$p %{http_code}\n" https://你的域名$p
done
#   期望四条全是 200

# 10) 浏览器打错网址应当看到 404 页面，而不是一坨 JSON
curl -s -H 'Accept: text/html' -o /dev/null -w '%{http_code} %{content_type}\n' https://你的域名/随便一个不存在的路径
#   期望：404 text/html
#   ⚠️ 必须带 Accept: text/html。网关判断的是「Accept 里有 text/html、JSON 不优先、
#      且没带 Authorization」，不是「客户端是不是浏览器」；头都发齐了 curl 同样拿到 404 页面。

# 11) 但接口路径的鉴权行为不能变：仍然必须是 JSON 401
curl -s https://你的域名/v1/models
#   期望：{"error":"invalid or missing relay key"}，且是 application/json
```

封禁功能上线后，**手动在后台验一次**（这条不好用 curl 做，因为要先登录拿 Cookie）：

1. 建一个测试账号，给它建一把密钥，确认这把密钥调用 `/v1/models` 能通（不是 401）
2. 在 `/admin` 的「用户管理」里点这个账号的「封禁」
3. 用**同一把密钥**再调 `/v1/models` → **必须是 401**（这是「封禁后 key 失效」的核心）
4. 用这个账号登录 → **必须失败**，`401`，提示「用户名或密码不对（如果账号已被停用，请联系管理员）」
5. 点「解封」→ 同一把密钥再调 `/v1/models` 应当**恢复可用**（密钥本身没被改动）

> 第 5 步是关键：封禁**不删也不停用**密钥，只加一道账号状态检查，所以解封后自动恢复。
> 如果这里需要用户重新建密钥，说明有人把实现改成了「封禁时禁用密钥」，那是行为变更。

> 上面第 6/7 条验的是**两种不同的限流后端**（见「[安全与限流](docs/SECURITY.md)」）：
>
> | 路径 | 计数存在哪 | 多实例下的实际放行量 |
> | --- | --- | --- |
> | 已验证密钥的转发（300 次/分钟） | 数据库 `relay_rate_limits`（原子 RPC） | 真的 300 |
> | `/api/balance`（60 次/分钟） | 同上 | 真的 60 |
> | 登录（用户名 + IP 双桶，20 次/5 分钟） | 同上 | 真的 20 |
> | **无效密钥**（第 6 条，100 次/分钟） | **进程内 Map** | **约「实例数 × 100」** |
>
> 所以只有第 6 条会「429 比阈值晚出现」，属正常；第 7 条多实例下也是第 21 次就被拦。
> 共享计数在数据库 RPC 失败时会**退回进程内计数**并打日志（宁可少拦，不让转发挂掉），
> 那一刻所有路径都退化成「实例数 × 阈值」。用 `RATE_LIMIT_BACKEND=memory` 可强制全部走内存。

然后用手工建的那个管理员账号登录 `https://你的域名/login`，逐项确认：

- [ ] 能看到侧边栏：用量信息 / 控制台 / 管理面板
- [ ] **控制台**里能新建密钥，明文只弹一次
- [ ] 拿新密钥调一次转发（带 `Authorization: Bearer` 头），
      **用量信息**里能查到这次调用
- [ ] 用量信息顶部切到那把密钥，数字跟着变
- [ ] 用量信息顶部有**额度区**：不分角色都只显示**自己的**限额 / 已用 / 余额 + 进度条
      （全站账单在 `/admin` 的「上游账单」Tab，`/dashboard` 上没有）
- [ ] **管理面板 →「网站设置」→ 上游密钥**显示「已配置」（打码）
- [ ] 管理面板 → 用户管理里能新建账号，用新账号登录看不到管理面板
- [ ] 管理面板 → 用户管理顶部有「已分配限额 / 剩余估算余额」总览
- [ ] 点某行的「限额」能弹出设置框；设一个超过余额的数应当被拒绝并说明差多少
- [ ] **拿新账号的密钥调一次应当被 402**（额度默认 $0 = 不给用）；去「限额」给一个数之后再调就通了
- [ ] 限额弹窗里**留空保存**会先确认「设为 $0」，确认后这个人立刻调不动
- [ ] **管理面板 →「网站设置」→ 请求头**能新增第二条并保存（保存后值只显示掩码）

> **迁移别忘**：`20261203_user_limits.sql` / `20261204_limit_no_unlimited.sql` 没跑的话，
> 限额读不出来——2026-12-01 起这种情况**一律按 $0 拦**，症状是「所有人都调不动」，
> 而不是「谁都拦不住」。看到全站 402 先查这两个迁移跑没跑。

> 首页（`/`）底部会显示「最后更新：构建时间」。部署完刷新首页，
> 时间变了就说明新版本已经生效，不用靠猜。

## 本地开发

```bash
pnpm install
cp .env.example .env.local   # 填自己的值
pnpm dev                     # http://localhost:3000
```

改了 `.env.local` 之后要**重启** dev server，Next 不会热更新环境变量。

本地要能跑起来，`.env.local` 至少要填 `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`，
并先在 Supabase 执行过 `supabase/schema.sql`（含账号/密钥三张表）。
`SESSION_SECRET` 不填也能跑（会退回派生），但建议填一个固定值，免得每次重启会话都换。

**第一个本地管理员**：按「部署 → 2. 开第一个管理员」那一节用 SQL 插一条，
`node scripts/hash-password.mjs '密码'` 生成 `password_hash`。

> ⚠️ **同一个仓库里不要同时跑 `pnpm dev` 和 `next build`**：两者共用 `.next` 目录会互相踩
> （构建到一半被 dev 改写缓存，报一堆莫名其妙的「找不到模块」「路由不存在」）。
> 也不要随手 `rm -rf .next`——如果确实要清，先确认没有别的进程在构建。
> 只想检查类型就 `pnpm -s typecheck`（就是 `tsc --noEmit`，不碰 `.next`）。
> 单元测试是 `pnpm test`（`node --test` + `tests/*.test.ts`，纯函数为主，不连库）；
> CI 三个都跑，见 `.github/workflows/ci.yml`。
