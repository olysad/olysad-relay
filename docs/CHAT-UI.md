# 站内网页对话（已实施 · 服务端会话存储）

> **状态：已实施，2026-12-05 落地；同日 V2 把历史搬进服务端。**
> 这一版能跑通主流程，**多会话 / 删除 / Markdown / 代码高亮 / 模型记忆都已补齐**，
> 但仍有明确不满意的部分，写在下面。**修没修以 [TECH-DEBT.md](ledger/TECH-DEBT.md) 为准**——
> 本节只记「现在真实是什么样」。
>
> ## 现在的真实状态
>
> 已经做掉的（V2，2026-12-05）：
>
> - **对话存在服务端**，按账号归属，换设备能接着聊（[TECH-DEBT A3](ledger/TECH-DEBT.md#a3)）；
> - **多会话**：会话列表、新建、切换都在站点抽屉里；删除是**硬删**（[E3](ledger/TECH-DEBT.md#e3)）；
> - **Markdown 渲染 + 代码高亮 + 数学公式（KaTeX）+ Mermaid 图**，只渲 assistant 消息（[E1](ledger/TECH-DEBT.md#e1)）；
>   Mermaid 按白名单支持 13 种图（流程图 / 时序 / 类图 / 状态 / ER / 饼图 / 甘特 等），按需加载（首包 +4KB），
>   从 CDN 的 **`dist/` 构建**动态加载（**不能用 `+esm`**，它不认 `htmlLabels`，会让节点文字被 sanitize 删掉，见 [TECH-DEBT J3](ledger/TECH-DEBT.md#j3)）；
>   渲染配置在 `chat/mermaid.ts` 的 `MERMAID_CONFIG`（**旅程图还要单独设 `journey.textPlacement: "old"`**，它不吃 `htmlLabels`，见 [TECH-DEBT J4](ledger/TECH-DEBT.md#j4)）；
>   气泡里是**完整缩放的缩略图**，点一下用原生 `<dialog>` 看全屏大图（超屏才滚动），见 [TECH-DEBT J6](ledger/TECH-DEBT.md#j6)，实现见 [TECH-DEBT J](ledger/TECH-DEBT.md#j0)；
> - **模型选择会被记住**，刷新不再静默打回第一个（[A6](ledger/TECH-DEBT.md#a6)）；
> - **流式不卡、也有逐字效果**：增量按帧合并（[A4](ledger/TECH-DEBT.md#a4)），再按帧匀速吐出（打字机）；
> - **上下文有上限**：最多 40 条 / 4 万字符，裁了会告诉用户（[E2](ledger/TECH-DEBT.md#e2)，部分修）；
> - **默认 system prompt 由服务端注入**，前端不拼（见「上下文与默认 system prompt」）。
>
> 仍然不满意的：
>
> - **模型名的可信度没有保障**。白名单写什么就是什么，代码**不验证上游认不认**，
>   名字填错了用户只会看到「HTTP 400」，要等人来投诉才发现。
>   （**2026-12-05 勘误**：默认那 18 个名字**实测全可用**，这里说的缺口是「不校验」，
>   不是「名字错了」。见 [TECH-DEBT.md 的 A5](ledger/TECH-DEBT.md#a5)。）
> - **没有 token 预算**，只有条数 / 字符上限，不同模型的实际预算可能差一倍
>   （见 [E2](ledger/TECH-DEBT.md#e2) 的「还没做的」）。
> - **图片只在当前会话里活着，重新打开就没了**（2026-12-06 核实）。库表
>   `relay_chat_messages` **没有图片列**，只存 `content` 文本；发图那一轮落库的是
>   `[N 张图片]` 占位（`/api/chat/route.ts` 的 `userTextForDb()`）。
>   界面上看到的图来自浏览器内存里的 data URI，一刷新或从侧边栏重新打开就消失。
>   **连带后果：模型也看不到历史图**——追问「我前面发的那张图」它只能说不知道。
>   图和附件都不是「缺功能」，是**存了但没存图**，方案见
>   [CHAT-IMAGES.md](CHAT-IMAGES.md)。
> - **没有附件 / 语音**：这两样仍是有意排除的。
> - **没有重新生成 / 编辑消息 / 复制按钮**这类基础交互。
> - **模型下拉只有白名单那几个**，不是「500 个模型自由选」。
> - **管理端保存名单不做任何校验**，也不提示「这个模型上游可能不存在」。
> - **云端 CF 前置下 Origin 校验只做过静态推演**，没跑过真实的跨站用例。
>
> 下面的文档记的是**当前真实状态**，不是目标状态。
>
> 这份文档记的是**已经写进代码的东西**：为什么这么设计、坑在哪、哪一步怎么落地的。
> **用户能看到什么、点了会发生什么**，看 [WEB.md](WEB.md) 的「页面总览」——
> 两边不重复：WEB.md 讲现象，这里讲设计和坑。
>
> 与草案阶段最大的差异，动手前先看这三条：
>
> 1. **从头到尾不产生任何 key。** 身份就是 Cookie 会话里的 `userId`，
>    `forward()` 是被**直接函数调用**的，不走内部 HTTP。
> 2. **白名单是成本闸门，fail-closed。** 没配过就用代码里 18 个试点模型兜底，
>    **读不到配置 / 配成空数组 = 关闭**，不是「全部放行」。
>    ⚠️ 这 18 个名字**实测全部可用**（34 次实测），缺口是「代码不校验」。
>    历史上那几条 400 的真实原因未查明——当时的报错正文没落库；
>    现在会落了（`relay_usage.error_body`）。见 [TECH-DEBT.md 的 A5](ledger/TECH-DEBT.md#a5)。
> 3. **2026-12-06 起图片和联网都已开放**，但形状仍由服务端定：图片只收 `data:` 内联图，
>    联网只能传 `webSearch: boolean`（工具由服务端注入）。原「只做纯文本」的边界已作废。
>    **但图片不落库**：`relay_chat_messages` 没有图片列，历史里只留 `[N 张图片]` 一行字，
>    重新打开的会话看不到图，模型也看不到。这是现状不是设计，见
>    [CHAT-IMAGES.md](CHAT-IMAGES.md)。
>
> 演变过程：2026-12-04 首稿是方案 A（派生 key + 内部 HTTP），当天否决，
> 原文与其他被否方案一起留在文末「被否掉的方案」里（有考古价值，别重复讨论）。
> V2 的来龙去脉（为什么从 localStorage 搬到服务端、硬删是谁的决定）
> 在 [HISTORY.md](ledger/HISTORY.md) 的「网页对话 V2」一条里。

> 相关：[限额模型](QUOTA.md)、[网站页面与接口](WEB.md)、[架构](ARCHITECTURE.md)、
> [踩坑记录](ledger/PITFALLS.md)、[金额结算](BILLING.md)。
>
> **和 [多上游资源池](future/MULTI-UPSTREAM.md) 的关系**：不冲突、可并行（那个还在草案阶段）。
> 网页对话改**请求进来时的鉴权入口**，资源池改**请求出去时的上游选择**。
> **硬约束只有一条：计费链路同一时间只能有一条线在改。**

## 要解决什么

现在所有用户都走 API：自己带 `sk-oly-*` 密钥去接客户端。但两类人接不了：

- **C 端用户不会配客户端**，拿到密钥也不知道往哪贴；
- 想「先在网页上试两下」的人，第一步就被挡在 API 之外。

结果是：**有账号、有额度、有钱可收，但没有入口**。
站长也少了一个「让他先聊两句、聊爽了自然会充」的转化点。

**目标只有一句：用户只需要有一个账号，登录就能聊。不用去 `/console` 生成密钥，
不用把任何东西粘贴到哪里。**

---

## 一句话方案（已实现）

**网页用户不在任何地方拥有密钥——因为整个网页调用路径上根本不生成、不存、不传密钥。**

网站自己的后端已经知道用户是谁（Cookie 会话），它直接拿这个身份去调**同一段转发逻辑**。
key 那一层是给站外客户端用的「身份凭证」；站内页面不经过它，也就不需要它。

实际的数据流（每个箭头都对应代码里的一行）：

```
用户登录（Cookie 会话，已有）
   ↓
浏览器 POST /api/chat { model, messages, stream, chatId? }    src/app/chat/api.ts
   ↓
① checkOrigin(headers)        Origin → Referer → Sec-Fetch-Site，全无则 403
② requireUser()               未登录 401
③ getWebModelWhitelist()      空 = 503（连 body 都不读）
④ 体积闸门 + validateChatBody()  纯文本 / 反多模态 / 反联网 / chatId 形状，不通过 400
⑤ injectDefaultSystemPrompt() 一条 system 都没有才注入（前端不拼）
⑥ trimHistory()               超预算从最老的裁，system 不动
   ↓
forward({ segs: ["v1","chat","completions"], keyId: null, userId },
        forwardReq,
        { rateKey: `relay:user:<userId>`, allowedModels: whitelist })
   ↓                                                  src/lib/forward.ts
限流 / 额度 / 上游密钥 / body 解析 / fetch / 记账，**原样全部生效**
   ↓
上游
   ↓
响应**原样透传**（SSE 流一个字节不动）+ 两个响应头
   x-chat-id         这一轮落库的会话 id（存库失败时**不带**）
   x-chat-truncated  被裁掉的历史条数（0 或省略 = 没裁）
   ↓
after()：把这一轮（user + assistant）写进 relay_chat_messages
```

**⑤ 必须在 ⑥ 之前，顺序是硬的**：`trimHistory` 的规则是「system 无条件保留且排在最前」，
先注入再裁 system 自然活下来；反过来会让 `sent_payload`（发送时快照）的顺序和真正发出去的**对不上**。

**为什么用响应头而不是在 SSE 里插一帧**：那会破坏「响应原样透传」这条从第一天就定死的规矩，
前端解析也多一个分支。

**和方案 A 的根本区别**：方案 A 是「后端现算一个 key，再 `fetch` 自己的域名把它传过去」。
这里的判断是：**既然是自己调自己，为什么要走 HTTP？既然不走 HTTP，为什么要造 key？**

---

## 为什么这条路是对的：key 的语义

项目现有的边界是「明文密钥从不到浏览器」（`relay_keys` 只存 sha256）。
这条边界**不是**「密钥必须存在」，而是「不要有一把用户能拿到、能带走、能贴去别处的长期凭证」。

`sk-oly-*` 存在的唯一理由是：**调用方在站外，站点认不出它，只能靠它自报身份。**

站内页面完全不是这个情况——Cookie 会话已经在自报身份了，而且这个身份
比 key 更强：它能被单点吊销（`session_version`）、有登录审计、有过期时间。

**再生成一个 key，就等于在会话之外又造了一份「能和会话做同样事情」的凭证**，
然后不得不为它设计有效期、随机 `jti`、独立密钥、校验分支、两路互斥、脏数据归一……
**这些全都只是为了解决「多造了一份凭证」这个自己制造的问题。**

不造，就一个都不用解决。

---

## 实际怎么做的

### 1. 转发核心搬到了 `src/lib/forward.ts`

`forward(identity, req, opts?)` 在 `forward.ts:264`。`identity` 是
`{ segs: string[], keyId: number | null, userId: number | null }`（`forward.ts:50`）。

搬的内容是原来 `handle()` 里 `extractToken` 之后的整段：
限流 → 额度闸门 → 上游选择 → body 解析 → fetch → 记账 → 返回。
**搬的是位置，不是逻辑**——注释都跟着原样搬过去了。

`src/app/[...path]/route.ts` 现在 193 行，只剩「认钥匙」：
`extractToken()`（`route.ts:110`）认 `sk-oly-*` / `RELAY_TOKEN`，认不出来时
OPTIONS 回 204、失败计数超限回 429、浏览器找网页回 404 HTML、其余 401，
认出来就 `forward({ segs, keyId, userId }, req)`——**不传 `opts`**。

> ⚠️ **搬家时一个字都没有「顺手优化」。** 那段注释里写满的都是以前记错钱修出来的：
> `include_usage` 强制注入（不信任客户端参数）、多格式 usage 解析、
> 估算占位、`invalidateSpent` 的时机、`after()` 里写库（防 Vercel 提前掐）、
> 502 也记一行、上游地址只进日志不进响应。**搬家 ≠ 重写。**

和原来相比**只有两处不同，都由 `opts` 控制**，不传 `opts` 时行为与旧 `handle()` 一字不差：

| `opts` 字段 | 位置 | 作用 |
| --- | --- | --- |
| `rateKey` | `forward.ts:280` | 限流桶名。不传时仍是 `keyId != null ? "relay:key:<id>" : "relay:global"` |
| `allowedModels` | `forward.ts:424` | 模型白名单。不传 = 不校验（API 入口保持老行为） |

用 `??` 而不是 `||`：传空串就是传了空串，不去猜调用方想要什么。

**验证**：`tests/forward-equivalence.test.ts`（54 条）钉住搬家前后等价，见文末验证清单 ②。

### 2. `/api/chat`：薄到不能再薄的适配层

文件 `src/app/api/chat/route.ts`（174 行）+ `src/app/api/chat/guard.ts`（287 行）。
纯判定逻辑全在 `guard.ts`，`route.ts` 只负责「取 → 判 → 转发」——
这样 `guard.ts` 能被纯 Node 直接 import 测试（`tests/api-chat-guard.test.ts`，75 条）。

实际顺序（`route.ts:56` 起，顺序是刻意的）：

| # | 步骤 | 位置 | 失败 |
| --- | --- | --- | --- |
| ① | `checkOrigin(headers)` | `route.ts:65` | 403 `请求来源不被接受` |
| ② | `requireUser()` | `route.ts:84` | 401 `未登录` |
| ③ | `getWebModelWhitelist()` | `route.ts:102` | 503 `网页对话暂未开放`（名单为空） |
| ④ | `req.clone().json()` + `validateChatBody()` | `route.ts:146/151` | 400（见下） |
| ⑤ | `forward(...)` | `route.ts:161` | 逐层转发出去 |

**CSRF 必须在鉴权之前**：跨站页面诱导发来的请求根本不该走到「查会话」那一步。

**③ 名字为空 = 关闭总开关**：503 的文案刻意不写「请联系管理员」——
普通用户看到那句会真的去问，而管理员未必知道自己在后台关了什么东西。

**④ 的 `req.clone()` 是必须的，不是保险措施**：`forward()` 内部会
`await req.arrayBuffer()` 把 body 原样读出来转发，而一个 `Request` 的 body 流
**只能读一次**。直接 `await req.json()` 会先把流读空，接着 forward 里读到
`TypeError: Body is unusable`（实测踩到）。`clone()` tee 出两条独立流：
校验用一条，转发用另一条。

**不做的事**（很重要，都在代码注释里写死了）：

- 不解析响应、不改响应形状。流式 SSE 原样透传给浏览器，`teeForUsage` 已经在里面工作了
- 不自己算 token、不自己算钱——**全部由 `forward()` 里那套记账逻辑完成**
- 不生成任何 key（`keyId` 恒为 `null`）、不走内部 HTTP、不删 body 里的字段
  （「只校验、不改造」：悄悄删字段会让前端排查时找不到自己发的东西去哪了）
- 不写 `relay_chats` 表（见「对话历史」）

只收 `POST`，其余方法一律 405。

### 3. 限流桶按账号：`relay:user:<userId>`

旧代码是 `hitRateLimitShared(keyId != null ? "relay:key:${keyId}" : "relay:global", ...)`。
网页路径下 `keyId` 恒为 null，**所有网页用户会挤进同一个 `relay:global`
（300 次/分钟全站共享），互相限流**。

实际做法是 `forward.ts:280` 加了 `opts.rateKey` 覆盖：

```ts
const rateBucket = opts?.rateKey ?? (keyId != null ? `relay:key:${keyId}` : "relay:global");
```

`/api/chat` 传的是 `relay:user:${user.id}`（`route.ts:164`）。
`relay:global` 只剩全局令牌（`RELAY_TOKEN`）在用，语义反而更清楚了。
**这是本次唯一触碰限流的改动**，API 路径的桶名与改之前一字不差。

### 4. CSRF：Cookie 鉴权唯一的新增风险面（四道）

`checkOrigin()` 在 `guard.ts:124`。拿请求自己的 host（**只认 `host`，不认 `x-forwarded-host`**，
取第一个逗号前那段）比对，**不新增任何环境变量**——
天然适配自定义域名、预览域名、本地调试，也不会多一个「忘配就全站不能聊天」的坑。

> **为什么只认 `host`**（2026-12-05 对抗复核后收紧）：原来写的是 `x-forwarded-host` 优先，
> 但那等于让「本站是谁」变成请求方可控的——让 `self` 可控就等于让这道校验失效。
> `Host` 是**受保护头**，浏览器页面里的脚本改不了，Vercel 会把它设成用户访问的真实域名。
> 复核实测原写法当前**不可利用**（跨站 `Origin` 由浏览器写死，要伪造得设自定义头 →
> 触发 CORS 预检 → `/api/chat` 没有 CORS 响应头 → 预检失败），
> 但那只是恰好被「没有 CORS 头」保住的，不是设计上安全。
> 将来若真有「前置代理改写 Host」的部署，正确做法是照 `clientIp.ts` 那样
> 只在 `x-relay-origin-key` 与库里密钥一致时才信 `x-forwarded-host`。

按顺序，**任一条能判定就按它判，判定不了才往下走**：

| # | 判据 | 放行条件 | 判不了时 |
| --- | --- | --- | --- |
| 1 | `Origin` | host 完全相同（只比 host，不比协议） | `Origin: null`（沙箱 iframe）→ 往下走 |
| 2 | `Referer` | host 完全相同 | 取不出 host → 往下走 |
| 3 | `Sec-Fetch-Site` | `same-origin` / `none` | 没有这个头 → 往下走 |
| 4 | 三者全无 | — | **403**（fail-closed） |

`cross-site` / `same-site` 一律拒——`same-site` 正是 Lax 挡不住的子域攻击。

**会话 Cookie 是 `SameSite=Lax`**（`src/lib/auth.ts`），跨站 POST 天然不带 Cookie，
但它**挡不住同站子域、插件、被注入的页面**，所以 Origin 校验仍然必做。

> ⚠️ 已知边界：能伪造 `Host` 的只有前置代理，浏览器页面伪造不了（`Host` 是受保护头）。
> 这一道要挡的是**浏览器被别的站诱导发请求**，不是「攻击者自己写脚本」——
> 后者本来就得先拿到会话 Cookie（HttpOnly，脚本读不到）。
> **另**：这条防线在 Cloudflare 前置下**只做过静态推演，没跑过真实跨站用例**
> （见「已知问题清单」D1）。

三道全无 → 403 的另一层含义：`/api/chat` **只服务站内页面**。非浏览器客户端
应该走 `/v1/*` + `sk-oly-*` 密钥那条正式 API 通道，不该从这个「免密钥」的口子进来
（它没有密钥，也就没有可以吊销的东西）。

### 5. 路径写死：`CHAT_SEGS = ["v1","chat","completions"]`

`guard.ts:299`。导出成常量只为让测试能断言「前端传了 path 也不会被用上」，
`chatSegs()`（`guard.ts:303`）每次返回新数组，调用方改不坏常量。

因为 `segs` 写死，网页版天然只能打对话接口，**不会变成「任意上游路径的代理」**。
这是安全边界，不是可选项。

模型名仍然来自请求体，所以白名单对网页版**同样适用**——
不能因为路径写死就以为安全了。

### 6. 模型白名单（成本闸门，fail-closed）

文件 `src/lib/modelWhitelist.ts`（237 行）。存储是 `relay_settings` 里
一条 key（`web_model_whitelist`）存一个 JSON 字符串数组，**不加密**——
模型名不是秘密，进 `SECRET_KEYS` 反而会让管理员读不出来。

**三级回退（`getWebModelWhitelist()`，`modelWhitelist.ts:165`），顺序不能乱**：

| 库里的状态 | 生效名单 |
| --- | --- |
| 配过（含空数组） | 库里的，**连空数组也算数**（= 主动关闭） |
| 没配过（返回 null） | `WEB_MODEL_WHITELIST_DEFAULT` 的 18 个试点模型 |
| 读库抛错 | `[]`（= 关闭） |

第 2 和第 3 的区别是有意的：**「没人配过」≠「读不出来」**。没人配过时用试点名单开张；
读不出来时宁可关掉——读不出配置往往意味着库在维护，这时可能连单价表也读不到，
那就是**按 0 计费**，等于白送。

**代码里内置的 18 个默认名单**（`modelWhitelist.ts:70`）：

| 系列 | 模型 |
| --- | --- |
| DeepSeek（主力：便宜 + 稳定） | `deepseek-v4-flash`、`deepseek-v4.1-flash`、`deepseek-v4-pro`、`deepseek-v4-pro-0813` |
| Kimi | `kimi-k3`、`kimi-k2.7-code` |
| GLM | `glm-5.3`、`glm-4.7`、`glm-5.3-flash` |
| MiniMax | `minimax-m3`、`minimax-m2.7` |
| Qwen | `qwen-max`、`qwen-3-235b-a22b-instruct-2507` |
| 文心 ERNIE | `ernie-5.1`、`ernie-4.5` |
| Claude（海外代表） | `claude-sonnet-5`、`claude-haiku-4-5`、`claude-sonnet-4-6` |

> 🚨 **~~这 18 个名字没有对上游验证过，不要当成「可用模型列表」看。~~**
> **2026-12-05 勘误：这句结论已被实测推翻。**
>
> 原文写「2026-12-05 上线当天实测 `deepseek-v4-flash` 每次都是 HTTP 400」——
> 那是把**一次偶发失败**当成了规律。当天经线上 `/api/chat` 打真实上游做了 34 次：
>
> | 模型 | 次数 | 结果 |
> | --- | --- | --- |
> | `deepseek-v4-flash` | 17 | 全 200，回答正常 |
> | `deepseek-v4.1-flash` | 8 | 全 200 |
> | `deepseek-v4-pro` / `kimi-k3` / `glm-5.3` / `claude-sonnet-5` | 各 3 | 全 200 |
>
> **这些名字上游是认的。** 那几条 400 的真实原因**至今未查明**，
> 因为 `relay_usage` **不保存上游响应正文**——没有证据能把「名字问题」和
> 「上游瞬时故障」区分开。真正的缺口是**观测能力**，不是数据。
> 详见 [TECH-DEBT.md 的 A5](ledger/TECH-DEBT.md#a5)。
>
> 挑选原则（当初的意图，供以后重配时参考）：
① 必须已在 `relay_pricing` 里配了单价；② 覆盖旗舰思考 / 日常快问 / 国内开源系 / 海外代表；
③ **避开 `*-free`**（单价 0 = 白送）；④ 避开 `coding-*` / `cc-*`（那是编辑器插件套餐型模型）。

> ⚠️ **改名单前必须查单价表**：`glm-5`、`qwen3-max`、`qwen4-max` 这些常见名字
> 在 `relay_pricing` 里**并不存在**。但**查了单价表还不够**——见下一条。

#### 模型名的可信度（**本项目目前最痛的缺口**）

**代码不验证「上游认不认这个模型名」。** 白名单里写什么就放行什么，指向上游去。

后果：名字填错时**不会有任何报错**，用户那边表现成一句「请求失败（HTTP 400）」，
排查只能靠翻 `relay_usage` 看 `status=400`，跟别的 400（比如请求体格式错）混在一起。
**上线当天就是这样翻的车**——18 个默认名字全是猜的，`deepseek-v4-flash` 直接 400。

**为什么会猜错（值得记住的坑）**：

- `relay_pricing`（单价表）是从 **llm24.net 人工抄的**，
  **不是**上游 `api.aihubmix.com` 的模型列表——`lib/priceSync.ts` 文件头本来就写着这句
  （「AIHubMix 官方 `/v1/models` 不返回价格，库里那 535 条是人工从 llm24.net 抄的」）。
- 于是「在单价表里有价」只证明了**我们会算这个模型的钱**，
  **没证明上游肯给我们这个模型**。两件事被当成了一件事。

**怎么查上游认过哪些名字**：

```sql
-- 历史上上游真正服务成功过的模型名（最可靠的依据）
select distinct model from relay_usage
 where status = 200 and model is not null order by model;
```

**以后加模型的正确顺序**（三者都要满足，缺一个都不行）：
1. **先确认上游可用**——最好真发一次请求，或查上面的 SQL；
2. **再确认单价表里有价且非零**——否则在限额上等于免费（白嫖通道）；
3. 最后才写进白名单。

> 这一版**没有做**自动验证。做成什么样有两个方向，都留到以后：
> ① 后台加一个「探测」按钮，逐个模型向上游发最小请求，把结果标在列表上；
> ② 定期拉上游 `/v1/models` 与本地对账，给出「名单里有但上游没有」的差异报告。
> 在这之前，**改名单等于盲改**，请务必先手工确认。

**判定规则 `isModelAllowed()`（`modelWhitelist.ts:261`）**：名单为空一律拒绝 →
`model` 不是有效字符串拒绝 → **精确匹配（区分大小写）**。
不做前缀 / 通配：`deepseek-*` 那种放行等于把整族模型都放出去，而单价表不一定覆盖全族。

**审核位置在 `forward.ts:424`**，刻意放在 body 解析出 `model` **之后**、
**一切读库与副作用之前**——拒绝时**不转发、不记账、不查额度、连库都不查**。
2026-12-05 这一版专门把 body 解析一路提上来就是为了这个：
谁要是把它挪到额度闸门之后，网页入口每拒绝一个白名单外的模型就会白跑一次
全表金额求和，那是攻击者最想触发的放大点。

#### 管理端：`web_models`

`GET/POST /api/admin/settings` 的 `web_models` 字段（`api/admin/settings/route.ts:94` 起的文件头有完整契约）：

```jsonc
// GET → settings.web_models
{
  "models":     string[],  // 当前生效的名单（已清洗 / 去重 / 截断）
  "configured": boolean,   // 库里配过没有
  "defaults":   string[]   // 代码里的试点默认名单（只读，给界面做「恢复默认」）
}
// POST { "web_models": string[] }  整份覆盖
```

**`configured: false` 时 `models` 非空是正常的**：那是回退到了试点默认名单。
也就是说「没配过」≠「关闭」，界面**不能**写成「configured 为 false 就禁用 / 显示为空」。
**要判断「现在是不是在关着」，看 `models` 是不是空。**

> ⚠️ **`web_models: []` 会被 400 拒掉**，这是有意的坑位防护。
> `setWebModelWhitelist([])`（`modelWhitelist.ts:237`）的行为是「删除这条配置」→
> 下次读回退到试点默认名单 → 结果上是**把对话重新打开**，正好和管理员
> 「清空 = 关闭」的直觉相反。
>
> - 想**恢复默认名单**：别传这个字段（或者把 `defaults` 原样传回来）；
> - 想**真的关闭**：配一个不可能命中的模型名（例如 `__disabled__`），
>   `isModelAllowed` 只做精确匹配，任何真实请求都过不了。

清洗后为空的（全是空串 / 数字 / 超长名）同样 400，情况跟空数组一样。
写入走 `setWebModelWhitelist()`，**不直接调 `setSetting`**：校验只留一份，
避免库里出现 `["", null, 123]` 这种脏值。

`getWebModelWhitelistState()`（`modelWhitelist.ts:191`）单独存在，就是为了区分
「配过」和「没配、正在吃默认值」——管理界面需要这个信息，而
`getWebModelWhitelist()` 在返回值上区分不了。

#### 前端：`GET /api/me/models`

`src/app/api/me/models/route.ts`（70 行）→ `200 { models: string[], open: boolean }`，
`open = models.length > 0`。

**名单为空时仍然回 200（不是 503）**：这个接口的语义是「读配置」，不是「开服务」；
返回空数组让前端能显示「对话未开放」的说明页，而不是一句报错。
真正的 503 在 `/api/chat` 上。

**保持白名单顺序**，不排序：名单里第一个就是前端默认选中的那个。
管理员想换默认模型，把想用的挪到第一行即可，不需要额外配置项。

这里**不用** `getWebModelWhitelistState()`：`configured` 是管理端才需要的信息，
普通用户知道了也只是让前端多一个不该由用户判断的分支。

> **现状**：`/admin` 设置页目前**还没有**消费 `web_models` 的界面
> （`grep web_models src/app/admin/` 无结果）。接口和兜底名单都已就绪，
> 管理员暂时只能直接调接口改。界面补上之前，生效的就是 18 个试点默认模型。

### 7. 能力范围（2026-12-06 更新：图片与联网已开放）

> ⚠️ **原「第一阶段只做纯文本」已作废。** 下面描述的是**现在**的入口校验，
> 全部落在 `guard.ts` 的 `validateChatBody()`
（`guard.ts:233`），**形状不对就主动拒绝，不透传给上游让它自己报错**。
>
> **安全边界（别当成「没做」）**：调用方自带 `tools` / `tool_choice` / `search` /
> `web_search` / `enable_search` / `extra_body` **仍然出现即拒**——工具必须由服务端注入，
> 联网只能传 `webSearch: boolean`。详见 [SECURITY.md](SECURITY.md)。

「透传给上游」看起来省事，实际上是三个问题：
① 上游的错误文案对普通用户不友好；② 这类请求在**上游报错之前**就已经进了
`forward()` 的记账路径，用户每试一次就多一条调用记录、多一次读库；
③ 联网工具会带来**额外上游计费和不可控延迟**，试点期成本必须可控。

规则（顺序有意义，先粗后细，第一条命中的就是回给前端的错误）：

| # | 规则 | 失败 |
| --- | --- | --- |
| 1 | 必须是 JSON **对象**（数组 / null / 字符串都不行） | 400 `invalid body` |
| 2 | **调用方自带工具字段即拒**：`tools` / `tool_choice` / `search` / `web_search` / `enable_search` / `extra_body`（联网请传 `webSearch: true`） | 400 `unsupported feature` |
| 3 | `model` 必须是非空字符串 | 400 `invalid model` |
| 4 | `messages` 必须是非空数组 | 400 `invalid messages` |
| 5 | `role` 只允许 `user` / `assistant` / `system` | 400 `unsupported role` |
| 6 | `content` 是 **string**，或 **只含 `text` + `image_url` 的数组**（图片只收 `data:` base64，png/jpeg/webp/gif，单张 4MB、每条 4 张、每次 6 张） | 400 `unsupported content`（detail 说明具体原因） |
| 7 | 其它字段（`temperature` / `stream` / `max_tokens` / `top_p` …）原样放行 | — |

几个刻意的取舍：

- **联网字段放在 model / messages 之前判**：前端发了联网字段时，第一句该听到的是
  「本阶段不支持联网」，而不是「你的 model 写错了」。
- **用 `in` 而不是 `body[k] !== undefined`**：`tools: []` / `search: false` 看起来无害，
  但只要以后有人加了「看这个字段就开功能」的 code path，这些「空值」就是现成的绕过口子。
  **字段在场 = 前端以为这里有这个功能 = 拒绝**。
- **`content` 用 `typeof !== "string"`，不是「是数组才拒」**：`[{type:"image_url"}]`、
  `[{type:"input_image"}]`、`[{type:"image"}]`、**连 `[{type:"text"}]` 也拒**；
  对象（Anthropic 风格的 content block）、数字、null、缺失同样拒。这一条一网打尽。
- **空串 `content` 放行**：「这一轮只发了张图、没写字」是前端自己的事，
  这里拦的是形状不是内容。
- **`messages` 里也要看 `role`**：第一阶段没有工具调用，出现 `tool` / `function`
  说明前端在发不该发的东西，该在入口拦掉，而不是让上游回一个用户看不懂的错。
- 本函数**只读不写**，返回的 `body` 就是传进来的那个对象，连 `stream_options`
  都由 `forward()` 去注入——那是计费正确性的一部分。

---

## 改动面（实际）

> 这张表记的是**首版落地时（2026-12-05 第一轮）**的改动面。
> **V2 又加的**：两张表 + 两个迁移、`chatStore.ts` / `chatLimits.ts` / `upstreamError.ts`、
> `api/me/chats` 两个路由、`Markdown.tsx`、`SiteMenu.tsx` 的会话列表，
> 以及 `/chat` 前端整体重写。逐步骤见下面「实施记录」的 V2 那几张表。

| 位置 | 改动 | 实际行数 |
| --- | --- | --- |
| `src/lib/forward.ts` | **新建**，从 `route.ts` 原样搬 `extractToken` 之后的逻辑 | 670 |
| `src/app/[...path]/route.ts` | `handle()` 瘦身成薄壳 | 193（原 622） |
| `src/app/api/chat/route.ts` | **新建**，会话 → 身份 → 调 `forward()` | 174 |
| `src/app/api/chat/guard.ts` | **新建**，CSRF + body 校验（纯函数，可以直接测） | 287 |
| `src/lib/modelWhitelist.ts` | **新建**，试点白名单 + 三级回退 | 237 |
| `src/app/api/me/models/route.ts` | **新建**，给前端读模型清单 | 70 |
| `src/lib/forward.ts` 的限流行 | `rateKey` / `allowedModels` 两个 `opts` | 2 处 |
| `src/app/api/admin/settings/route.ts` | `web_models` 读写 + 空数组 400 防护 | 约 80 |
| `src/app/chat/`（5 个文件） | **新建**对话页 | 1701 |
| `src/app/_components/SiteMenu.tsx` | 加「对话」入口 | 1 处 |
| `src/lib/usage.ts` | `?source=web` 筛选 + 统计翻页 | 见下 |
| `src/app/dashboard/KeyFilter.tsx` | 密钥筛选器加「网页版（无密钥）」一档 | 见下 |
| `vercel.json` | `/api/chat` 声明 `maxDuration: 300` | 3 行 |
| 数据库 | **当时没改**；V2 新增 `relay_chats` / `relay_chat_messages` 两张表（迁移 `20261215`）和 `relay_usage.error_body` 一列（`20261216`） | — |
| 环境变量 | **没新增**（首版和 V2 都没有） | — |

**和草案（方案 A）对比，被删掉的东西**：

- ❌ `deriveWebKey` / `verifyWebKey` 两个函数 + `WEB_KEY_SECRET` 环境变量
- ❌ `looksLikeKey` 的新分支、`extractToken` 的改动（`extractToken` 只保留了原样）
- ❌ 内部 HTTP `fetch`（以及它的 Host 匹配 / 超时 / 多实例一致性三个待验证项）
- ❌ 「派生 key 与手工 key 两条路互不相通」这条必须靠测试钉死的约束
- ❌ 合成负数 `keyId` 及其脏数据归一

---

## 对话历史：服务端存储

> **2026-12-05 V2 改造完成。** 之前历史存在浏览器 `localStorage`（键 `relay-chat-history-v1`），
> 那批数据按用户拍板**直接丢弃、不迁移**——旧键的读写代码已经删掉，
> 挂载时还会主动 `removeItem` 清掉浏览器里的残留。
> 完整的设计取舍、安全分析见 [TECH-DEBT.md 的 A3](ledger/TECH-DEBT.md#a3)；
> 为什么改、迁移要跑什么见 [HISTORY.md](ledger/HISTORY.md) 的「网页对话 V2」。

**当前实际做法**：

- **每轮把整个 `messages[]` 发上去（全量重发）**，后端转发是无状态的——
  会话 id 只是「往哪个会话里记」，不参与上下文拼接。上下文由前端从服务端读出历史后一并发上。
- **消息存两张表**（`chatStore.ts` 读写）：

  | 表 | 关键列 | 说明 |
  | --- | --- | --- |
  | `relay_chats` | `id, user_id, title, model, created_at, updated_at, deleted_at` | 会话；`deleted_at` **代码不读不写**（硬删） |
  | `relay_chat_messages` | `chat_id, seq, role, content, sent_payload(jsonb), created_at` | `sent_payload` 是**发送时快照**，只写在 user 行 |

- 归到 `user_id` 名下：换设备、换浏览器、清缓存都还在；两个标签页不再互相覆盖。
- `(chat_id, seq)` 唯一，`seq` = 会话内「当前最大 + 1」，**不用时间戳**（同毫秒会乱序）。
- 建表迁移 `20261215_relay_chats.sql`；RLS 开启、零 policy、`anon`/`authenticated` 显式 revoke，
  应用只走 service_role。

**前端这边**：

- 新建会话走 `POST /api/me/chats` 立刻拿 id；第一轮若还没 id 就省略 `chatId`，
  靠响应头 `x-chat-id` 换真 id。
- 存库失败时响应**不带** `x-chat-id`，前端提示「这一轮没存上，刷新后会消失」，
  但**不打断对话**——丢了记录比丢了回答要好收拾得多。

### 多会话与硬删

- **会话列表并在站点抽屉 `SiteMenu` 里，不是独立侧边栏。**
  手机只有一层可滑，抽屉里再套一个侧边栏会出现「抽屉套抽屉」，手指分不清划哪个。
  桌面端 ≥900px 时抽屉固定展开，**同一份 DOM 只切样式**，没有两套组件。
- **地址栏是唯一真源**：`?chat=N` 打开某个会话、`?new=1` 开新对话、无参数打开最近一条。
  切换会话后 `replaceState` 对齐地址，刷新能回到同一段对话。
  注意是 `replaceState` 不是 `pushState`——切换会话不该在浏览器历史里留一堆条目。
- **拉列表的时机**：只在「抽屉打开 + 当前在 `/chat` + 缓存为空」时拉；其它页面一次请求都不发。
  `SiteMenu` 挂在根布局、切页不卸载，所以缓存整个会话期复用。
- **列表变了怎么同步**：收到 `relay:chat-changed` 事件带 title 就地改那一条，
  不带 title 则置空缓存、下次重拉。
- **地址栏只有一个 owner：对话页的 `replaceUrl()`**。抽屉**不碰** `history`——
  以前两处都写会打架，最后停在哪个 URL 取决于谁先跑（见 [PITFALLS.md](ledger/PITFALLS.md)）。
- **删除是硬删**：连消息一起真删，**无回收站、无转储**（用户 2026-12-05 明确要求）。
  - 前端**二次确认**：第一次点垃圾桶 → 整行换红底「删除后无法恢复，确定？」，
    第二次才真删；4 秒不动或关抽屉自动收回。
  - **删除接口的 404 当「已经没了」按成功处理**——本地状态照样清掉，用户不会卡在一个删不掉的条目上。
  - 成功后 `relay:chat-deleted` **无条件派发**，只表示「这个 id 没了」；
    **「删的是不是当前会话」由对话页用 `chatIdRef` 自己判断**（判定通过才清空界面并 `replaceUrl(null)`）。
    为什么不能由抽屉判断：抽屉的 `activeChat` 只在挂载时读一次地址栏，靠事件增量更新，
    **可能过时**——过时会导致删了当前会话却不通知，用户接着发消息带一个已删的 id、
    这一轮**静默不落库**。详见 [PITFALLS.md](ledger/PITFALLS.md) 的「跨组件事件别拿自己那份状态当派发条件」。
  - 列表超过 200 条时提示「**还有更早的对话，在对话页里翻**」——**不报具体条数**，
    因为超出的部分拿不到真实数量，报数会低报。
  - 为什么真删不软删、内部怎么保证删干净：见 [PITFALLS.md](ledger/PITFALLS.md) 的「硬删没有后悔药」。
- **接口语义**（不在这里重复字段表，只记边界）：
  - 「不存在」「不是你的」「id 不合法」**一律 404，响应逐字节一致**——区分等于泄露 id 是否存在；
  - id 只认 `/^[1-9]\d*$/`（**无前导零**）且不超安全整数，其余 404。
    **这是刻意的取舍**：路径参数是字符串标识符不是数值，放行 `000012` 和 `12` 会让同一个会话
    有两条 URL，日志 / 缓存 / 审计里的 id 写法会分裂；前端永远发 `String(chat.id)`，
    放行不带来任何用户价值；
  - **列表最多 200 条**（`chatStore.LIST_LIMIT`，不是接口参数），超出静默截断、**没有分页**。
- **`POST /api/me/chats` 返回的 `created_at` / `updated_at` 是应用进程时间，只能当占位**；
  `GET` 列表回的是库里的真值。**要排序就用 GET 回来的那份**，别拿 POST 的时间排。
- **`POST` 的 `model` 是便利字段，不校验白名单**；真正的白名单在 `/api/chat` 那一道。
- **手机端删除键常显、桌面端悬停显示**：抽屉窄，34px 常显不挤；
  而长按在手机上容易和滚动手势冲突，做成常显反而更稳。

### 上下文与默认 system prompt

- **默认 system prompt 由服务端注入**：`chatLimits.ts` 的 `DEFAULT_SYSTEM_PROMPT` +
  `injectDefaultSystemPrompt()`。**前端不拼 system**，改文案只改这一个常量、不发版前端。
- **只在一条 `role === "system"` 都没有时才注入**；前端已经给了 system 就用前端的，
  **不覆盖、不加双份**。
- **注入在裁剪之前**（顺序第 ⑤ → ⑥ 步）：`trimHistory` 会无条件保留 system 并放最前面，
  先注入再裁它自然活下来，`sent_payload` 的顺序也和真正发出去的一致。
- **文案刻意不承诺做不到的事**：是中文，不提联网 / 搜索 / 图片 / 多模态 / 工具调用
  （第一阶段本来就不支持），也不写模型名（换模型时那句话不能变成假话）。有测试钉着。
  **文案原文只在 `chatLimits.ts` 那个常量里，本文不抄**——抄一份就会过期。
- **前端主动剔掉 system**：`buildOutgoing()` 发请求前剔掉所有 system（前端不发），
  `normalizeStoredMessages()` 读回来的消息也跳过 system（界面不显示）。两条都有测试钉住。
- **`sent_payload` 里包含这条 system**——快照存的是**最终发出去的内容**。

### 裁剪上限

- `MAX_HISTORY_MESSAGES = 40`（约 20 轮问答）、`MAX_HISTORY_CHARS = 40_000`，**两个都生效**，
  先到哪个算哪个。数字只在 `chatLimits.ts` 定义一处。
- 从**最老的**开始裁；**system 无条件保留**；**至少保留最新那条**（哪怕单条就超预算）。
- 裁了就通过响应头 `x-chat-truncated` 告诉前端，界面显示「前面的对话被裁掉了 N 条」——
  **必须告诉**，否则用户会以为 AI 失忆。
- 这是「条数 / 字符」上限，**不是 token 预算**：不同模型分词不同，同样的字符数可能差一倍。
  真正的 token 预算还没做，见 [TECH-DEBT.md 的 E2](ledger/TECH-DEBT.md#e2)。


## 用量怎么区分网页版 / API

`relay_usage.key_id = null` 的就是网页版。这个维度本来就存在（「老记录没有 key_id」
那套处理），**不需要迁移，没有加 `source` 列**。

> 注意：`key_id` 为 null 之后，`/console` 里「按密钥筛选」会把网页版用量归到「无密钥」组。
> 这是**预期行为**，不是 bug——但它同时暴露了一个真漏洞，见下方验证清单 ③。

### 展示侧的实际改动

| 位置 | 改动 |
| --- | --- |
| `src/lib/usage.ts:65` `buildScope()` | 多接一个 `source` 参数；`source=web` 与 `key_id` **互斥**（并存 400），非 `web` 值 400 |
| `src/lib/usage.ts:130` `scopeFilterIds()` | `source === "web"` → `{ column: "key_id", value: null }`；**普通用户再 AND 一个 `user_id`** |
| `src/lib/usage.ts:166` `applyUsageScope()` | `value == null` 走 `.is("key_id", null)`（写成 `eq("key_id", null)` 生成 `key_id=eq.null`，**一条都匹配不上，静默空结果**），之后再 `.eq("user_id", ...)` 叠加 |
| `src/app/dashboard/KeyFilter.tsx` | 下拉加「网页版（无密钥）」一档，选中后地址栏 `?source=web` |

**普通用户必须再 AND 一个 `user_id`**（`usage.ts:130` 的注释）：
线上 `relay_usage` 里 `key_id is null` 的行共 76 条，其中 **64 条是全局令牌时代的老记录**
（`key_id` 和 `user_id` 都是 null）。只按 `key_id is null` 筛，普通用户会看到这 64 条
**不属于他的**记录——这是新引入的越权。

为什么不能干脆改成按 `user_id` 筛：那样「网页版」就等于「全部」（该账号所有记录都有
`user_id`），筛选器形同虚设。所以是「主条件 is null + AND user_id」的复合。
**管理员不加 `andUser`**：他本来就该看全部，包括那些分不清是谁的老记录。

`applyUsageScope` 里两个条件**必须按顺序都挂上再返回**——Supabase 的构造器是链式不可变的，
`return q.is(...)` 之后就再没有机会补第二个条件了。

### 统计截断修复：`.limit(5000)` → 翻页到底

`usage.ts:372` 的 `fetchStatsRows()`（`loadStats()` 在 `usage.ts:398` 调它）。
旧代码 `.limit(5000)` 在 Supabase/PostgREST 的 `max-rows = 1000` 下
**实际最多拿回 1000 行，超出静默丢弃**——调用次数 / token / 金额全部偏小，一点报错都没有。
只影响图表，**不参与计费**。

网页版是「低频但持久」的流量，单个账号 7 天超过 1000 次并不难，
这个坑会从「理论上的」变成「日常会遇到的」。现在照 `quota.ts` 的 `sumCostPages` 翻页到底：

- 结束条件用「这一页是空」，**不是「这页不满 PAGE_SIZE」**——不依赖 `max-rows` 的具体值；
- 前进量按**实际拿到的行数**走，不写死 `from += PAGE_SIZE`（否则 `max-rows` 比
  `PAGE_SIZE` 小时会跳过中间一段）；
- 排序 `created_at desc, id desc`（id 兜底保证同秒记录稳定），翻页不重不漏；
- 防御上限 `STATS_HARD_CAP = 200_000`，到顶**记一行日志**（不静默给个错数）。

---

## 用户实际看到的样子

> 这段只是索引，完整的「页面总览」在 [WEB.md](WEB.md)。两边不重复写。

- **入口**：站点导航「对话」（`SiteMenu.tsx`，放在「用量信息」前面）；未登录打开 `/chat` →
  **服务端** redirect 到 `/login?next=%2Fchat`（不是前端跳转兜底）
- **登录后**：左边抽屉里是会话列表，主区域顶部是会话标题 + 额度条，中间是消息列表，
  底部是输入框。**模型选择在页面底部、输入框下方**，顶部只留会话标题——
  这是用户 2026-12-05 明确的布局要求（选模型是低频操作，不该占顶部最显眼的位置）。
  2026-12-06 改成**圆形「+」+ 模型胶囊**、32px 高（用户给的样式参考），
  不再是整行铺满的原生下拉——手机上 `<select>` 强制系统外观，做不出圆角胶囊。
  「+」展开吸底面板：**上传图片（可用，2026-12-06 补完前端）/ 联网搜索（可用）**
  + 模型清单。胶囊显示**短名**（`deepseek-v4.1-flash` → `V4.1 Flash` + 「不思考」标签），
  **显示名只影响文案，发出去的永远是原始 model 值**（A6 那类事故的防线）
- **消息渲染**：assistant 消息渲染 Markdown（表格 / 代码块 / 列表），代码块带语法高亮、
  横向滚动；**用户自己的输入按纯文本显示**（不然发个 `*星号*` 就变斜体）
- **额度显示**：页面常驻「已用 $x / 限额 $y」+ 进度条（`ChatClient.tsx` 的 `QuotaBar`），
  读不到（含统计未启用）就**整块不显示，不显示假数据**
- **超限额时**：`forward()` 回 402，前端**照抄** `detail`（那句话里带着已用 / 限额的具体金额），
  下面挂一个去 `/orders` 的链接。402 有三种（没分配额度 / 已用完 / 额度状态读不到），
  前端抄一遍只会抄歪，所以直接显示后端那句
- **接口报 503**（名单为空 / 上游密钥没配）→「网页对话暂未开放」
- **模型选择**：只有白名单里那 18 个，不做 500 模型全量下拉。
  选过的模型会被记住（`relay-chat-model-v1`），下次打开还是它。
  `phase === "loading"` 时整页只显示「加载中…」，**下拉框根本不出现**——
  不会出现「先闪一下 DeepSeek 再跳回 Claude」
- **会话被裁 / 没存上**：被裁时气泡上方显示「前面的对话被裁掉了 N 条」；
  这一轮没存上时提示「这一轮没存上，刷新后会消失」，但**不打断对话**

前端页面结构：服务端组件（`page.tsx`）只做「认人 + 注入样式」，
数据由浏览器 fetch 后端接口拿，避免服务端组件再去调自己的 API。
`styles.ts` 的类名走 `ch-` 前缀，不往多处共用的 `_components/styles.ts` 里塞。

**明确没有的东西**（不留占位、不写「功能开发中」）：
附件、语音、重新生成、编辑消息、导出、搜索历史会话。
（联网搜索和图片都有，但**图片只在当前会话页面活着**——见前面「现在还有什么不行」第 1 条。）

---

## 坑（动手时必须先看）

1. **别新写一套计费。** 任何「看起来顺手」的独立调用逻辑都要警惕——
   `include_usage` 强制注入、多格式解析、估算占位、`invalidateSpent`
   全部是「以前记错钱」修出来的。**必须走 `forward()`。**
2. **搬家 ≠ 重写。** `forward.ts` 里每一条注释都对应一次事故。
   任何「顺手优化」都要单独一个提交，并且有测试兜底——混在一起出了账错，不知道是哪边的问题。
3. **`segs` 不能由前端决定。** `/api/chat` 里写死 `["v1","chat","completions"]`。
   让前端传路径 = 把站点变成任意路径的开放代理。
4. **限流桶必须按账号。** 不改的话所有网页用户共享 `relay:global`
   （300 次/分钟全站共享），用户一多就互相限流，而且很难查。
5. **CSRF 是 Cookie 鉴权的固有问题**，Origin 校验必做。会话 Cookie 虽是 `Lax`，
   但它挡不住同站子域和插件。
6. **`req.clone()` 只做一次，且在向前读之前。** 忘了会得到
   `Body is unusable: Body has already been read`（实测踩到）。
7. **`spentByUser` 有 2 秒缓存**，走 `forward()` 就自动有 `invalidateSpent`，**别绕过**。
8. **Vercel Hobby 函数上限 5 分钟**，`/api/chat` 也要 `maxDuration = 300`
   （`vercel.json` 里也声明了一份）。注意 `/api/chat` → `forward()` 是**同一次调用的
   内部函数**，不是两次请求，所以**不叠加超时**——这正是不走内部 HTTP 的好处之一。
9. **流式响应**：`teeForUsage` 已经处理「嗅探 usage + 原样透传」，
   前端**不要**另外解析一遍，更不要改变响应形状。
10. **`include_usage` 强制注入只对 `/v1/chat/completions` 生效**。
    网页版走的就是这条主路径，**正好覆盖**——这也是把 `segs` 写死的好处。
11. **改白名单前先查单价表。** 名字写错不报错，只是模型调不通（见上）。
12. **`web_models: []` 不是「关闭」而是「恢复默认（全开）」。** 管理端已 400 拦掉，
    但任何直接调 `setSetting` 的脚本绕得过——写库前必须先过 `setWebModelWhitelist()`。
13. **白名单判定必须在额度闸门之前。** 挪到后面会让每次拒绝都白跑一次全表金额求和。
14. **`npx tsc --noEmit` 和 `npm test` 在每次提交前都要跑**（当前全绿，条数以实际输出为准）。
15. **流式渲染不要每个 delta 一次 `setState`。** 一个 800 字的回答就是 800 次渲染，
    而 React 18 的自动批处理**合并不了**跨网络 chunk 的更新（它们不在同一事件循环里）。
    现在走 `DeltaBuffer`：`requestAnimationFrame` 攒增量、一帧最多一次 `onCommit`；
    气泡是 `memo` 的，滚动也在 rAF 里合并。
    **`STALL_MS = 2000` 的兜底不能删**——后台标签页 rAF 不跑，没有它切回前台会看到回答卡住不动。

    **上游不是逐 token 推的**（2026-12-05 用 Playwright 在线上实测原始 SSE）：
    `deepseek-v4-flash` 整段一个 chunk、`deepseek-v4.1-flash` 单块 17KB、
    `glm-5.3` 单块 35KB。所以光合并 setState 只会变成「隔一会儿蹦一大段」。
    因此外面再套一层 `TypewriterBuffer`：把已收到的字**按帧匀速吐**，
    默认 1 字/帧（≈60 字/秒）；积压超过 200 字时加速到 6 字/帧（≈360 字/秒），
    **但始终逐帧、不会一次吐完**。视觉上才是连续的打字机效果。
    停止 / 流结束一律 `flush()`，不能还在假播。
16. **Markdown 只渲 assistant 消息，且必须走 AST 渲染。** 用 `react-markdown` + `skipHtml`，
    **零 `dangerouslySetInnerHTML`**——模型输出是不可信输入，能输出 `<img onerror=...>`。
    用户自己的输入保持纯文本。以后要加数学公式之类扩展，也**不许**换成「转 HTML 字符串」那条路。
17. **高亮的顺序和阈值不能随手调**：`sanitize → 跳过超大块 → highlight`；
    sanitize 白名单只放行 `hljs` / `hljs-*` / `language-*` / `no-highlight`（**正则，不是任意 className**）。
    超 `MAX_HIGHLIGHT_CODE_CHARS = 4096` 的块不高亮、超 `MAX_MARKDOWN_CHARS = 20000` 的整条退回纯文本。
    **不要开 `detect: true`**：`highlightAuto` 在中文注释 / 短片段上会猜错，长块还会掉帧。
    高亮主题写在 `styles.ts` 里，**不引外部 CSS**（多一个外链 = 多一次首屏阻塞）。
18. **`react-markdown` 需要 `remark-gfm`**，没有它表格不解析——这是那个「表格显示成一行竖线」的来源。
19. **给流式响应加响应头，不能 `res.clone()` 再包一层**，必须
    `new Response(res.body, { status, headers })`。`clone()` 是「一条流分成两半」，
    两个 Response 各持一半，谁先被 GC 谁的流就断。见 [PITFALLS.md](ledger/PITFALLS.md)。
20. **裁剪完 body 必须删掉 `content-length`。** 裁剪改变了 body 长度，留着会让
    `forward()` 的体积闸门把本该能过的大请求仍判 413，等于白裁；而且 fetch 可能因长度不符报错。
21. **`injectDefaultSystemPrompt()` 必须在 `trimHistory()` 之前。** 反过来 `sent_payload`
    的顺序会和真正发出去的对不上，而快照存在的意义就是「能一字不差重建那次请求」。
22. **硬删没有后悔药。** 删会话必须显式先删消息再删会话（不靠级联），
    `deleted_at` 不读不写。原因见 [PITFALLS.md](ledger/PITFALLS.md) 的「硬删没有后悔药」。
23. **源码守卫测试要先剥注释再扫。** 用整份源码跑 `assert.match` 时，注释里的说明文字
    会被当成代码（实测假红两次：注释里写 `adminClient()`、`.from(`）。见 [PITFALLS.md](ledger/PITFALLS.md)。

---

## 实施记录

实际按下面这个顺序做的。**搬家（第 2 步）和新入口（第 4 步）刻意分开**，
转发出了问题才分得清是「搬家搬坏了」还是「新入口写错了」。

| # | 步骤 | 实际产出 | 备注 |
| --- | --- | --- | --- |
| 0 | **只读调研** | 查清 `relay_pricing` 覆盖率 + 会话 Cookie 的 `SameSite` | 没找到现成的「模型 → 单价」白名单，于是决定**自己建一个**（`modelWhitelist.ts`）；Cookie 是 `Lax`，所以 CSRF 要做但不能只靠它 |
| 1 | **定契约** | `guard.ts` 的纯函数签名 + `ForwardOptions` 两个 `opts` 字段 + `tests/api-chat-guard.test.ts` | 先把「拒绝什么、怎么拒」钉成测试，再写实现。`guard.ts` 零依赖，能被纯 Node 直接 import |
| 2 | **forward 搬家** | `src/lib/forward.ts`（670 行新建）+ `route.ts` 瘦身到 193 行 + `tests/forward-equivalence.test.ts`（54 条） | **纯重构，一行逻辑没重写**。与原来只有 `rateKey` / `allowedModels` 两处不同，都由 `opts` 控制，不传时行为一字不差 |
| 3 | **用量展示修复** | `usage.ts` 的 `source=web` + 翻页到底；`KeyFilter.tsx` 加一档；`tests/usage-scope.test.ts` 补 33 条 | **任务顺序上和网页对话拆开了**，因为它是已存在的 bug，两条方案都受益，所以排在前面。这一步踩到 `key_id is null` 的越权（64 条老记录），当场补了 `andUser` |
| 4 | **`/api/chat`** | `api/chat/route.ts` + `guard.ts` 接线 + `vercel.json` | 路径写死、限流桶改 `relay:user:<id>`、`keyId: null` 直接喂给 `forward()` |
| 5 | **`/chat` 页面** | 5 个文件 1701 行 + `SiteMenu.tsx` 入口 + `/api/me/models` | 纯前端 + 一个只读接口；**当时**历史用 `localStorage`（V2 已换掉） |
| 6 | **文档** | 本文 + `docs/future/README.md` 同步 | 从 `docs/future/` 移到 `docs/`——它不再是「未来的方案」 |

**V2（2026-12-05，同日改造）**——顺序是刻意的：

| # | 步骤 | 实际产出 | 备注 |
| --- | --- | --- | --- |
| 7 | **先补观测** | `relay_usage.error_body` + `20261216` + `upstreamError.ts` + `forward.ts` 的 `readUpstreamErrorBody()` | 没有它，下次再出 400 只能猜——这正是 A5 当初结论被推翻的原因 |
| 8 | **服务端存储** | `20261215`（两张表）+ `chatStore.ts` + `20261215` 的 RLS / revoke | 越权红线写进文件头：`user_id` 必须是查询条件，不是事后比对 |
| 9 | **会话接口** | `api/me/chats` 两个路由 + `guard.ts` 解析 `chatId` | 「不存在 / 不是你的 / id 不合法」同一个 404，逐字节一致 |
| 10 | **A4 流式卡顿** | `DeltaBuffer` + `memo(MessageBubble)` + rAF 合并滚动 | **必须先做 A4 再上 Markdown**，否则每帧全量重解析只会更卡 |
| 11 | **E1 Markdown + 代码高亮** | `Markdown.tsx` + `rehype-highlight` + `remark-gfm` + `styles.ts` 的 `.hljs-*` | AST 渲染，零 `dangerouslySetInnerHTML`；只渲 assistant |
| 12 | **系统提示 / 裁剪** | `chatLimits.ts` 的 `DEFAULT_SYSTEM_PROMPT` / `injectDefaultSystemPrompt` / `trimHistory` | 注入必须在裁剪之前（顺序见「数据流」） |
| 13 | **前端接线** | `ChatClient.tsx` 重写 + 抽屉里的会话列表 + 模型记忆 `relay-chat-model-v1` | 模型下拉挪到底部；删除二次确认；硬删 |

> 为什么第 10 步不在第 11 步之后：这不是偏好排序。流式时每帧全量重解析 Markdown
> 会把这个渲染节奏放大成「越回答越卡」，先修渲染节奏再上解析器，才是正确的先后。

**和草案「落地顺序（建议）」的差异**：

- 草案第 1 步说「先查单价表覆盖率和 `:model` 有没有白名单」。**实际查下来发现是空的**，
  所以第 1 步的产出不是一份名单，而是 `modelWhitelist.ts` 这个模块本身——
  调研结论直接改写了设计：白名单必须是**代码兜底 + 可配置**的两层，
  而不是「查完配一下」。
- 草案说「第 2 步和第 3 步必须分开提交」。实际执行了这条：**搬家**和**新入口**是两个独立的提交。
- 草案没写「用量展示修复」这一步的位置。实际它在搬家之前就做完了（见上表第 3 行）。
- **草案「`docs/WEB.md` 登记」这一步已经做完了**（那条任务落地的）：`/chat` 进了「页面总览」，
  `/api/stats`、`/api/calls` 的 `&source=web` 进了「接口一览」，记录页「网页版」标签也写了。
  本文因此**不再重复描述「用户看到什么」**，只讲设计和坑（两边的分工写在文件头）。

---

## 接口契约（前端和后端必须以这份为准）

统一约定：全部要求登录（`requireApiUser`）；错误体一律 `{ error, detail? }`；
**「不存在」和「不是你的」一律回 404，不许区分**（区分等于泄露 id 是否存在）。

### 3.1 `GET /api/me/chats`

列表，按 `updated_at desc, id desc`，最多 200 条。

```jsonc
200 → { "chats": [
  { "id": 12, "title": "帮我看看这段报错", "model": "claude-sonnet-5",
    "created_at": "2026-12-05T09:00:00Z", "updated_at": "2026-12-05T09:05:00Z" }
] }
401 → { error: "未登录" }
500 → { error: "读取对话列表失败" }
```

### 3.2 `POST /api/me/chats`

新建一个空会话。请求体 `{ "model": string | null }`（可省略）。
响应 `201 { "chat": { id, title: "新对话", model, created_at, updated_at } }`。
> 实际用不到可以不做——`/api/chat` 在第一轮时会自动建会话（见 3.6）。
> **本版要求做**，因为前端「新建对话」希望立刻拿到 id 而不必先发一条消息。

### 3.3 `GET /api/me/chats/[id]`

```jsonc
200 → { "chat": { id, title, model, created_at, updated_at,
                  "messages": [ { "seq": 1, "role": "user", "content": "...",
                                  "sent_payload": ..., "created_at": "..." } ] } }
404 → { error: "会话不存在" }        // 不存在 / 不是你的，同一个响应
500 → { error: "读取会话失败" }
```

### 3.4 `[id]` 的解析规则（实现定稿，按这个写文档）

路径参数只认 **`/^[1-9]\d*$/`**，且不超过 `Number.MAX_SAFE_INTEGER`：
- `12` → 正常
- `000012`（前导零）、`0`、`-1`、`1e3`、`0x10`、` 12 `、`9007199254740993` → **一律 404**

理由：路径参数是**字符串**，「是不是正整数」必须先定义解析规则，而每种额外写法都是
「同一个 id 的第二条路径」。放行它们不增加用户价值（前端永远发 `String(chat.id)`），
只给探测面多加分支。**不要为了「宽容」把它改宽。**

### 3.5 `DELETE /api/me/chats/[id]`

**硬删**，连同全部消息。成功 `200 { "ok": true }`，并写一条审计 `chat.delete`。

```jsonc
404 → { error: "会话不存在" }
500 → { error: "删除会话失败" }
```

> 幂等性：删第二次会得到 404（因为记录真的没了）。前端据此把本地状态也删掉。

### 3.6 `POST /api/chat`（**已有接口，只扩不破**）

请求体在原来 `{ model, messages, stream }` 基础上**新增两个可选字段**：

```jsonc
{
  "model": "deepseek-v4-flash",
  "messages": [ { "role": "user", "content": "..." } ],   // 仍必须是完整的「这一轮」消息
  "stream": true,
  "chatId": 12        // 可选。省略/为 null = 新建会话（第一轮）
}
```

响应：**SSE 流原样透传，不做任何包装**（不要改这个！）。前端唯一的额外信息来源是
**响应头**：

| 头 | 说明 |
| --- | --- |
| `x-chat-id` | 这一轮落库的会话 id。**第一轮前端靠它把临时会话换成真 id**。存库失败时**不带这个头**（前端据此显示「这轮没存上」）。 |
| `x-chat-truncated` | 被裁掉的历史条数，`0` 或省略 = 没裁。前端据此显示「前面的对话被裁掉了 N 条」。 |

> 为什么不用 SSE 里插一个自定义帧：那会破坏「响应原样透传」这条从第一天就定死的规矩，
> 前端解析也会多一个分支。响应头没有这些问题。
> ⚠️ `forward()` 现在返回的 Response 不能直接加头——**必须**改成
> `new Response(res.body, { status, headers })` 复制一份，并在流式路径上保留
> `res.body` 不动（body 是流，不能读）。

### 3.7 `GET /api/me/models`（不变）

## 已知边界（已决定接受，不要当 bug 修）

1. **会话列表最多 200 条**（`chatStore.LIST_LIMIT`），超出静默截断、不分页。
   单账号超过 200 个会话时侧边栏看不全——出现真实用户再说，别提前做分页。
2. **`POST /api/me/chats` 返回的 `created_at` / `updated_at` 是应用进程的 `now()`**，
   不是数据库里的值。前端**不得**拿它做「是否已同步」之类的判断；
   下次 `GET` 列表时会被库里的真值覆盖。
3. **删除是硬删、没有转储**：用户 2026-12-05 的决定，不是遗漏。
   `relay_chats.deleted_at` 列存在但代码不读不写。
4. **审计 `chat.delete` 只记会话 id**，不记标题不记内容——否则硬删就是自欺欺人。
   审计写库失败不影响删除结果（`logAudit` 内部吞异常）。

---

## 已知问题清单 → 已迁入 TECH-DEBT.md

> 本节原来按 A/B/C/D 四档列了 2026-12-05 收尾时的全部已知问题。
> **现在全文在 [TECH-DEBT.md](ledger/TECH-DEBT.md)**，编号对应关系：

| 原编号 | 内容 | 现在在哪 |
| --- | --- | --- |
| A1 | 白名单模型名上游不认（实测 400） | [TECH-DEBT.md A5](ledger/TECH-DEBT.md#a5) |
| A2 / A3 | 不验证模型名可用性 / 管理端不做校验 | [TECH-DEBT.md A5](ledger/TECH-DEBT.md#a5) 的「配套缺失」 |
| — | **刷新后模型选择丢失、显示与实际发送不一致**（2026-12-05 用户报告） | [TECH-DEBT.md A6](ledger/TECH-DEBT.md#a6) |
| B1 / B2 / B3 | ~~不支持联网搜索 / 图片~~ | ◐ **联网已做**（2026-12-06）；**图片只做了发送和当轮显示，历史不存** → [CHAT-IMAGES.md](CHAT-IMAGES.md)；附件 / 语音仍未做 |
| B4 / B5 | 不支持删单条 / 不支持多开 | [TECH-DEBT.md E3](ledger/TECH-DEBT.md#e3)（✅ 已修） |
| B6 | 没有重新生成 / 编辑 / 复制 | 仍未做——不在本轮范围，没登记成技术债 |
| B7 | 模型下拉只有白名单那几个 | 与 A5 一起决定范围 |
| C1 | 上下文不裁剪 | [TECH-DEBT.md E2](ledger/TECH-DEBT.md#e2)（◐ 部分修） |
| C2 / C3 | 换设备就丢 / 两标签互相覆盖 | [TECH-DEBT.md A3](ledger/TECH-DEBT.md#a3)（✅ 已修） |
| C4 | 移动端软键盘布局 | 未登记为技术债（需实机复现后再定） |
| C5 | 没有 Markdown / 代码高亮 | [TECH-DEBT.md E1](ledger/TECH-DEBT.md#e1)（✅ 已修，**代码高亮是 V2 一起补的**） |
| D1 | CF 前置下 Origin 校验只做过推演 | 未登记为技术债（属「待验证」，上线后遇 403 先查这里） |
| D2 | `content-length` 缺失时体积闸门会读满 | [TECH-DEBT.md E4](ledger/TECH-DEBT.md#e4)（✅ 有意保留） |
| D3 | `STATS_HARD_CAP` 超出只打日志 | 未登记为技术债（试点期接受） |

> ⚠️ **这条只对附件 / 语音成立**。联网和图片已经开了；
> 图片那半边是**存不下**而不是「有意不做」——`[N 张图片]` 是当时权衡存储成本的取舍，
> 用户测试后判定不可接受（追问历史图片模型一问三不知），已转成待实施方案。

---

## 对抗复核记录（2026-12-05）

上线前用**不同模型 + 独立上下文**做了一次只读对抗复核，专找「会漏钱 / 会越权 / 会线上挂」。
复核前 432 条测试全绿，但它**找出了 2 个 P0**——这就是为什么复核是必开项，不是走过场。

### 已修的（P0，必须修完才能上）

**P0-1 模型名 trim 不一致 → 白名单可被绕过 → 该笔调用免费**

- 路径：`modelWhitelist.isModelAllowed` 判定前 trim（`" deepseek-v4-flash "` 能过白名单），
  但 `forward` 记账和 `pricing.lookup` 用的是**未 trim 原始值** → 查不到单价 →
  `estimateCostUsd` 返回 null → `rowCost` 按 0 算 → **这笔在限额上完全免费**。
  这正是白名单本身要堵的洞，从侧门又开回来了。
- 修法（两层）：
  1. `forward.ts` 在 body 解析时**把 `model` trim 后写回 body**——归一化放在最上游，
     白名单判定、记账、发给上游的 body 用的都是同一个值；
  2. `pricing.lookup` 另加一层 trim 兜底（先查原样再查 trim，保住「精确配置优先」的语义）——
     因为 `[...path]` 老入口的其它协议路径不经过 `forward` 那处归一化。
- 测试：`tests/pricing.test.ts` 加了 3 条（带空格命中 / 原样优先 / trim 后仍走前缀剥离）。

**P0-2 `/api/chat` 的 30MB 闸门在 `clone()` 之后 → 超大 body 无上限读入内存**

- 路径：`/api/chat` 为了校验 `content` 必须先把 body 读成 JSON（`req.clone().json()`），
  而 `forward()` 里那道 30MB 闸门在它自己的读取路径上、位置更靠后。
  复核实测：40MB body 在 413 判定前已经完整读入内存，`clone()` 还会 tee 两份缓冲。
  `forward.ts` 的注释明说这道闸门是「防一次请求撑爆 Vercel 内存」——网页入口现在绕过去了。
- 修法：`/api/chat` 读 body **之前**先判 `content-length`，超 30MB 直接 413。
  `forward()` 那道的闸门保留（API 入口还要用），两边都挡不冲突。
- **已知残留**：`content-length` 缺失（分块传输）时仍会读满再判——极端情况，试点期接受。

### 只改注释/收紧的（P1）

**P1-1 413 与 402 的优先级变了（原注释写错了）**

- body 解析前移到额度闸门之前，于是「同时超额度 + body 超大」的请求：旧版回 402，现在回 413。
- 这是 body 前移的**有意代价**（不搬就没法让白名单在任何读库之前判）。
  413 本身也合理：body 都不该收，没必要先花一次全表金额求和。
- **原注释写的「不改变任何状态码与顺序」是不准确的**，已改正并注明这是有意的。

**P1-2 白名单拒绝「零副作用」不成立**

- 拒绝时确实不 fetch、不记账、不查 `spentByUser`、不取 `clientIp`，
  但**限流 RPC 已经写库了**（`hitRateLimitShared` 在并行块里，位置在白名单判定之前）。
- **这是有意保留的**：限流本来就该在鉴权通过后第一时间扣，挪到白名单之后等于让攻击者
  用被拒的请求免费刷接口；而且限流是 upsert 自增，比 `spentByUser` 的全表分页求和
  便宜几个数量级。**原注释「零副作用」已改正**为「挡掉的是贵的副作用」。

**P1-3 `x-forwarded-host` 不再被信任（收紧 CSRF）**

- 原来 `requestHost` 是 `x-forwarded-host` 优先。复核实测当前**不可利用**
  （跨站 `Origin` 由浏览器写死，要让 `x-forwarded-host` 匹配上需设自定义头 →
  触发 CORS 预检 → `/api/chat` 没有 CORS 响应头 → 预检失败）。
  **但这只是恰好被「没有 CORS 头」保住的**——哪天加上 CORS（第三方嵌入等）立刻可绕过。
- 已改成**只认 `host`**（受保护头，浏览器脚本改不了，Vercel 会设成真实访问域名）。
  将来若真有「前置代理改写 Host」的部署，正确做法是照 `clientIp.ts` 那样
  只在 `x-relay-origin-key` 与库里密钥一致时才信 `x-forwarded-host`。

### 复核确认没问题的

- **搬家等价性**：规范化 diff 比对旧版 622 行，只有三处差异（限流键、白名单新增、body 段前移）。
  `trackCall` 全字段、`cost_usd`（确认从未被写）、`estimated_usd` 三条件、`after()` 写库、
  `invalidateSpent` 三个调用点、三条响应路径——**逐字一致**。
- **白名单绕过**：实测 10 种变体（大小写 / 零宽字符 / 前缀 / `-free` 后缀 / 空串 / 非字符串）
  全部拒绝，唯一缺口是 trim（已修）。
- **越权**：`{column:"key_id",value:null,andUser:userId}` + 链式挂两条件的写法正确，
  有「不加 andUser 会带出 64 条老记录」的反证测试。
- **CSRF**：用 `===` 精确比 host 不是前缀匹配，`https://evil.com/?x=ourdomain` 绕过不成立。
- **`keyId:null`**：`forward` 里没有任何额度/封禁/配额依赖 keyId，限额全按 `userId`。
- **`clone` 流**：实测 clone 后原 req 仍可读、内容一致，**不是挂住问题**（是体积无上限，已修）。
- **限流桶**：`relay:key:` / `relay:user:` / `relay:global` 三前缀互斥不撞键。

### 复核后补的（P2）

- `read_failed` 字段：读库失败时管理界面以前显示「未配置 + 名单为空」，
  看起来像管理员自己关的。现在明确标「读取配置失败」。
- `STATS_HARD_CAP` 超出只打日志——**未修**，试点期接受，量上来再改成响应带 `truncated`。
- `WEB_MODEL_WHITELIST_DEFAULT` 的 18 个模型：**已用脚本连库核对**（存在 且 `prompt_per_mtok > 0`）
  全部通过。过程中确实抓到过一个漏网的 `ernie-5.5-flash-preview`（单价表里没有），已换成 `ernie-4.5`。

## 计费与展示的验证清单（逐条给了实际验证结果）

用户明确担心的两件事：**计费会不会出问题、网页上的用量展示会不会出问题**。

### ① 白名单堵住「免费模型」（成本闸门）——✅ 已实现并验证

`relay_pricing` 查不到单价的模型 → `estimateCostUsd` 返回 null → `rowCost` 按 0 算 →
**在限额上等于免费**。网页版对 C 端开放后，用户随手点一个没配单价的模型就是白嫖通道。

**做法**：网页入口只放行白名单里的模型（`modelWhitelist.ts`），
名单为空 = 网页对话关闭，**不是「全部放行」**。

**实际验证结果**：

- 现在生效的是 `WEB_MODEL_WHITELIST_DEFAULT` 的 18 个模型（库 `relay_settings.web_model_whitelist`
  **没配过**，走第 2 级回退）。
- `tests/modelWhitelist.test.ts`（20 条）覆盖：空名单全拒、精确匹配、大小写不归一、
  三级回退各分支、`setWebModelWhitelist([])` 删配置、清洗去重截断。
- `tests/forward-equivalence.test.ts` 的 `opts.allowedModels` 那组（9 条）覆盖：
  不在名单 → 400 `model not allowed`，**不转发、不记账、不取 IP、不查额度**；
  传 `[]` = 全部拒绝；**白名单在额度闸门之前判定**（额度已超也先回 400）。
  注意「零副作用」不准确——限流 RPC 已经执行过（见「对抗复核记录」P1-2）。
- 没在线上做过「真的聊一句然后查 `relay_usage.cost_usd > 0`」的实付验证——
  这一步要等有真实用户用量后再核。**代码路径上金额由 `forward()` 同一套逻辑写，
  与 API 调用完全一致**（见 ② 的等价性测试）。

> ⚠️ 光配名单**不够**：API 入口仍然能调任意模型（`/api/chat` 传 `allowedModels`，
> `route.ts` 不传 → 不校验）。如果担心白嫖，更彻底的做法是给 `relay_pricing` 加一张
> 「未配单价的模型一律拒绝」的总开关——但那会改变 API 用户的现有行为，
> **本方案没做**，作为以后的独立决定。

### ② 搬家不能改变计费逻辑（等价性测试）——✅ 已完成，432 条全绿

`forward()` 是从 `route.ts` 搬出来的高密度逻辑，注释里全是以前记错钱修出来的机制。
**搬错一处（少个 `await`、`after()` 挂错位置）= 偶尔少记一笔，而且不报错。**

**实际验证结果**：`tests/forward-equivalence.test.ts`，**54 条**，mock 掉
fetch / trackCall / quota / ratelimit / clientIp，覆盖：

| 组 | 条数 | 钉住什么 |
| --- | --- | --- |
| 非流式：上游收到的请求 | 6 | URL = 上游地址 + 路径 + 原查询串；鉴权头不进上游、其余原样；body 一个字节不改 |
| `include_usage` 强制注入 | 4 | 流式对话请求注入；客户端传 `include_usage:false` **关不掉**；非对话路径 / 非流式不注入 |
| 非流式：`trackCall` 逐字段 | 10 | OpenAI / Anthropic / Gemini 三种 usage 形状；无 usage 时 token 记 null；`invalidateSpent` 在 `after()` 里调一次；估算占位只在「成功 + 无 token + 对话接口」时写且封顶 64KB |
| 流式 | 5 | 同样注入；流结束在 `after()` 里记一行；**流里嗅到的模型名优先于请求体里的**（别名展开，以前丢掉记成 null 记错了钱）；无 usage 时仍记一行 |
| 上游不可达 | 2 | 502 也记一行且不写金额；响应体**不含上游地址** |
| 体积闸门 | 1 | Content-Length 超限 → 413，不 fetch、不记账 |
| 限流与额度闸门 | 8 | 桶名 / 阈值 300；**429 优先于 402** 的顺序与改之前一致；402 三种文案 |
| 上游密钥选择 | 4 | 没配 → 503；路径里的密钥段扣掉当 Bearer；站点配了就不认路径里的 |
| `opts.rateKey` | 3 | 传了就用它；有 `keyId` 也以 `rateKey` 为准；`undefined` = 没传 |
| `opts.allowedModels` | 9 | 见 ① |
| 搬家完整性（源码级守卫） | 2 | `route.ts` 里不再直接引用记账 / 计费 / 限流；但鉴权与 HTML 404 / 204 / 429 那几道还在 |

**`npm test` 实际结果：432 条 / 86 组，全绿，0 失败**（2026-12-05 跑）。
`npx tsc --noEmit` 也通过（exit 0）。

> 草案里写的「现有 223 条测试不覆盖路由层」是基于当时的数字。现在总量已经是 432 条，
> 路由层由新增的这 54 条等价性测试兜住。

### ③ 用量展示：按密钥筛选会漏掉网页版记录 —— ✅ 已修并验证

`scopeFilterIds`（`usage.ts:130`）的规则。修之前：

```
带 ?key_id=N  → scope = { column: "key_id", value: N }
没带           → 普通用户 scope = { column: "user_id", value: userId }
```

网页版记录 `key_id` 恒为 null，所以选了某把密钥之后，网页版记录**一条都不出现**，
用户看到金额比真实花费少，**而他会以为那就是全部**。

**实际做法比草案多了一步**：草案只写了「加 `?source=web`，后端翻译成 `is null`」。
实际发现**只做这一条会引入越权**——线上 `relay_usage` 里 `key_id is null` 的行有 76 条，
其中 **64 条是全局令牌时代的老记录**（`key_id` 和 `user_id` 都 null）。
所以普通用户**必须再叠一个 `user_id`**（`andUser`），管理员不加。

**实际验证结果**：

- `tests/usage-scope.test.ts` 补到 33 条，其中 `source=web` 那组覆盖：
  普通用户 → `{ column: "key_id", value: null, andUser: <id> }`；
  管理员 → 不加 `andUser`；`source=web` 与 `key_id` 并存 → 400；`source` 非 `web` → 400；
  `applyUsageScope` 真的挂了两个条件（`.is("key_id", null)` 之后再 `.eq("user_id", ...)`），
  且主条件在 `andUser` 之前——少挂任何一个都会变成越权。
- 线上数据核对过：`key_id is null` 76 条 / 其中 64 条双 null，这就是补 `andUser` 的依据。
- 控制台侧：`KeyFilter.tsx` 的下拉出现了「网页版（无密钥）」，选中后地址栏是 `?source=web`，
  且会自动清掉 `key_id`（两者在后端是互斥的）。
- 草案里说「记录页密钥列对空 `key_prefix` 显示『网页版』标签」——**两条都做了**：
  筛选器下拉多了「网页版（无密钥）」这一档，记录表格里 `key_id` 为 null 的行
  密钥列显示「网页版」标签而不是留白。表格那一列的细节登记在 `docs/WEB.md` 的
  用量一节，不在这里重复。

### ④ `loadStats` 的 `.limit(5000)` 截断 —— ✅ 已修

Supabase PostgREST `max-rows = 1000`，`.limit(5000)` **实际最多拿回 1000 行，超出静默丢弃**。
控制台的调用次数 / token / 金额会偏小且不报错。只影响图表，**不参与计费**。

**实际验证结果**：`fetchStatsRows()`（`usage.ts:372`）改成翻页到 `STATS_HARD_CAP = 200_000`，
`STATS_PAGE_SIZE = 1000`（正好等于 Supabase 默认 `max-rows`）。要点两条：
结束条件用「这一页是空」而不是「不满一页」，前进量按实际行数走。
`tests/usage.test.ts`（14 条）+ `tests/usage-scope.test.ts` 覆盖了 scope 翻译这部分；
**翻页本身没有专门的测试**（它依赖真实的 PostgREST 分页行为，靠 mock 验证意义不大）——
这条的验证方式是**代码审查 + 排序稳定性**（`created_at desc, id desc` 保证不重不漏），
没有造 1200 条记录做端到端核对。

### ⑤ CSRF —— ✅ 已完成并验证

**必做**：校验 `Origin` / `Referer` 必须是本站。**实际做到四道**
（Origin → Referer → Sec-Fetch-Site → 全无则 403），见上文「CSRF」一节。

**实际验证结果**：`tests/api-chat-guard.test.ts` 覆盖 `checkOrigin()` 的每个分支：

- `Origin` 是本机 host → 通过（`via: "origin"`）；
- `Origin` 是别的 host → 拒；
- `Origin: null`（沙箱 iframe）→ **不直接放行，往下走**；
- 没有 Origin，`Referer` 是本机 → 通过（`via: "referer"`）；
- 两个都没有，`Sec-Fetch-Site: same-origin` / `none` → 通过；
- `Sec-Fetch-Site: cross-site` / `same-site` → 拒（`same-site` 正是 Lax 挡不住的子域攻击）；
- **三者全无 → 拒（fail-closed）**；
- 缺 `Host` 也拒；
- `x-forwarded-host` 优先于 `host`（前置代理改写时才是浏览器地址栏里那个）；
- 多级代理拼成一串时只取第一个逗号前那段。

另外源码级守卫钉住了**顺序**：`route.ts` 里 `checkOrigin()` 必须在 `requireUser()` **之前**
（跨站请求不该走到「查会话」那一步）。

`curl` 手工验证（带正确 Cookie 但伪造 `Origin: https://evil.example` → 403）**没有做**，
上面的单元测试覆盖了同样的分支。

---

## 判断这个方案成不成，看什么

- **人均网页版花费** vs API 用户，评估定价要不要调
- **转化**：网页版聊到限额的人里，有多少去 `/orders` 了
- **成本**：上游账单里网页版的占比。如果它变成沉没成本大头，就收窄试点名单或加限制

（以上数字现在都还是空的——**刚上线，没有真实用量**。不要拿估算当依据。）

模型范围的操作手段已经有了，不需要改代码：管理员调 `POST /api/admin/settings` 的
`web_models` 就能收窄 / 扩大名单（记得先查单价表）。

---

## 被否掉的方案（记下来免得重走）

### 方案 A：派生 key + 内部 HTTP（2026-12-04 草案，12-05 否决）

原设计：后端现算一个 `sk-oly-web-<payload>.<HMAC>`（带 60 秒 `exp` 和随机 `jti`），
塞进 `Authorization`，然后 `fetch` 自己的域名走现有转发路由。

**否决理由**：

1. **它解决的是「不要把密钥放进浏览器」，而不是「用户不用配客户端」。**
   后者根本不需要密钥存在，见本文开头。
2. **造了一份凭证就要配套一整套设计**：`exp`、`jti`、独立 `WEB_KEY_SECRET`、
   `verifyWebKey` 分支、「派生 key 不能过表查询」的互斥约束（还要靠测试钉死）。
   这些全都是为「多造的那一份凭证」服务的，不造就没有。
3. **内部 HTTP 是自己制造的复杂性**：Host 匹配、self-fetch 超时、多实例一致性，
   原文档自己标了「动手前必须先验证」三个待验项。普通函数调用没有这些问题。
4. **合成负数 `keyId` 是脏数据**：为了不改 `route.ts` 一行，往 `relay_usage.key_id`
   写一个指向不存在密钥的负数。这是「用脏数据换少改代码」，方向反了。
5. **原文档里「派生值泄露的唯一途径是后端自己把它交出去」那句，恰恰暴露了问题**——
   内部 `fetch` 就是在交。不走 HTTP 就不存在「交出去」。

原方案存疑但**保留有用**的部分，**都被方案 B 继承了并且已经落地**：
`/v1/chat/completions` 路径写死（`guard.ts:299`）、模型覆盖率必须先查
（变成了 `modelWhitelist.ts`）、`key_id = null` 表示网页版（现在是记账主路径）。

> 方案 A 详细推演（含 `payload` 结构、校验位置对比、限流桶分析）如果以后需要考古，
> 见 git 历史里本文件（旧路径 `docs/future/CHAT-UI.md`）的 2026-12-04 版本。

### 其他已否决的做法

| 方案 | 否决理由 |
| --- | --- |
| 把 key 存 localStorage / IndexedDB | **与「明文密钥从不到浏览器」的边界直接冲突**。任何 XSS、截图、客服协助都能把 key 带走；更要命的是它变成一把**能绕开网站直接调 API** 的长期凭据 |
| 新写 `/api/chat` 直接调上游 | 要把几十处计费加固重新实现一遍，而这些都是以前修出来的，重写必然漏。**注意：现在这个 `/api/chat` 不是这种——它只是适配层，真干活的是 `forward()`** |
| 每会话建一把真 key、用完删 | 密钥表被短命行淹掉；「用完」判定不准 |
| 每账号一把固定的隐藏 key（存密文） | 要新增一列存**可解密的明文**，多一份持久化风险；固定值泄露就是长期通用 key |

### 被否掉的补充想法（2026-12-05，实施后记）

| 想法 | 为什么不这么做 |
| --- | --- |
| `web_models: []` 表示「关闭网页对话」 | 直觉上对，实现上是灾难：`setWebModelWhitelist([])` 的落库行为是**删除配置**，读的时候会回退到试点默认名单，结果「清空」反而**全开**。管理端因此直接 400 拦掉，并给出真正关闭的办法（配 `__disabled__`）。见 `modelWhitelist.ts:191` |
| 让前端传 `path` / `segs` | 等于把站点变成任意路径的开放代理。写死 `["v1","chat","completions"]` |
| 逐个校验并删除请求体里的非纯文本字段 | 这一版的原则是「只校验、不改造」。悄悄删字段会让前端排查时找不到自己发的东西去哪了；而且「字段在场 = 前端以为有这功能 = 拒绝」比「静默删掉」更能让前端尽早发现问题 |
| 用假 `key_id`（0 / -1）表示网页版筛选 | 会把筛选语义搞脏，还可能撞上真 key。用 `?source=web` → `key_id is null` |
| `source=web` 只按 `key_id is null` 筛（不叠 `user_id`） | 会把 64 条全局令牌时代的别人的老记录带给普通用户，**这是越权**。见验证清单 ③ |
| 会话列表做成独立侧边栏 | 手机只有一层可滑，抽屉里再套一个侧边栏就是「抽屉套抽屉」，手指分不清划哪个。改成**并进站点抽屉 `SiteMenu`**，桌面 ≥900px 固定展开、同一份 DOM 只切样式 |
| 迁移 localStorage 里的旧历史 | 用户 2026-12-05 拍板「那批历史没有价值，直接丢」。做成迁移反而要处理脏数据、版本分支、半成功回滚，收益为零 |
| 删除做软删 / 回收站 | 用户明确要**硬删**：删了就是真没了。软删会让「删除」变成一个还要人来清理的中间态，而 `deleted_at` 那列留着只是以后想改时不用再加列 |
| 会话 id 放行前导零（`000012` = `12`） | 路径参数是**字符串标识符**不是数值。放行两种写法等于同一个会话有两条 URL，日志 / 缓存 / 审计里的 id 写法会分裂；而前端永远发 `String(chat.id)`，放行不带来任何用户价值 |
