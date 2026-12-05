# 技术债总账

> **这是全项目技术债的唯一汇总处。**
> 各专题文档（`ARCHITECTURE.md` / `SECURITY.md` / `CHAT-UI.md` / `AFDIAN.md` …）
> 里的技术债只保留**结论 + 指向本文件的链接**，细节、修法、验收标准全部写在这里。
>
> 目的：以前技术债散在 9 份文档里，同一件事在三处写了三个状态（典型：A1 的
> `.limit(5000)` 在 `ARCHITECTURE.md` 写着「待修」、实际已经修了）。
> 汇总成一份之后，**「修没修」只以本文件为准**。
>
> 最后核对：2026-12-05（对着代码逐条核过，不是抄文档）。
> **同日做过一轮实测取证**：34 次真实上游调用 + Playwright 页面复现，
> 据此**推翻了 A5 的原结论**、**证实了 A6**。两条都已就地订正。

---

## 怎么用这份文档

1. **加技术债**：在下面表里加一行，写清「在哪、什么问题、怎么修」，状态填 `待修`。
   顺手在专题文档对应位置留一句「详见 [TECH-DEBT.md](../TECH-DEBT.md) 的 `<编号>`」。
2. **修完**：把状态改成 `已修`，填上修复提交 / 日期，**不要删行**——
   保留「曾经有什么问题、怎么修的」比清空更有价值，也防止以后有人重走一遍。
3. **状态只有四个值**：`待修` / `已修` / `已放弃` / `不修（有意保留）`。
   后两个必须有理由，否则下次审查会被重新提出来。

---

## 总览

| 编号 | 一句话 | 严重度 | 状态 |
| --- | --- | --- | --- |
| [A1](#a1) | `usage.ts` 的 `.limit(5000)` 被 PostgREST 静默截断 | 🔴 高 | ✅ 已修 |
| [A2](#a2) | 差额分配里「分不出去的钱」只打 `console.warn` | 🔴 高 | ⏳ 待修 |
| [A3](#a3) | **对话历史存在浏览器 localStorage（安全边界不一致）** | 🔴 高 | ⏳ 待修 |
| [A4](#a4) | **网页对话流式渲染每个 delta 一次 setState → 卡顿** | 🟡 中 | ⏳ 待修 |
| [A5](#a5) | 白名单模型名未验证 + 400 不记上游正文（**原「名字不认」结论已推翻**） | 🟡 中 | ⏳ 待修 |
| [A6](#a6) | **刷新后模型选择丢失（实测已复现）** | 🔴 高 | ⏳ 待修 |
| [B1](#b1) | `esc()` 有 5 份拷贝、3 种实现 | 🟡 中 | ⏳ 待修 |
| [B2](#b2) | 管理页 fetch 模板复制 22 份 | 🟡 中 | ⏳ 待修 |
| [B3](#b3) | `renderStatus()` 跨板块写入 | 🟡 中 | ⏳ 待修 |
| [B4](#b4) | 四个页面仍用 `DOMContentLoaded` | 🟡 中 | ⏳ 待修 |
| [B5](#b5) | 项目没有 lint 配置 | 🟡 中 | ⏳ 待修 |
| [C1](#c1) | `relay_usage` 没有单一写入边界 | 🟡 中 | ⏳ 待修 |
| [C2](#c2) | `meter.ts` / `orderStore.ts` 等几乎没测试 | 🟡 中 | ⏳ 待修 |
| [C3](#c3) | `lib/` 28 个文件平铺一个目录 | ⚪ 低 | ⏳ 待修 |
| [D1](#d1) | `/api/pricing` 在路由层写 SQL | ⚪ 低 | ⏳ 待修 |
| [D2](#d2) | 界面可见文案写了上游真名（`page.tsx:171`） | ⚪ 低 | ⏳ 待修 |
| [D3](#d3) | `modelWhitelist` 三级回退没有直接单测 | ⚪ 低 | ⏳ 待修 |
| [D4](#d4) | `admin-dom-contract.test.ts` 注释与代码不符 | ⚪ 低 | ⏳ 待修 |
| [E1](#e1) | 网页对话缺 Markdown 渲染 / 代码高亮 | 🟡 中 | ⏳ 待修 |
| [E2](#e2) | 网页对话上下文不裁剪，越聊越贵 | 🟡 中 | ⏳ 待修 |
| [E3](#e3) | 网页对话不能删单条 / 不能多开 | 🟡 中 | ⏳ 待修 |
| [E4](#e4) | `/chat` 的体积闸门在 `content-length` 缺失时仍会读满 | ⚪ 低 | ✅ 不修（有意保留） |
| [F1](#f1) | 爱发电 4 项端到端场景未实测 | 🟡 中 | ⏳ 待修 |

> 严重度：🔴 高 = 会影响钱 / 安全 / 用户直接用不了；🟡 中 = 会难受或埋雷；
> ⚪ 低 = 代码组织 / 可维护性。

---

## A. 钱、安全、和用户直接感受

<a id="a1"></a>
### A1. `usage.ts` 的 `.limit(5000)` 被 PostgREST 静默截断 ✅ 已修

- **曾经的问题**：`loadStats` 用 `.limit(5000)`，但 Supabase/PostgREST 的 `max-rows`
  默认 **1000**，超出部分**静默丢弃**。调用量大的账号，控制台数字偏小且不报错。
- **现在**：已改成 `fetchStatsRows()` 翻页到底（`src/lib/usage.ts:372`）。
- **修复**：提交 `f98447e`（`fix(usage)`），2026-12-05。
- **留在这里的原因**：`docs/ARCHITECTURE.md` 的旧审查记录里还写着「待修」，
  容易让人以为没修。**以本文档为准：已修。**

<a id="a2"></a>
### A2. 差额分配里「分不出去的钱」只打 `console.warn` ⏳ 待修

- **位置**：`src/lib/meter.ts` 的 `settleOnce`，两处：
  1. `budget > MIN` 但没有可分配对象时，`advanceBaseline` 直接把这笔上游增量「消费掉」；
  2. `rest` 整轮分完还有剩（超过 `MIN = 0.000001`）时直接丢弃。
- **问题**：上游真实花费 > 全站已登记金额时账面长期偏低，**而记录只进 `console.warn`**。
  多实例部署下 warn 会被淹，事后无法审计「少记了多少、什么时候、为什么」。
  **这是全项目唯一「会悄悄少记账」的地方。**
- **修法**：新建表 `relay_unallocated(amount, reason, snapshot_seq, created_at)`，
  两处丢弃都写进去；管理页「上游账单」旁边显示「未分配差额」合计。
  要跟着 `advanceBaseline` 的 `seq` 一起写，方便和 `relay_usage_snapshot` 对账。
- **建议和 [C1](#c1) 一起做**（C1 要收拢这张表体系的写入边界）。
- **明细规则**：见 [BILLING.md](BILLING.md) 的「分配规则」。

<a id="a3"></a>
### A3. 对话历史存在浏览器 localStorage（安全边界不一致）🔥 最该先修

- **位置**：`src/app/chat/sse.ts`（键 `relay-chat-history-v1`）+ `ChatClient.tsx`。
- **为什么是安全问题不是体验问题**：本站一直在守「明文凭据永不进浏览器」，
  但 `/chat` 把**对话全文**放在 `localStorage`——同源任意 JS、同机器下一个使用者、
  浏览器扩展都能读到；用户会在对话里贴代码、报错、甚至身份证号。
  而且**服务端没法替用户删**（没有后端记录可删）。
- **附带的结构性问题**：
  - 换设备 / 清缓存就丢，而这些对话是用户付过费产出的东西；
  - 两个标签页共用同一个键、都做全量写入，**后写覆盖先写**；
  - 容量 200 条 / 20 万字符是拍出来的，没有分页 / 增量 / 压缩。
- **修法**：服务端建表，归到 `user_id` 名下：

  | 表 | 关键列 | 说明 |
  | --- | --- | --- |
  | `relay_chats` | `id, user_id, title, model, created_at, updated_at, deleted_at` | 会话；软删 |
  | `relay_chat_messages` | `chat_id, seq, role, content, sent_payload(jsonb), created_at` | `sent_payload` 是**发送时快照** |

  四个细节（建表时必须照做）：
  1. **存「发送时快照」**：把真正发给上游的 `messages` 原样存一份，出账单纠纷、复现 bug 全靠它；
  2. **token 预算在拼接前算**：超了**先截断**，不能把超长请求打给上游再吃 400；
  3. **截断要告诉前端**：用户得知道「前面的被裁了」，否则会以为 AI 失忆；
  4. **`seq` 单调递增**，不能用时间戳（同毫秒并发会乱序）。
  **截断不能截掉 system**（那等于把 AI 的人格删了）。
- **🚫 在做这件事之前**：**不要再给 localStorage 这一版加功能**
  （多会话、导出、搜索）。每加一个，迁移成本就更大。
- **相关**：[E3](#e3)（删单条 / 多开）建立在它上面，**必须先做 A3**。
- **明细**：[CHAT-UI.md](CHAT-UI.md) 的「对话历史」一节、[SECURITY.md](SECURITY.md) 的
  「对话内容存在浏览器 localStorage」。

<a id="a4"></a>
### A4. 网页对话流式渲染每个 delta 一次 setState → 卡顿 ⏳ 待修

- **位置**：`src/app/chat/ChatClient.tsx:235-241`（`onDelta` 回调）。
- **问题**：上游 SSE 按 token 推，一个 800 字的回答 ≈ 800 次 `setMessages`。
  React 18 的自动批处理只合并**同一事件循环内**的更新，网络 chunk 到达是独立事件，
  **合并不了**。叠加三处放大器：
  1. `patchLast` 每次复制整个数组（`[...prev]`），历史越长越慢；
  2. 每次 `messages` 变化都同步 `scrollTo` 并**强制读 `scrollHeight`**（触发布局）；
  3. `persist` 全量写 localStorage。
- **⚠️ 代码注释写错了**：`ChatClient.tsx:236` 写着「React 会把多次更新合成一次渲染，
  手机上也不会掉帧」——这个假设不成立，正是卡顿来源。
- **修法**：把 setState 从「每 delta 一次」改成「**每帧最多一次**」——
  用 `requestAnimationFrame` 攒着，一帧刷一次；消息气泡用 `memo` 包住，
  只让最后那条在变的消息 re-render；滚动也用 rAF 合并。
- **顺序提醒**：**[E1](#e1)（Markdown）必须在 A4 之后做**。现在这个渲染节奏再加
  Markdown 解析只会更卡。

<a id="a5"></a>
### A5. 白名单模型名未对上游验证 ⏳ 待修（缺校验能力，不是缺数据）

> **⚠️ 2026-12-05 勘误：原来这条说「18 个名字上游不认、`deepseek-v4-flash` 实测 400」，
> 结论是错的，已用 34 次实测推翻。** 下面留着原文是为了说明「当初为什么会判断错」。

- **实测（2026-12-05，经线上 `/api/chat` 打真实上游）**：

  | 模型 | 次数 | 结果 |
  | --- | --- | --- |
  | `deepseek-v4-flash` | **17** | 全 200，回答正常 |
  | `deepseek-v4.1-flash` | **8** | 全 200 |
  | `deepseek-v4-pro` / `kimi-k3` / `glm-5.3` / `claude-sonnet-5` | 各 3 | 全 200 |

  **`deepseek-v4-flash` 这个名字上游是认的**，而且连测 17 次一次没失败。
  历史上那 7 条 400（2026-12-05 04:42–07:58）**原因仍未查明**：
  同一时刻前后还有 200 的记录，所以不是「名字不对」。
- **为什么当初判断错了**：把「上线当天见过一次 400」当成了「上游不认这个名字」。
  但**那种 400 的上游响应正文从来没落库**（`relay_usage` 不存响应体），
  所以当时没有任何证据能把「名字问题」和「上游瞬时故障」区分开——**结论是猜的**。
- **现在真正的缺口（这条要修的是这个）**：
  1. **观测能力**：`status >= 400` 时上游回了什么，服务端不记。没有它，下一次 400 仍然只能猜。
     建议 `relay_usage` 加一列（或单独一张表）存截断后的上游错误正文（如 2KB）。
  2. **配置能力**：代码**不验证**模型名可用性，管理员填错只会表现为用户看到「HTTP 400」。
     可在保存 `web_models` 时探测一次上游 `/v1/models` 做校验。
- **另外发现**：`relay_settings` 里**从来没有 `web_models` 这个键**——生产一直跑的是
  代码里的 18 个默认名单（`deepseek-v4-flash` 排第一）。这也解释了 A6 为什么每次都精确回到它。
- **原结论（已作废，仅存档）**：~~`WEB_MODEL_WHITELIST_DEFAULT` 的名字是从单价表
  （llm24.net 人工抄的）来的，不是上游的模型列表；上线当天实测 `deepseek-v4-flash` 返回 400。~~
- **明细**：[CHAT-UI.md](CHAT-UI.md) 的「模型名的可信度」。

<a id="a6"></a>
### A6. 刷新后模型选择丢失、显示与实际发送不一致 ⏳ 待修

- **位置**：`src/app/chat/ChatClient.tsx:102`（`setModel` 的默认值）+ `src/app/chat/sse.ts:84`。
- **用户症状**：在 `/chat` 选了 Claude，**关掉页面再打开，下拉框显示回了 DeepSeek**。
- **✅ 2026-12-05 已实测复现**（Playwright 打线上 `/chat`，`test` 账号）：

  ```
  首次进入的默认选中:   deepseek-v4-flash
  手动选了:             claude-sonnet-5
  选完后 localStorage:  __allKeys__ = ""        ← 空的，什么都没存
  刷新后选中:           deepseek-v4-flash      ← 打回名单第一个
  ```

  **`localStorage` 的键列表是空的**——不是「存了但读不出来」，是**从头到尾没存过**。
- **实测同时澄清了一件事**：用户描述「显示 DeepSeek、实际发 Claude」。
  按代码和实测，**新发的消息走的就是下拉框显示的值**（`ChatClient.tsx:232` 原样发 `model`），
  没有第二条路径。所以「实际是 Claude」的两种真实来源是：
  ① 旧标签页的请求还在飞（用的是切走前的值）；
  ② **看的是历史记录本身**——历史会恢复、模型选择不会，于是「上一段明明是 Claude，界面却显示 DeepSeek」。
  ②的危害更大：用户接着聊，**AI 真的换了人**，而他只会以为「它变笨了」。
- **根因**：模型选择**从来没有被持久化**——
  - `sse.ts:84` 的注释白纸黑字写着「只存 `role` + `content` 两个字段：**不存模型名**」，
    `loadHistory()` 也只还原消息、不还原模型；
  - `ChatClient.tsx:102` 在 `loadModels()` 里用 `prev && info.models.includes(prev) ? prev : info.models[0]`，
    而 `prev` 是 `useState("")`，刷新后**必然是空**，于是恒回退到 `info.models[0]`；
  - `/api/me/models` **保持白名单顺序**（见该路由文件头「## 顺序」），第一个固定是
    `deepseek-v4-flash`——所以每次都是同一个「错」的值，看起来像"故意重置"。
  - **`relay_settings` 里从来没有 `web_models` 这个键**（2026-12-05 查生产库确认），
    生效的一直是代码里的 18 个默认名单，这也是「每次都精确回到 `deepseek-v4-flash`」的原因。
    管理员想换默认值：把想要的模型挪到名单第一个即可（见 `/api/me/models` 文件头）。
- **⚠️ 关键：这不只是显示问题，会真的用错模型。**
  - **老对话是 Claude 答的，刷新后用户看到的是 DeepSeek；直接接着打字发送，
    这一段就真的转给了 DeepSeek**——AI 换了人，用户只会觉得「它变傻了」，
    而且账单上是另一个模型的单价。**显示什么就发什么，问题是显示的那个不是用户选的。**
  - 两种危害形状：**模型选择被静默重置 + 上下文串味**，且没有任何提示。
- **为什么和 [A3](#a3) 是两件事**：A3 是「对话历史存哪、安全边界」，A6 是「**选择的模型没存**」。
  历史明明恢复了、AI 接得上话，就更容易让人误以为「模型也还是原来那个」——两个叠加把人骗得更彻底。
- **修法**（约 20 行，不依赖 A3 建表就能做）：
  1. 新增键 `relay-chat-model-v1`，`onChange` 时写入、挂载时读取；
  2. **恢复时必须校验仍在白名单里**（`info.models.includes(saved)`），不在就回退第一个——
     管理员改了名单后，别让下拉框停在一个已经不允许发送的值上；
  3. **首屏加载完成前不要先渲染默认值**（`phase === "loading"` 时下拉框应保持禁用/占位），
     否则会出现「先闪一下 DeepSeek 再跳回 Claude」；
  4. 读 `localStorage` 全部走现有的 `safeStorage()` + try/catch（隐私模式下会抛）。
- **❗ 不要做的事**：**不要把当前模型的标识塞进每条 assistant 消息里来"解决"它**。
  那是 [A3](#a3) 要动的数据结构（`sent_payload` 发送时快照），现在往 localStorage 版的数据里
  加字段只会增加迁移成本——[CHAT-UI.md](CHAT-UI.md) 和 README 都明令「不要再给 localStorage 这版加功能」。
  这条只做「记住一个模型名」这一件事。
- **和 A3 的关系**：A3 建表时**必须把模型选择一并存进会话**（`relay_chats.model` 已有该列），
  本条的 localStorage 方案是过渡，A3 落地后换成按会话读，**不要两处各存一份**。
- **建议动手顺序**：在 [A5](#a5) 之后、[A4](#a4) 之前——比 A4 便宜得多，而且直接止住「用错模型」。

---

## B. 前端脚本层（`pageScript.ts` 那套原生 JS）

> 背景：管理页交互逻辑是 `src/app/admin/pageScript.ts`——2800+ 行**原生 JS 字符串**，
> 包在 `String.raw` 里由 `AdminBoot` 注入。**TS 完全检查不到它内部**，
> 拼错一个 id 就是线上静默失效（2026-12-01「按钮点了没反应」就是这么来的）。
> B1–B4 都在这一层。

<a id="b1"></a>
### B1. `esc()` 有 5 份拷贝、3 种实现 ⏳ 待修

- **位置**（2026-12-05 实测，**共 5 份**）：
  - 只转 `& < > "`（**不转单引号**）：`admin/pageScript.ts:17`、
    `dashboard/pageScript.ts:66`、`dashboard/calls/PageScript.ts:16`；
  - 转 5 个字符：`console/page.tsx:187`、`orders/page.tsx:178`。
- **当前恰好安全**（不转单引号那 3 份只往双引号属性里插），但这只是运气——
  谁写一句 `<td onclick="f('...')">` 就是 XSS，而且没有任何工具会警告。
- **修法（成本最低、收益最高）**：把转 5 个字符的版本放进取 `_components/toastHelper.ts`
  的 `TOAST_HELPER_JS`（5 个页面都注入它），删掉 5 份本地定义。约 30 行改动，
  XSS 半径从 5 个文件收拢到 1 处。

<a id="b2"></a>
### B2. 管理页 fetch 模板复制了 22 份 ⏳ 待修

- **位置**：`admin/pageScript.ts` 约 22 处「fetch → 401 跳转 → 403 提示 → !ok 取 error
  → catch 网络错误 → finally 复位」。
- **已经有 2 种不一致**：16 处用 `'/admin'`、6 处用 `location.pathname`——
  后者**丢掉了 `#tab`**，登录回来后落到「上游账单」而不是原来的 Tab。
  另有 1 处（`saveLimit`）catch 里只写元素不发 toast。
- **修法**：加一个 `ADMIN_API_HELPER_JS`（跟 `TOAST_HELPER_JS` 同一套模式），
  导出 `apiPost/apiGet` 统一处理 401/403/网络错误。
  `orders/page.tsx` 和 `console/page.tsx` 里已有的 `api()` 封装几乎逐字相同，可一起下沉。

<a id="b3"></a>
### B3. `renderStatus()` 跨板块写入 ⏳ 待修

- **位置**：`admin/pageScript.ts:35-65`。它是「网站设置」板块的函数，却去碰
  「收费管理」的 `feeTiers`、「爱发电」的 `renderAfdian()`、「可信 IP」的 `renderIpTrust()`。
- **危险点**：「分节了但没解耦」——分节注释让人以为各节独立。
- **修法**：拆成 `renderUpstreamKey()` / `renderPricingSource()` / `renderServiceFee()` /
  `renderIpTrust()`，各自归位、由 `init()` 分别调用。约 40 行。

<a id="b4"></a>
### B4. 四个页面仍用 `DOMContentLoaded` ⏳ 待修

- `admin/pageScript.ts` 专门写过「不能只监听 `DOMContentLoaded`，注入时机受水合影响，
  某些场景会烧过去、整段静默失效」（2026-12-01 事故）；
- 但 `dashboard/pageScript.ts`、`console/page.tsx`、`orders/page.tsx`、
  `calls/PageScript.ts` **四个页面没跟上**，同一个坑仍可能在那几页复现。
- **修法**：把 admin 那段 `readyState + booted` 去重逻辑抽成公共 helper。

<a id="b5"></a>
### B5. 项目没有 lint 配置 ⏳ 待修

- `package.json` 无 `lint` 脚本，无 `.eslintrc*`。代码本身很干净（`console.log` 1 处、
  `TODO` 0 处），缺的不是自觉而是**门禁**——[B1](#b1) 能长到 5 份拷贝就是因为没有 lint。
- **最低配**：`eslint` + `@typescript-eslint`，先只开「禁止本地重定义 `esc`」
  「禁止裸 `innerHTML =` 拼接」两条。

---

## C. 结构与测试

<a id="c1"></a>
### C1. `relay_usage` 没有单一写入边界 ⏳ 待修

- **现状**：`usage.ts`（写记录）、`meter.ts`（3 处 update 结算）、`quota.ts`（读求和）、
  `api/pricing/route.ts`（绕开一切自己查）——**4 个模块直连同一张表**，
  共享同一条「`cost_usd` vs `estimated_usd`」口径，而 `rowCost` 只在 `quota.ts` 定义、
  `meter.ts` 自己另写一版。
- **后果已经出现过**：`api/pricing/route.ts:70` 那 20 行就是「绕过门面 → 各自长歪」的标本。
- **修法**：新建 `usageStore.ts` 收拢 `relay_usage` / `relay_usage_snapshot` /
  `relay_pricing` 的所有 SQL；金额口径合并成 `costOf(row)` 一个函数。
- **和 [A2](#a2) 一起做**（A2 要往这个表体系里加新表）。

<a id="c2"></a>
### C2. `meter.ts` / `orderStore.ts` 等几乎没测试 ⏳ 待修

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
- 另见 [D3](#d3)（`modelWhitelist` 三级回退缺直接单测）。

<a id="c3"></a>
### C3. `lib/` 28 个文件平铺一个目录 ⏳ 待修（低）

- 层次全靠 import 语句和注释表达，没有物理边界。
- **不用加抽象层，只加目录**：`lib/domain/{users,keys,quota,pricing}`、
  `lib/flow/{meter,usage,orderStore,budget}`、`lib/infra/{config,supabase,settings}`。
- 低优先级：现在零循环依赖、扇出最高才 5，没有立刻会出事的迹象。

---

## D. 代码组织与小瑕疵

<a id="d1"></a>
### D1. `/api/pricing` 在路由层写 SQL ⏳ 待修（低）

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

<a id="d2"></a>
### D2. 界面可见文案写了上游真名 ⏳ 待修（低）

- **位置**：`src/app/admin/page.tsx:171`：「AIHubMix 的 `/v1/models` 不返回价格……」
- **问题**：JSX 里的普通段落，**会直接渲染给管理员看**。违反
  [ARCHITECTURE.md](ARCHITECTURE.md) 的「界面文案不写死上游名字」规则
  （上游可换，名字进界面换家就得改；还泄露了「上游不返回价格」这个事实）。
- **修法**：把 `AIHubMix` 换成「上游」。

<a id="d3"></a>
### D3. `modelWhitelist` 三级回退没有直接单测 ⏳ 待修（低）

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

<a id="d4"></a>
### D4. `admin-dom-contract.test.ts` 注释与代码不符 ⏳ 待修（低）

- **位置**：`tests/admin-dom-contract.test.ts:72`，注释写「页面 99 个、脚本 98 个
  （2026-12-05 实测）」，但实际断言是 `>= 50`。注释里的数字会随代码变动而过时。
- **修法**：把注释改成「只防正则失灵导致假通过，不追求精确数字」，
  或者直接去掉具体数字。

---

## E. 站内网页对话（`/chat`）的产品缺口

> 这些**大部分不是 bug，是没做**。但按「用户感受」排，它们和 bug 一样致命。
> ⚠️ 其中凡是碰存储的（E3），**都必须等 [A3](#a3) 建表之后再做**。

<a id="e1"></a>
### E1. 缺 Markdown 渲染 / 代码高亮 ⏳ 待修

- **现状**：气泡是纯文本（`ChatClient.tsx:478` 直接 `{m.content}`，
  配合 `white-space: pre-wrap`），模型返回的 Markdown 原样显示。
- **修法**：`react-markdown` + `rehype-sanitize` + 代码高亮。
- **⚠️ 四个坑**：
  1. **别用「markdown 库转 HTML 字符串 + `dangerouslySetInnerHTML`」**。模型输出是
     不可信输入，能输出 `<img onerror=...>`。用 AST 渲染（react-markdown）天然安全，
     或必须 sanitize。
  2. **流式时每帧全量重解析会卡**——所以 **[A4](#a4) 必须先修**。
  3. **样式要重写**：`pre-wrap` 换成给 `p` / `pre` / `code` / `ul` 分别写样式；
     气泡 `max-width: 86%` 和代码块横向滚动要一起处理。
  4. **只渲染 assistant 消息**。用户自己输入的不渲染，否则发个 `*星号*` 就变斜体。

<a id="e2"></a>
### E2. 上下文不裁剪，越聊越贵 ⏳ 待修

- **现状**：每轮**全量重发**历史，聊得越长越贵越慢，超长会被上游直接拒。
- **修法**：拼接前算 token 预算，超了先截断（不能发给上游吃 400），
  并且**要告诉前端「前面的被裁了」**，否则用户以为 AI 失忆。
  **不能截掉 system。**
- 和 [A3](#a3) 的第 2 条细节是同一件事。

<a id="e3"></a>
### E3. 不能删单条 / 不能多开 ⏳ 待修（依赖 A3）

- **现状**：只有一个对话线，只有「清空」（整条一起清、无回收站）；
  没有会话列表 / 新建会话 / 删除单条。
- **🚫 不要在 localStorage 方案上做这些**——迁移成本会成倍增加。
- **前置**：[A3](#a3) 服务端建表。

<a id="e4"></a>
### E4. 体积闸门在 `content-length` 缺失时仍会读满 ✅ 不修（有意保留）

- 分块传输（`content-length` 缺失）的极端情况，`/api/chat` 先读 body 才判 413。
- **理由**：试点期接受。已修的 P0-2 挡的是正常带 `content-length` 的 40MB body，
  那条是真问题；剩下这个需要恶意分块传输，且有 Vercel 自身的限制兜底。

---

## F. 爱发电（AFDIAN）待验证项

<a id="f1"></a>
### F1. 4 项端到端场景未实测 ⏳ 待修（验证，非代码）

设计上已由 CAS + `out_trade_no` 唯一约束保证，但**没跑过真实的重复点击复测**：

- [ ] `credited` 后再点「我已支付」→ 不重复加钱
- [ ] 付款时**改小金额**（付一半）→ 到账 = 目标本金 × 实付/应付（向下取整 4 位，不超过本金）
- [ ] 取消一笔已支付订单 → 被拒（变 `credited`）
- [ ] 付款后**不点**「我已支付」，等订单超 24h 变 `expired` 再点「补查」→ 能补入账
- [ ] 爱发电创作者认证（认证后做 Webhook，可去掉「点按钮」这一步）

明细：[AFDIAN.md](AFDIAN.md)。

---

## G. 明确「不用改」的（免得以后有人当成问题去"优化"）

审查重点确认过、**看着像问题但实际上是对的**：

- **`meter.ts` 里 3 处 `.select("id")` 重复**：Supabase 不 `.select()` 时只回 error、
  拿不到受影响行数，乐观锁等于没生效。抽成 helper 反而会让这条约束从调用点消失。
- **`[...path]/route.ts` 的 `handle()` 行数多**：它是**编排层**不是上帝模块，
  行数里 90% 是注释、实际业务约 150 行，嵌套深度 ≤ 3。不要为「行数好看」硬拆。
  唯一该动的：3 份 `trackCall` 参数各写一遍，改记账字段要改 3 处。
- **`settings.ts` 13 个下游不是上帝模块**：13 个下游全是「读一个配置值」，
  没有依赖它的行为或状态。
- **`apiAuth.ts` 22 个下游也不是**：22 个全是 API 路由，「所有路由都要鉴权」是安全目标。
  拆小反而危险（分散的鉴权入口会有人写错）。
- **`session.ts` 查库失败退回签名信息**：注释明确了取舍，且**转发鉴权不走这条路**
  （`keys.ts` 每次回库查）。
- **`AdminBoot` 的哑标签注入**：是有充分论证的妥协。但值得实测一件事：
  `next/script` 的 `afterInteractive` 策略**官方支持 `dangerouslySetInnerHTML`**，
  如果成立可以收敛成一行。**先实测再动手**，别凭猜测重写。

---

## 建议的动手顺序

按「影响 × 代价」排，不是按编号：

1. **[A6](#a6)** —— 约 20 行，**已实测复现**，止住「刷新后模型被静默换掉、接着聊就真的用错模型」。
2. **[A5](#a5) 第 1 项（400 落库）** —— 补观测能力。2026-12-05 勘误后，A5 已不是「改数据」，
   而是「下次再出 400 才查得动」。没有它，同类问题永远只能猜。
3. **[A4](#a4)** —— 改十几行，解决卡顿，且是 [E1](#e1) 的前置。
4. **[A3](#a3)** —— 约 1 天，是 [E3](#e3) / [E2](#e2) 的前置，也是安全边界问题。
   **A3 建表时一并把 A6 的过渡方案收进去**（`relay_chats.model`），别两处各存一份。
5. **[E1](#e1)** —— 小半天，依赖 A4 已完成。
6. **[A2](#a2) + [C1](#c1)** —— 一起做，补上「悄悄少记账」的口子。
7. **[B1](#b1) / [B4](#b4) / [D2](#d2) / [D3](#d3) / [D4](#d4)** —— 小修，可以攒一批一次做完。
8. 其余按需。

> **2026-12-05 取证记录**：A5 的「名字不认」结论和 A6 的「显示不符」现象都用实测核对过
> （34 次上游调用 + 1 次 Playwright 页面复现）。**A5 原结论被推翻，A6 被证实。**
> 取证脚本在 `olysad/olysad-test` 仓库（`tests/chat-model.spec.ts`、`tests/upstream-probe.spec.ts`）。
