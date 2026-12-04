# 网站页面与接口

> 讲**用户能看到的每个页面干什么、每个接口收什么、权限是什么**。
> 接口安全细节见 [SECURITY.md](SECURITY.md)，金额怎么算见 [BILLING.md](BILLING.md)。

## 页面总览

| 页面 | 谁能进 | 干什么 |
| --- | --- | --- |
| `/login` | 公开 | 登录。**没有自助注册**，账号由管理员开通 |
| `/console` 控制台 | 所有登录用户 | 创建 / 停用 / 删除自己的 API 密钥（最多 5 把）；「退出所有设备」 |
| `/dashboard` 用量信息 | 所有登录用户 | 看**自己的**用量统计、额度；按密钥筛选 |
| `/dashboard/calls` 记录页 | 所有登录用户 | 调用明细，分页 + 筛选 |
| `/orders` 我的订单 | 所有登录用户 | 爱发电充值：建单、跳付款页、点「我已支付」查单入账、取消 / 删除订单 |
| `/admin` 管理面板 | **仅管理员** | 六个 Tab：上游账单 / 模型单价 / 收费管理 / 网站设置 / 用户管理 / 审计 |
| `/register` | 公开 | 注册已关闭的说明页（自助注册从来不开） |

> **`/dashboard/pricing`（模型单价页）已经删掉了（2026-12）**，整体并进
> `/admin` 的「**模型单价**」Tab。原因：① 刷出来的单价差异要落到的就是那张表，
> 补缺清单也是同一件事，分两个页面纯属来回跳；② 缺价清单是**跨全站**的
> （别人在用哪些模型、调用多频繁），能反推业务量，不该让普通用户看到。
>
> 现在在浏览器里访问 `/dashboard/pricing` 会看到 **404 页面**（「这个页面不存在」）；
> 用 `curl` 之类不带 `Accept: text/html` 的方式访问才会落到 LLM 转发路由
> `[...path]`，回 `401 {"error":"invalid or missing relay key"}`——**页面没了，不是 bug**。
> 分流规则见下面「404 与错误页」。

## 404 与错误页

**页面找不到时，浏览器看到的是 404 页面，接口调用方收到的仍然是 JSON 401。**

起因：`[...path]` 这个 catch-all 路由几乎吃掉所有没人认领的路径。以前它一律回
`{"error":"invalid or missing relay key"}`，于是用户在地址栏打错一个网址，
屏幕上就是一坨白色 JSON，看着像站点挂了。

现在的判定在 `[...path]/route.ts` 的 `wantsHtml()`：

| 请求长什么样 | 回什么 |
| --- | --- |
| 带 `Accept: text/html`，**不**带 `Authorization`，且 JSON 没排在 HTML 前面 | `404` + 404 页面（`text/html`） |
| 带 `Authorization`（不管 Accept 写啥） | `401` JSON，和以前一致 |
| `Accept` 里 `application/json` 排在 `text/html` 前面 | `401` JSON |
| 不带 Accept、只有 `*/*`（多数 CLI / SDK） | `401` JSON |

**鉴权语义没有变**：认成「网页」也绝不放行，只是把 401 换成 404 页面。
真正的门在 `extractToken`，没动。

404 页面的内容只有一份来源：`src/app/_components/notFoundPage.ts`。
- `src/app/not-found.tsx` 把同一份 HTML 装进 React，给 Next 自己匹配不到的**页面级**路径用
  （这类响应走根布局，顶栏会正常显示）；
- `[...path]/route.ts` 里的 `notFoundDocument()` 直接回完整 HTML 文档
  （走这条路的响应不经过根布局，所以那份文档自带 `<html>` 和样式）。

> 为什么不做成 React 组件统一渲染：route handler 里引用 `react-dom/server`
> 会被 Next 直接拒绝构建。两处各写一份又迟早走样，所以退化成一个共享的字符串。

站点图标和 `robots.txt`：

| 文件 | 生成的路径 | 说明 |
| --- | --- | --- |
| `src/app/icon.png` | `/icon.png` | 512px 主图标，Next 自动注入 `<link rel="icon">` |
| `src/app/apple-icon.png` | `/apple-icon.png` | 180px，iOS 添加到主屏用 |
| `src/app/favicon.ico` | `/favicon.ico` | 16/32/48 三尺寸兜底 |
| `src/app/robots.ts` | `/robots.txt` | 放行 `/`，屏蔽 `/admin` `/console` `/dashboard` `/api/` `/v1/` `/v1beta/` |

> `robots.txt` 里的 disallow **只是「请别爬」，不是访问控制**——
> 真正的门仍然是网关鉴权。它存在的意义是：以前没有这个文件，
> 爬虫打过来会落到 `[...path]` 拿到 401 JSON，被当成站点坏了。

## `/console` 控制台 —— 管自己的密钥

- 列表显示名字、掩码（如 `sk-oly-teuk17…710c`）、状态、创建时间、最近使用。
- **新建**：填个名字，生成后**明文只显示这一次**（弹窗 + 复制按钮 + 黄底警告），
  关掉弹窗就再也看不到了。丢了只能删掉重新发一把。
- **停用 / 启用**：停用后立刻不能用，调过来直接 401，但记录和统计还在。
- **删除**：二次确认，提示「这把密钥立刻失效；之前的调用记录保留，但不再归属到它」。
- **配额 5 把**：到上限新建按钮变灰。上限由数据库触发器强拦，并发也拦得住。

## `/dashboard` 用量信息 —— 看用量

最上面是**额度区**，**所有人（包括管理员）都只显示自己的额度**：

| 角色 | 看到什么 |
| --- | --- |
| 普通用户 | **限额 / 已用 / 余额** 三张卡 + 进度条。额度是账号级的（名下所有密钥合计），见下面「用量限额」 |
| 管理员 | **一模一样**：也只有自己的额度。管理员自己也可能被设了限额 |

全站**上游账单这里看不到**，位置是 `/admin` 的「上游账单」Tab（见下面「账单只有一个地方看」）。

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

> **账单只有一个地方看（2026-12 归一化）**：`/dashboard` 顶部**所有人都只显示「我的额度」**
> （限额 / 已用 / 余额），管理员也一样。上游全站账单**只在 `/admin` 的「上游账单」Tab**。
> `/dashboard` 右上的导航里**没有**「全站账单」链接了（手机上太挤，而且管理员进 `/admin`
> 本来就两步）——这个页面连调 `/api/billing` 的代码都不存在，
> 比「接口鉴权拦住」更干脆。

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

## `/orders` 我的订单 —— 爱发电充值

用户自助充值入口（V1）。**不依赖 Webhook**：用户付完款回页面点「我已支付」，
服务端调爱发电开放 API 查单确认后才入账。完整设计见 [AFDIAN.md](AFDIAN.md)。

- **充值口径是美元本金**：顶部输入「目标本金（美元）」（默认 $10），
  输入时 debounce 调 `GET /api/pay/afdian/quote` 实时显示报价：
  **服务费**（后台分段累进阶梯，默认 0 起 10%、$10 起 8%、$30 起 5%）、
  **应付人民币** =（本金 + 服务费）× 汇率。
  点「去爱发电支付」= **POST 建单**：当前页先弹遮罩模态「正在创建订单」（至少 2.5 秒），
  建单成功后模态切换成订单信息（订单号 / 目标额度 / 服务费 / 应付 +
  「去这里付款」「我已付款」「取消」按钮）。**不自动开窗**——异步 window.open 会被
  浏览器拦截（Chrome / Safari 都会），改成用户点「去这里付款」（同步手势，一定放行）
  在新窗口打开付款页。这样用户从爱发电切回本页时弹窗还在，一眼就能看到下一步该点哪儿。
  付款页里应付人民币和订单留言（归户码 `REL-XXXXXXXX`）都已预填。用户可在爱发电页面改金额：
  付少按比例少到账、付多最多按目标本金到账。**留言码是到账凭证，不要改**——服务端靠它把付款对到订单上。
- 订单卡片列表（手机单列 / 桌面多列）：订单号、状态徽章、创建时间、
  **目标额度 / 服务费 / 应付人民币**、实付金额、到账美元额度、留言码、爱发电单号。
  每页 20 条，上一页 / 下一页。
- 状态：`pending`（待支付）/ `credited`（已到账）/ `cancelled`（已取消）/
  `expired`（超 24h 未支付）/ `ignored`（实付 0，不入账）。
- `pending` 卡片上的按钮：
  - **去付款**：重新打开这笔订单的付款链接，同时弹出引导模态（回来点「我已付款」）；
  - **我已支付**：触发查单。查到并入账 → `credited`；查不到 → 提示「可能还没到账，30 秒后可再试」，
    按钮禁用 30 秒防连点（服务端本身也幂等，不会重复加钱）。
    `cancelled` / `expired` 卡片上这个按钮文案变成「我已支付，补查」。
  - **取消订单**：二次确认，**取消前会先查单**；已支付的一律不能取消（会先入账）。
    取消后订单**保留为 `cancelled` 记录**，不删除。
  - **删除订单**：未付款的单删除 = **先取消、再删除**；删除前服务端会查一次单，
    防「已付款但还没入账」的单被删掉（查到已付会先入账，这张单就删不了）。
- `cancelled` / `expired` 卡片：可「重新下单」（把本金回填到顶部输入框），
  也有 **「我已支付」补查**——到账延迟或取消与付款撞车时，用户付了钱仍能点它补入账
  （服务端入账事务允许这两种状态补入账，`out_trade_no` 唯一约束保证不会重复加钱）。
  另有 **「删除订单」**（同样先查单确认未付款）。
- `ignored`（0 元单）卡片只给「删除订单」；`credited` 卡片**没有任何按钮**——
  已到账的单不能删，对账要用。

> 充值入口是否可用由 **`/admin` →「收费管理」→「爱发电充值」** 的启用开关与凭据决定：
> 开关关掉、或 `user_id` / Token 没配齐时，**报价接口和建单接口都返回 403**，
> 页面提示去联系管理员（不是只拦建单，避免「看得到价、点支付才 403」）。
>
> 单笔范围：本金 **$1 – $1 000 000**；另外服务端还卡**应付人民币 ≥ ¥1 且 ≤ ¥30 000**
> （爱发电平台单笔上限），越界回 400 并说明怎么调。

## `/admin` 管理面板 —— 仅管理员

**分六个 Tab（2026-12 改）**，页面顶部一排：**上游账单 / 模型单价 / 收费管理 / 网站设置 / 用户管理 / 审计**。

> 为什么是 Tab 不是多个页面：管理功能塞一页会很长，但**拆成多个路由 = 多开几个
> 「只有管理员能进」的入口，攻击面反而变大**。所以 Tab 用纯前端切换（隐藏 / 显示 DOM），
> URL 不变、不新增路由；刷新后靠 `location.hash`（`#billing` 等）停在原板块，
> 也记在 `localStorage` 里。没选中的面板只是 `display:none`，DOM 还在——
> 所以面板里**不要放任何敏感明文**，密钥一律走后端打码（这条本来就是这页的规矩）。

**① 上游账单**：已用金额（上游 `/v1/dashboard/billing/usage`，美分换算）、
   充值额（数据库流水求和）、估算余额 = 充值额 − 已用。
   能「记一笔」（正数充值 / 负数扣减）或「直接调成」某个数，每次调整留一条流水、可撤回。
   - 「刷新」按钮强制重查上游，**顺带把「待定」金额结掉**：没配单价的调用只能靠
     「上游累计花费 − 已登记」做差值估算，而这就必须查一次上游。
     注意这里**不是唯一时机**：每次调用结束时，只要本轮确实有「匹配不上单价」的待结算记录，
     `trackCall()` 也会触发一次降级结算（5 秒超时、同实例 30 秒冷却），见
     [ARCHITECTURE.md](ARCHITECTURE.md) 的「用量与计费」。账单刷新是「全量、不受冷却限制」的那一次。
**② 模型单价**（2026-12 从「收费管理」拆出来独立成 Tab）：
   - **模型单价数据源**：一个 URL 输入框（默认 `https://llm24.net/provider/aihubmix`），
     配完必须过 SSRF 校验才让存（只允许 https、禁私网，见 `lib/priceSync.ts` 的 `checkSourceUrl`）。
   - **刷新费率**：抓数据源、跟库里比对、显示差异；**预览不写库**，「应用」才写。
     小幅变动（≤20%）和新增可以一键应用，**大幅变动必须逐条勾选**。
   - **模型单价明细**：新增 / 修改 / 删除单个模型的单价，带搜索；
     下面是「全站有调用痕迹但没配单价」的清单（点一下填进表单）。
     这块就是原来的 `/dashboard/pricing` 页面，已整体搬过来。
     缺价清单**只有管理员能拿到**：`GET /api/pricing` 对普通用户让 `missing` 恒为空数组。
**③ 收费管理**（2026-12 新增，现在只剩跟钱有关的服务费）：
   - **服务费计算器**：输入目标本金（美元）→ 分段累进算出服务费 / 总美元 / 平均费率，带分档明细。
     **这张阶梯就是 /orders 充值的实际收费规则**：报价与订单快照都用它，
     保存后立刻影响新报价。阶梯可完全自定义（加档 / 删档 / 改费率）。
   - **爱发电充值**（2026-12-03 新增）：创作者 `user_id`（明码回显）、API Token
     （加密存库、输入框留空 = 不修改、可单独「清除 Token」）、启用开关。
     凭据**全部存 `relay_settings`，不读环境变量**，保存即生效。
     旁边「测试连接」真去请求一次爱发电开放 API，当场确认凭据通不通。
   - 阶梯存 `relay_settings.service_fee_tiers`，**和 /orders 报价、订单快照共用同一份**
     `lib/serviceFee.ts` 的 `calcQuote`，不存在两套算法；
     默认阶梯是 `[{from:0,rate:1.0},{from:10,rate:0.8},{from:30,rate:0.5}]`
     （rate 的含义是「这一档里每 10 美元收多少美元」）。

**④ 网站设置**：三块，交互风格统一（**都是「已保存只显示状态 / 打码，输入框留空 = 不修改，
   要清掉得点清除并二次确认」**）：
   - **上游密钥**：只显示是否已配置 + 打码预览，不回显明文，填新的保存即生效。
   - **可信客户端 IP**（2026-12-04 加界面）：取 IP 模式下拉（`cloudflare` / `vercel` /
     `direct` / `none`，另有「（未配置）」选项对应库里没配过）+ CF 共享密钥密码框（留空 = 不修改）。
     状态行显示**生效模式**和「共享密钥：已配置 / 未配置」；**选了 cloudflare 却没配密钥时会
     当场红色告警**（这是最容易配错、且配错后完全静默的一步）。密钥**任何情况下都不回明文、
     也不回打码预览或长度**，只回布尔——泄露一点就够缩小试错空间。
     这两个键原先只有接口（2026-12-03～12-04 之间要用 curl 配），现在界面和 curl 都能用。
   - **请求头**：可配多条，**加进所有发往上游的请求**，不按路径区分，已保存的值只显示掩码。

   `POST /api/admin/settings` 收这些字段的语义：**不传 = 不动，空串 / null = 清除**；
   判「传没传」用 `!== undefined`（空串恰恰是「清除」这个有意义的指令）。
   `/api/ping` 会公开回 `ipTrust`（生效模式）；
   `GET /api/admin/settings` 的 `settings.ip_trust` 回
   `mode` / `configured` / `origin_key_configured`。

**⑤ 用户管理**：列出所有账号（用户名、角色、创建时间、密钥数、**已用 / 限额**）。
   - **搜索框在用户列表正上方**（不是页面标题旁边——那儿下面隔着限额总览、说明和新账号表单，
     容易误会成筛上面那些东西）。按用户名边打字边筛（前缀 / 中缀 / 后缀，大小写不敏感），
     右边显示「共 N 个 / 找到 N / 总数」；`Esc` 或清空恢复全部。筛选在浏览器里做，不发请求。
     样式和交互复用「模型单价」Tab 的 `.searchwrap` / `.search` / `.searchcount`
     （那几个类名和脚本随 `/dashboard/pricing` 一起搬到了 `/admin`）。
   - 手机（≤640px）上是**卡片**不是表格：用户名 + 角色 / 密钥数·创建日期 / 已用·限额 +
     通栏进度条 / 操作按钮各占一行。额度为 $0 的账号不画条，改说「还没分配额度」。
   - 卡片模式下 `#users` 容器本身有 `padding: 6px 14px`，卡片不再贴着列表方框的四边
     （表格有自己的单元格 padding，不需要这层）。
   - 「已用 / 限额」是一根**进度条**：绿色正常，到 80% 变黄，超了变红并标注「已超限」。
     一眼能看出谁快满了，不用逐个读数字。
   - **限额**：每行右侧的小按钮（这页最常用的操作，做成实心按钮；超限时变红）。
     点开弹窗设美元上限，见下面「用量限额」一节。**留空保存 = 设成 $0 = 停用**，
     没有「取消限额」了——以前留空是「取消 = 不限」，现在正好反过来了。
   - 保存时按钮会变成「保存中…」并禁用——**必须有这个可见反馈**，
     否则余额校核要查上游，慢的那几秒看起来就是「点了没反应」（踩过）。
   - 顶部有「已分配限额 / 剩余估算余额」总览，改限额前先看这里。
   - **总额硬校验**：保存限额时会算「所有用户限额之和」，超过剩余估算余额就拒绝，
     并告诉你差多少；余额查不到时放行但弹警告。
   - 新建账号：用户名 + 密码 + 角色 + **额度**。「随机生成」按钮**只把随机密码填进输入框**，
     不提交任何请求；管理员可以手动改，也可以反复点重新生成，**必须再点「保存」才真正创建**。
     额度留空 = $0（账号建出来但调用全拦，之后点「限额」再分配）。
   - 重置密码：弹框设新密码（同样带随机生成），保存后旧密码立即失效，
     **该账号所有已登录设备也会立即掉线**（`session_version` +1，见 SECURITY.md「会话可撤销」）。
   - **下线**（2026-12-02）：每行有「下线」按钮，只让这个账号的所有会话失效，
     **不封号、不影响密钥**。用于「密码可能泄露，先踢掉在线设备」这类场景；
     他重新登录就能继续用（前提是账号没被封）。
   - 改角色 / 删账号：**最后一个可用管理员不能降级或删除**，否则没人能管理后台。
     「可用」指 `status='active'`——已封禁的管理员不算，删/降他不受影响（2026-12-04 收紧）。
   - **封禁 / 解封**（2026-12-02）：每行（手机上每张卡片）有「封禁」按钮，已封禁的显示「解封」。
     封禁是**永久**的，没有到期时间。封禁后这个账号：
     ① 不能登录；② 已登录的会话立即失效；③ **名下所有 API 密钥立即拒绝服务**。
     被封的行会淡显，用户名后面挂一个红色「已封禁」标签，不用点开就能看出来。
     确认框里写明了「名下 N 把密钥会立即失效」——管理员容易以为只是停了登录，
     实际连他程序在用的密钥一起停了，这点必须说在前面。
     **密钥本身不删也不停用**，解封后自动恢复，用户不用重新发密钥。
     封禁按钮是橙色（`.warn`）而不是红色：封禁可逆、删除不可逆，两者视觉上要分开。
     和降级 / 删除一样，**最后一个「可用」管理员不能封禁**（已封禁的不算可用）。
     详见 [SECURITY.md](SECURITY.md) 的「账号封禁」一节。
   - 创建成功后提示「请把账号密码发给对方自己留存」。
   - ⚠️ **密码只存哈希，管理员也看不到别人的密码**。朋友忘了密码 = 重置一个新的给他。

> 以前这个模块叫「计费请求头」，只能配一条、只用在查账单上。2026-12 改成通用的一组。

**⑥ 审计日志**（2026-12-02 新增）：只读列表，记录**谁、什么时候、对谁、做了什么**。
   顶部可按动作筛选，每次加载 50 条（上限 200）、可「加载更多」，显示「已显示 N / 共 M 条」。
   记录范围（白名单见 `src/lib/audit.ts` 的 `AUDIT_ACTIONS`）：登录 / 登录失败 / 退出所有设备、
   建号、改密、改角色、封禁 / 解封、改限额、删号、强制下线、改站点设置、改 / 删单价、
   应用费率、调整 / 撤回充值，以及**爱发电订单的创建 / 入账 / 取消 / 删除**
   （`afdian.order_created` / `credited` / `cancelled` / `deleted`）。
   - **detail 里不含密码、上游密钥、请求头值和用户密钥明文**；设置类只记改了哪些字段名。
   - 写入是旁路：审计失败不影响业务操作，只是少一条日志。
   - 完整字段、隐私红线、加新动作的流程见 [AUDIT.md](AUDIT.md)。

## 接口一览

所有接口除非注明，都要求**登录**（Cookie `relay_session`）。错误体统一 `{ error, detail? }`
（例外：`/api/balance` 是 `{error, detail?}` 但文案固定，见下节）。
**统计未启用**（没配 `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY`）时，除 `/api/auth/login`、
`/api/auth/logout`、`/api/auth/register`、`/api/ping`、`/api/balance` 以外的接口一律回
**503** `{error:"统计未启用"}`。

| 方法 | 路径 | 权限 | 作用 |
| --- | --- | --- | --- |
| `POST` | `/api/auth/login` | 公开 | `{username,password}` 登录 → `200 {ok:true, user}`，种 Cookie。密码错 / 被封 → `401 {error:"用户名或密码不对（如果账号已被停用，请联系管理员）"}`；限流（用户名 + IP 双桶，20 次 / 5 分钟）超了同样 401 但带 `Retry-After`；body 不是 JSON → 400；异常 → 500 |
| `POST` | `/api/auth/logout` | 公开 | 退出，清 Cookie → `{ok:true}`（不校验登录态，不需要 body） |
| `POST` | `/api/auth/logout-all` | 登录 | 退出**所有设备**：`session_version` +1，旧 Cookie 全部失效 → `{ok:true}`，顺带清本机 Cookie |
| `POST` | `/api/auth/register` | 公开 | **恒 403** `{error:"注册已关闭，请联系管理员开通账号"}`：注册已关闭，连 body 都不解析 |
| `GET` | `/api/me` | 登录 | 当前用户 `{user}`；未登录 401 |
| `GET` | `/api/me/quota` | 登录 | 我的额度 `{limit, spent, remaining, percent, over}`；id 只从会话取，不接受任何参数 |
| `GET` | `/api/keys` | 登录 | 我的密钥 `{keys, limit:5}`（不含明文） |
| `POST` | `/api/keys` | 登录 | `{name?}`（最长 60 字，可省略）→ **201** `{key, plaintext}`，**明文只此一次**；已满 5 把 → **429** |
| `PATCH` | `/api/keys/<id>` | 登录 | `{name?, status?}` 改名（`name` 可为 `null`/字符串）/ 停用启用（`status` 只能是 `active` / `disabled`）→ `{key}`；id 非法 / body 非法 / 没有要改的字段 → 400；不是自己的 → 404 |
| `DELETE` | `/api/keys/<id>` | 登录 | 删除 → `{ok:true}`；不是自己的 → 404 |
| `GET` | `/api/stats?days=7&key_id=N` | 登录 | 用量聚合（只统计 `/v1/chat/completions`，含最近 10 条）；`days` 默认 7、夹在 1–90；`key_id` 非法 → 400、不是自己的 → 404 |
| `GET` | `/api/calls?page=1&limit=30&path=all\|chat\|aux&status=all\|failed&key_id=N` | 登录 | 记录页分页 → `{rows, total, page, pages, limit}`；`limit` 默认 30、夹在 1–100；页码越界自动落到最后一页；未知的 `path` / `status` 静默按 `all` |
| `GET` | `/api/billing?recheck=1` | **admin** | 账单 + 流水；先 `settleOnce()` 结算待定金额，再查上游 → `{used_usd, charged_usd, remaining_usd, ledger(最近 100 条), fallback_initial, usage_source, usage_error?, upstream, billing_enabled}`。`recheck=1` 时不缓存，否则 `private, max-age=60` |
| `POST` | `/api/billing` | **admin** | `{"amount":20,"note"?}` 记一笔；`{"set":30,"note"?}` 直接调成（差值 < $0.0001 时回 `{ok:true, changed:false}`，不写流水）；两者都不是有效数字 → 400 |
| `DELETE` | `/api/billing?id=12` | **admin** | 撤回第 12 条流水；`id` 非法 → 400 |
| `GET` | `/api/pricing?key_id=N` | 登录 | 单价表全量 `{rows, missing}`。`missing`（最近 30 天有调用但没配单价的模型）**只有管理员拿得到**，普通用户恒为空数组 |
| `POST` | `/api/pricing` | **admin** | `{model, prompt_per_mtok, completion_per_mtok, note?}` 新增 / 修改单价 → `{ok:true}`；模型名为空或超 120 字 / 单价不是非负数字 → 400 |
| `DELETE` | `/api/pricing?model=...` | **admin** | 删一条单价 → `{ok:true}`；缺 `model` → 400 |
| `GET/POST` | `/api/admin/settings` | **admin** | 站点设置。`GET` → `{settings, headers}`（密钥只有打码预览）。`POST` 字段：`aihubmix_api_key`（空串 = 清除）、`headers`（**整份覆盖**）、`pricing_source_url`（空串 = 恢复默认，过 SSRF 校验）、`service_fee_tiers`（整份覆盖，`[]`/`null` = 恢复默认）、`afdian_user_id` / `afdian_token` / `afdian_enabled`、`ip_trust_mode`（只收 `cloudflare`/`vercel`/`direct`/`none`，其它值 400）、`origin_verify_key`。不传 = 不动。什么都没传 → 400 |
| `GET` | `/api/pay/afdian/quote?usd=10` | 登录 | 充值报价：`{usd_amount, fee_usd, fee_percent, total_usd, cny, rate}`（限流 60 次/分钟 → 429）；`usd` ≤ 0 或超上限 → 400；充值未开启 / 没配凭据 → **403**；汇率查询失败 → 500 |
| `GET/POST` | `/api/pay/afdian/orders` | 登录 | 爱发电充值：`POST {usd_amount}`（**目标本金，美元**，范围 1–1 000 000）建单 → `{order, pay_url}`（限流 10 次/分钟）；充值未启用 → 403；金额越界 → 400。`GET ?page=1`（正整数，否则 400）我的订单 → `{orders, total, page, page_size:20}`，每笔订单都带 `pay_url`（非 pending 或未配置时为 `null`） |
| `POST` | `/api/pay/afdian/orders/<id>/check` | 登录 | 「我已支付」：查单并尝试入账（`pending` / `expired` / `cancelled` 都可查，入账走单事务 RPC）→ `{order, result}`，`result` ∈ `credited`/`pending`/`cancelled`/`expired`/`ignored`（限流 20 次/分钟 → 429）；订单不存在 / 不是自己的 → 404 |
| `POST` | `/api/pay/afdian/orders/<id>/cancel` | 登录 | 取消订单：**先查单**，只有未支付能取消 → `{order, result}`，`result` ∈ `cancelled`/`credited`/`not_available`（限流 20 次/分钟 → 429）；订单不存在 / 不是自己的 → 404 |
| `DELETE` | `/api/pay/afdian/orders/<id>` | 登录 | 删除订单：**先查单**；`pending`/`expired` 删除 = 先取消再删，`credited` 不能删 → `{result, order}`，`result` ∈ `deleted`/`credited`/`not_allowed`（删除成功时 `order` 为 `null`，其余回删除前快照）。限流 20 次/分钟 → 429；订单不存在 / 不是自己的 → 404 |
| `POST` | `/api/admin/afdian/test` | **admin** | 测试爱发电连接 → `{ok, ec?, em?}`；未配置 / 凭据错 / 网络挂都返回 **200**（只是 `ok:false`） |
| `GET` | `/api/admin/pricing/sync?url=...` | **admin** | 抓单价数据源、跟库里比对，返回差异预览（**只读，不写库**）→ `{ok, url, fetched_ms, bytes, upstream_count, diff}`；可临时覆盖数据源地址（同样过 SSRF 校验）；抓取失败 → **502** |
| `POST` | `/api/admin/pricing/sync` | **admin** | 应用单价刷新：`{auto:true}` 或 `{models:[...]}`（最多 5000 个；非 auto 且没给数组 / 空数组 → 400），价格由服务端重新抓定 → `{ok, applied, models}`；抓取失败 → **502**；没有可写的变动 → `{ok:true, applied:0, message}` |
| `GET/POST` | `/api/admin/users` | **admin** | `GET` → `{users:[{id,username,role,status,created_at,key_count,credit_limit_usd,spent_usd,over_limit}], quota:{allocated_usd,remaining_usd,over,error?}}`。`POST {username,password,role?,limit_usd?}` → **201** `{user, allocation_warning?}`；不传限额 = $0；用户名 / 密码不合格、角色不是 `admin`/`user`、限额负数 → 400；用户名已存在 → **409**；给了额度且超额 → 400；校核本身失败 → 500 |
| `PATCH/DELETE` | `/api/admin/users/<id>` | **admin** | `PATCH {password?, role?, limit_usd?, status?}` → `{user, allocation_warning?}`：重置密码、改角色、设限额（`limit_usd:null` / `""` = **$0**，不传 = 不动）、封禁/解封（`status:"banned"\|"active"`）；什么都不传 → 400；最后一个**可用**管理员降级 / 封禁 → 400；超总额 → 400。`DELETE` → `{ok:true}`；最后一个**可用**管理员 → 400。两条都：id 非法 → 400，账号不存在 → 404。**「可用」= `role='admin' and status='active'`**：已封禁的管理员登不进后台，不占这个名额，删/降他照常放行 |
| `POST` | `/api/admin/users/<id>/sessions` | **admin** | 强制下线：该账号所有会话立即失效（不封号、不动密钥）→ `{ok:true}`；id 非法 → 400；账号不存在 → 404 |
| `GET` | `/api/admin/audit?limit=50&offset=0&action=user.ban` | **admin** | 审计日志 → `{total, rows}`；`limit` 默认 50、越界**钳到** 1–200（非整数才 400），`offset` 负数钳成 0；`action` 只收 `AUDIT_ACTIONS` 白名单里的值，其它 → 400 |
| `GET` | `/api/balance` | **密钥** | 免登录查**账号余额** + 这把 key 的用量，见下节 |
| `GET` | `/api/ping` | 公开 | 健康检查 → `{ok:true, stats:"enabled"\|"disabled", time, ipTrust}`；不含上游地址 |

**数据库表**（`supabase/schema.sql` 全量建，老库按 `migrations/` 顺序跑增量）：

| 表 | 存什么 | 谁在用 |
| --- | --- | --- |
| `relay_users` | 网站账号（scrypt 哈希、角色、`credit_limit_usd` 限额、`session_version`） | 登录、用户管理、限额 |
| `relay_keys` | 每个用户的 `sk-oly-*` 密钥（sha256 哈希、前缀后缀、状态） | 转发鉴权、用量筛选 |
| `relay_usage` | 每次调用的记录（模型、token、耗时、状态码、金额、`key_id`） | 用量统计、记录页、限额 |
| `relay_usage_snapshot` | 上游累计花费的采样点（单行，带 `seq` 乐观锁） | 差值结算（meter.ts） |
| `relay_pricing` | 模型单价（美元 / 百万 tokens） | 单次金额结算 |
| `relay_charge_ledger` | 充值 / 扣减流水；**充值额 = 流水求和** | 账单页、剩余余额校核 |
| `relay_settings` | 站点设置：上游密钥、自定义请求头、爱发电 token、`origin_verify_key`（**加密**，见 `SECRET_KEYS`）；单价数据源、服务费阶梯、爱发电 user_id / 开关、`ip_trust_mode`（明码） | 转发、账单、刷新费率、计算器、充值、取客户端 IP |
| `relay_afdian_orders` | 爱发电充值订单（状态、下单/实付金额、汇率快照、归户码、爱发电单号） | `/orders`、查单入账（迁移 `20261210`） |
| `relay_audit_log` | 管理操作审计（操作者快照、动作、目标、detail JSON、来源 IP） | 管理页「审计」Tab；见 [AUDIT.md](AUDIT.md) |
| `relay_rate_limits` | 跨实例限流计数（bucket / count / reset_at） | `relay_rate_limit_hit` RPC |

> 没有「当前充值额」这张表/这个字段：金额是**一条条流水**记的，当前值永远是求和。
> 这样每次调整都能撤回，也能看出谁什么时候改过。

**`key_id` 语义**（stats / calls / pricing 一致）：不传或 `all` = 我的全部；
不是自己的密钥 → 404（不告诉你「存在但不是你的」）；非法 → 400。
普通用户即使把别人的 `key_id` 塞进来也只会看到自己的数据，因为范围判断只有 `buildScope` 一处。

### 免登录查余额与用量：`GET /api/balance`

给「调用方只想问一句『我还能花多少』」的场景——不登录网站，也不用额外令牌，
**出示账号下任意一把 key** 就行。

```bash
curl "https://你的域名/api/balance?days=7" \
  -H "Authorization: Bearer sk-oly-你的密钥"
```

- **凭证只用标准 `Authorization: Bearer`**，和转发路由同一个头，调用方不必记第二个名字。
  旧的自定义头 `X-Relay-Key` 已彻底取消，用它带密钥只会 401。
- **余额是账号级**：同一账号下的任意一把 key 查到的 `balance` 完全相同。
  限额本来就按账号分（账号下几把 key 花的是同一个池子），拆到单把 key 没有意义。
- **用量是密钥级**：`usage` 里只含**这一把 key 自己**的调用记录。
  SQL 层硬写 `.eq("key_id", key.id)`，不是靠过滤。
- **绝不返回**：全站账单、充值流水、上游地址、同账号其它 key 的明细。
  这些是管理员的商业信息，持 key 者不需要也不该拿到；要看全站账单去 `/api/billing`（仅 admin）。
- `days` 只接受 1 / 7 / 30（不传 = 7），其他值 400 `{"error":"days 只能是 1、7、30"}`。
- 不存在 / 已停用 / **账号已被封禁** / 没带 / 格式不对 / 查库失败 → 一律
  `401 {"error":"invalid or missing relay key"}`，文案完全一致，不给人靠报错猜哪把还在。
- 限流 **每把密钥每分钟 60 次**，超了 `429` + `Retry-After`。
  用的是数据库共享计数（`hitRateLimitShared`），多实例共用一个额度；RPC 故障时自动退回进程内计数。
- 统计未启用（没配 Supabase）时回 **503** `{"error":"stats disabled"}`。
- 查询失败回 **500** `{"error":"查询失败", "detail": ...}`。
  响应带 `Cache-Control: private, max-age=15`。

返回体：

```json
{
  "balance": {
    "key": { "id": 8, "name": "my-script", "masked": "sk-oly-itua2k…b26y" },
    "account": { "id": 3, "username": "olysad" },
    "limit_usd": 5,
    "spent_usd": 1.2,
    "remaining_usd": 3.8,
    "percent": 24,
    "blocked": false,
    "scope": "account"
  },
  "usage": {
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
}
```

> **`blocked` 和转发真的拦不拦是同一个判断**：都走 `quota.ts` 的 `isOverLimit`，
> 不存在两套口径。`limit_usd` 为 0 时 `percent` 是 `null`（没法除），`blocked` 一定是 `true`。
>
> 这个接口原来叫 `/api/usage/by-key`（只查用量、不返回余额），已更名为 `/api/balance`
> 并扩展成同时返回余额。旧的路径不再保留——它还没有对外承诺过兼容。

> 登录状态下进 `/dashboard` 看用量是「给网站账号看的」；这个接口是「给密钥自己看的」，
> 两条路互相独立，凭证不同。
