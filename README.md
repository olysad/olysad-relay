# olysad-relay

AIHubMix 反向代理，跑在 Vercel + Next.js 上。带用量统计和管理面板。

> **2026-11-30 状态：这个项目现在是唯一在跑的 relay。** 香港服务器已退订停用，
> 原来那台机器上的 `main.py` 已经访问不到了。
>
> 行为兼容：token 校验规则、路径转发规则都和原版一致，调用方只需改域名。
>
> ## 已知限制
>
> - **`vercel.app` 域名在国内会被 DNS 污染**（实测连续三次解析出三个不相关的 IP，
>   `108.160.165.147` / `162.125.2.5` / `118.107.180.216`，全部不可达）。
>   **必须绑自定义域名才能在国内稳定用。**
> - 面板访问已改成登录页 + Cookie，不用再在 URL 里带口令。

## 它做什么

```
调用方 ──→ https://你的域名/<token>/v1/chat/completions
              │
              ├─ 校验 token（header 或路径第一段）
              ├─ 转发给 api.aihubmix.com
              ├─ 顺手记录：模型名、token 数、耗时、状态码
              └─ 原样返回（流式响应也是边转边返回）
```

## 调用方式

两种都要带 token，选一种：

```bash
# 方式一：header（推荐）
curl https://你的域名/v1/chat/completions \
  -H "x-relay-token: <RELAY_TOKEN>" \
  -H "Authorization: Bearer sk-你的AIHubMix密钥" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}'

# 方式二：token 放路径第一段
curl https://你的域名/<RELAY_TOKEN>/v1/chat/completions \
  -H "Authorization: Bearer sk-你的AIHubMix密钥" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}'
```

也就是说，任何 OpenAI 兼容的客户端，把 `baseURL` 换成 `https://你的域名/<RELAY_TOKEN>/v1` 就能直接用。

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
  -H "x-relay-token: <RELAY_TOKEN>" \
  -H "Authorization: Bearer sk-你的AIHubMix密钥" \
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

### 1. 建 Supabase 项目

1. 去 [supabase.com](https://supabase.com) 注册，新建一个免费项目
2. 打开 **SQL Editor**，把 [`supabase/schema.sql`](supabase/schema.sql) 整段贴进去执行
3. 进 **Project Settings → API**，抄下三样：
   - `Project URL` → 环境变量 `SUPABASE_URL`
   - `service_role` 密钥 → 环境变量 `SUPABASE_SERVICE_ROLE_KEY`

> **注意**：`service_role` 密钥权限很大，只能在 Vercel 的服务端环境变量里存，**绝对不能**写进 `NEXT_PUBLIC_` 开头的变量或前端代码。

#### 已有项目升级到「调用金额」版本

新装的直接执行 `schema.sql` 就行，里面已经是全量结构。
**已经建过表的项目**要额外执行一次增量迁移：

```sql
-- supabase/migrations/20261201_usage_cost.sql
```

它会：给 `relay_usage` 加 `cost_usd / cost_kind / settled_at` 三列、
新建 `relay_pricing`（单价表）和 `relay_usage_snapshot`（上游用量快照）、
并把迁移前的历史记录标成已结清（不参与后续金额分摊）。

> ⚠️ **快照初值必须等于上游当前累计花费**，否则第一次结算会把历史花费全算给第一条新调用。
> 迁移脚本里的 `insert ... values (1, 0, 0)` 只是占位，执行完要更新成真实值：
> ```sql
> update relay_usage_snapshot set used_usd = <上游当前已用金额>, seq = seq + 1 where id = 1;
> ```
> 上游当前已用金额可以打开面板账单看，或者 `curl` 一次 `/api/billing`。

### 2. 导入 Vercel

1. Vercel → **Add New → Project** → 选 `olysad/olysad-relay` 仓库
2. Framework 会自动识别成 Next.js，**不用改构建配置**
3. 在 **Environment Variables** 里加下面这些（Production / Preview 都勾上）

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `RELAY_TOKEN` | 建议 | 调用方要带的口令。不设则不校验，任何人都能用 |
| `RELAY_TARGET` | 可选 | 上游地址，默认 `https://api.aihubmix.com` |
| `SUPABASE_URL` | 想用面板就必填 | Supabase 项目地址 |
| `SUPABASE_SERVICE_ROLE_KEY` | 想用面板就必填 | Supabase service_role 密钥 |
| `DASHBOARD_PASSWORD` | 建议 | 面板口令。不设则面板公开可看 |
| `AIHUBMIX_API_KEY` | 想用账单就必填 | 查上游已用金额用的 AIHubMix 密钥。**服务端专用，绝不外传前端** |
| `AIHUBMIX_CHARGE_INITIAL` | 可选 | 还没有任何调整记录时的初始充值额（美元），默认 `20` |
| `AIHUBMIX_BILLING_HEADER` | 可选 | 上游 billing 要额外头时写 `头名: 值` |
| `BILLING_TARGET` | 可选 | 查账单 / 上游用量的地址，默认跟 `RELAY_TARGET` 一样。转发目标换成别的服务时，账单仍然可以查 AIHubMix |

4. 点 **Deploy**

### 3. 绑域名（**这步不能省**）

`xxx.vercel.app` 在国内访问不稳定。要国内稳定访问，必须绑自己的域名：

1. Vercel 项目 → **Settings → Domains → Add**
2. 填你的域名，按提示去 DNS 商加记录
3. 等证书签发（一般几分钟）

> 域名要一个正常买来的域名。`eu.org` 之类的免费二级域名虽然免费，但申请要人工审核、时间不确定。

#### ⚠️ 填 baseURL 时必须用「不跳转」的那个域名

Vercel 上同一个项目的根域名和 `www` 只有一个是真的在服务，另一个是 **308 跳转**。
跳转会把 `Authorization` 头剥掉，上游于是报 **`no key provided`**，
调用方界面上往往显示成「API Key 无效或已过期」，很容易误判成密钥坏了。

> 2026-11-30 实测（真实踩过）：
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

### 4. 验证

```bash
# 应该返回 ok:true，且 stats:enabled
curl https://你的域名/api/ping

# 面板能打开（要登录，输 DASHBOARD_PASSWORD）
open https://你的域名/dashboard
```

> 首页（`/`）底部会显示「最后更新：构建时间」。部署完刷新首页，
> 时间变了就说明新版本已经生效，不用靠猜。

## 本地开发

```bash
pnpm install
cp .env.example .env.local   # 填自己的值
pnpm dev                     # http://localhost:3000
```

改了 `.env.local` 之后要**重启** dev server，Next 不会热更新环境变量。

## 面板

`/dashboard` 能看：

- **AIHubMix 账单**：已用金额（上游 `/v1/dashboard/billing/usage`，单位美分换算成美元）、
  充值额（本地流水求和）、估算余额 = 充值额 − 已用。
  面板上可以直接「记一笔」（正数充值 / 负数扣减）或「直接调成」某个数，
  每一次调整都留一条流水，可撤回。
- 调用次数、输入/输出 tokens、平均耗时、**花费（估算）**、失败次数
  （只统计 `/v1/chat/completions` 对话请求；`/v1/models` 这类辅助路径照样写库，
  但不上面板，免得在「按模型」里多出「未知」柱子）
  - **花费（估算）**：跟着 1 / 7 / 30 天周期走，标题会跟着变
    （切到 1 天时是「今日花费」、7 天是「最近 7 天花费」、30 天是「最近 30 天花费」），
    跟同一排的调用次数、tokens 是同一个口径。成功但还没结清的调用在数字后面标
    「+N 待定」，指的就是这个周期里的。
- 每日调用量柱状图（1 天 / 7 天 / 30 天）
- 按模型聚合
- 最近 **10 条**调用明细（含来源 IP、状态码、耗时、**金额**）。底下「⋯ 查看全部记录」进记录页。

**顶部「刷新」按钮**会**整页刷新**：账单、统计、最近调用一次全部重查。
顺序是先查账单（顺带推进上游用量快照、把待定金额结算掉），再查统计，
所以刚结算出来的金额能立刻显示。刷新时按钮显示「刷新中…」并禁用，
你选中的统计周期（1/7/30 天）会保持，不会被重置回 7 天。

> 早先这个按钮叫「重新查询」，只查账单，调用记录和统计不动——
> 刚发生的调用要手动刷新整个浏览器页面才看得到，已经改掉了。

**记录页 `/dashboard/calls`**：

- 默认列出**所有路径**的调用（包括 `/v1/models` 这类辅助请求），每页 30 条，翻页不整页刷新。
- 分页控件是「‹ 当前页/总页数 ›」：中间点一下会变成输入框，输页码回车直接跳过去；
  两侧箭头翻页，到首页/末页自动置灰。
- 筛选：路径「全部 / 对话 / 辅助」、状态「全部 / 只看失败」两个下拉框，筛选在数据库侧做。
- 每行带**金额**；右上角「刷新」停在当前页重新拉数据，从别的标签切回来也会自动刷新。
- 面板首屏只给 10 条：明细是排查时才看的，没必要一次渲染几十条把页面撑长；
  聚合仍然在服务端算，全量明细走单独的分页接口。

> **账单为什么必须在服务端查**：`api.aihubmix.com` 在部分网络（含国内手机直连）完全连不上，
> 但 Vercel 的服务端能连通。所以 `/api/billing` 由服务端带 `AIHUBMIX_API_KEY` 去查，
> 密钥只在 Vercel 环境变量里，不回传前端。

> **充值额为什么存 Supabase 而不是环境变量**：环境变量改一次要重新部署，
> 手机上点一下就记一笔做不到；而且没法留流水、没法撤回。

`DASHBOARD_PASSWORD` 设了的话，打开面板会先出登录页，登录后种一个 Cookie；
脚本 / curl 还是可以直接带 `?key=<口令>` 或 `Authorization: Bearer <口令>`。

接口一览：

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| `GET` | `/api/stats?days=7` | 面板聚合数据（含最近 10 条明细） |
| `GET` | `/api/calls` | 记录页分页数据：`?page=1&limit=30&path=all\|chat\|aux&status=all\|failed` |
| `GET` | `/api/billing` | 查账单（`?recheck=1` 强制重查上游） |
| `POST` | `/api/billing` | `{"amount":20}` 记一笔；`{"set":30}` 直接调成 30 |
| `DELETE` | `/api/billing?id=12` | 撤回第 12 条流水 |
| `GET` | `/api/pricing` | 单价表全量（按页拉全 500+/条）+ 最近调用过但没配单价的模型 |
| `POST` | `/api/pricing` | `{"model":"...","prompt_per_mtok":0.1,"completion_per_mtok":0.5,"note":"?"}` 新增或修改 |
| `DELETE` | `/api/pricing?model=...` | 删一条单价，该模型退回按差值估算 |
| `POST` | `/api/dashboard-login` | 登录：`{"password":"..."}`，成功后种 Cookie |
| `DELETE` | `/api/dashboard-login` | 退出，清 Cookie |

## 每次调用的金额

面板「最近调用」和记录页的每一行，在耗时下面多一行**金额**，就是这次调用大概花了多少钱。

金额有两条来源，优先级从上到下：

| 来源 | 条件 | 准确度 |
| --- | --- | --- |
| **单价** | 在面板「模型单价」里配过这个模型 | 精确：按这次自己的 token 数乘单价 |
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

- 面板和记录页上金额显示 **`—`**（不是「待定」，也不是 `$0`）
- 不参与金额分配（`settleFailed` 直接把它们标成已结清、无金额），
  免得占着待结位置、把上游余额算到自己头上
- 面板「花费（估算）」旁边的「待定」计数也**不含**失败请求

### 差值模式怎么算的

AIHubMix 只给一个「整站从开号到现在的累计花费」，没有单次金额，而且**计费有延迟**
（调用结束那一刻查，往往还查不到这一笔）。所以：

1. 每次调用结束、每次打开账单面板，都查一次上游累计花费，存进 `relay_usage_snapshot`；
2. 能分配给调用的额度 = 上游累计花费 − 所有已经登记到记录上的金额之和；
3. 把这笔额度分给还没结清的记录。

这样上游晚多久都会自动补上：金额还没定下来的记录在面板上显示**「待定」**，
后续任何一次查询碰到它就会结掉，总账最终会收敛到上游的真实花费。

**已知局限**（差值模式）：几条调用挤在一起时，上游延迟计费的钱会落到先结清的那条头上。
这就是为什么建议配单价。

### 上游用量回退

如果上游计数被重置或人工调整（数字变小），记账基准会跟着拉回去对齐，
已经登记过的金额保留不动，不会出现负数或把历史金额抹掉。

## 一些踩过的坑

**Vercel Hobby 函数上限 5 分钟**（官方文档写明 300 秒）。正常 LLM 调用远到不了，但如果接了特别慢的模型要留意。

**流式调用的统计要兜底**。上游 SSE 有时在最后几个分片里带 `usage`，有时压根不带
（实测 `claude-sonnet-5-5` 就不带）。所以：

1. 转发时给流式请求补 `stream_options.include_usage: true`（客户端自己传了就不动），
   让上游把 usage 回出来，token 才统计得到；
2. `src/lib/stream.ts` 用 `tee()` 复制一条流旁路嗅探，不影响返回给客户端的字节流；
3. **不管有没有嗅到 usage 都记一行**——拿不到就只留空 token，绝不能整条丢掉，
   否则那次调用会在面板上凭空消失（这个坑真踩过）；
4. 写库放在 Next 的 `after()` 里，响应（含流）结束后还能跑完，不被 Vercel 提前掐掉。

**写库失败不能影响转发**。`recordUsage` 全包了 try/catch，Supabase 挂了最多丢统计，不会让请求失败。

**Supabase 免费项目 7 天不活动会暂停**。只要还在调 relay 就不会触发；长期不用的话被暂停了，要在面板里点一下恢复。

**免费版 500MB 数据库**。一条记录大概几百字节，够存几百万次调用。`schema.sql` 末尾留了 90 天清理语句，需要的话在 Supabase 里配个定时任务。

## 结构

```
src/
├── app/
│   ├── [...path]/route.ts      # 核心：转发 + 记录（只依赖 trackCall）
│   ├── api/ping/route.ts       # 自检
│   ├── api/stats/route.ts      # 面板聚合数据
│   ├── api/calls/route.ts      # 记录页分页数据
│   ├── api/billing/route.ts    # 账单查询与充值流水
│   ├── api/pricing/route.ts    # 模型单价读写
│   ├── api/dashboard-login/route.ts # 面板登录 / 退出
│   ├── dashboard/page.tsx      # 面板页面
│   ├── dashboard/calls/page.tsx # 记录页（分页 + 筛选）
│   ├── dashboard/pricing/page.tsx # 模型单价管理
│   ├── dashboard/Charts.tsx    # 每日 / 按模型图表
│   ├── dashboard/LoginView.tsx # 登录视图（共用）
│   ├── dashboard/styles.ts     # 共用的内联样式
│   ├── page.tsx                # 首页（调用示例）
│   └── layout.tsx
└── lib/
    ├── apiAuth.ts              # 面板接口鉴权（cookie / Bearer / ?key=）
    ├── billing.ts              # 账单查询与充值流水
    ├── config.ts               # 环境变量集中读取
    ├── dashAuth.ts             # 登录 Cookie 的签发与校验
    ├── meter.ts                # 调用金额结算（单价优先，差值兜底）
    ├── pricing.ts              # 模型单价表 + 按 token 算金额
    ├── stream.ts               # 流式响应 usage 嗅探（拿不到就返回空对象）
    ├── supabase.ts             # service_role 客户端
    ├── upstream.ts             # 查上游累计用量（账单和金额结算共用）
    └── usage.ts                # 记录、聚合、分页查询
supabase/schema.sql             # 建表语句（全量）
supabase/migrations/            # 增量迁移，已有项目按文件名顺序执行
```

### 模块之间怎么解耦

几个功能互相不 import，避免「改坏一个牵连一片」：

```
转发路由 ──→ usage.ts ──(动态 import)──→ meter.ts ──→ pricing.ts / upstream.ts
账单路由 ──→ billing.ts ─────────────────────────→ upstream.ts
```

- **转发路由只调 `trackCall()`**，不直接碰计量模块；计量内部出错只丢金额，不影响转发和记录。
- **`usage.ts` 用动态 import + catch** 调 meter，meter 挂了也不影响写库。
- **账单和计量各自依赖 `upstream.ts`**，不互相 import：账单功能坏了不影响金额统计，反之亦然。
- **单价结算完全不碰上游**：上游账单接口连不上时，配了单价的模型照样精确结算。
