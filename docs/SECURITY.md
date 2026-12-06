# 安全与限流

> **改鉴权 / 限流 / 转发相关代码前必读。** 这一节记的都是「拿血换来的」防护，
> 看起来人畜无害的改动，实际上可能是在拆墙。

## 现在生效的防护

2026-12-01 做了一轮安全加固。这一节记的是**现在生效的防护**和**为什么这么做**，
改这些代码前先读一遍——它们大多是「拿血换来的」，改动看似无害，实际上是在拆墙。

### 鉴权与凭据

| 东西 | 规则 |
| --- | --- |
| relay 密钥 | 正常只走 `Authorization: Bearer sk-oly-*`；旧头 `X-Relay-Key` 已取消（不认，走 401）。**另有一条历史入口**：URL 首段 `/<sk-oly-…>/v1/...` 仍认（`[...path]/route.ts` 的 `extractToken`） |
| 上游密钥 | 只在服务端（数据库 AES-256-**GCM**：`createCipheriv("aes-256-gcm")`，`settings.ts:96-120`），**永远不会**转发给任何调用方；调用方的 `Authorization` 与 `x-relay-origin-key` 都在 `REQUEST_HEADER_DENY` 里被整个丢掉再换掉 |
| 网站密码 | scrypt（N=16384），库里只有哈希；会话是 HMAC 签名 Cookie，httpOnly（`auth.ts:36-40`、`auth.ts:199-205`） |
| 会话撤销 | Cookie 里签 `session_version`，回库不一致立即作废。改密码 / 管理员强制下线 / 用户「退出所有设备」都会 +1（**封禁不 +1**，靠另外判账号状态） |
| 请求头泄露 | 公开接口（`/api/ping`、转发错误体）都不出现上游地址；**首页不是这样**——首页 curl 示例里就写着域名（`403` 那一项，被扫的已知前提） |

### 会话可撤销（2026-12-02）

自签 Cookie 默认是「无状态」的：签出去之后服务端管不了，改密码也踢不掉已在线的设备。
现在账号上有一个 `session_version`，登录时签进 Cookie，`resolveSession` 回库比对：

| 操作 | 效果 |
| --- | --- |
| 改密码 | 写新哈希的同时版本 +1 → 该账号**所有**旧会话下一请求失效 |
| 管理员「下线」 | `POST /api/admin/users/[id]/sessions`，版本 +1 |
| 用户「退出所有设备」 | `POST /api/auth/logout-all`，版本 +1 + 清 Cookie |
| 普通登出 | 只清本机 Cookie（不改版本，其它设备保留） |

- 封禁**不走**版本号：`resolveSession` 回库查到 `isBanned` 就直接 null（`session.ts:39`），
  解封后旧 Cookie 又恢复可用。所以「Cookie 失效」这件事有两个来源，别只盯 `session_version`。
- 老 Cookie 没有版本字段按 0 处理；迁移后库里默认 0，所以部署瞬间不会把所有人踢下线。
- **降级取舍**：`resolveSession` 查库失败时仍退回「信任签名」。这段窗口里版本比对不了，
  改密 / 强制下线暂时拦不住；数据库恢复后下一请求才作废。数据库都连不上时本来也没法撤销。
  **同一窗口里封禁也拦不住**：降级分支返回的 user 硬编码 `status: "active"`
  （`session.ts:55`），所以「被封的人手里还有 Cookie」在数据库抖动那几秒仍能进控制台。
  真正要紧的转发鉴权不依赖这条路——它每次都回库查，见 `keys.ts`。
- 管理员改**自己的**密码同样会踢掉自己的会话——这是预期行为，改完要重新登录。

### 账号封禁（2026-12-02）

管理员可以在 `/admin` 的「用户管理」里封禁一个账号。**封禁只做永久版**，
没有到期时间；时限封禁的结构已经预留（见 `supabase/migrations/20261205_user_ban.sql` 末尾）。

封禁后**四道门同时关上**，缺一道就等于没封：

| 门 | 位置 | 不封的后果 |
| --- | --- | --- |
| 登录 | `users.ts` 的 `login()` | 他能重新登进来，继续看自己的用量 |
| 已登录会话 | `session.ts` 的 `resolveSession()` | 手里的 Cookie 还能用，直到过期 |
| **名下所有 API 密钥** | `keys.ts` 的 `authenticateRelayToken()` | **他的程序继续正常调用、继续花钱** |
| **免登录查余额** | `api/balance/route.ts` | 他还能拿 key 查余额和用量（信息面） |

**key 本身不动，仍是 `active`。** 失效是靠鉴权时多查一道账号状态实现的，
所以解封之后那些密钥**自动恢复**，用户不用重新发。
这一点必须记住：如果哪天有人「顺手」在封禁时把密钥改成 `disabled`，
那解封就要用户手工重建密钥，行为就变了。

**删号不需要额外代码**：`relay_keys.user_id` 是 `on delete cascade`，
账号一删，密钥行跟着消失，鉴权自然查不到。所以「删号后 key 失效」本来就成立。

三条设计约束，改这块之前先看：

1. **判断只走 `isBanned()` 一个入口**（它在 `userStatus.ts:46`，2026-12-02 已从 `users.ts` 拆出来，
   `keys.ts` / `session.ts` 都直接 import 它；`users.ts` 只是再导出），别在各处比较 `status === "active"`。
   以后加限时封禁只改那一处，调用方全都不用动。
2. **不能弄掉最后一个「可用」管理员**——封禁、降级、删除三处都按这个口径
   （2026-12-04 修：降级 / 删除原来用的是 `countAdmins()`，数的是全部管理员）。
   统一用 `countAdmins(true)`（只算 `status='active'`），**不是** `countAdmins()`：
   否则 A 把 B 封了之后，A 自己再被封时仍会被算成「还有 2 个」，结果全员封死、没人能解封。

   降级 / 删除原来用 `countAdmins()` 的理由是「降级或删除一个**已封禁**的管理员不会让
   能管后台的人变少」——这话对**操作别人**成立，但同一个判断还兼着「管理员把自己降级」，
   那里就漏了：A 活跃 + B 已封禁时，A 把自己降级数出来是 2、放行，降完全站可用管理员为 0。
   已封禁的管理员登不进来，救不了场。

   现在的收敛方式：判定收在 `users.ts` 的 `lastAdminGuard()`（**纯函数，有单测**
   `tests/admin-guard.test.ts`），调用方先判「目标是可用管理员」再数 `countAdmins(true)`。
   目标是**已封禁**的管理员时直接放行——弄掉一个登不进来的人，可用数量没变，不该卡住。
3. **登录失败的文案必须对「密码错」和「账号被封」一模一样**。两边用同一条
   `用户名或密码不对（如果账号已被停用，请联系管理员）`，前端（`LoginForm.tsx` **:188**）
   与后端（`api/auth/login/route.ts` **:101**）**写法必须逐字一致**——前端看到中文会直接显示，
   两边写法不同就会在页面上露出两套说法。封禁判断放在**密码校验之后**（`users.ts` 的 `login()`），
   否则被封账号的响应明显更快，靠计时就能判断出封禁状态。
   注意**限流拒绝**用的是另一条**不带括注**的文案 + 401 + `Retry-After`（见「公开接口的限流」），
   别把它一起改成括注版。

### 计费防白嫖（2026-12-02）

计费链路本身也是攻击面——「让服务端拿不到 usage」就等于免费。现在这几道闸：

| 措施 | 为什么 |
| --- | --- |
| `stream: true` 时**强制**写入 `stream_options.include_usage = true` | 以前客户端传 `{}` / `{"include_usage":false}` 就能阻止注入，流里没 usage → 免费。服务端不信任这个参数。**只对 `/v1/chat/completions` 注入**（`[...path]/route.ts:452` 的 `reqPath === CHAT_PATH`）：`/v1/messages`、`/v1beta/*` 不认这个参数，硬塞会 400，它们靠自己的流式 usage + 多格式解析兜 |
| usage 解析兼容 OpenAI / Anthropic / Gemini 三种字段 | catch-all 会转发 `/v1/messages` 等路径，只认 `prompt_tokens` 会让它们全记 0 |
| 成功但没有 token 的调用写 `estimated_usd` 占限额 | 拿不到用量也不能白送；粗估只占额度，正式金额由 delta 结算。**只对对话接口估**，且字节封顶 64KB（`estimateForRow`） |
| 金额记在 `relay_usage.user_id` 上 | 防止「删密钥 → 已花归零 → 再建密钥」循环绕过限额 |
| 502 响应体只回通用文案 | 以前带 `upstream: <地址>`，把上游域名告诉了调用方 |

### `/api/chat` 的 CSRF 防线（2026-12-05）

`/api/chat` 是**全站第一个「Cookie 鉴权 + 能花钱」的写接口**。以前所有花钱的入口
（`/v1/*`）都要求 `sk-oly-*` 密钥，跨站页面根本拿不到；而 Cookie 是浏览器**自动带**的，
所以从「别的站上的一个表单 / `fetch`」就能诱导受害者用**他自己的账号**烧他自己的额度。
这一节记的就是这道新墙，改动 `src/app/api/chat/guard.ts` 前必须读完。

#### 四道，按顺序，任一条能判定就按它判

实现在 `src/app/api/chat/guard.ts` 的 `checkOrigin()`，在 `route.ts` 里是**第一步**，
**排在鉴权之前**（跨站请求不该走到「验签 + 回库查用户」那一步）。

| 顺序 | 看什么 | 判定 | 过不了时 |
| --- | --- | --- | --- |
| ① | `Origin` | 取出的 host 与本站 host **完全相同** | 403 |
| ② | `Referer` | 同上（`Origin` 判定不了时才会走到这里） | 403 |
| ③ | `Sec-Fetch-Site` | 只认 `same-origin` / `none`（`none` = 地址栏直接打开，也是用户主动） | 403 |
| ④ | 三个头**全都没有** | 直接拒（fail-closed） | **403** |

「判定不了」包括：头缺失、空串、`Origin: null`（沙箱 iframe 发出来就是这个）、
URL 解析不出 host。`Origin: null` **不是放行**，而是**继续看下一道**。

第 ④ 道的理由：正常浏览器发任何 POST 都会带 `Origin`（跨源）或 `Referer`；
三者全无说明它**根本不是浏览器**。而 `/api/chat` 只服务站内页面——
非浏览器客户端应该走 `/v1/*` + `sk-oly-*` 密钥那条正式 API 通道（那条通道有可以吊销的密钥，
这个口子没有）。

**拒绝原因是「来源不对」还是「没登录」必须分开**：这里回 **403「请求来源不被接受」**，
不是 401。401 会让调用方以为自己是没登录，跑去刷新会话；而且鉴权排在 CSRF **之后**，
本来也还没查过会话。具体差哪个头**只进服务端日志**（`console.warn("[chat] CSRF 拒绝: …")`），
不回给调用方——不告诉探测者「你差哪一个头」。

#### 只比 host，不比协议

`Origin: https://example.com` 只取 `example.com`，**不比 http / https**。原因：

- 本地调试、前置代理改写协议的情况很常见，比协议会误伤；
- **协议对不对对 CSRF 没有意义**——攻击者控不了 `Host`，也控不了受害者浏览器的协议。

「本站 host」取 `x-forwarded-host` → `host`（取第一个逗号之前那段，多级代理会拼成一串）。
**不用绝对 URL 里的 host 兜底**：Route Handler 里 `req.url` 的 host 未必等于浏览器访问的 host
（反向代理常见），拿它比会误判。

#### 不新增任何环境变量

比对用的是**请求自己的 Host**，不是 `SITE_URL` 之类的配置。好处：

- 天然适配自定义域名、预览域名、本地调试，换域名不用改配置；
- 不多一个「忘配就全站不能聊天」的坑（这个项目上已经因为配置漏配静默降级吃过好几次）。

⚠️ **已知边界**：同时伪造 `Host` / `x-forwarded-host` 的请求能过这一道。但能伪造 Host 的只有
前置代理，浏览器页面伪造不了（`Host` 是受保护头）。这一道要挡的是「浏览器被别的站诱导发请求」，
不是「攻击者自己写脚本」——后者得先拿到会话 Cookie，而它是 **HttpOnly**，脚本读不到。

#### 为什么站内入口不需要 key（会话即身份）

- 网页对话的身份就是登录会话（`relay_session`），**不生成、也不接受任何 `sk-oly-*`**。
  记账里 `key_id = null` 正是「网页版」的标记。
- 站内不需要「可吊销的密钥」：会话本身就是可吊销的（`session_version`，
  见上面「会话可撤销」），管理员「下线」/ 改密/ 封禁都会让它失效。
- 反过来，**这个口子绝不能给密钥**：一个能在浏览器里读到的密钥，等于多一条泄露面；
  真要调 API，用户去 `/console` 自己建，两条路互不影响。

#### 为什么上游路径写死

`/api/chat` 把 `segs` 写死成 `["v1","chat","completions"]`（`guard.ts` 的 `CHAT_SEGS`），
**不接受前端传路径**。理由：

1. **`/v1/*` 是 catch-all**，能打到的上游接口很宽（`/v1/messages`、`/v1beta/*` 等）。
   如果路径由 body 或 query 决定，免密钥的 Web 入口就成了「用会话打任意上游接口」的通用代理；
2. 白名单只约束**对话模型名**，约束不了别的接口的形状；
3. 写死之后，`include_usage` 注入（计费正确性的一部分）也只在这条路径上生效——
   路径可控就等于计费可控。

> ⚠️ 一个如实记录的现状：如果前端在 body 里偷传 `path` / `segs` / `url`，
> 它们会**原样跟着 body 转发给上游**（代码里没有任何一处「从 body 取路径」），
> 所以**打哪个接口不受影响**，上游多半直接忽略。不删字段是有意的：
> 这一版的原则是「只校验、不改造」。

#### 限流桶为什么按 userId

限流的桶名由 `forward()` 的 `opts.rateKey` 决定（`forward.ts` 里的 `rateBucket`）。
API 路径不传，沿用老规则 `keyId != null ? relay:key:<id> : relay:global`。

网页入口**必须**传 `relay:user:<id>`：它 `keyId` 恒为 `null`，不传的话
**所有网页用户会挤进同一个 `relay:global` 桶**（300 次/分钟全站共享）——
一个人刷就能把全站网页对话限住，互相拖累。按 userId 分桶之后，
每个人独立 300 次/分钟，和「每个账号一个额度池」的计费口径也对得上。

不传 `rateKey` 时行为与改动前**一字不差**（用 `??` 不是 `||`，传空串就是传空串）。

#### 已知事实：会话 Cookie 是 `SameSite=Lax`，但还是必须校验 Origin

会话 Cookie 的属性：`httpOnly: true`、`sameSite: "lax"`、`path: "/"`（`src/lib/auth.ts:201-206`），
手写响应头时序列化成 `Path=…; Max-Age=…; HttpOnly; SameSite=Lax`（**`src/lib/auth.ts:213`**）。

**`SameSite=Lax` 挡不住的东西**：

- **同站子域**：`evil.example.com` 和你「同站」（same-site，只看注册域），
  Lax 对 same-site 请求**不设防**——而 host 不同，Origin 校验会拦。`Sec-Fetch-Site: same-site`
  也在这个语义里，所以那一档**明确拒绝**；
- **浏览器插件**、被注入的页面、部分旧浏览器的 `SameSite` 默认行为差异；
- Lax 只安全地覆盖了「跨站 POST 不带 Cookie」这一种情况。把整条防线押在一个
  Cookie 属性上，等于把安全性交给浏览器版本。

所以：**`SameSite=Lax` 是纵深里的一层，不是 Origin 校验的替代品。** 两层都要在。

#### 「需要什么就由服务端给什么」——不再一律拒绝，但形状仍由服务端定

> ⚠️ **2026-12-06 起已变更**：图片和联网都开了，原来「第一阶段只做纯文本、
> 入口 400 拒绝多模态和联网」的描述**已经作废**。下面写的是**现在**的防线。

两件事都开了，但**都由服务端决定形状**，调用方只能表达「要不要」，不能表达「怎么做」：

| 能力 | 调用方只能说 | 服务端做什么 |
| --- | --- | --- |
| 图片 | `content` 里放 `{type:"image_url"}` | 严格白名单：只收 `data:` base64、只认 png/jpeg/webp/gif、单张 4MB、每条 4 张、每次 6 张；**拒绝远程 URL**（SSRF 面）。**图片目前不落库**，历史里只剩占位文字（[TECH-DEBT H0](TECH-DEBT.md#h0)） |
| 联网 | `webSearch: true` | 工具定义、工具名、搜索执行**全在服务端**，有每日次数闸门 |

**仍然一律拒绝的字段**（`guard.ts` 的 `FORBIDDEN_TOP_LEVEL_FIELDS`）：
`tools` / `tool_choice` / `search` / `web_search` / `enable_search` / `extra_body`。
理由不是「不支持」，是**安全边界**：这些是调用方控制上游行为的旋钮，
在「免密钥」的口子上放开它们，等于让普通用户决定上游去抓什么。
联网自己声明工具，但你塞不进来别的工具。

另外 `role: "tool"` / `"function"` 也拒——那是伪造工具调用历史。

#### 自检清单（改 `/api/chat` 相关代码后跑）

- 用 `curl` 带**有效会话 Cookie**、**不带** Origin / Referer / Sec-Fetch-Site 发 POST → **403**
- 带 `Origin: https://evil.example.com` → **403**；带本站 Origin（**http 与 https 都算过**）→ 正常
- 带 `Sec-Fetch-Site: same-site`（无 Origin / Referer）→ **403**
- `Origin: null` + 没有 Referer / Sec-Fetch-Site → **403**
- 未登录 + 本站 Origin → **401**；未登录 + 异站 Origin → **403**（CSRF 先判）
- `content` 传 `[{type:"image_url", image_url:{url:"https://x/y.png"}}]`（**远程 URL**）→ **400 `unsupported content`**
- `content` 传 `data:image/svg+xml;base64,…` → **400**（svg 可带脚本）
- `content` 传合法的 `data:image/png;base64,…` → **正常放行**（2026-12-06 起）
- body 里有 `tools`（哪怕值是 `[]` / `null`）→ **400 `unsupported feature`**
- body 里 `webSearch: "true"`（字符串）→ **400 `invalid webSearch`**（只收布尔）
- body 里塞 `path: "/v1/models"` → 请求**照常打到 `/v1/chat/completions`**（路径不受 body 影响）
- 模型不在白名单 → **400 `model not allowed`**，且库里**没有**新增 `relay_usage` 行

### 对话内容存在浏览器 localStorage：一个已知的、待修的边界不一致（2026-12-05）

> **2026-12-06 进展**：对话正文已经搬到服务端 `relay_chats` / `relay_chat_messages`
> （V2），本节描述 localStorage 的那部分**已不再适用**，保留作历史分析。
> **仍然适用的只有最后两条「必须守住」**——它们对新加的图片存储同样有效。

> 👉 **已登记为 [TECH-DEBT.md 的 A3](TECH-DEBT.md#a3)**（含服务端建表设计）。
> 本节保留安全视角的分析，**修没修以 TECH-DEBT.md 为准**。

> 🖼️ **图片的现状（2026-12-06 核实）**：图片**完全不落库、也不落任何存储**——
> 浏览器只把 base64 放在**内存**里（没有写 localStorage，A3 之后历史已全部走服务端），
> 落库的只有 `[N 张图片]` 这行字。所以本节「不要再给本地存储加敏感内容」那条**没有被违反**；
> 但要改成 R2 存储时，必须同时解决三个新边界，方案写在
> [future/R2-CHAT-IMAGES.md](future/R2-CHAT-IMAGES.md)：桶不公开、读图走鉴权代理、
> 删会话要连对象一起删。

**这是目前安全模型里最自相矛盾的一处，先记下来，别再扩大它。**

本站一直在守一条边界：**明文凭据永远不进浏览器**（`relay_keys` 只存 sha256，
明文只在创建时显示一次；网页对话的整个设计就是为了「连一把能被带走的 key 都不产生」）。

但 `/chat` 页把**对话全文**放在了 `localStorage`（键 `relay-chat-history-v1`）：

| 方面 | 现状 | 问题 |
| --- | --- | --- |
| 谁能读到 | 同源任意 JS、同机器的下一个使用者、浏览器扩展 | XSS 一次就能拿到全部对话；共享设备上等于公开 |
| 生命周期 | 用户不清就一直留着 | 没有服务端删除入口，用户「删除我的数据」做不到 |
| 归属 | 浏览器，不是账号 | 换设备就丢；同一账号在两台设备上是两份历史 |
| 容量 | 200 条 / 20 万字符（代码里写死） | 超了静默截断旧的 |

**为什么这算安全问题而不是体验问题**：用户会在对话里贴代码、贴报错、贴业务数据，
甚至贴身份证号 / 密钥。以为「这是个聊天页面」，实际上内容明文落在本地磁盘上，
且我们**没法替用户删**。

**结论**：这是临时做法（为了先不建表），**不是推荐方案**。正确做法是服务端建表、
归到 `user_id` 名下、支持软删。设计写在 [CHAT-UI.md](CHAT-UI.md) 的「对话历史」一节。

**在这一版里必须守住的两条**：

1. **任何情况下都不要把凭据写进 localStorage**。现在没有凭据可写，将来也不要加。
2. **不要再给 localStorage 加能存更多敏感信息的功能**（附件预览、账号信息缓存等）——
   每次加都是在扩大这块没有服务端管控的区域。

### 公开接口的限流

两个不需要登录的入口是最容易被拿去打的，各有一道闸：

| 接口 | 阈值 | 桶的键 | 为什么 |
| --- | --- | --- | --- |
| `/v1/*` 转发（已验证密钥） | **300 次/分钟** | 密钥 id（全局令牌用固定桶名 `relay:global`） | 每次转发要查库 + 扫金额 + 调上游，一把密钥被脚本刷会把 Supabase 和上游一起拖垮 |
| `/v1/*` 转发（无效密钥） | **100 次/分钟**（全局一个桶 `relay:invalid-key`） | 固定桶名 | 假密钥长得像也要查一次库，不挡的话随机串能把查询配额烧掉 |
| `/api/balance` | **60 次/分钟** | 密钥 id | 免登录查余额 |
| `/api/chat`（网页对话） | **300 次/分钟** | **账号 id**（`relay:user:<id>`） | Cookie 鉴权、不收密钥；不按账号分桶的话所有网页用户会挤进同一个 `relay:global` 桶互相限流，见上节 |
| `/api/auth/login` | **20 次/5 分钟，按用户名 + 按 IP 双桶**（任一超限即拒） | 用户名（小写归一化）**和** 客户端 IP | 暴力破解 + scrypt 是 CPU 重活，打满就把整个实例拖慢；只按用户名挡不住「换着名字扫」 |

阈值出处：`[...path]/route.ts:271-272`（300 / 100）、`api/balance/route.ts:46`（60）、
`api/auth/login/route.ts:29-30`（20 / 5 分钟）。实现分在 `ratelimit.ts`：
`hitLoginRateLimit` 双桶、`hitRateLimitShared` 共享后端、`hitRateLimit` 进程内。

**登录只有两道，不要多写**（2026-12-04 核查逐行看过 `api/auth/login/route.ts` + `users.ts` 的 `login()`）：
1. **限流拒绝**：双桶任一超限 → **401 + `Retry-After`**，状态码**故意不是 429**
   （见 `api/auth/login/route.ts:24-27` 和 74-81 的注释：改 429 会被客户端当「密码错了」，
   反而更容易误判成账号问题）。文案是**不带括注**的
   `"用户名或密码不对"`；密码错 / 账号被封回的是**带括注**的那句
   `"用户名或密码不对（如果账号已被停用，请联系管理员）"`（见第 2 条）。两句话不同，
   但都不透露「是被限流了还是密码错了」；`Retry-After` 是唯一的差别，这是**故意**留的：
   脚本能看出被限了，人类用户看到的仍然是「用户名或密码不对」（`api/auth/login/route.ts:74-81`）；
2. 没被限流才进 `login()` → 密码错 / 账号被封**共用**同一条带括注的文案
   `"用户名或密码不对（如果账号已被停用，请联系管理员）"`（`api/auth/login/route.ts:101`）。
   前端 `LoginForm.tsx:188` 用的是同一条，**两侧必须逐字一致**。

`login()` 内部**没有**额外的账号级失败计数或锁定，只有 scrypt 校验 + `isBanned` 判断。
另外：**未知用户名也照样消耗用户名桶**（`hitLoginRateLimit` 在查库之前就计数），
所以「用一个不存在的名字刷」也会把那个名字的桶打满。

**双桶是 2026-12-03 被真实攻击逼出来的**：那天一个 IP（`42.48.78.159`）从 14:05 起，
用 admin / root / olysad / test / demo / relay / administrator 这些通用名轮着刷，
一段时间内攒了 250+ 次 `auth.login_failed`（README / PITFALLS 记的最终口径是
**17 分钟 1421 次**，以那个为准，这里的小数字只是当时盯 `x-vercel-id` 截图时的中间值）。
因为**每个用户名都没到 20 次**，原来「只按用户名」的限流一次都没触发。
加 IP 桶后，同一个 IP 换多少名字都只共享 20 次/5 分钟的额度（`src/lib/ratelimit.ts`
的 `hitLoginRateLimit`）。那次攻击全部失败，`auth.login` 成功记录里没有它的任何一条。

**计数存在哪**：已验证密钥的转发、`/api/balance` **和登录**都走**数据库共享计数**
（表 `relay_rate_limits` + 原子函数 `relay_rate_limit_hit`，见 `supabase/schema.sql:253` 起），
多实例看到同一份数。**只有「无效密钥」仍用进程内计数**——那条是攻击者最便宜的入口，
每次失败都写数据库确实等于帮对方放大压力，而且它防的是量级不是配额，进程内够用。
数据库计数失败时自动退回进程内并打日志（宁可少拦，不让转发挂掉）。
`RATE_LIMIT_BACKEND=memory` 可强制回内存实现；**没配 Supabase（`statsEnabled()` 为 false）时也走内存**
（`ratelimit.ts:237`）——本地空库跑起来时限流是每实例各数各的，别拿它验证跨实例行为。
**阈值仍然写死，不做成环境变量**（`RATE_LIMIT_BACKEND` 只切后端，不改阈值）。

> **登录为什么从进程内改成共享**（2026-12-03 真实翻车）：加了 IP 桶的那一版仍用进程内
> `Map`，上线后实测**攻击没被拦住**。连发 6 个请求看 `x-vercel-id`，落到了 6 个不同的
> lambda 实例（`vjlr9` / `88dsv` / `wmrgd` / `dns2m` / `wnxxm`…）——每个实例各数各的，
> 实际放行量 ≈ 20 × 实例数，攻击者被摊薄后每个实例都「还没到 20 次」。
> 原来「登录不写库，免得帮攻击者放大压力」的判断跟「限流要真的能拦住」冲突时，
> 后者优先：拦不住的限流没有任何意义。代价是每次登录多 1~2 次 RPC，
> 但登录本身有 scrypt（50~100ms CPU），这点往返感知不到，而且是低频操作。
> **转发路径当时没为这件事改动**（转发原本就已走共享计数）；2026-12-03 之后转发只做过
> 性能上的并行化，见 `[...path]/route.ts:312-342`。

### 管理操作审计

`relay_audit_log` 记录登录、登录失败、改名 / 改密、改角色、封禁、改限额、删号、改站点设置、
调账、改单价（增改删）、应用费率、强制下线、用户「退出所有设备」，以及爱发电订单的创建 / 入账 /
取消 / 删除。完整白名单见 `lib/audit.ts:49-71` 的 `AUDIT_ACTIONS`（**以那里为准**）。
写入是旁路（`lib/audit.ts` 吞异常），**绝不影响业务响应**；detail 里不放密码、上游密钥、
请求头值和用户密钥明文。查询接口 `GET /api/admin/audit`（仅管理员），管理页「审计」Tab 展示。
细节见 [AUDIT.md](AUDIT.md)。

### 500 错误不对外透传内部信息（2026-12-05）

**规矩：接口里所有 500 一律用 `apiAuth.ts` 的 `serverError(label, e)`，不要自己拼
`jsonError(500, ..., (e as Error).message)`。**

背景：原来 28 处 500 都直接 `(e as Error).message`，而那个 message 多半是 PostgREST
原始报错，带表名、列名、约束名（`relation "public.relay_users" does not exist`、
`duplicate key value violates unique constraint "relay_users_username_key"`）。
匿名可达的只有 `/api/auth/login` 一个（其余是已登录/管理员接口），但都会把 DB 结构细节
漏给调用方。**注意**：`LoginForm` 遇到中文 `error` 会直接返回、不显示 `detail`
（`LoginForm.tsx:179`），所以网页用户看不到——但直接 curl API 的人能拿到，
而且已登录的普通用户调别的接口也能。

`serverError` 的行为：

- **生产**（`NODE_ENV=production`）：响应体只有 `{error: label}`，原始 message 只进
  `console.error("[api] <label>: ...")`；
- **开发**：响应体带 `detail`，方便本地排查；
- 日志统一在这里打——调用点**不要**再自己 `console.error` 一遍（原来有 7 处重复打两行）。

`label` 同时是「给用户看的文案」和「日志里的标识」，所以写「建号失败」这种既友好又能定位的短语。
**别用它改写 503**（未配 Supabase 那种是配置提示，不是内部错误，`statsDisabled()` 是单独的）。

### 按 IP 做限流键：从「靠环境保证」改成「靠配置声明」（2026-12-04 重做）

原来的口径是：`x-forwarded-for` / `x-real-ip` 都是**请求头**，在自建服务器上调用方随便填，
所以**默认**所有限流只按**攻击者改不了的东西**做键（密钥 id、用户名、固定桶名）；
登录的 IP 桶是「例外」，例外成立纯靠部署在 Vercel、实测它会覆盖 XFF：

| 测试 | 发出去的请求头 | 审计里记到的 IP |
| --- | --- | --- |
| 单值伪造 | `X-Forwarded-For: 1.2.3.4` | 真实 IP `120.227.33.72` |
| 多段伪造 | `X-Forwarded-For: 9.9.9.9, 8.8.8.8` | 真实 IP `120.227.33.72` |

**这条口径 2026-12-04 变了，别再按旧的写。** 前置 Cloudflare 之后，「取哪个头」不再由
代码按段位猜、也不能靠说一句「Vercel 会覆盖」糊过去——改成**部署时在后台声明信任来源**
（`ip_trust_mode`），代码照声明取，拿不到可信值就**不信**（fail-closed，退化成只按用户名限流）。

| 现在 | 说明 |
| --- | --- |
| 默认按「攻击者改不了的东西」做键 | 不变。除登录 IP 桶外的所有限流都不按 IP |
| 登录 IP 桶 | 仍然只在**声明过**的模式下启用；没声明 / 声明非法 = 不启用 |
| 「IP 能不能信」 | 由 `ip_trust_mode` + `origin_verify_key` 决定，不再由「部署在 Vercel」这个默认前提决定 |

具体怎么声明、各模式信任谁、密钥配错会怎样，见下面「[可信客户端 IP](#可信客户端-ip2026-12-04)」。
**改动部署架构（加 CDN、加自己的反代、迁出 Vercel）时必须重新确认 `ip_trust_mode`**——
配错的表现是**静默降级**，不是报错。

客户端 IP 只有四个落点（`grep -rn "clientIp(" src/` 的结果，2026-12-04 核对；
**2026-12-05 更新**：`relay_usage.client_ip` 的写入点随转发逻辑搬进了 `lib/forward.ts`，
`[...path]/route.ts` 里已经没有了）：
`api/auth/login/route.ts`（IP 桶 + 采样）、**`lib/forward.ts`**（写 `relay_usage.client_ip`，
`/v1/*` 与 `/api/chat` 两个入口共用）、`lib/audit.ts`（写 `relay_audit_log.client_ip`）、
`api/ping`（只回模式名，不取 IP）。
**用量页 / 记录页里的 `client_ip` 是 `relay_usage` 那一列，不是审计**。

### 可信客户端 IP（2026-12-04）

**这一节是照着代码写的，改 `clientIp.ts` / `settings.ts` 的 IP 相关部分前先读完。**

#### 为什么改

2026-12-04 用户给站点前置了 Cloudflare。旧实现一律取 `x-forwarded-for` 的第一段，
前置 CF 后那段变成 **CF 节点 IP**，不再是客户端 IP。

线上实测：同一台机器的两次请求，审计里记成 `162.158.14.22` 和 `162.158.19.23` 两个不同的
CF 出口节点。登录的 IP 桶按「取到的 IP」计数，于是这两次落进两个不同的桶，
**IP 限流等于彻底失效**——而且完全静默：限流照样返回 200，没有任何报错，
最后是靠人工翻日志发现的。审计里的 `client_ip` 同时失真。

#### 三条路径的实际行为（2026-12-04 生产实测）

| 路径 | `CF-Connecting-IP` | `X-Forwarded-For` 首段 | 结论 |
| --- | --- | --- | --- |
| 经 Cloudflare | 真实 IP | CF 节点 IP（同一机器两次请求会是不同节点） | 只能信 CF 头 |
| 绕过 CF 直连 Vercel | 不存在 | 真实 IP（Vercel 覆盖客户端伪造值） | 只能信 XFF |
| 直连且没人写 XFF | 无 | 无 | 拿不到 → `null`，IP 桶关闭 |

**「信哪个头」不能靠代码猜**：同一个代码，经 CF 要信 `CF-Connecting-IP`，绕过 CF 要信 XFF，
而绕过 CF 时客户端自己塞的 `CF-Connecting-IP: 1.2.3.4` 会原样到达 Vercel（没人会覆盖它）。
所以改成**由部署形态决定**：库里的 `ip_trust_mode` 声明当前架构，代码照它取。

#### 配置在哪、怎么配

两项都是**数据库配置**（`relay_settings` 表），**没有新增环境变量**，改完不用重新部署。
写入后**本进程**缓存立即失效（`setSetting` 成功后才 `invalidateSetting`）；**其它实例最多 60 秒**
才看到新值（`SETTINGS_CACHE_MS = 60_000`，`settings.ts:142`）。也可以走接口：

```
# 读：settings.ip_trust（mode 是生效值、configured 区分「没配」和「配成 none」、
#    origin_key_configured 只回布尔，密钥明文任何情况下都不回）
GET /api/admin/settings

# 写：ip_trust_mode 只收 cloudflare / vercel / direct / none，其它值 → 400
#     （含大小写不符的 "Cloudflare"；不做 trim 之外的纠正，见 api/admin/settings/route.ts:235-237）
#     origin_verify_key 至少 8 位、不含空白字符，否则 400（:252-254）
#     origin_verify_key 超过 512 字符时接口**照收**，但取 IP 时会被 readSecretHeader 判成「没给」
#       （clientIp.ts:85-90），即静默退回 XFF —— 自己生成密钥时不会遇到
#     不传 = 不动，空串 / null = 清除
POST /api/admin/settings
{ "ip_trust_mode": "cloudflare", "origin_verify_key": "<一串随机长串>" }
```

审计只记**改过哪些字段名**，不记值（`origin_verify_key` 绝不进审计、不进日志、不进任何接口返回）。
两条是**分别校验、顺序写入**（先写模式，见 `api/admin/settings/route.ts:273-279`），
所以「模式写成功、密钥写失败」时不会整体回滚——留了半截配置，需要重提一次。

#### 四种模式分别信任谁

| `ip_trust_mode` | 取 IP 的来源 | 适用场景 |
| --- | --- | --- |
| `cloudflare` | 共享密钥校验通过 → `CF-Connecting-IP`；校验不通过 → 退回 XFF 首段 | 前置 Cloudflare（**当前生产即此形态**，见下方「必须配密钥」） |
| `vercel` | `X-Forwarded-For` 首段 | 没有前置 CF，只有 Vercel 这一层 |
| `direct` | **一律不取**，返回 `null` | 自建直连、没有可信反代。XFF 谁都能写，所以一个都不信 |
| `none`（含**未配置**、非法值） | **一律不取**，返回 `null` | 默认值。IP 桶**关闭**，登录只剩用户名桶 + 共享计数 |

判定顺序（`src/lib/clientIp.ts` 的 `resolveFromHeaders`，纯函数，一眼能看完）：

1. `mode` 为 `none` / `direct` → `null`，不读任何头；
2. `mode = vercel` → XFF 首段，没有就 `null`；
3. `mode = cloudflare` → 库里密钥非空**且** `X-Relay-Origin-Key` 头与之相等 → 取
   `CF-Connecting-IP`；否则（密钥没配 / 不匹配 / 有密钥但没 CF 头）→ 退回 XFF 首段；两样都没有 → `null`。
   **有密钥但没 CF 头这一种会额外打一条 `console.warn`**（`clientIp.ts:172`）——
   它通常意味着「有人手动 curl 模拟 CF 请求」或 CF 规则漂移，别当没事。
  **但仍然退回 XFF**：所以前置 CF 的部署上它等于又回到「按节点 IP 计数」，
  只是这次日志里至少有痕迹。

IP 值一律 `trim` 后截到 64 字符（IPv4 / IPv6 都收）。
**密钥头的规矩不一样**：只 `trim`、**不截断**，超过 512 字符直接当没给
（截断会把「前 512 字符相同的两个不同密钥」判成相等，方向正好反了，`clientIp.ts:76-90`）。

#### 共享密钥 `origin_verify_key` 的作用：防止绕开 CF 伪造

`CF-Connecting-IP` 是 CF 写进上游请求的，但**绕过 CF 直连 Vercel 时没人写它**——
这时客户端自己塞一个 `CF-Connecting-IP: 1.2.3.4` 会原样到达，如果代码无条件信它，
「换假 IP 绕过 IP 桶」就又回来了（等于把老 bug 换了个头）。

所以 `cloudflare` 模式下：只有 CF 用 Transform Rule 注入的 `X-Relay-Origin-Key`
与库里 `origin_verify_key` 一致，才认 `CF-Connecting-IP`；不一致就当作「这个请求没走 CF」，
退回 XFF（那才是 Vercel 写的真实 IP）。密钥用恒定时间比较（`timingSafeEqual`）。

它**加密落库**（登记在 `settings.ts:55-60` 的 `SECRET_KEYS` 里）：谁能读到明文，谁就能伪造
「我来自 CF」让 IP 桶信任一个假的 `CF-Connecting-IP`。所以后台只回
`origin_key_configured` 这个布尔，**也不回打码预览、不回长度**——旧密钥读不出来，
要沿用就别传这个字段，别指望先读出来再填回去。

#### ⚠️ 密钥配不配，直接决定这次修复生不生效

这是最容易漏的一步，单独写：

- `ip_trust_mode = cloudflare` 但**没有**配 `origin_verify_key`：代码无法区分真假 CF 头，
  判定按「密钥没配」**退回取 XFF 首段** = **CF 节点 IP** = **原来的 bug 原样回来**。
  IP 限流又是静默失效，页面上看不出来（只有 `settings.ip_trust.origin_key_configured`
  和下面那条自检告警会提示）。
- 这是**有意的降级**（宁可退回到「按 Vercel 真实 IP」，也不把整条 IP 限流关掉），不是 bug；
  但对「前置了 CF」的部署来说，它就是没修好。**两者必须一起配。**

所以后台保存时、以及模式已是 `cloudflare` 但本次没给密钥时，会打一条 `console.warn`
提醒（`api/admin/settings/route.ts:266-271`）；**记得去看日志，或者直接核对
`settings.ip_trust.origin_key_configured`**。

`clientIp.ts:145-157` 的注释里还明写了一条取舍：密钥配不上时，**更安全的做法是把模式设成 `none`**
（明确关掉 IP 桶），而不是裸跑 `cloudflare` 让人误以为限流在工作。

#### CF Transform Rule 的具体配置步骤

目标：让**所有**经 CF 到本站的请求都带上 `X-Relay-Origin-Key: <和库里一样的随机串>`。

1. **生成密钥**（本地跑，别用弱串；至少 8 位、不含空白字符，否则后台会拒收）：

   ```bash
   openssl rand -hex 32
   ```

   这个值在库里是**加密存储**的，只有提交那一刻经手；存好后后台再也读不回来。

   > ⚠️ **只用 ASCII 字符**（`openssl rand -hex` / `-base64` 产出的都是）。
   > 比较是按 UTF-8 字节做的，而 HTTP 头里的非 ASCII 字符在各层之间的编码方式不保证一致，
   > 用中文或 emoji 当密钥会出现「库里配了、CF 也配了，但永远匹配不上」——
   > 表现就是往下文的「降级」走，跟没配一样。反正随机串本来就不该用中文。

2. **在 CF 配一条 Transform Rule**：Cloudflare 控制台 → 选你的站点 →
   **Rules → Transform Rules → Modify Request Header** → **Create rule**：

   - **Rule name**：`add-origin-key`
   - **If incoming requests match**：Custom filter expression，
     `Field: Hostname`、`Operator: equals`、`Value: <你的站点域名>`
     （只写你真正对外服务的那个域名；如果还有别的入口要一并覆盖，用 `OR` 加进来）
   - **Then… Modify request header → Set static**
     - Header name：`X-Relay-Origin-Key`
     - Value：第 1 步生成的那串
   - 保存前用 **Edit expression / Preview** 确认只命中预期请求。

   > 只对「经 CF 的请求」生效——这正是要的：绕过 CF 直连 Vercel 的请求天然没有这个头，
   > 校验必然不过，也就不会被伪造。

3. **把两项一起配**。**2026-12-04 起有界面了**：`/admin` →「网站设置」Tab →
   「可信客户端 IP」小节，下拉选模式、密钥框粘贴，分别保存。界面会显示生效模式和
   「共享密钥已配置 / 未配置」；**选了 cloudflare 却没配密钥会当场红色告警**。
   （2026-12-03～12-04 之间这段只有接口、没有输入框，当时只能用下面的 curl；
   现在 curl 仍可用，作应急 / 脚本化手段。）

   ```bash
   # 应急用：先在浏览器登录 /admin，从 DevTools 复制 relay_session Cookie
   curl -X POST https://<你的域名>/api/admin/settings \
     -H "Cookie: relay_session=<会话>" \
     -H "Content-Type: application/json" \
     -d '{"ip_trust_mode":"cloudflare","origin_verify_key":"<第 1 步那串>"}'
   ```

   也可以在能连库的环境里调 `setIpTrustMode()` + `setOriginVerifyKey()` 直接写。
   **不要手写 SQL 贴明文**：密钥必须走 `encryptValue`（`setOriginVerifyKey` 内部会做），
   直接写明文的话 `getSecret` 解不开、返回 null，等于没配。

   顺序上先配 CF 规则还是先配这里都行，但**两者都到位之前，IP 一直是按 XFF 取的**。

   > 走接口时注意：两项一起提交，别只提交模式——`setIpTrustMode` 和
   > `setOriginVerifyKey` 在同一个 patch 里写入。但要清楚这只是「同一次请求」，
   > **不是一个事务**：两次写库各自独立，后一次失败不会回滚前一次
   > （`api/admin/settings/route.ts:273-279`）。所以保存完仍要核对
   > `origin_key_configured`，别假定「提交成功 = 两项都落库」。

   > **踩过的两个坑（2026-12-04 实际配置时遇到）**：
   > ① 在 CF 的 Transform Rules 里选错了模板——用了 **`Remove HTTP header from request`**
   > （删头的模板），配完不生效。要选 **`Modify Request Header`**。
   > ② 规则存了但没部署。Transform Rules 是「保存」+「部署」两步，只保存不生效。
   > 另外规则里的 `Place at` 是必填项，不选存不下。
   > 配完**等几分钟**让 CF 边缘节点同步，刚配完立刻测可能还是旧行为，别急着判定失败。

4. **验证生效**（见下面「怎么确认它真的生效了」）。

#### 怎么确认它真的生效了

```bash
# 1) 生效模式：公开健康检查里带 ipTrust，一条 curl 就能看，不用登录后台
curl -s https://<你的域名>/api/ping
# 期望 {"ok":true,"stats":"...","time":"...","ipTrust":"cloudflare"}
# 回 "none" = 没配 / 配成非法值 / 读配置失败（fail-closed）

# 2) 密钥配没配：要管理员身份
curl -s -H "Cookie: <管理员会话>" https://<你的域名>/api/admin/settings \
  | grep -o '"ip_trust":{[^}]*}'
# 期望 "mode":"cloudflare","configured":true,"origin_key_configured":true
# 注意 mode 报的是生效值：库里塞了乱码时这里也回 "none"，跟运行时一致
```

3. **看登录 IP 是否真的按真实 IP 聚合**：登录几次后查审计 / 用量里的 `client_ip`，
   同一台机器的多次请求应当是**同一个 IP**（前置 CF 后它还应当是 CF 出口前的真实 IP，
   而不是 `162.158.x.x` 这类 CF 节点地址）。
   **注意两个 `client_ip` 是两种调用来的**：`relay_audit_log.client_ip` 由 `logAudit()`
   每写一条审计取一次（`lib/audit.ts:141-148`），`relay_usage.client_ip` 才是转发请求那次取的
   （2026-12-05 起在 `lib/forward.ts:501`，以前在 `[...path]/route.ts`）。看「登录 IP 是否稳定」应当看**审计**里 `auth.login` 那几条
   （登录路由自己虽然也算了一次 IP，但只用于限流和采样，**不写进审计**）。

   > **2026-12-04 生产已验证**：按上面的步骤配完后，同一台机器连续 5 次登录，
   > 审计里 `client_ip` 全部稳定为 `120.227.33.72`（该机器的真实出口 IP），
   > 不再出现 CF 节点地址，IP 桶恢复按真实 IP 聚合。
   > 验证方法：在能跑脚本的环境里连续发几次登录请求，再查
   > `relay_audit_log` 里这几条记录的 `client_ip` 是否同一个值。

4. **看自检告警**（见下一节）：集中度告警没响，是「没坏」的弱证据，不是证明。

#### fail-closed：拿不到可信 IP 会怎样

| 情形 | 结果 |
| --- | --- |
| `ip_trust_mode` 未配置 / 非法值 / 被清空 | `none` → 一律 `null`，IP 桶关闭 |
| 读配置的数据库出错 | `getSetting()` 把读库失败吞成 `null`（`settings.ts:205-221`），于是解析成 `none` → `null`，IP 桶关闭，**不抛异常、不影响请求**。`resolveClientIp` 外面还包了一层 `try/catch` 兜「理论上不会抛」的情况（`clientIp.ts:206-211`），同样落 `null` |
| 声明了模式但请求头里没有可用的 IP | `null` |
| 取到 `null` 时登录限流的行为 | **IP 桶那一半不计数**（`hitLoginRateLimit` 里 `ip ? ... : null`），退化成**只按用户名限流**；用户名桶仍是数据库共享计数 |

方向是**「失效」而不是「误封」**：拿不到 IP 不会把任何人锁在门外，代价是那一半防护没了。
宁可只剩用户名桶，也不拿一个可能是攻击者写进去的值去限流。

**如实说明一个已知窗口**：`getSetting()` 读库失败时**不回落旧缓存、直接返回 `null`**
（但它**不删**已有的旧缓存，旧值仍按自己的 TTL 自然过期，`settings.ts:213-219`），
于是 `getIpTrustMode()` 解析成 `none`。也就是说**数据库抖动的那一刻，IP 桶会临时关掉**，
这几秒里登录只剩用户名桶。这不是设计缺陷，是「失败时不许猜」的直接后果，
但也不该说成「永不受影响」。`/api/ping` 的 `ipTrust` 在这种时刻同样会显示 `"none"`——
那反映的就是真实行为（`ping` 自己也把异常兜成 `none`，`api/ping/route.ts:31-38`）。

#### 顺带的一处取舍：转发路径多了一次 await

`clientIp()` 自 2026-12-04 起是 `async`（要读配置），调用点必须 `await`
（`[...path]/route.ts`、`audit.ts` 都改了；忘了 `await` 会把 `[object Promise]` 写进 `client_ip` 列）。

- 缓存命中（绝大多数请求）：两次内存 Map 查找 + 一次解密缓存比对，纯 CPU、微秒级，
  不产生网络往返；
- 缓存未命中（进程冷启动后第一个请求 / 后台刚改过配置后的第一个请求）：
  会真的查一次库（模式 + 密钥两项 `Promise.all` 并行），这一次与转发上游**串行**，
  加在这一个请求的首字节上，之后 60 秒内都命中内存。

#### 自检：登录 IP 集中度告警（事后发现机制）

修根因之外再加一道自检，因为这次的失效**完全没有信号**。`ratelimit.ts` 里：

| 参数 | 值 | 为什么 |
| --- | --- | --- |
| 窗口 | 5 分钟 | 和登录限流窗口一致，看的就是「这一轮登录」 |
| 阈值 | 单 IP 占比 **> 50%** | 正常登录 IP 天然分散；50% 已是「要么全是同一台机器，要么取不到 IP」的量级 |
| 最小样本 | **20** 条 | 少于 20 条时「占比 100%」太正常（一个人试了两次密码），会误报 |
| 频率 | 同一窗口**只告警一次** | 不刷屏；集中度一直在时最多每 5 分钟吼一声 |

- 触发时打一条 `console.warn`：`[ratelimit] 登录 IP 集中度异常：窗口内 N 次登录中「x.x.x.x」占 P% ……`
- **`null` 也参与统计**：拿不到 IP 本身可能就是「IP 来源坏了」（前置代理没写头），
  「取不到 IP」占比过高同样会告警，日志里写作「（取不到 IP）」。
- 采样在限流**计数之后、拒绝分支之前**，所以**被限流挡掉的请求也进样本**——爆破时最需要的正是这批。
  注意这不提高准确性：IP 在调限流之前就已取好，放在前放后样本一模一样，只是更完整。
- 纯旁路：同步、无 I/O、绝不抛，登录路径上包了 `try/catch`，采样怎么坏都不影响登录响应。
- 样本上限 512 条，超出丢最老的（被攻击流量挤掉不算损失，告警要反映现在）。
- **这是「事后发现」机制，不参与任何判断**，也不代替正确配置 `ip_trust_mode`。

> ⚠️ **多实例下这条告警会偏哑**（2026-12-04 复核时确认，如实写在这里）：
> 采样是**进程内**的，Vercel 每个 lambda 实例各存一份，互不可见。
> 于是「5 分钟内 20 条样本」这个门槛是按**单个实例**算的，不是全站：
> 一次登录被分散到 N 个实例上时，每个实例各自只看到很少的样本，
> 攻击流量同样被摊薄——**实际触发率会明显低于单实例部署**。
> 门限 20 条这个数本身取自「登录限流额度」，但那是**数据库共享计数**，
> 和这里的本地样本数不是一回事。
>
> 取舍：要做到跨实例准确，采样就必须写库，而登录是攻击面路径，
> 每次失败都写库正是本文件反复警告的「帮攻击者放大压力」。
> 所以这条只当作**弱信号**：它响了基本可以确定有问题，**它不响不代表没问题**。
> 判断 IP 来源是否正常，以「审计里连续几次登录的 `client_ip` 是不是同一个真实 IP」为准。

阈值和常数是**写死的**（同「防护闸门没有旋钮」那一节），不是环境变量。

### 防护闸门没有旋钮

限流阈值全部写死成常量，**故意不做成环境变量**。防护闸门一旦可配，一次误配置
（比如复制 `.env` 时写了个 0）就能把线上限流悄悄关掉，而且没有任何迹象。

### 已知局限（想清楚再动）

- **无效密钥仍按实例计数**：这条故意留在进程内（见上），Vercel 多实例时
  实际放行量是「实例数 × 阈值」。它防的是量级不是精确配额，够用。
  已验证密钥的转发、`/api/balance` **和登录**已经是全局精确（数据库共享）。
- **数据库限流的延迟**：每次转发多一次 RPC 往返；登录多 1~2 次。数据库故障时降级为进程内计数。
  注意降级是**静默的**（只有日志，60 秒节流一条）：故障期间「已验证密钥的转发」也退化成按实例计数，
  不是只有无效密钥那条。
- **按用户名限流的副作用**：攻击者反复用某个用户名登录，会让**这个用户名**的人
  暂时登不上（5 分钟窗口）。这是「护住账号本身」的代价。
  **按 IP 限流的同款副作用**：同一出口 IP 后面的人共用 20 次/5 分钟（NAT / 公司网 / 校园网都是），
  一个被限就一起被限。
  ⚠️ 两条叠加后有个**自锁**：用户名桶和 IP 桶额度相同、窗口相同，攻击者把管理员的用户名桶
  打满的同一段时间里，管理员自己的 IP 桶大概率也被打满——连**换一个新用户名**登录也一起被挡。
  现在没有豁免名单。
- **IP 桶取决于 `ip_trust_mode` 配得对不对**（2026-12-04 改口径）：以前写的是「依赖 Vercel
  覆盖 `x-forwarded-for`」，现在改由后台配置声明信任来源。配错 / 没配 / `cloudflare` 但没配
  `origin_verify_key`，表现都是**静默降级**（按 CF 节点 IP 计数、或整条 IP 桶关闭），
  不会报错。换部署架构（加 CDN / 加自建反代 / 迁出 Vercel）必须重新确认它。
  详见「可信客户端 IP（2026-12-04）」。
- **数据库抖动时 IP 桶会临时关闭**：`getIpTrustMode()` 读库失败不回落旧缓存，直接当 `none`，
  这几秒里登录只剩用户名桶。方向是「失效」不是「误封」，但确实存在，别当成「永不受影响」。
- **集中度告警是事后发现，不是拦截**：它只看登录请求，阈值 5 分钟 / 50% / 20 样本，
  最多每 5 分钟响一次；响不响都不能替代「配对了没有」。
- **IP 封禁是动的、不是定的**：Vercel 防火墙封的是 IP，家宽动态 IP 重连就可能换掉。
  它是「清噪音」，不是防线；防线是限流 + scrypt + 零成功记录。
  2026-12-04 前置 CF 之后多一层提醒：**Vercel 侧看到的上游来源可能是 CF 节点 IP**，
  按 IP 封禁前先确认封的是哪一层的地址，否则封掉的是 CF 而不是攻击者。
- **请求体上限 30MB**：转发路由 `MAX_BODY_BYTES = 30 * 1024 * 1024`（`[...path]/route.ts:28`）。
  先看 `Content-Length`（超了不读 body 直接 413），读不到再按实际读出的字节数判。超过回 `413`。
  真实对话请求远到不了；要传更大的文件得先改这个常量，同时想清楚 Vercel 512MB 内存上限。
- **上游请求硬超时 290 秒**（`[...path]/route.ts:502` 的 `AbortSignal.timeout(290_000)`），
  和 Vercel Hobby 的 300 秒函数上限留了 10 秒余量。
- **`spentByUser` 缓存 2 秒**：金额判断最多滞后 2 秒（`quota.ts:129` 的 `SPENT_TTL_MS`，
  **进程内**缓存）。这是给「每次转发都要扫金额表」降负载用的，不会算错账，只是拦得晚最多 2 秒；
  多实例时各实例的缓存各自过期，滞后窗口的实际长度在 0~2 秒之间随机。
  **多实例下的超额量级（2026-12-05 补充）**：上面的「0~2 秒」是单实例的算法。
  多实例时并发请求会打到不同实例、每个实例都读到旧值，所以**实际总超额约等于
  「实例数 × 单笔花费」**，而不是「2 秒内花掉的钱」。量级仍然可控（一笔几美分、
  且账号本身要卡在限额边缘才会触发），但文档口径要按这个理解。
  如果哪天要收紧：把 `sumCostPages`（分页全表在 JS 里求和）改成一条
  `SELECT sum(...) WHERE user_id = X` 的数据库聚合，然后这个缓存可以整个去掉。
- **SSRF 防线没有任何测试**（2026-12-05 审查发现）：`priceSync.ts` 的
  `checkSourceUrl` / `isPrivateAddress` 是整条 SSRF 防护的核心，**零测试覆盖**，
  且 `isPrivateAddress` 没 export（想测也测不到）。已知覆盖缺口：
  IPv6 只拦了 `::1` / `::` / `fe80*` / `fc*` / `fd*` / `::ffff:x`，
  **没拦 NAT64（`64:ff9b::/96`）和 IPv4-compatible（`::/96`）**；
  DNS rebinding 只靠注释承认（`assertPublicHost` 解析一次、`fetch` 又解析一次，中间是 TOCTOU）。
  **当前威胁模型下可接受**——触发者必须是管理员（`/api/admin/pricing/sync` 是
  `requireApiAdmin`，`pricing_source_url` 也只有管理员能写），而且响应不回给调用方（盲 SSRF）。
  **但如果哪天把「数据源地址」做成用户可配，这条立刻升级成 P0。**
  建议：把两个函数 export 出来，写表驱动测试（`127.0.0.1` / `169.254.169.254` / `::1` /
  `::ffff:127.0.0.1` / `64:ff9b::1` / `fc00::` / `0.0.0.0` / `224.0.0.1` / 十进制 `2130706433` /
  `0x7f000001` / `localhost` / `http://` 协议 / 带账密的 URL）。
- **500 的 `detail` 只有生产环境才藏**（2026-12-05 加的 `serverError()`）：
  开发环境（`NODE_ENV !== "production"`）仍然把原始 message 回给调用方，方便排障。
  所以**本地 / 预发环境不要用真实数据做外部演示**。生产构建下 `detail` 不出现。

### 做安全改动时的自检清单

改鉴权 / 限流 / 转发相关代码后，至少跑一遍这些（本地 `pnpm dev` + `curl` 即可）：

- [ ] `pnpm -s typecheck` 通过
- [ ] 无密钥 / 假密钥 / 旧头 `X-Relay-Key` 三种请求都回 **401**（这三条都会被当成「无效密钥」）
- [ ] **路径里的密钥仍然能过**：`/sk-oly-<真key>/v1/models` 应当放行，不只是 `Authorization`
      （`extractToken` 还认 URL 首段这条历史入口，见本文「鉴权与凭据」表）
- [ ] 真实密钥能把 `Authorization: Bearer` 一路打穿到上游
- [ ] 上游收到的 `Authorization` 是**站点那把**，不是调用方的 relay 密钥（拿本地回显服务验）
- [ ] 上游**收不到** `x-relay-origin-key`（`REQUEST_HEADER_DENY` 里有它）
- [ ] `/api/ping` 不返回上游地址
- [ ] 无效密钥刷 100 次以上出现 **429**；登录超限回 **401 + `Retry-After`**
      （不是 429，见 `api/auth/login/route.ts:74-81`）
- [ ] `grep -rn "X-Relay-Key" src/` 的结果全是注释里的历史说明（外加 `REQUEST_HEADER_DENY` /
      `RESERVED` 两个「防御性拒收」名单），没有把它当鉴权入口读的活代码
- [ ] **封禁四道门**：封一个测试账号后，他的密钥调 `/v1/models` 回 **401**、
      重新登录回 **401**、已登录的 Cookie 访问 `/api/me` 回 **401**、`/api/balance` 也回 **401**
- [ ] **解封后密钥恢复**：同一个密钥再调 `/v1/models` 应当能通（不再 401）
- [ ] 封禁 / 解封的响应只改 `status`，**`relay_keys` 里那把密钥的 status 仍是 `active`**
- [ ] 尝试封禁最后一个可用管理员 → **400**；降级 / 删除最后一个可用管理员 → **400**
- [ ] **自我降级 / 自我删除被拦**（2026-12-04 加的漏洞回归用例）：造两个管理员 A（`active`）
      和 B（`banned`，已封禁），用 **A** 登录，把 **A 自己**降成 user → 必须 **400**
      （旧实现数全部管理员 = 2，会放行，降完全站可用管理员变 0）。顺手验：删 **B**
      不受影响（B 已封禁，不占可用名额），应当成功
- [ ] **会话可撤销**：登录拿 Cookie → 管理员点「下线」（或改密）→ 同一条 Cookie
      访问 `/api/me` 回 **401**；重新登录后正常
- [ ] 改密码后其他设备上的旧 Cookie 全部失效（版本 +1），新登录的 Cookie 正常
- [ ] **审计有记录**：建号 / 改限额 / 封禁 / 改设置后，`GET /api/admin/audit` 能看到对应 action；
      detail 里**没有**密码、上游密钥、请求头值
- [ ] **数据库限流生效**：连调多次后 `relay_rate_limits` 里对应 bucket 的 count 在涨；
      `RATE_LIMIT_BACKEND=memory` 时不写这张表
      （**本地没配 Supabase 时它也会自动走内存**，见 `ratelimit.ts:237`——那种环境下这条验不了）
- [ ] **`/api/chat` 的 CSRF 四道**（2026-12-05 加）：无三个来源头 → 403、异站 Origin → 403、
      `Sec-Fetch-Site: same-site` → 403、本站 Origin（http/https 都算）→ 过。详见上文
      「`/api/chat` 的 CSRF 防线」的清单
- [ ] **删密钥不清零额度**：到限的账号删掉自己一把 key，再请求仍回 **402**
  （`relay_usage.user_id` 还在，金额继续算在这个账号头上）
- [ ] **客户端关不掉 usage**：传 `stream_options: {}` / `{"include_usage": false}`
  流式请求，记录里仍应有 token；拿不到 token 时至少有 `estimated_usd`
- [ ] 上游不可达时 502 响应体**不含**上游域名 / 地址，只有通用文案
- [ ] **可信 IP 生效**（2026-12-04 加，改 `clientIp.ts` / `settings.ts` / 登录路由时必跑）：
  - [ ] `/api/ping` 的 `ipTrust` 等于后台配的模式；没配时是 `"none"`
  - [ ] `GET /api/admin/settings` 的 `ip_trust.mode` 是生效值、
        `origin_key_configured` 与「密钥到底配没配」一致；**响应里没有任何密钥明文 / 掩码 / 长度**
  - [ ] `ip_trust_mode` 传 `Cloudflare`（大小写错）或乱串 → **400**（不是静默存成 `none`）
  - [ ] `origin_verify_key` 传 7 位 / 含空格 → **400**
  - [ ] `ip_trust_mode` 传**空串**能真的清掉（回 `"none"` + `configured:false`）——
        接口用 `!== undefined` 判「传没传」，写成了真假值判断就会把「清除」静默吞掉
        （`api/admin/settings/route.ts:215-217` 的注释专门写了这个坑）
  - [ ] 同一台机器连续登录几次，审计里 `client_ip` 是**同一个** IP（不是 `162.158.x.x` 这种
        会变的 CF 节点地址）
  - [ ] `mode=cloudflare` 且密钥配好：带正确 `X-Relay-Origin-Key` 的请求按 `CF-Connecting-IP` 计数；
        不带 / 带错密钥的请求**无视**伪造的 `CF-Connecting-IP`，按 XFF 首段
  - [ ] `mode=none` 时即使头和密钥都对，也**取不到 IP**（fail-closed），登录仍能正常放行（只按用户名）
  - [ ] 5 分钟内同一来源打满 20 次登录，日志里**恰好一条** `[ratelimit] 登录 IP 集中度异常`；
        **19 次一条都不出**。注意两个门槛是分开的：登录限流自己就是 20 次/5 分钟，
        所以第 20 次请求已经被 401 挡掉——但采样在拒绝分支之前，它照样进样本
        （`api/auth/login/route.ts:69-73`）
  - [ ] 改 `ip_trust_mode` 后**最多 60 秒**（其它实例的缓存 TTL）才全站生效，`/api/ping` 会晚一拍
