# olysad-relay

AIHubMix 反向代理，跑在 Vercel + Next.js 上。带网站账号、分用户密钥、用量统计、
**按账号计费限额**和管理控制台。

> **2026-12-01 最近一次大改（三项）**
>
> 1. **鉴权头收敛**：调用方只带 `X-Relay-Key` 一个头。`Authorization` 一律不转发，
>    上游密钥由服务端统一配置、现场拼上。后台「请求头」可配多条，加进**所有**上游请求。
> 2. **账单归位**：`/api/billing` 改为**仅管理员**；`/dashboard` 顶部按角色显示
>    「管理员看全站账单 / 普通用户看自己的限额·已用·余额」。删掉了「初始充值额」。
> 3. **用量限额（新功能）**：每个账号可设累计花费上限，超了回 `402` 暂停；
>    改限额时会校验「所有用户限额之和 ≤ 剩余估算余额」。详见「[用量限额](#用量限额)」。
>
> 更早的一次（2026-12-01 脚手架）：从「一把全局 token + 一个面板口令」改成了
> **网站账号 + 每人自己的 `sk-oly-*` 密钥**。账号由管理员开通（不开放自助注册）。

> **2026-11-30 状态：这个项目现在是唯一在跑的 relay。** 香港服务器已退订停用，
> 原来那台机器上的 `main.py` 已经访问不到了。
>
> 行为兼容：路径转发规则和原版一致，调用方只需改域名（鉴权头按上面那条改成 `X-Relay-Key`）。

## 已知限制

- **`vercel.app` 域名在国内会被 DNS 污染**（实测连续三次解析出三个不相关的 IP，
  `108.160.165.147` / `162.125.2.5` / `118.107.180.216`，全部不可达）。
  **必须绑自定义域名才能在国内稳定用。**
- 控制台访问用**网站账号登录**（Cookie 会话），没有面板口令。
- 调用方用自己的 `sk-oly-*` 密钥，在控制台自助创建，每人最多 5 把。
- **上游密钥全站共用一把**，调用方不能自带（这也是为什么 `Authorization` 被禁用）。
- **限额依赖金额已结算**：没配单价的模型要等管理员刷新账单才算出金额，
  这段时间它不占限额，判断会略微宽松。
- **Vercel Hobby 函数上限 5 分钟**：正常 LLM 调用远到不了，接特别慢的模型要留意。

## 它做什么

```
调用方 ──→ https://你的域名/v1/chat/completions
              │        header: X-Relay-Key: sk-oly-xxxx
              │
              ├─ 校验密钥（查 relay_keys，active 才放行）
              ├─ 丢掉调用方的 Authorization，换上站点后台配的上游密钥
              ├─ 转发给 api.aihubmix.com
              ├─ 顺手记录：模型名、token 数、耗时、状态码、**是哪把密钥调用的**
              └─ 原样返回（流式响应也是边转边返回）

浏览器 ──→ /login → /console（管自己的密钥） / /dashboard（看用量） / /admin（管理员）
```

两个身份体系是**分开的**：

| | 网站账号 | API 密钥 |
| --- | --- | --- |
| 用途 | 登录控制台看用量、管密钥 | 调 relay 转发接口 |
| 谁来发 | **管理员**在 `/admin` 创建并分发 | 账号自己登录后在 `/console` 创建 |
| 数量 | 一人一个 | 每人最多 5 把 |
| 存储 | scrypt 哈希（不可逆，管理员也看不到明文） | sha256 哈希（明文只在创建时显示一次） |

## 调用方式

只要一个头：`X-Relay-Key`，填你在控制台 `/console` 里创建的 `sk-oly-*` 密钥（明文只显示一次）。

```bash
curl https://你的域名/v1/chat/completions \
  -H "X-Relay-Key: sk-oly-你创建的密钥" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}'
```

> **不要带 `Authorization`。** 上游 AIHubMix 的密钥由本站服务端统一配置（管理员在 `/admin`
> 里填，加密存数据库）。即使调用方带了 `Authorization`，**也不会转发给上游**——那个头会被整个丢掉。
> 站点只用自己的那把上游密钥，调用方借不了道，也不必保管别人的密钥。
>
> 头名按 HTTP 惯例写成 `X-Relay-Key`，大小写不敏感（`x-relay-key` 也认，这是 HTTP 规范）。
> 关键不是大小写，而是**只有这一个头**：转发路由完全不看 `Authorization`，
> 也没有别的路径可以带 relay 密钥。密钥放错头、拼错名字，一律
> `401 invalid or missing relay key`，一眼能看出是头的问题。

另外还有一条老用法，URL 第一段带密钥（转发时扣掉）：

```bash
# 兼容老 curl；新接入一律用上面的头
curl https://你的域名/sk-oly-xxxx/v1/chat/completions ...
```

也就是说，任何 OpenAI 兼容的客户端，把 `baseURL` 换成 `https://你的域名/v1`、
密钥填进自定义 header `X-Relay-Key`，就能直接用。

**密钥失效的几种情况**：不存在、被停用、被删除 → 一律 `401 {"error":"invalid or missing relay key"}`。
换钥 / 停用后**立即生效**，不用重启。

> **注意**：这里的「你的域名」必须是用**不跳转**的那个（带不带 `www` 一字不差）。
> 如果根域名会 308 跳到 `www`，而你填了根域名，鉴权头会在跳转时丢掉，
> 报「API Key 无效 / `no key provided`」。详见下面「绑域名」一节。

## 传图片（多模态）

**必须用 OpenAI 的 `image_url` 格式，不能用 Anthropic 原生的 `image` + `base64` 格式。**

AIHubMix 这层是 OpenAI 兼容接口。如果把 Anthropic 原生写法（`{"type":"image","source":{"type":"base64",...}}`）发过来，
它**不会报错**，而是把图片那一段悄悄丢掉，然后正常回一句「我没看到图片」——
`prompt_tokens` 会和纯文字请求一模一样，很容易误判成 relay 坏了。实测 `claude-haiku-5-5` 就是这种情况。

```bash
IMG_B64=$(base64 -w0 photo.png)

curl https://你的域名/v1/chat/completions \
  -H "X-Relay-Key: sk-oly-你创建的密钥" \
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

### 1. 建 Supabase 项目

1. 去 [supabase.com](https://supabase.com) 注册，新建一个免费项目
2. 打开 **SQL Editor**，把 [`supabase/schema.sql`](supabase/schema.sql) 整段贴进去执行
3. 进 **Project Settings → API**，抄下三样：
   - `Project URL` → 环境变量 `SUPABASE_URL`
   - `service_role` 密钥 → 环境变量 `SUPABASE_SERVICE_ROLE_KEY`

> **注意**：`service_role` 密钥权限很大，只能在 Vercel 的服务端环境变量里存，**绝对不能**写进 `NEXT_PUBLIC_` 开头的变量或前端代码。

#### 已经有库的老项目：按文件名顺序执行增量迁移

新装的**跳过这一节**，`schema.sql` 已经是全量结构（含账号、密钥、设置三张表）。

**建过表的老项目**要先把 `supabase/migrations/` 里的迁移按文件名顺序各跑一次
（都是可重复执行的，重复跑不会出错）：

| 迁移文件 | 内容 | 谁需要跑 |
| --- | --- | --- |
| `20261201_usage_cost.sql` | `relay_usage` 加 `cost_usd / cost_kind / settled_at`；新建 `relay_pricing`、`relay_usage_snapshot` | 2026-12-01 之前建过库的 |
| `20261202_accounts_keys.sql` | 新建 `relay_users`、`relay_keys`、`relay_settings`；`relay_usage` 加 `key_id` 列 + 索引 | **所有人**（账号体系的地基，不跑就登录不了） |
| `20261203_user_limits.sql` | `relay_users` 加 `credit_limit_usd`（账号累计花费上限，null=不限） | **所有人**（不跑的话限额功能静默不生效，其余功能正常） |

> ⚠️ **`20261202` 漏跑的症状**：登录接口 500、`/api/keys` 报错、
> 后台设置读不出来。因为它建的是 `relay_users` 表——没有表就没有账号。
> 跑完记得 `notify pgrst, 'reload schema';`（Supabase 的 PostgREST 缓存要刷一下，
> 不然新列可能报 `column does not exist`）。

> ⚠️ **快照初值必须等于上游当前累计花费**（`20261201` 那次），否则第一次结算会把历史花费全算给第一条新调用。
> 迁移脚本里的 `insert ... values (1, 0, 0)` 只是占位，执行完要更新成真实值：
> ```sql
> update relay_usage_snapshot set used_usd = <上游当前已用金额>, seq = seq + 1 where id = 1;
> ```
> 上游当前已用金额可以打开 `/admin` 的「上游账单」看，或者用管理员身份 `curl` 一次 `/api/billing`。

### 2. 开第一个管理员

**没有自助注册**（`POST /api/auth/register` 恒返回 403），账号一律由管理员在 `/admin` 创建。
但「第一个管理员」没法自己开通自己，所以要在 SQL 里手工建一次：

**第 1 步：算密码哈希**（直接用明文密码会被登录接口拒绝，因为库里只认 scrypt 哈希）

```bash
node scripts/hash-password.mjs '你的密码'
# → scrypt$16384$8$1$<盐>$<哈希>
```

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

> **上游密钥、单价、充值额都存数据库**（`relay_settings`），登录管理员后在 `/admin` 改，
> 改完立刻生效，不用重新部署。环境变量 `AIHUBMIX_API_KEY` 只是「第一次把老密钥搬进库」的跳板。

### 4. 绑域名（**这步不能省**）

`xxx.vercel.app` 在国内访问不稳定。要国内稳定访问，必须绑自己的域名：

1. Vercel 项目 → **Settings → Domains → Add**
2. 填你的域名，按提示去 DNS 商加记录
3. 等证书签发（一般几分钟）

> 域名要一个正常买来的域名。`eu.org` 之类的免费二级域名虽然免费，但申请要人工审核、时间不确定。

#### ⚠️ 填 baseURL 时必须用「不跳转」的那个域名

Vercel 上同一个项目的根域名和 `www` 只有一个是真的在服务，另一个是 **308 跳转**。
很多 HTTP 客户端在跨域跳转时会把自定义头（包括 `X-Relay-Key`）一起丢掉，
于是到了 relay 那边等于没带密钥，回 `401 {"error":"invalid or missing relay key"}`，
调用方界面上往往显示成「API Key 无效或已过期」，很容易误判成密钥坏了。

> 2026-11-30 实测（真实踩过，那时用的还是 `Authorization`，同样被跳转剥掉）：
>
> | 域名 | 结果 |
> | --- | --- |
> | `https://olysad-relay.site/v1/...` | 308 跳到 `www.`，跳完之后 `{"error":{"message":"no key provided"}}` |
> | `https://www.olysad-relay.site/v1/...` | 200，正常返回 |
>
> 判断方法：`curl -sI https://你的域名/api/ping | head -3`
> - 返回 `HTTP/2 200` → 这个域名能直接填
> - 返回 `HTTP/2 308` 且带 `location:` → 这个不能填，换成 `location` 里那个

**两头的规则**：

- 调用方（App / SDK / 客户端）的 `baseURL` 必须和 Vercel 里「主域名」**一字不差**，`www` 该有就有；
- 想换哪个域名当主，去 **Vercel → Settings → Domains** 把那个设成主域名，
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

# 4) 带了密钥但用错头（Authorization 不算）也必须 401
curl -o /dev/null -w '%{http_code}\n' -X POST https://你的域名/v1/chat/completions \
  -H "Authorization: Bearer sk-oly-随便" \
  -H "content-type: application/json" -d '{}'
```

然后用手工建的那个管理员账号登录 `https://你的域名/login`，逐项确认：

- [ ] 能看到侧边栏：用量信息 / 控制台 / 管理面板
- [ ] **控制台**里能新建密钥，明文只弹一次
- [ ] 拿新密钥调一次转发（带 `X-Relay-Key` 头、**不带** `Authorization`），
      **用量信息**里能查到这次调用
- [ ] 用量信息顶部切到那把密钥，数字跟着变
- [ ] 用量信息顶部有**额度区**（普通用户 = 限额/已用/余额 + 进度条；管理员 = 全站账单）
- [ ] **管理面板 → 上游密钥**显示「已配置」（打码）
- [ ] 管理面板 → 用户管理里能新建账号，用新账号登录看不到管理面板
- [ ] 管理面板 → 用户管理顶部有「已分配限额 / 剩余估算余额」总览
- [ ] 点某行的「限额」能弹出设置框；设一个超过余额的数应当被拒绝并说明差多少
- [ ] 管理面板 → 请求头能新增第二条并保存（保存后值只显示掩码）

> **迁移别忘**：`20261203_user_limits.sql` 不跑的话，限额功能不会报错但**静默不生效**
> （读不到列就当「不限」），上面限额那几项会看起来「能设但拦不住」。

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

**第一个本地管理员**：按「部署 → 1.5 开第一个管理员」那节用 SQL 插一条，
`node scripts/hash-password.mjs '密码'` 生成 `password_hash`。

> ⚠️ **同一个仓库里不要同时跑 `pnpm dev` 和 `next build`**：两者共用 `.next` 目录会互相踩
> （构建到一半被 dev 改写缓存，报一堆莫名其妙的「找不到模块」「路由不存在」）。
> 也不要随手 `rm -rf .next`——如果确实要清，先确认没有别的进程在构建。
> 只想检查类型就 `pnpm -s typecheck`（纯 `tsc --noEmit`，不碰 `.next`）。

## 网站功能

页面只有三个（加一个登录页），左上角「☰ 菜单」展开侧边栏切换：

| 页面 | 谁能进 | 干什么 |
| --- | --- | --- |
| `/console` 控制台 | 所有登录用户 | 创建 / 停用 / 删除自己的 API 密钥（最多 5 把） |
| `/dashboard` 用量信息 | 所有登录用户 | 看自己的用量统计，按密钥筛选 |
| `/admin` 管理面板 | **仅管理员** | **上游账单**、用户管理、上游密钥、请求头 |

未登录访问以上任何一个都会跳 `/login?next=<原地址>`，登录后回到原来那页。

### `/console` 控制台 —— 管自己的密钥

- 列表显示名字、掩码（如 `sk-oly-teuk17…710c`）、状态、创建时间、最近使用。
- **新建**：填个名字，生成后**明文只显示这一次**（弹窗 + 复制按钮 + 黄底警告），
  关掉弹窗就再也看不到了。丢了只能删掉重新发一把。
- **停用 / 启用**：停用后立刻不能用，调过来直接 401，但记录和统计还在。
- **删除**：二次确认，提示「这把密钥立刻失效；之前的调用记录保留，但不再归属到它」。
- **配额 5 把**：到上限新建按钮变灰。上限由数据库触发器强拦，并发也拦得住。

### `/dashboard` 用量信息 —— 看用量

最上面是**额度区**，按角色显示不同内容：

| 角色 | 看到什么 |
| --- | --- |
| 普通用户 | **限额 / 已用 / 余额** 三张卡 + 进度条。额度是账号级的（名下所有密钥合计），见下面「用量限额」 |
| 管理员 | 全站 **上游账单**：已用 / 充值额 / 估算余额 + 充值流水（记一笔 / 直接调成 / 撤回） |

普通用户**看不到**充值流水，也看不到别人的额度，只知道自己还剩多少；
这一块数据走 `/api/me/quota`，接口里只取会话里的用户 id，不接受任何外部参数。

再往下是**密钥筛选器**（模态下拉，手机上从底部滑出）：

- 选「全部密钥」= 自己所有密钥合计
- 选某一把 = 只看这把
- 选中后地址栏变成 `?key_id=N`，**可以直接分享 / 收藏 / 刷新保持**

下面的统计全部跟着筛选走：

- 调用次数、输入/输出 tokens、平均耗时、**花费（估算）**、失败次数
  （只统计 `/v1/chat/completions`；`/v1/models` 这类辅助路径照样写库，
  但不上面板，免得在「按模型」里多出「未知」柱子）
  - **花费（估算）**：跟着 1 / 7 / 30 天周期走，标题会跟着变
    （1 天 =「今日花费」、7 天 =「最近 7 天花费」、30 天 =「最近 30 天花费」），
    跟同一排的调用次数、tokens 是同一个口径。成功但还没结清的调用在数字后面标
    「+N 待定」，指的就是这个周期里的。
- 每日调用量柱状图（1 天 / 7 天 / 30 天）、按模型聚合
- 最近 **10 条**调用明细（含来源 IP、状态码、耗时、金额、**哪把密钥**）。
  底下「⋯ 查看全部记录」进记录页 `/dashboard/calls`。

**顶部「刷新」按钮**会重新拉统计和最近调用，刷新时按钮显示「刷新中…」并禁用，
你选中的统计周期（1/7/30 天）会保持。

> **两种账单别混**：`/dashboard` 顶部给管理员的是全站账，给普通用户的是他自己的额度；
> `/admin` 顶部也有一份同样的全站账单，两处是同一份数据、同一个接口（`/api/billing`）。
> 改账单逻辑时两边要一起改。

**记录页 `/dashboard/calls`**：

- 默认列出**所有路径**的调用（包括 `/v1/models`），每页 30 条，翻页不整页刷新。
- 分页控件是「‹ 当前页/总页数 ›」：中间点一下变成输入框，输页码回车直接跳；
  两侧箭头翻页，到首页/末页自动置灰。
- 筛选：路径「全部 / 对话 / 辅助」、状态「全部 / 只看失败」、**密钥**。
- 每行带金额和密钥；右上角「刷新」停在当前页重新拉数据，切回来也会自动刷新。

> **账单为什么必须在服务端查**：`api.aihubmix.com` 在部分网络（含国内手机直连）完全连不上，
> 但 Vercel 的服务端能连通。所以 `/api/billing` 由服务端读数据库里的上游密钥去查，密钥不回传前端。

> **充值额为什么存数据库而不是环境变量**：环境变量改一次要重新部署，
> 手机上点一下就记一笔做不到；而且没法留流水、没法撤回。

### `/admin` 管理面板 —— 仅管理员

四块：

1. **上游账单**：已用金额（上游 `/v1/dashboard/billing/usage`，美分换算）、
   充值额（数据库流水求和）、估算余额 = 充值额 − 已用。
   能「记一笔」（正数充值 / 负数扣减）或「直接调成」某个数，每次调整留一条流水、可撤回。
   - 「刷新」按钮强制重查上游，**顺带把「待定」金额结掉**：没配单价的调用只能靠
     「上游累计花费 − 已登记」做差值估算，而这就必须查一次上游。这也是现在唯一会查上游账单的时机
     （以前每次调用结束都会查一次，基本白跑——上游计费有延迟，当场查不到这一笔）。
2. **用户管理**：列出所有账号（用户名、角色、创建时间、密钥数、**已用 / 限额**）。
   - 「已用 / 限额」是一根**进度条**：绿色正常，到 80% 变黄，超了变红并标注「已超限」。
     一眼能看出谁快满了，不用逐个读数字。
   - **限额**：每行右侧的小按钮（这页最常用的操作，做成实心按钮；超限时变红）。
     点开弹窗设美元上限，见下面「用量限额」一节。
   - 保存时按钮会变成「保存中…」并禁用——**必须有这个可见反馈**，
     否则余额校核要查上游，慢的那几秒看起来就是「点了没反应」（踩过）。
   - 顶部有「已分配限额 / 剩余估算余额」总览，改限额前先看这里。
   - **总额硬校验**：保存限额时会算「所有用户限额之和」，超过剩余估算余额就拒绝，
     并告诉你差多少；余额查不到时放行但弹警告。
   - 新建账号：用户名 + 密码 + 角色。「随机生成」按钮**只把随机密码填进输入框**，
     不提交任何请求；管理员可以手动改，也可以反复点重新生成，**必须再点「保存」才真正创建**。
   - 重置密码：弹框设新密码（同样带随机生成），保存后旧密码立即失效。
   - 改角色 / 删账号：**最后一个管理员不能降级或删除**，否则没人能管理后台。
   - 创建成功后提示「请把账号密码发给对方自己留存」。
   - ⚠️ **密码只存哈希，管理员也看不到别人的密码**。朋友忘了密码 = 重置一个新的给他。
3. **上游密钥**：只显示是否已配置 + 打码预览，不回显明文。填新的保存即生效。
4. **请求头**：可配多条自定义请求头（如上游要求的额外鉴权头），**加进所有发往上游的请求**
   （转发对话、查账单、查模型列表都一样），不按路径区分。支持新增 / 删除多条，
   已保存的值只显示掩码；改完点「保存」立即生效。

   > 以前这个模块叫「计费请求头」，只能配一条、只用在查账单上。2026-12 改成通用的一组。
   > 现在 /admin 里的四块是：上游账单、上游密钥、请求头、用户管理。

### 接口一览

所有接口除非注明，都要求**登录**（Cookie `relay_session`）。错误体统一 `{ error, detail? }`。

| 方法 | 路径 | 权限 | 作用 |
| --- | --- | --- | --- |
| `POST` | `/api/auth/login` | 公开 | `{username,password}` 登录，种 Cookie |
| `POST` | `/api/auth/logout` | 公开 | 退出，清 Cookie |
| `POST` | `/api/auth/register` | — | **恒返回 403**：注册已关闭 |
| `GET` | `/api/me` | 登录 | 当前用户 `{user}`；未登录 401 |
| `GET` | `/api/me/quota` | 登录 | 我的额度 `{limit, spent, remaining, percent, over}`；id 只从会话取 |
| `GET` | `/api/keys` | 登录 | 我的密钥 `{keys, limit:5}`（不含明文） |
| `POST` | `/api/keys` | 登录 | `{name?}` → **201** `{key, plaintext}`，**明文只此一次** |
| `PATCH` | `/api/keys/<id>` | 登录 | `{name?, status?}` 改名 / 停用启用 |
| `DELETE` | `/api/keys/<id>` | 登录 | 删除 |
| `GET` | `/api/stats?days=7&key_id=N` | 登录 | 用量聚合（含最近 10 条） |
| `GET` | `/api/calls?...&key_id=N` | 登录 | 记录页分页 |
| `GET` | `/api/billing` | **admin** | 账单 + 流水；顺带结算待定金额 |
| `POST` | `/api/billing` | **admin** | `{"amount":20}` 记一笔；`{"set":30}` 直接调成 |
| `DELETE` | `/api/billing?id=12` | **admin** | 撤回第 12 条流水 |
| `GET` | `/api/pricing` | 登录 | 单价表全量 + 没配单价的模型 |
| `POST` | `/api/pricing` | **admin** | 新增 / 修改单价 |
| `DELETE` | `/api/pricing?model=...` | **admin** | 删一条单价 |
| `GET/POST` | `/api/admin/settings` | **admin** | 站点设置（上游密钥、自定义请求头） |
| `POST` | `/api/admin/upstream-key` | **admin** | 只改上游密钥的老入口，保留兼容；写的是同一行数据 |
| `GET/POST` | `/api/admin/users` | **admin** | 账号列表 / 创建账号 |
| `PATCH/DELETE` | `/api/admin/users/<id>` | **admin** | 重置密码、改角色、设限额（`{limit_usd}`）、删账号 |
| `GET` | `/api/usage/by-key` | **密钥** | 免登录查用量，见下节 |
| `GET` | `/api/ping` | 公开 | 健康检查 |

**数据库表**（`supabase/schema.sql` 全量建，老库按 `migrations/` 顺序跑增量）：

| 表 | 存什么 | 谁在用 |
| --- | --- | --- |
| `relay_users` | 网站账号（scrypt 哈希、角色、`credit_limit_usd` 限额） | 登录、用户管理、限额 |
| `relay_keys` | 每个用户的 `sk-oly-*` 密钥（sha256 哈希、前缀后缀、状态） | 转发鉴权、用量筛选 |
| `relay_usage` | 每次调用的记录（模型、token、耗时、状态码、金额、`key_id`） | 用量统计、记录页、限额 |
| `relay_usage_snapshot` | 上游累计花费的采样点（单行，带 `seq` 乐观锁） | 差值结算（meter.ts） |
| `relay_pricing` | 模型单价（美元 / 百万 tokens） | 单次金额结算 |
| `relay_charge_ledger` | 充值 / 扣减流水；**充值额 = 流水求和** | 账单页、剩余余额校核 |
| `relay_settings` | 站点设置：上游密钥、自定义请求头（AES-256-GCM 加密） | 转发、账单 |

> 没有「当前充值额」这张表/这个字段：金额是**一条条流水**记的，当前值永远是求和。
> 这样每次调整都能撤回，也能看出谁什么时候改过。

**`key_id` 语义**（stats / calls / pricing 一致）：不传或 `all` = 我的全部；
不是自己的密钥 → 404（不告诉你「存在但不是你的」）；非法 → 400。
普通用户即使把别人的 `key_id` 塞进来也只会看到自己的数据，因为范围判断只有 `buildScope` 一处。

### 免登录查用量：`GET /api/usage/by-key`

给「把小监控接到自己的脚本里，不想专门开个网站账号」的场景。

```bash
curl "https://你的域名/api/usage/by-key?days=7" \
  -H "X-Relay-Key: sk-oly-你的密钥"
```

- **凭证只用 `x-relay-token`**（这个免登录接口用的是小写的老头名，和转发路由的
  `X-Relay-Key` 不是同一个）。它不认 `Authorization`——那个头在转发路由里已经整个禁用了。
- **只返回这一把密钥自己的数据**：调用次数、tokens、花费、每日分布、按模型分布。
  **绝不返回**：余额、充值流水、同账号其它密钥、账号信息、账号级合计。
  SQL 层硬写 `.eq("key_id", key.id)`，不是靠过滤。
- `days` 只接受 1 / 7 / 30，其他值 400。
- 不存在 / 已停用 / 没带 / 格式不对 → 一律 `401 {"error":"invalid or missing relay key"}`，
  文案完全一致，不给人靠报错猜哪把还在。
- 限流 **每把密钥每分钟 60 次**，超了 `429` + `Retry-After`。
  （进程内计数，多实例部署时各数各的，对小圈子够用。）

返回体：

```json
{
  "key": { "id": 8, "name": "my-script", "masked": "sk-oly-itua2k…b26y" },
  "days": 7,
  "total_calls": 3,
  "total_prompt_tokens": 600,
  "total_completion_tokens": 180,
  "total_tokens": 780,
  "total_cost_usd": 0.003,
  "by_day": [{ "day": "2026-12-01", "calls": 3, "total_tokens": 780 }],
  "by_model": [{ "model": "gpt-4o", "calls": 2, "total_tokens": 410 }]
}
```

> 登录状态下进 `/dashboard` 看用量是「给网站账号看的」；这个接口是「给密钥自己看的」，
> 两条路互相独立，凭证也不同。

## 用量限额

每个账号可以有一个**累计花费上限**（美元），管理员在 `/admin` →「用户管理」→「限额」里设。
不设就是不限。

### 规则

- **按账号算**，不按密钥：他名下三把密钥加起来花的钱算一个数。
  三把 key 各花 $1.5，就是花了 $4.5。
- **允许最后一笔超额**：判断发生在**调用前**、记账发生在**调用后**。
  所以卡在 $4.9 / $5 时，下一笔照常放行（可能冲到 $5.1），**再下一笔**才返回 `402` 暂停。
- **累计口径**：不按时间窗口、不自动清零。累计的是 `relay_usage` 里**已经登记了金额**
  的记录（`cost_usd not null`）。没配单价的调用在管理员刷新账单前一直是「待定」，
  这段时间它还没贡献花费，所以限额判断会略微宽松（宁可晚拦，不乱拦）。
  想让它更及时就配单价——配了单价的调用当场结算，数字立刻进限额。
- **恢复**：把限额调高、或者取消（留空保存），下一笔立即放行。

### 超额后调用方看到什么

```
HTTP 402
{"error":"usage limit exceeded",
 "detail":"这个账号的已用额度已经用完（已用 $5.10 / 限额 $5.00），已暂停服务。…"}
```

用 402（Payment Required）而不是 403 / 429：调用方一眼能看出是「额度没了」，
而且大多数 SDK 不会像 429 那样自动重试、把日志刷满。

### 分配总额不能超过余额

给谁设限额之前，服务端会算「**所有**用户已分配的限额之和 + 这次要设的值」，
超过**剩余估算余额**（充值额 − 上游已用）就拒绝，并告诉管理员差多少钱。

- 例：余额 $20，别人已分配 $15，你要给这个人设 $6 → `15 + 6 = 21 > 20`，拒绝；
  设 $5 则可以（恰好等于余额是允许的）。
- 取消限额永远允许（只会减少分配）。
- 校核在**写库之前**：不通过就直接 400，库里的限额一点不动。

#### 查不到余额时放行（有代价，想清楚再用）

「查不到余额」包括三种情况：上游接口挂了、没配上游密钥、**查询超时**。
这时**放行**，但响应带 `allocation_warning`，界面上弹一条红色提醒：

```json
{"user": {...}, "allocation_warning": "查不到剩余余额（…），这次没有做总额校核，请自己确认余额够用"}
```

这是刻意选的——防手滑的校验不该因为上游一时抽风就让人完全没法调限额。

> ⚠️ **这意味着：上游挂掉的那段时间里，总额校核形同虚设**，管理员可以设任意大的限额。
> 如果你要的是「宁可不改也不能超额分配」，把 `src/lib/budget.ts` 里
> `remaining === null` 那个分支改成返回 `ok: false` 即可。

#### 为什么要给余额查询设超时

`fetchUsage()` 默认 20 秒超时。改限额是「点一下就要有反馈」的操作，
上游慢的时候保存要转 20 秒，看起来就像按钮没反应（踩过）。

现在 `remainingBudget()` 上有两层限制：
- **3 秒**传给 `fetch`，到点中断连接；
- **5 秒**外层硬时限，卡在建连 / DNS 解析时也能提前返回「未知」。

实测：上游完全不可达时，保存从 16 秒降到 **6~8 秒**返回（省下的时间主要是数据库往返）；
上游正常时是即时返回。

### 相关代码

| 位置 | 管什么 |
| --- | --- |
| `src/lib/quota.ts` | 判定层：`limitOfUser` / `spentByUser` / `isOverLimit` / `totalAllocatedLimit` |
| `src/lib/budget.ts` | 剩余余额 `remainingBudget()` + 分配校核 `checkAllocation()` |
| `src/lib/selfUsage.ts` | 展示层：把判定结果整理成 dashboard 要的形状（余额、百分比） |
| `src/app/[...path]/route.ts` | 转发前的额度闸门（`402`） |
| `src/app/api/admin/users/[id]/route.ts` | 改限额 + 总额校核 |

> **判定只写一处**：`isOverLimit()` 是唯一实现，转发拦截、后台标红、dashboard 进度条都调它。
> 以前这类「两边各写一遍」的判断很容易改一处漏一处（项目里踩过鉴权判断错字段的坑）。
>
> **金额必须分页拉全**：PostgREST 单次查询有行数上限，不翻页会静默截断。
> 在限额这种拿钱做判断的地方，少算 = 让人超支，比报错危险。`quota.ts` 里用 `range` 一页页翻。

## 每次调用的金额

控制台「最近调用」和记录页的每一行，在耗时下面多一行**金额**，就是这次调用大概花了多少钱。

金额有两条来源，优先级从上到下：

| 来源 | 条件 | 准确度 |
| --- | --- | --- |
| **单价** | 在控制台「模型单价」里配过这个模型 | 精确：按这次自己的 token 数乘单价 |
| **差值** | 没配单价 | 估算：按「上游累计花费 − 已登记金额」的余额分摊 |

> **强烈建议配单价**。配了单价的记录当场就能算出来，并发调用也不会串；
> 没配单价的只能靠上游总账倒推，同时有多条调用时会把钱算到别人头上。

### 「模型单价」页 `/dashboard/pricing`

填模型名和输入/输出单价（单位：**美元 / 百万 tokens**，即 `$/1M`，
1M = 1,000,000 = 一百万个 token）。

**新增 / 修改是两种模式，界面上分得很清楚：**

- 默认是「**新增**」：右上角蓝色「新增」徽标，模型名可以随便填。
- 点表格里的「修改」进入「**修改已有**」：橙色徽标，模型名变灰不可编辑，
  按钮文字变成「保存修改」，旁边多出「取消修改」。
- 新增模式下如果填了一个**已存在的模型名**，会弹窗问你要不要转成修改，
  **不会静默覆盖**。

**输入框样式按状态区分**，不用猜哪个没填：

| 状态 | 样式 |
| --- | --- |
| 还没填 | 灰底 + 虚线框 |
| 已填写 | 白底 + 实线黑框 + 加粗 |
| 内容不合法（负数、文字） | 红框 |
| 修改模式下的模型名 | 灰底只读 |

保存按钮在条件不满足时是**置灰不可点**的（模型名没填、或两个价格都空着），
不会等你点了才报错。

**搜索**：「已配置」右上角的搜索框支持**前缀 / 中缀 / 后缀**模糊匹配，
不区分大小写，边打字边筛选。
- 输入为空 → 显示全部模型
- 有输入 → 只显示匹配的，右边显示「找到 N / 总数」
- 按 `Esc` 或清空输入框 → 恢复全部

**没配单价的模型**会单独列出来（按最近 30 天调用次数排序），点一下模型名就填进表单，
省得手动记。

其他：

- 模型名可以写通配，比如 `claude-*`，匹配不到具体模型时兜底用。
- 删掉某条单价，那个模型就退回按差值估算。
- AIHubMix 的 `/v1/models` 接口**不返回价格**，所以单价要自己填
  （目前库里已有 535 个模型的价格，来自 [llm24.net](https://llm24.net/provider/aihubmix) 抓取）。

### 失败请求不算金额

状态码 **>= 400** 的调用没有正常产出，不产生消耗，所以：

- 控制台和记录页上金额显示 **`—`**（不是「待定」，也不是 `$0`）
- 不参与金额分配（`settleFailed` 直接把它们标成已结清、无金额），
  免得占着待结位置、把上游余额算到自己头上
- 控制台「花费（估算）」旁边的「待定」计数也**不含**失败请求

### 成功但没有 token 的记录也会被结清

还有一类记录**算不出钱**：`status < 400`（成功了）但 `prompt_tokens` / `completion_tokens`
都是空的。上游流式响应有时压根不带 `usage`（README 上面提过），这时拿不到任何用量数字，
按单价算不出、按差值也谈不上。

这类记录以前**两边都不管**——`settleFailed` 只挑 `status >= 400` 的，
`loadPending` 只挑有 token 的——于是它们永远既不结算也不显示金额，一直挂在「待定」上，
控制台的「+N 待定」计数也跟着虚高。（2026-12 真实出现在库里：5 条 11:51–11:56 的记录就这样挂着。）

现在 `settleFailed` 顺带处理它们，但有 **5 分钟宽限**：

> 流式请求是**先写库、usage 由 `after()` 补写**的，刚插入那一刻 token 本来就是空的。
> 立刻结清会把真正待结算的记录也标掉。所以只结清**插入时间超过 5 分钟**、token 仍为空的。

结清后它们和失败请求一样显示 `—`，不再占用「待定」名额。

### 差值模式怎么算的

AIHubMix 只给一个「整站从开号到现在的累计花费」，没有单次金额，而且**计费有延迟**
（调用结束那一刻查，往往还查不到这一笔）。所以：

1. 管理员打开账单（`/api/billing`，含 `/admin` 页的「刷新」）时查一次上游累计花费，
   存进 `relay_usage_snapshot`。**调用结束后不再查上游**——只用本地单价算，
   没配单价的就一直是「待定」，等管理员下次看账单再补；
2. 能分配给调用的额度 = 上游累计花费 − 所有已经登记到记录上的金额之和；
3. 把这笔额度分给还没结清的记录。

这样上游晚多久都会自动补上：金额还没定下来的记录在控制台上显示**「待定」**，
后续任何一次查询碰到它就会结掉，总账最终会收敛到上游的真实花费。

**已知局限**（差值模式）：几条调用挤在一起时，上游延迟计费的钱会落到先结清的那条头上。
这就是为什么建议配单价。

### 上游用量回退

如果上游计数被重置或人工调整（数字变小），记账基准会跟着拉回去对齐，
已经登记过的金额保留不动，不会出现负数或把历史金额抹掉。

## 一些踩过的坑

**鉴权判断错字段 = 全站放行（2026-12-01 真实踩过）**。`requireApiAdmin` 返回
`{ user, error }` 时，非管理员分支 `user` 有值；所有接口写 `if (!user) return error!`，
条件不成立 → 403 被丢掉 → 普通用户能读改管理员设置、能改充值额。16 个接口都是这个写法。
现在 `AuthResult` 是判别联合，`if (error) return error;` 是唯一正确写法，写错编译不过。

**页面关了不等于功能关了**。关闭注册时先改了 `/register` 页面成提示页，
但 `POST /api/auth/register` 一行没动，直接 `curl` 还是能自助注册。功能开关要落在接口上。

**本地跑服务会连生产数据库（2026-12-01 真实踩过）**。`.env.local` 里的
`SUPABASE_URL` 指向的就是线上那个 Supabase 库——本地起 `next start` 既是「测试」，
也是在**直接操作生产数据**。那次本地服务把上游密钥用本地的 `SETTINGS_SECRET`
加密写进了线上库，部署后线上用另一个 `SETTINGS_SECRET` 就解不开了，
表现是管理面板显示上游密钥「未配置」、账单查不出来。
**两个防护**：

- 本地 `.env.local` 的 `SESSION_SECRET` / `SETTINGS_SECRET` 要与线上一字不差，
  否则加解密对不上（或者干脆别在本地读写 `relay_settings`）；
- 真要隔离就另建一个 Supabase 测试项目，别拿生产库练手。

**Vercel Hobby 函数上限 5 分钟**（官方文档写明 300 秒）。正常 LLM 调用远到不了，但如果接了特别慢的模型要留意。

**流式调用的统计要兜底**。上游 SSE 有时在最后几个分片里带 `usage`，有时压根不带
（实测 `claude-sonnet-5-5` 就不带）。所以：

1. 转发时给流式请求补 `stream_options.include_usage: true`（客户端自己传了就不动），
   让上游把 usage 回出来，token 才统计得到；
2. `src/lib/stream.ts` 用 `tee()` 复制一条流旁路嗅探，不影响返回给客户端的字节流；
3. **不管有没有嗅到 usage 都记一行**——拿不到就只留空 token，绝不能整条丢掉，
   否则那次调用会在控制台上凭空消失（这个坑真踩过）；
4. 写库放在 Next 的 `after()` 里，响应（含流）结束后还能跑完，不被 Vercel 提前掐掉。

**写库失败不能影响转发**。`recordUsage` 全包了 try/catch，Supabase 挂了最多丢统计，不会让请求失败。

**同类查询写两遍 = 迟早漏一处（2026-12 真实踩过）**。给「用量限额」写
`spentByUser` 时，按用户查密钥 id 的 SQL 又在 `quota.ts` 里写了一版——
`usage.ts` 的 `buildScope` 早就有一份一模一样的。两份都在就得同步改，
漏一处就是「用量页看到的是自己的、限额算的是别人的」。现在收归 `keys.ts` 的 `keyIdsOfUser`。
**判断逻辑同理**：`spent >= limit` 一度在三个地方各写一遍，现在只有 `quota.ts` 的 `isOverLimit`。

**PostgREST 不翻页会静默截断（这个是拿钱做判断，尤其危险）**。`quota.ts` 第一版用
`.limit(50_000)` 一次取回金额求和——数据一多就少算，少算 = 让人白花超支。
现在用 `.order("id").range(from, to)` 一页页翻，`.range` 是闭区间所以 `to = from + 页大小 - 1`。
`pricing.ts` 早就因为同样的原因踩过一次（单价表 500+ 条只读到前 500）。

**自定义请求头曾经明文落库（2026-12 真实踩过）**。`settings.ts` 只对白名单里的键加密，
新加的「请求头」键没登记进去，JSON 里全是密钥却按明文存了。同一个坑还导致一次奇怪的 bug：
测试时手工按加密格式写入，读取时却按明文解析，最后上游收到一个叫 `v1` 的头（密文的第一段）。
**新增设置项时，先想清楚它要不要加密、要不要登记进 `SECRET_KEYS`。**

**「待定」永远挂着 = 结算逻辑漏了一类记录（2026-12 真实踩过）**。控制台有 5 条记录一直显示「待定」，
查库发现是 `status=200` 但 token 全是空的。原因是两处筛选各管一半：
`settleFailed` 只处理 `status >= 400`，`loadPending` 只处理**有 token** 的——
两边都不认「成功但没 token」，这些记录就成了永久孤儿，还把「+N 待定」计数撑高。
**定这类规则时要反问一句：两个分支的并集覆盖了所有记录吗？** 现在合到 `settleFailed` 里统一收口。

**点了没反应 ≠ 按钮坏了，可能是在等上游（2026-12 真实踩过）**。改限额要查上游算余额，
`fetchUsage` 默认超时 20 秒。那 20 秒里按钮只是变灰、文字不变，人的判断就是「没反应」。
两件事都要做：**给慢操作设可见的进行中状态**，以及**别让非关键的外部查询拖住主流程**
（超时 → 按「未知」处理，让人先拿到结果）。

**`AbortSignal.timeout` 不等于请求立刻结束**。它只保证「我们不再等了」，
底层 socket 的收尾（尤其建连卡死时）仍可能拖住事件循环，外面测出来照样慢好几秒。
要真正掐时间，得**同时**把超时传进 `fetch` 和在外面 race 一个硬时限。
另外 `Promise.race` 里那个 `setTimeout` 用完记得 `clearTimeout`，不然请求一多就攒一堆待触发定时器。

**别在 Next.js Route Handler 里指望「头名严格区分大小写」**。`Request.headers` 是标准 `Headers`，
会把头名归一化成小写、同名头合并成 `"a, b"`；原始头名只在 undici 的 `#private` 字段里，
没有公开访问器。想做「只认一种写法」只能靠「**只有这一条路**」（现在是 `X-Relay-Key`），
而不是靠大小写比较——后者在运行时根本做不到。

**Supabase 免费项目 7 天不活动会暂停**。只要还在调 relay 就不会触发；长期不用的话被暂停了，要在控制台里点一下恢复。

**免费版 500MB 数据库**。一条记录大概几百字节，够存几百万次调用。`schema.sql` 末尾留了 90 天清理语句，需要的话在 Supabase 里配个定时任务。

## 结构

```
src/
├── app/
│   ├── [...path]/route.ts          # 核心：转发 + 鉴权 + 记录（只依赖 trackCall）
│   ├── page.tsx                    # 首页（调用示例 / 登录引导）
│   ├── layout.tsx                  # 根布局（套站点外壳）
│   ├── login/page.tsx              # 登录
│   ├── register/page.tsx           # 注册已关闭的说明页
│   ├── console/page.tsx            # 控制台：管自己的密钥
│   ├── dashboard/                  # 用量信息
│   │   ├── page.tsx                # 概览（卡片 + 图表 + 最近调用）
│   │   ├── calls/page.tsx          # 记录页（分页 + 筛选）
│   │   ├── pricing/page.tsx        # 模型单价管理
│   │   ├── KeyFilter.tsx           # 密钥筛选器（模态下拉）
│   │   ├── Charts.tsx              # 每日 / 按模型图表
│   │   └── styles.ts               # 共用内联样式
│   ├── admin/page.tsx              # 管理面板（仅 admin）：账单 / 密钥 / 用户
│   ├── _components/                # 站点外壳、侧边栏、登录表单
│   └── api/
│       ├── auth/{login,logout,register}/  # 登录 / 退出 / 注册（恒 403）
│       ├── me/                     # 当前用户
│       ├── keys/                   # 密钥增删改查
│       ├── stats/ calls/           # 用量统计与明细（支持 ?key_id=）
│       ├── billing/ pricing/       # 账单（全限 admin）、单价（改操作限 admin）
│       ├── usage/by-key/           # 免登录查用量（只认 x-relay-token）
│       ├── admin/{settings,users}/ # 站点设置、用户管理（仅 admin）
│       └── ping/                   # 自检
└── lib/
    ├── types.ts      # 共享类型（User / Role / SessionUser）—— 谁都不依赖谁
    ├── config.ts     # 部署配置集中读取（上游地址、Supabase）
    ├── auth.ts       # 密码哈希 + 会话签发校验（只依赖 config/types）
    ├── users.ts      # relay_users 表读写（依赖 auth 的哈希）
    ├── session.ts    # 会话 → 用户 编排层（auth + users），与 apiAuth 同层
    ├── apiAuth.ts    # 接口鉴权（requireApiUser / requireApiAdmin）
    ├── keys.ts       # relay_keys 表：生成 / 查找 / 停用
    ├── settings.ts   # relay_settings：上游密钥等，AES-256-GCM 加密
    ├── ratelimit.ts  # 进程内限流（免登录接口用）
    ├── billing.ts    # 账单流水
    ├── meter.ts      # 调用金额结算（单价优先，差值兜底）
    ├── pricing.ts    # 模型单价表 + 按 token 算金额
    ├── stream.ts     # 流式响应 usage 嗅探
    ├── supabase.ts   # service_role 客户端
    ├── upstream.ts   # 查上游累计用量（账单和金额结算共用）
    ├── headers.ts    # 自定义上游请求头（多条，加密存，所有上游请求都带）
    ├── budget.ts     # 剩余估算余额 + 分配限额的总额校核
    ├── quota.ts      # 用量限额：判定层（限额、已花、是否超限）
    ├── selfUsage.ts  # 用量限额：展示层（给 /dashboard 的余额和百分比）
    └── usage.ts      # 记录、聚合、分页查询、按密钥查用量
supabase/schema.sql             # 建表语句（全量，新库一次建完）
supabase/migrations/            # 增量迁移，已有项目按文件名顺序执行
scripts/hash-password.mjs       # 给首个管理员手工建号时算密码哈希
```

### 界面文案不写死上游名字

界面、报错、提示里一律说「**上游**」，不写具体是哪家（`AIHubMix` 只出现在代码注释、
`README` 的技术说明里，解释计费特性时用）。

理由：上游是可以换的（`RELAY_TARGET` 一改就是另一家）。名字写进界面，以后换家就得
把文案翻一遍、还容易漏；界面说「上游」则永远对。

- ✅ 「上游账单」「上游密钥」「上游用量查不到」
- ❌ 「AIHubMix 账单」「AIHubMix 密钥」

> 配置键名和环境变量（`aihubmix_api_key`、`AIHUBMIX_API_KEY`、`aihubmix_billing_header`）
> 是**数据契约**，不要跟着改——改了老数据和老部署就读不出来。
> 它们是字符串标识，不显示给用户，留着不影响。

### 模块之间怎么解耦

几个功能互相不 import，避免「改坏一个牵连一片」。**依赖必须单向，不能成环**——
这是硬约束，现在全图无环（改完可以直接扫 `src/lib` 的 import 关系验证）。

**账号体系（单向一条链）**

```
types.ts        ← 只放共享类型，谁都能依赖它，它不依赖任何人
   ↑  ↑
auth.ts  users.ts        auth 只管哈希/签名，users 只管表，互不认识
   ↘   ↙
session.ts       ← 唯一编排层：验签（auth）+ 查库（users）
      ↑
apiAuth.ts       ← 接口鉴权（requireApiUser / requireApiAdmin）
```

- **`auth.ts` 不许 import `users.ts`**，**`users.ts` 不许 import `session.ts`**，方向永远朝上。
- 之前 `auth.ts` 和 `users.ts` 互相 import 过一版，靠 `await import()` 延迟求值「看起来能跑」——
  但那是运行时炸弹：谁先求值决定模块初始化顺序，出问题极难查。现在是真单向。

**用量限额（判定 / 展示分开）**

```
转发路由 ──→ quota.ts（limitOfUser → spentByUser → isOverLimit）
                ↑
                ├── keys.ts（keyIdsOfUser：这个人名下有哪些密钥）
                │
/dashboard ──→ selfUsage.ts（只加余额、百分比这些给人看的派生值）
/admin 改限额 ──→ budget.ts ──→ billing.ts / upstream.ts
```

- **`quota.ts` 是判定层，`selfUsage.ts` 是展示层**。后者只 import 前者，不反过来——
  「会不会被拦」永远只有一处定义，页面上看到的不可能和真实行为不一致。
- **`budget.ts` 只负责算余额和做分配校核**，不 import `quota.ts`；
  「谁分配、谁校验」是调用方的事，这样它也能被账单页直接复用。
- **`keys.ts` 是 `relay_keys` 表的唯一入口**：`keyIdsOfUser` 原来在 `quota.ts` 和 `usage.ts`
  里各写了一遍 SQL，现在收归一处——同一张表两处各写一遍，改的时候必然漏。
- **`headers.ts` → `settings.ts` 单向，`settings.ts` 不反向依赖**：键名在 `settings.ts` 里定义
  （它要把这个键登记进「加密存储」的白名单），`headers.ts` 反过来 import 它。
  一开始写成反向会成环，已经拆掉。

**用量与计费**

```
转发路由 ──→ usage.ts ──(动态 import)──→ meter.ts ──→ pricing.ts / upstream.ts ──→ settings.ts
账单路由 ──→ billing.ts ───────────────────────────────────────→ upstream.ts
免登录接口 ──→ usage.ts（只调 loadUsageByKey）
```

- **转发路由只调 `trackCall()`**，不直接碰计量模块；计量内部出错只丢金额，不影响转发和记录。
- **`usage.ts` 用动态 import + catch** 调 meter，meter 挂了也不影响写库。
- **账单和计量各自依赖 `upstream.ts`**，不互相 import：账单功能坏了不影响金额统计，反之亦然。
- **单价结算完全不碰上游**：上游账单接口连不上时，配了单价的模型照样精确结算。
- **上游密钥只从 `settings.ts` 读**（数据库 + AES-256-GCM），`upstream.ts` 是唯一的出口。

**API 路由层一律很薄**：解析请求 → 调 `lib/` 里的函数 → 返回。路由里不写 SQL、
不做业务判断（比如「能不能看这个 key_id」只在 `usage.ts` 的 `buildScope` 一处判断，
「已花 >= 限额」只在 `quota.ts` 的 `isOverLimit` 一处判断）。

> 现有例外：`/api/pricing` 还直接在路由里写 SQL（早期遗留）。新代码不要再这么写。

### 已知技术债

> 这里记的是「知道不合规、但还没改」的地方。新代码按上面的规矩来；
> 有空时按下面写的方案逐个清掉。

**`/api/pricing` 在路由层写 SQL**（唯一一处，2026-12 记录）

- 位置：`src/app/api/pricing/route.ts`。`GET` 里直接 `adminClient().from("relay_usage")`
  查「最近 30 天用过但没配单价的模型」，`POST` / `DELETE` 里直接写 `relay_pricing`。
- 违反的规矩：「API 路由层一律很薄，不写 SQL、不做业务判断」。
- 为什么当时这么写：一期一个文件怼出来最快，后来也没被触发修改，就一直留着。
- **怎么修**（照着做就行，风险很低）：
  1. `GET` 里那段「缺单价的模型」逻辑搬进 `src/lib/pricing.ts`，导出一个
     `missingPricedModels(scope, days = 30)`；路由里只剩
     `const missing = await missingPricedModels(scoped.scope)`。
     里面要用 `usage.ts` 的 `applyUsageScope` / `scopeFilterIds`——
     **注意这会引入 pricing → usage 的依赖，要先确认不成环**
     （现在 usage 只依赖 keys/config/supabase，不会成环，但加之前扫一眼）。
  2. `POST` / `DELETE` 的插入、更新、删除搬进 `pricing.ts`（`upsertPrice` / `deletePrice`）。
  3. 改完把这条记录删掉。
- 不影响功能：这是代码组织问题，不是 bug。绕开它的调用方读到的数据是对的。

**鉴权结果用判别联合**，从类型上堵死「判断错字段就放行」：

```ts
export type AuthResult =
  | { user: User; error?: undefined }
  | { user: null; error: Response };

const { user, error } = await requireApiAdmin(req);
if (error) return error;   // ← 判 error，绝不能写 if (!user)
```

> **这条是拿血换来的**：最初 `AuthResult` 是 `{ user: User|null; error?: Response }`，
> 16 个接口都写 `if (!user) return error!`。非管理员时 `user` 有值、`error` 也有值，
> 条件不成立 → **403 被静默丢掉 → 管理员接口对普通用户一路放行**。
> 现在改成判别联合 + 管理员分支返回 `user: null`，写错会直接编译报错。
