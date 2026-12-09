# 技术债总账

> **这个文件只记「还没修的东西」。** 修完的条目直接从本文件删掉——
> 它们已经进了 [HISTORY.md](HISTORY.md)，那是「过去发生过什么」该待的地方。
> 两份文件各管一头，**不要把已修的留在这里当纪念品**。
>
> 各专题文档里的技术债只保留一句「详见技术债总账」，细节、修法、验收标准都写在这里。

---

## 怎么用

1. **加一条**：在下表加一行，写清「在哪、什么问题、怎么修」。专题文档里只留一句
   「详见[技术债总账](TECH-DEBT.md)」，**不要写编号**——编号会随拆分调整，写了就得回来改。
2. **修完**：从本文件删掉，去 HISTORY.md 记一笔。**不保留**。
   怕被重新提出来？那是 PITFALLS 的活——把「为什么这不是问题」写成一条教训，比留一张过期的工单有用。
3. **`部分修` 必须写清哪一半成了、哪一半没成**，否则读的人会当成全修完了。

---

## 总览

| 编号 | 一句话 | 严重度 | 状态 |
| --- | --- | --- | --- |
| [A2](#a2) | 差额分配里「分不出去的钱」只打 `console.warn` | 🔴 高 | ⏳ 待修 |
| [B1](#b1) | `esc()` 有 5 份拷贝、3 种实现 | 🟡 中 | ⏳ 待修 |
| [B2](#b2) | 管理页 fetch 模板复制 22 份 | 🟡 中 | ⏳ 待修 |
| [B3](#b3) | `renderStatus()` 跨板块写入 | 🟡 中 | ⏳ 待修 |
| [B4](#b4) | 四个页面仍用 `DOMContentLoaded` | 🟡 中 | ⏳ 待修 |
| [B5](#b5) | 项目没有 lint 配置 | 🟡 中 | ⏳ 待修 |
| [C1](#c1) | `relay_usage` 没有单一写入边界 | 🟡 中 | ⏳ 待修 |
| [C2](#c2) | `meter.ts` / `orderStore.ts` 等几乎没测试 | 🟡 中 | ⏳ 待修 |
| [C3](#c3) | `lib/` 28 个文件平铺一个目录 | ⚪ 低 | ⏳ 待修 |
| [D1](#d1) | `/api/pricing` 在路由层写 SQL | ⚪ 低 | ⏳ 待修 |
| [D2](#d2) | 界面可见文案写了上游真名（`admin/page.tsx`） | ⚪ 低 | ⏳ 待修 |
| [D3](#d3) | `modelWhitelist` 三级回退没有直接单测 | ⚪ 低 | ⏳ 待修 |
| [D4](#d4) | `admin-dom-contract.test.ts` 注释与代码不符 | ⚪ 低 | ⏳ 待修 |
| [E2](#e2) | 网页对话上下文不裁剪，越聊越贵 | 🟡 中 | ◐ 部分修 |
| [F1](#f1) | 爱发电 4 项端到端场景未实测 | 🟡 中 | ⏳ 待修 |
| [H1–H10](#h1) | 联网搜索 + 图片审查后遗留（10 条） | 🟡 中 | 见 H 节 |
| [I2](#i2) | 联网搜索 Key 未配到生产 | 🟡 中 | ⏳ 待办 |
| [K1](#k1) | 本轮新发的图没有体积闸门（6×4MB 可超 30MB 上限） | 🟡 中 | ⏳ 待修 |
| [K2](#k2) | `trimHistory` 对图片按固定 2000 字符折算（低估两千多倍） | 🟡 中 | ⏳ 待修 |
| [K3](#k3) | **上游间歇性丢图**：图发出去了但模型说看不到，且失败是静默的 | 🟡 中 | ⏳ 待修 |
| [W1](#w1) | Waffo Webhook 只有一把验签公钥，`prod` 事件会验成 401 | 🔴 高 | ⏳ 待修 |
| [W2](#w2) | Waffo 入账链路整条没做（订单表 / 下单 / 入账 / 退款拒付争议） | 🟡 中 | ⏳ 待修 |
| [W3](#w3) | Waffo 测试数据与 ¥3 实付款未清理 | ⚪ 低 | ⏳ 待办 |

> 严重度：🔴 高 = 会影响钱 / 安全 / 用户直接用不了；🟡 中 = 会难受或埋雷；
> ⚪ 低 = 代码组织 / 可维护性。
> 状态只有三种：⏳ 待修 / ◐ 部分修 / 🚫 不修（有意保留，必须写理由）。
> **已修的不会出现在这里**——它们进了 HISTORY.md。

---

## A. 钱、安全、和用户直接感受

### A2. 差额分配里「分不出去的钱」只打 `console.warn` ⏳ 待修
<a id="a2"></a>

- **位置**：`src/lib/meter.ts` 的 `settleOnce`，两处：
  1. `budget > MIN` 但没有可分配对象时，`advanceBaseline` 直接把这笔上游增量「消费掉」；
  2. `rest` 整轮分完还有剩（超过 `MIN = 0.000001`）时直接丢弃。
- **问题**：上游真实花费 > 全站已登记金额时账面长期偏低，**而记录只进 `console.warn`**。
  多实例部署下 warn 会被淹，事后无法审计「少记了多少、什么时候、为什么」。
  **这是全项目唯一「会悄悄少记账」的地方。**
- **修法**：新建表 `relay_unallocated(amount, reason, snapshot_seq, created_at)`，
  两处丢弃都写进去；管理页「上游账单」旁边显示「未分配差额」合计。
  要跟着 `advanceBaseline` 的 `seq` 一起写，方便和 `relay_usage_snapshot` 对账。
- **建议和 C1 一起做**（C1 要收拢这张表体系的写入边界）。
- **明细规则**：见 [BILLING.md](../BILLING.md)（计费另有规定的，从其规定）。

## B. 前端脚本层（`pageScript.ts` 那套原生 JS）

> 背景：管理页交互逻辑是 `src/app/admin/pageScript.ts`——2800+ 行**原生 JS 字符串**，
> 包在 `String.raw` 里由 `AdminBoot` 注入。**TS 完全检查不到它内部**，
> 拼错一个 id 就是线上静默失效（2026-12-01「按钮点了没反应」就是这么来的）。
> B1–B4 都在这一层。

### B1. `esc()` 有 5 份拷贝、3 种实现 ⏳ 待修
<a id="b1"></a>

- **位置**（2026-12-05 实测，**共 5 份**）：
  - 只转 `& < > "`（**不转单引号**）：`admin/pageScript.ts` 的 `esc`、
    `dashboard/pageScript.ts` 的 `esc`、`dashboard/calls/PageScript.ts` 的 `esc`；
  - 转 5 个字符：`console/page.tsx` 的 `esc`、`orders/page.tsx` 的 `esc`。
- **当前恰好安全**（不转单引号那 3 份只往双引号属性里插），但这只是运气——
  谁写一句 `<td onclick="f('...')">` 就是 XSS，而且没有任何工具会警告。
- **修法（成本最低、收益最高）**：把转 5 个字符的版本放进取 `_components/toastHelper.ts`
  的 `TOAST_HELPER_JS`（5 个页面都注入它），删掉 5 份本地定义。约 30 行改动，
  XSS 半径从 5 个文件收拢到 1 处。

### B2. 管理页 fetch 模板复制了 22 份 ⏳ 待修
<a id="b2"></a>

- **位置**：`admin/pageScript.ts` 约 22 处「fetch → 401 跳转 → 403 提示 → !ok 取 error
  → catch 网络错误 → finally 复位」。
- **已经有 2 种不一致**：16 处用 `'/admin'`、6 处用 `location.pathname`——
  后者**丢掉了 `#tab`**，登录回来后落到「上游账单」而不是原来的 Tab。
  另有 1 处（`saveLimit`）catch 里只写元素不发 toast。
- **修法**：加一个 `ADMIN_API_HELPER_JS`（跟 `TOAST_HELPER_JS` 同一套模式），
  导出 `apiPost/apiGet` 统一处理 401/403/网络错误。
  `orders/page.tsx` 和 `console/page.tsx` 里已有的 `api()` 封装几乎逐字相同，可一起下沉。

### B3. `renderStatus()` 跨板块写入 ⏳ 待修
<a id="b3"></a>

- **位置**：`admin/pageScript.ts` 的 `renderStatus()`。它是「网站设置」板块的函数，却去碰
  「收费管理」的 `feeTiers`、「爱发电」的 `renderAfdian()`、「可信 IP」的 `renderIpTrust()`。
- **危险点**：「分节了但没解耦」——分节注释让人以为各节独立。
- **修法**：拆成 `renderUpstreamKey()` / `renderPricingSource()` / `renderServiceFee()` /
  `renderIpTrust()`，各自归位、由 `init()` 分别调用。约 40 行。

### B4. 四个页面仍用 `DOMContentLoaded` ⏳ 待修
<a id="b4"></a>

- `admin/pageScript.ts` 专门写过「不能只监听 `DOMContentLoaded`，注入时机受水合影响，
  某些场景会烧过去、整段静默失效」（2026-12-01 事故）；
- 但 `dashboard/pageScript.ts`、`console/page.tsx`、`orders/page.tsx`、
  `calls/PageScript.ts` **四个页面没跟上**，同一个坑仍可能在那几页复现。
- **修法**：把 admin 那段 `readyState + booted` 去重逻辑抽成公共 helper。

### B5. 项目没有 lint 配置 ⏳ 待修
<a id="b5"></a>

- `package.json` 无 `lint` 脚本，无 `.eslintrc*`。代码本身很干净（`console.log` 1 处、
  `TODO` 0 处），缺的不是自觉而是**门禁**——B1 能长到 5 份拷贝就是因为没有 lint。
- **最低配**：`eslint` + `@typescript-eslint`，先只开「禁止本地重定义 `esc`」
  「禁止裸 `innerHTML =` 拼接」两条。

---

## C. 结构与测试

### C1. `relay_usage` 没有单一写入边界 ⏳ 待修
<a id="c1"></a>

- **现状**：`usage.ts`（写记录）、`meter.ts`（3 处 update 结算）、`quota.ts`（读求和）、
  `api/pricing/route.ts`（绕开一切自己查）——**4 个模块直连同一张表**，
  共享同一条「`cost_usd` vs `estimated_usd`」口径，而 `rowCost` 只在 `quota.ts` 定义、
  `meter.ts` 自己另写一版。
- **后果已经出现过**：`api/pricing/route.ts` 的 `GET` 里那段「缺单价的模型」查询就是「绕过门面 → 各自长歪」的标本。
- **修法**：新建 `usageStore.ts` 收拢 `relay_usage` / `relay_usage_snapshot` /
  `relay_pricing` 的所有 SQL；金额口径合并成 `costOf(row)` 一个函数。
- **和 A2 一起做**（A2 要往这个表体系里加新表）。

### C2. `meter.ts` / `orderStore.ts` 等几乎没测试 ⏳ 待修
<a id="c2"></a>

- 2026-12-05 已把最危险的 delta 分配抽成 `planDeltaAllocation` 并配了 21 条用例
  （`tests/meter-delta.test.ts`），但 `meter.ts` + `orderStore.ts` 合计 1318 行，
  **绝大部分仍无测试**。
- **重要：不是「因为耦合所以测不了」**。`meter.ts` / `orderStore.ts` 顶层零副作用
  （`adminClient()` 懒创建），**完全能被 Node 直接导入**，只是没人写。
- 真正因机制测不了的只有两个：`apiAuth.ts`（`next/server`）和 `session.ts`
  （`next/headers`）——纯 Node 环境提供不了 Next 的请求上下文。
- **可以马上补的**（纯函数或接近纯函数）：
  - `orderStore`：状态机能删 / 能取消 / 能查单的判定、金额折算分支；
  - `meter`：`settleStaleEstimates` 的 7 天判定、`readSnapshot` 的缺列处理；
  - `keys.ts`：`looksLikeKey` / `readRelayKey`（`Authorization` 解析有
    「逗号合并 / 大小写 / 裸 token」三条分支，**是安全边界**，零测试）；
  - `priceSync.ts`：`checkSourceUrl` / `isPrivateAddress`（**SSRF 防线**，零测试）。
- **顺带**：`apiAuth.ts` 的 `jsonError` 组可以抽到 `lib/http.ts`（零依赖），
  抽完之后想测鉴权分支就不用拖进 `next/server` 了。
- 另见 D3（`modelWhitelist` 三级回退缺直接单测）。

### C3. `lib/` 28 个文件平铺一个目录 ⏳ 待修（低）
<a id="c3"></a>

- 层次全靠 import 语句和注释表达，没有物理边界。
- **不用加抽象层，只加目录**：`lib/domain/{users,keys,quota,pricing}`、
  `lib/flow/{meter,usage,orderStore,budget}`、`lib/infra/{config,supabase,settings}`。
- 低优先级：现在零循环依赖、扇出最高才 5，没有立刻会出事的迹象。

---

## D. 代码组织与小瑕疵

### D1. `/api/pricing` 在路由层写 SQL ⏳ 待修（低）
<a id="d1"></a>

- **位置**：`src/app/api/pricing/route.ts`。`GET` 直接 `adminClient().from("relay_usage")`
  查「最近 30 天用过但没配单价的模型」，`POST` / `DELETE` 直接写 `relay_pricing`。
- **违反的规矩**：「API 路由层一律很薄，不写 SQL、不做业务判断」。
- **怎么修**（对照做，风险很低）：
  1. `GET` 那段「缺单价的模型」搬进 `src/lib/pricing.ts`，导出
     `missingPricedModels(scope, days = 30)`。里面要用 `usage.ts` 的
     `applyUsageScope` / `scopeFilterIds`——**会引入 pricing → usage 依赖，
     要先确认不成环**（现在 usage 只依赖 keys/config/supabase，不成环，但加之前扫一眼）。
  2. `POST` / `DELETE` 的插入、更新、删除搬进 `pricing.ts`（`upsertPrice` / `deletePrice`）。
  3. 改完把这条记录标记为已修。
- **不影响功能**：这是代码组织问题，不是 bug。

### D2. 界面可见文案写了上游真名 ⏳ 待修（低）
<a id="d2"></a>

- **位置**：`src/app/admin/page.tsx` 里那句「AIHubMix 的 `/v1/models` 不返回价格……」
- **问题**：JSX 里的普通段落，**会直接渲染给管理员看**。违反
  界面文案不写死上游名字的规则（见 [ARCHITECTURE.md](../ARCHITECTURE.md)）
  （上游可换，名字进界面换家就得改；还泄露了「上游不返回价格」这个事实）。
- **修法**：把 `AIHubMix` 换成「上游」。

### D3. `modelWhitelist` 三级回退没有直接单测 ⏳ 待修（低）
<a id="d3"></a>

- **现状**：`tests/modelWhitelist.test.ts` 覆盖了 `parseWebModelWhitelist` /
  `isModelAllowed` 两个纯函数，但**「三级回退」这个核心逻辑没有直接单测**：

  | 库里的状态 | 生效名单 |
  | --- | --- |
  | 配过（含空数组） | 库里的，**连空数组也算数**（= 主动关闭） |
  | 没配过（返回 null） | `WEB_MODEL_WHITELIST_DEFAULT` 的 18 个试点模型 |
  | 读库抛错 | `[]`（= 关闭） |

  文档专门强调过「顺序不能乱」，却没有测试钉住它。
  现在 `api-chat-guard.test.ts` 里有一个「真实语义」用例，但它**只验了
  `parse([]) === []`**，名字比实际覆盖宽。
- **修法**：给 `getWebModelWhitelist()` 配一个假的 settings 后端（不用连库），
  把上表三行各配一条用例；顺带覆盖「读库抛错 → 关闭」这条 fail-closed 分支。

### D4. `admin-dom-contract.test.ts` 注释与代码不符 ⏳ 待修（低）
<a id="d4"></a>

- **位置**：`tests/admin-dom-contract.test.ts` 里那条「能扫出合理数量的 id 与调用」用例，注释写「页面 99 个、脚本 98 个
  （2026-12-05 实测）」，但实际断言是 `>= 50`。注释里的数字会随代码变动而过时。
- **修法**：把注释改成「只防正则失灵导致假通过，不追求精确数字」，
  或者直接去掉具体数字。

---

## E. 站内网页对话（`/chat`）的产品缺口

> 这些**大部分不是 bug，是没做**。但按「用户感受」排，它们和 bug 一样致命。
> **2026-12-05 网页对话 V2 之后，E1 / E3 已修，E2 部分修**；E 节现在只剩 E2 的 token 预算
> 和 E4（有意保留）两条。

### E2. 上下文不裁剪，越聊越贵 ◐ 部分修（条数 / 字符上限已做，token 预算未做）
<a id="e2"></a>

- **曾经的问题**：每轮**全量重发**历史，聊得越长越贵越慢，超长会被上游直接拒。
- **现在的管线顺序是硬的**：`validateChatBody()` → **`injectDefaultSystemPrompt()`** →
  `trimHistory()` → `forward()`。`/api/chat` 里的顺序不能反，理由见下。
- **默认 system prompt（2026-12-05 用户要求）**：`src/lib/chatLimits.ts` 导出
  `DEFAULT_SYSTEM_PROMPT` 与 `injectDefaultSystemPrompt()`。
  - **只在一条 `role === "system"` 都没有时才注入**——前端已经给了 system 就用前端的，
    **不覆盖、不加双份**。
  - **注入必须在裁剪之前**：`trimHistory` 的规则是「system 无条件保留且排在最前」，
    先注入再裁，system 自然活下来；反过来会让 `sent_payload`（发送时快照）的顺序
    和真正发出去的**对不上**。
  - **默认文案是服务端唯一来源**：前端不拼 system，改文案只改这一个常量，不用发版前端。
  - **文案刻意不承诺做不到的事**：是中文，**不提**联网 / 搜索 / 图片 / 多模态 / 工具调用
    （第一阶段本来就不支持），也**不写模型名**（换模型时那句话不能变成假话）。
    这条有测试钉着。文案原文**只在 `chatLimits.ts` 那个常量里**，本文不抄——
    抄一份就会过期。
  - `sent_payload` 里**包含**这条 system：快照存的是**最终发出去的内容**。
- **裁剪做了的（2026-12-05）**：`src/lib/chatLimits.ts` 定义两个上限（`MAX_HISTORY_MESSAGES` /
  `MAX_HISTORY_CHARS`，值见 [ref/config.md](../ref/config.md)），
  `/api/chat` 在 `forward()` 之前调 `trimHistory()` 裁历史：
  - 条数与字符**两个都生效**，粗估、先到哪个算哪个；
  - 从**最老的**开始裁，**system 无条件保留**并放最前面；
  - 至少保留最新那条（哪怕单条就超预算，否则这一轮就没内容可问）；
  - 裁掉的条数经响应头 `x-chat-truncated` 告诉前端。**必须告诉**，
    否则用户会以为 AI 失忆。
  - 裁剪后重建 Request 时**必须删掉 `content-length`**：裁剪改变了 body 长度，
    留着会让体积闸门把本该能过的大请求仍判 413，等于白裁。
- **还没做的**：真正的 **token 预算**。现在是按条数 / 字符数估的，
  不同模型的分词不同，同样的字符数可能是两倍的 token。
  要做的话：改 `chatLimits.ts` 的「怎么算」+ 裁剪判据，`forward()` 不动
  （预算规则是页面层的事，不该塞进两条入口共用的核心）。
- **和 A3 的关系**：A3 的第 2 条细节就是这件事，现已按上表落地了「条数 / 字符」那一半。

## F. 爱发电（AFDIAN）待验证项

### F1. 4 项端到端场景未实测 ⏳ 待修（验证，非代码）
<a id="f1"></a>

设计上已由 CAS + `out_trade_no` 唯一约束保证，但**没跑过真实的重复点击复测**：

- [ ] `credited` 后再点「我已支付」→ 不重复加钱
- [ ] 付款时**改小金额**（付一半）→ 到账 = 目标本金 × 实付/应付（向下取整 4 位，不超过本金）
- [ ] 取消一笔已支付订单 → 被拒（变 `credited`）
- [ ] 付款后**不点**「我已支付」，等订单超 24h 变 `expired` 再点「补查」→ 能补入账
- [ ] 爱发电创作者认证（认证后做 Webhook，可去掉「点按钮」这一步）

明细：[AFDIAN.md](../AFDIAN.md)。

## H. 联网搜索 + 图片

| 编号 | 一句话 | 严重度 | 状态 |
| --- | --- | --- | --- |
| [H1](#h1) | `route.ts` 的 POST 约 600 行，检索/SSE/工具三块该抽进 lib | 🟡 中 | ⏳ 待修 |
| [H2](#h2) | 落库有两条触发路径，靠一个布尔互斥、无断言兜底 | 🟡 中 | ⏳ 待修 |
| [H3](#h3) | `savedChatId` 闭包注释描述的时机不准 | ⚪ 低 | ⏳ 待修 |
| [H4](#h4) | 搜索限流是**固定窗口**，边界可双倍 | 🟡 中 | 🚫 不修（有意接受） |
| [H5](#h5) | 单条消息无长度上限（502 放大器） | 🟡 中 | ⏳ 待修（待产品定） |
| [H6](#h6) | `content` 数组块数无上限 | ⚪ 低 | ⏳ 待修 |
| [H7](#h7) | `stream` 字段类型不校验 | ⚪ 低 | ⏳ 待修 |
| [H8](#h8) | 联网轮次的 `sent_payload` 快照不含工具轮 | ⚪ 低 | ⏳ 待修 |
| [H9](#h9) | DuckDuckGo 实现保留但已停用 | ⚪ 低 | 🚫 不修（站长决定） |

<a id="h1"></a>
### H1. `route.ts` 的 POST 约 600 行 ⏳ 待修
<a id="h1"></a>

- **现状**：联网工具循环加进来之后 POST 函数从 ~200 行长到约 600 行。
  `docs/ARCHITECTURE.md` 的「API 路由层一律很薄」已经不成立。
- **该抽的三块**（纯数据变换、零依赖，能直接配单测）：
  `toolCallsOf()`（含「超限调用必须补 tool 消息」这条协议坑）、
  `runSearchTool()`、`sseFromJson()`。
- **不搬**：`forwardOpts` / `persistTurn` / `savedChatId` 是**编排**，留原地。
- **为什么这轮没做**：属于重构不是修 bug，和 5 个 P0 混在一轮会让 review 失控。

### H2. 落库有两条触发路径，互斥靠一个布尔 ⏳ 待修
<a id="h2"></a>

- **位置**：`route.ts` 的 `needsStreamHook`（一条走 forward 的 `onStreamText`，
  一条走同步 `after(persistTurn)`）。
- **风险**：互斥成立全靠一行 `streamed && localAnswer === null`。
  以后有人加一条新的响应来源却忘了同步这里，结果是**重复落库**或**静默不落库**
  ——两种编译器都拦不住，测试也没覆盖。这正是 PITFALLS 里「两个分支的并集
  是否覆盖了所有记录」那条坑的变体。
- **修法**：改成显式三态 `"hook" | "after" | "none"`，并对不可能组合加断言。

### H3. `savedChatId` 闭包注释描述的时机不准 ⏳ 待修
<a id="h3"></a>

- 注释说「在调用 forward 之后才被填」，实际是 forward **返回后**才填。
  **代码是对的**（钩子在流结束才跑，那时值已确定），纯粹是注释措辞。
- 和 H2 是同一片代码，**一起修才值得单独提交**。

### H4. 搜索限流是固定窗口，可双倍 🚫 不修（有意接受，不是遗漏）
<a id="h4"></a>

- `relay_rate_limit_hit` 的语义是 `reset_at <= now` 才清零，**固定窗口不是滑动窗口**。
  用户可以在窗口末尾用满 50 次、翻窗口后立刻再用 50 次。
- **影响**：`WEB_SEARCH_DAILY_LIMIT = 50` 的实际上界接近 100 次/24h，
  100 个活跃用户的最坏搜索费是 **约 ¥1500/月**（不是 ¥750）。已写进常量的注释。
- **为什么接受**：改成真滑动要新表 + 新迁移 + 改 RPC，收益不足以抵消风险。
  真要省钱就**调小这个常量**（调成 30 → 约 ¥900/月），一处生效。

### H5. 单条消息无长度上限 🟡 待修（等产品口径）
<a id="h5"></a>

- `guard.ts` 对 string content 不限长；`trimHistory` 的预算只约束**历史条数**，
  「最新那条」永远保留。实测一条 29MB 的文本能全绿通过校验并原样发给上游 → 502。
- 图片也一样：`contentWeight` 对图片一律记 2000 字符，与 4MB 的上限脱节。
- **为什么没修**：「一条消息多长算合理」是产品决策，需要站长定数字。

### H6. `content` 数组块数无上限 ⏳ 待修
<a id="h6"></a>

- 单条消息里可以塞几十万个 `{type:"text"}` 块。**性能没问题**
  （实测 20 万块 7ms），但会比预算多送往上游。
- 修法：`checkContent` 里加块数上限（如 16）。低优先级：体积闸门和上游 400 能兜住。

### H7. `stream` 字段类型不校验 ⏳ 待修
<a id="h7"></a>

- `stream: "false"` / `0` / `{}` 都能通过校验，而 `wantsStream` 只认 `=== false`，
  于是 `"false"` 被当成「要流式」。修法：和 `webSearch` 一样要求布尔。

### H8. 联网轮次快照不含工具轮 ⏳ 待修
<a id="h8"></a>

- `sent_payload` 存的是裁剪后的第一轮上下文，**不含**联网追加的 system、
  工具定义和 tool 消息。注释却承诺「照着它重放能还原上游收到的语义」——联网时不成立。

### H9. DuckDuckGo 实现保留但已停用 🚫 不修
<a id="h9"></a>

- **实测不可用**：`html.duckduckgo.com` 现在对非浏览器请求回 HTTP 202 + 人机验证页，
  `result__a` 命中 0 次。现行实现是 DeepSeek Search。
- **保留原因**：站长明确决定先留着对照。**不要再写新的调用方**。
  教训已进 [PITFALLS.md](PITFALLS.md)（网页抓取型搜索源会被反爬挡掉）。

### H10. 联网搜索的进度帧基本到不了用户眼前（`searching` 帧是攒齐一发）⚪ 低 🚫 暂不修（2026-12-08 立）
<a id="h10"></a>

- **现状**：服务端搜索循环是**同步 `await`** 的，`searching` 进度帧只能**攒齐后随正文一起发**
  （`api/chat/route.ts` 的 `progressFrames`）。浏览器收到这些帧时搜索早结束了，
  「正在联网搜索中…」这段文案**来不及上屏**。
- **用户实际看到的**：开了联网也只显示「正在处理…」，一直到正文出来。
- **这不是 bug**：2026-12-06 用户决定先保留这一版——「正在处理」无论搜不搜都成立，
  是**真话**；而「正在联网搜索中」在没真的搜的时候是**撒谎**
  （开了开关不等于模型会搜，它可能判断不需要查直接作答，见 `ChatClient.tsx` 那段注释）。
- **要不要修**：想要那句更具体的提示，得把服务端改成**边搜边推**（真流式下发进度帧）。
  在那之前，前端**不要**一上来就预置「正在联网搜索中」。
- **这条口径的理由写在代码里**（`src/app/chat/ChatClient.tsx` 那段注释），别改回去。

---

## I. 生产环境配置待办

### I2. 联网搜索 Key 还没配到生产 🟡 中 ⏳ 待办
<a id="i2"></a>

- 代码从 `relay_settings.web_search_key` 读（加密存储）。
  **没配时用户点联网会明确看到「暂未开放」**（fail-closed，不是 bug）。
- 配法：`/admin` →「网站设置」→「联网搜索」填 Key → 保存。
  本地那份在 `secrets/websearch.toml`，**不要把内容贴进聊天或提交进仓库**。

---

## K. R2 图片存储落地后留下的（2026-12-06 评审登记）

> H0 落地时，三个独立评审各找到一些**不属于本次范围、但值得记下来**的问题。
> 都不是本次引入的 bug，是既有设计的边界。

### K1. 本轮新发的图没有体积闸门 🟡 中 ⏳ 待修
<a id="k1"></a>

- **在哪**：`guard.ts` 的 `IMAGE_MAX_TOTAL = 6`（只管张数）、`forward.ts` 的 `MAX_BODY_BYTES = 30MB`。
- **问题**：6 张 × 4MB 图 base64 后 = **32MB**，光本轮新发的图就能顶穿 30MB 闸门，和历史图无关。
  症状是 413，且发生在额度判定之前（`forward.ts` 注释确认 413 优先于 402）。
- **为什么不是本次引入**：`guard.ts` 本次没改动。历史图的体积由
  `HISTORY_IMAGE_BYTES_BUDGET = 24MB` 兜住，但那是**历史图**的预算，不含本轮新图。
- **修法**：在 `guard.ts` 加一条**本轮请求体总量**检查（按 `content-length` 或
  解码后的 data URI 总长），超了直接 413 并给出可读原因；或把
  `IMAGE_MAX_TOTAL` 从「张数」改成「张数 **且** 字节」双闸。

### K2. `trimHistory` 对图片按固定 2000 字符折算 🟡 中 ⏳ 待修
<a id="k2"></a>

- **在哪**：`chatLimits.ts` 的 `contentWeight()`，`image_url` 块一律记 2000 字符。
- **问题**：一张 4MB 的图 base64 是 5.33MB，这里只算 2000 字符，**低估两千多倍**。
  后果：`MAX_HISTORY_CHARS = 40_000` 能装 20 张 4MB 图（真实体积 107MB），
  `trimHistory` 认为还很宽松，实际早该裁了。
- **为什么现在不炸**：历史图的体积由 `HISTORY_IMAGE_BYTES_BUDGET = 24MB` 那道
  真实字节预算先兜住（大图场景下它比 trimHistory 早约 5 倍触发）。
  **但小图场景反过来**：4KB 小图预算能装 4600 张，trimHistory 20 张就裁——
  这时是 trimHistory 先撞，而它是按 2000/张 折算的，判据本身失真。
  分界点约 **878KB/张**：大于此值字节预算先撞，小于此值 trimHistory 先撞。
- **为什么没顺手改**：`contentWeight` 也喂给**所有非图片长对话**的裁剪，
  改权重会改变纯文字对话的行为，不在本次范围。
- **修法**：如果将来要改，让 `contentWeight` 对**已经取回成 data URI 的图**
  按真实长度算（那时字节已确定），对**只有 ref 的图**仍按折算——
  但要注意它影响面是全站对话，需要单独评估。

> **相关**：`trimHistory` 裁掉消息时**不告诉模型**这件事，本次已解决
> （`trimHistoryNote()` 把「未包含更早的 N 条对话」并进 system）。见 H0 落地结果。

### K3. 上游间歇性丢图：图发出去了，但模型说看不到，而且失败是静默的 🟡 中 ⏳ 待修
<a id="k3"></a>

- **现象（2026-12-06 用户在线上实测）**：发一张图，模型回「我无法识别或查看图片内容」。
  隔几分钟再发同一张，又正常了。**不是必现**。
- **已排除的**（都实测过，有数据）：
  - **不是 R2 的锅**：失败那次 `sent_payload` 里 `image_url` 是完整的，图确实拼进去了；
    成功的那些 `images` 列也都正确落库。
  - **不是历史图没带上**：连测 6 次全部正确识别；seq 7 追问后模型明确回「可以看到并识别」。
  - **不是模型的锅**：同一个会话全程 `claude-sonnet-5`（`sent_payload.model` 可查），
    失败和成功用的是同一个模型。
  - **不是代码版本问题**：失败发生在部署之后，线上构建时间和推送时间一致。
- **最可能的原因**：**上游（AIHubMix）这一跳偶尔把图片丢掉，而且不报错**。
  `README.md`「传图片」一节早就记过类似的坑——上游对不识别的图片格式会
  **静默丢弃、然后正常回一句「我没看到图片」**，`prompt_tokens` 和纯文字请求一模一样。
  这次多半是同一类行为，只是触发条件不明（怀疑与请求体大小 / 上游瞬时状态有关，**未证实**）。
- **为什么值得修（不是上游的问题就不用管）**：
  1. **失败是静默的**——用户看到的是模型「看不懂图」，没法区分「图没发出去」和「模型笨」；
  2. **前端在发送前就清空了待发图片**（`ChatClient.tsx` 的 `setPendingImages([])` 在请求前调用），
     一旦这轮失败，**图就没了**，用户要重发得重新选一次；
  3. 这一轮用户已经付了 token 钱。
- **修法建议**（两件事，互相独立）：
  1. **加检测**：发图的请求回来后对比 `usage.prompt_tokens`——带图的请求应该显著高于
     纯文字（README「怎么判断图真的进去了」写的口径）。差值异常时在气泡里提示
     「这一轮的图可能没送达，可以重发试试」，而不是让模型假装看不懂。
  2. **失败保留图片**：`setPendingImages([])` 挪到**请求成功之后**；失败时把图放回输入框，
     用户点一下就能重试。
- **注意**：第 1 条会给每条带图请求多一次 usage 比对，读的是**已有的**响应字段，不额外花钱。
  但阈值要先实测（不同图片的 token 数差很多），别拍脑袋定。

## W. Waffo 收款渠道（2026-12-10 登记）

> 方案与实测结论见 [future/WAFFO.md](../future/WAFFO.md)。**这里只记「还欠什么」。**
> 已经做完的不进这里：Webhook 收事件 + 验签 + 去重落库已上线并验收通过。

### W1. Webhook 验签只有一把公钥，`prod` 事件必然 401 🔴 高 ⏳ 待修
<a id="w1"></a>

- **位置**：`relay_settings` 的 `waffo_webhook_public_key`（单值）；
  `src/app/api/pay/waffo/webhook/route.ts` 读它验签。
- **问题**：Waffo 的 Test 与 Production 是**两套平台级密钥**（所有店铺共用一个 Test key、
  一个 Prod key）。现在库里只存了一把（实测确认是 Test 那把）。**真实付款推送走 `prod`，
  到了就是 401**，钱付了事件进不来。
- **现在为什么不炸**：还没接真实付款，测试推送全是 `prod` 以外的 test 环境。
- **修法**：拆成两个键（`waffo_webhook_public_key_test` / `_prod`），
  路由按 `X-Environment` 头（或验签后用 `body.mode` 复核）选钥匙。
  **不要**把两把拼成一个字符串——「试哪一把」有安全含义，不能靠拼接蒙。
- **验收**：Test 与 Prod 两把钥匙各推一次，都要 200 且落库的 `mode` 与钥匙对得上。

### W2. Waffo 入账整条链路没做 🟡 中 ⏳ 待修
<a id="w2"></a>

- **现状**：`/api/pay/waffo/webhook` 只做「收 → 验签 → 落库去重 → 回 2xx」，
  **入库了但不入账**：用户付了钱，额度不会加。
- **还欠的四块**（顺序不能反，每一块都要能独立回滚）：
  1. **订单表 `relay_pay_orders`** —— 新建，**不改造 `relay_afdian_orders`**（理由见方案文档）。
  2. **下单接口** —— 用 `priceSnapshot` 锁价建会话。已实测：CNY 两位小数、
     `includePaymentMethods` 只收 `alipay` / `wechat`（`card` 直接 400）。
  3. **Webhook 接入账** —— 按**本地快照**入账，`chargedAmount` 只做对账告警
     （已实测两笔付款扣款与快照逐分一致）。
  4. **退款 / 拒付 / 争议处置** —— 方案文档里原来漏了这一整块。
     `dispute.*` 是微信支付投诉，带 `respondBy` **监管响应时限**，不处理是合规风险。
- **前置**：W1 先修，否则 prod 事件根本进不来。
- **口径**：金额一律走 `serviceFee.ts` 的 `calcQuote` 取整，**不许第二条取整路径**。

### W3. 测试数据与 ¥3 实付款还没清理 ⚪ 低 ⏳ 待办
<a id="w3"></a>

- **库里**：`relay_pay_webhook_events` 有 22 行测试数据（20 条测试推送 + 2 笔 ¥1 / ¥2 真实付款）。
  用户 2026-12-10 明确说「留着当字段样本」。**要清的时候先问，不要自己删。**
- **未处理的两笔实付款**：¥1（`REL-PAYTEST-MXGPIKL2`）、¥2（`REL-PAYTEST2-MXGPMO4P`），
  微信支付，合计 ¥3，**还没退**。要退走 Waffo 退款 API（微信/支付宝退款不收费）。
- **待验证没做的**：「微信 ¥1,000 月度累计用完时收银台怎么表现」（方案文档里验了一半）。

---

## 建议的动手顺序

按「影响 × 代价」排，不是按编号。**2026-12-05 网页对话 V2 全部落地后重排**：
A3 / A4 / A6 / E1 / E3 都做完了，网页对话这一块只剩两个尾巴。

1. **A5 的配置能力（模型名验证）** —— 观测能力已补（`error_body`），
   下次再出 400 查得动了；剩下「管理员填错名单没人拦」这一半还没修。
   **这是网页对话现在最贵的盲区**：名单写错只表现为用户看到 HTTP 400。
2. **A2 + C1** —— 一起做，补上「悄悄少记账」的口子。
   这是全项目唯一会悄悄少记账的地方，比任何体验问题都该先修。
   **W1**（Waffo 两套公钥）是同一等级的钱安全项，但**小得多**——代码量小、不碰计费，
   可以在 A2+C1 之前单独做掉，做完就消除「真实付款到位时验签失败」的隐患。
3. **E2 剩下的 token 预算** —— 现在的条数 / 字符上限能挡住「聊到被上游拒」，
   挡不住「不同模型分词不同导致实际预算差一倍」。量上来再做。
4. **B1 / B4 / D2 / D3 / D4** —— 小修，可以攒一批一次做完。
5. 其余按需。

> **已完成、留在这里只为防止有人重做一遍**：
> A3（服务端存储 + 硬删）、A4（rAF 合并流式渲染）、
> A6（模型选择持久化）、E1（Markdown + 代码高亮）、E3（多会话 + 删除）、
> A5 的观测半边（`relay_usage.error_body`）、E2 的裁剪半边。

> **2026-12-05 取证记录**：A5 的「名字不认」结论和 A6 的「显示不符」现象都用实测核对过
> （34 次上游调用 + 1 次 Playwright 页面复现）。**A5 原结论被推翻，A6 被证实。**
> 取证脚本在 `olysad/olysad-test` 仓库（`tests/chat-model.spec.ts`、`tests/upstream-probe.spec.ts`）。
