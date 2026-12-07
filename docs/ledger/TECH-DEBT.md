# 技术债总账

> **这是全项目技术债的唯一汇总处**（在 `docs/ledger/`，属跨专题的总账，不归某个功能）。
> 各专题文档（`ARCHITECTURE.md` / `SECURITY.md` / `CHAT-UI.md` / `AFDIAN.md` …）
> 里的技术债只保留**结论 + 指向本文件的链接**，细节、修法、验收标准全部写在这里。
>
> 目的：以前技术债散在 9 份文档里，同一件事在三处写了三个状态（典型：A1 的
> `.limit(5000)` 在 `ARCHITECTURE.md` 写着「待修」、实际已经修了）。
> 汇总成一份之后，**「修没修」只以本文件为准**。
>
> 最后核对：2026-12-05（对着代码逐条核过，不是抄文档）；
> **2026-12-06 ~ 12-08 新增的 H / I / J / K 四节没做同样的逐条核对**，那几节是边做边记的。
> **同日做过一轮实测取证**：34 次真实上游调用 + Playwright 页面复现，
> 据此**推翻了 A5 的原结论**、**证实了 A6**。两条都已就地订正。
> **同日网页对话 V2 落地**：A3 / A5 的观测半边 / E2 的裁剪半边已按实际 diff 改状态，
> 不是按计划改的——零件就位但没接线的那些仍标待修。

---

## 怎么用这份文档

1. **加技术债**：在下面表里加一行，写清「在哪、什么问题、怎么修」，状态填 `待修`。
   顺手在专题文档对应位置留一句「详见 [TECH-DEBT.md](TECH-DEBT.md) 的 `<编号>`」（**同目录，不要写 `../`**）。
2. **修完**：把状态改成 `已修`，填上修复提交 / 日期，**不要删行**——
   保留「曾经有什么问题、怎么修的」比清空更有价值，也防止以后有人重走一遍。
3. **状态只有五个值**：`待修` / `部分修` / `已修` / `已放弃` / `不修（有意保留）`。
   后两个必须有理由，否则下次审查会被重新提出来。
   `部分修` 必须在正文写清**哪一半成了、哪一半没成**——不然读的人会当成全修完了。

---

## 总览

| 编号 | 一句话 | 严重度 | 状态 |
| --- | --- | --- | --- |
| [A1](#a1) | `usage.ts` 的 `.limit(5000)` 被 PostgREST 静默截断 | 🔴 高 | ✅ 已修 |
| [A2](#a2) | 差额分配里「分不出去的钱」只打 `console.warn` | 🔴 高 | ⏳ 待修 |
| [A3](#a3) | **对话历史存在浏览器 localStorage（安全边界不一致）** | 🔴 高 | ✅ 已修 |
| [A4](#a4) | **网页对话流式渲染每个 delta 一次 setState → 卡顿** | 🟡 中 | ✅ 已修 |
| [A5](#a5) | 白名单模型名未验证 + 400 不记上游正文（**原「名字不认」结论已推翻**） | 🟡 中 | ◐ 部分修 |
| [A6](#a6) | **刷新后模型选择丢失（实测已复现）** | 🔴 高 | ✅ 已修 |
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
| [E1](#e1) | 网页对话缺 Markdown 渲染 / 代码高亮 | 🟡 中 | ✅ 已修 |
| [E2](#e2) | 网页对话上下文不裁剪，越聊越贵 | 🟡 中 | ◐ 部分修 |
| [E3](#e3) | 网页对话不能删单条 / 不能多开 | 🟡 中 | ✅ 已修 |
| [E4](#e4) | `/chat` 的体积闸门在 `content-length` 缺失时仍会读满 | ⚪ 低 | ✅ 不修（有意保留） |
| [F1](#f1) | 爱发电 4 项端到端场景未实测 | 🟡 中 | ⏳ 待修 |
| [F2](#f2) | 「测试连接」恒报 `params was not valid json string` | 🟡 中 | ✅ 已修 |
| [H0](#h0) | **图片不落库：重新打开会话看不到图，模型也看不到** | 🔴 高 | ✅ 已修（2026-12-06 落地 R2，见 [CHAT-IMAGES.md](../CHAT-IMAGES.md)） |
| [H1–H10](#h1) | 联网搜索 + 图片审查后遗留（10 条） | 🟡 中 | 见 H 节 |
| [I1](#i1) | **push 不触发部署，靠手动发布维持**（2026-12-06 复查：线上是最新版，但自动部署仍未开） | 🔴 高 | ⏳ 待修 |
| [I2](#i2) | 联网搜索 Key 未配到生产 | 🟡 中 | ⏳ 待办 |
| [J0–J6](#j0) | Mermaid 图表渲染（J0 落地 / J1 一张都没渲染 / J2 foreignObject / J3 `+esm` 真根因 / J4 旅程图 / J5 横向滚动被取代 / J6 缩略图 + 全屏） | 🟡 中 | ✅ 已修（**六轮迭代才修好**：J2、J5 两次修法自认失败，见各节🔴） |
| [K1](#k1) | 本轮新发的图没有体积闸门（6×4MB 可超 30MB 上限） | 🟡 中 | ⏳ 待修 |
| [K2](#k2) | `trimHistory` 对图片按固定 2000 字符折算（低估两千多倍） | 🟡 中 | ⏳ 待修 |
| [K3](#k3) | **上游间歇性丢图**：图发出去了但模型说看不到，且失败是静默的 | 🟡 中 | ⏳ 待修 |

> 严重度：🔴 高 = 会影响钱 / 安全 / 用户直接用不了；🟡 中 = 会难受或埋雷；
> ⚪ 低 = 代码组织 / 可维护性。
> 状态：⏳ 待修 / ◐ 部分修 / ✅ 已修 / 🚫 已放弃或不修。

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
- **明细规则**：见 [BILLING.md](../BILLING.md) 的「分配规则」。

<a id="a3"></a>
### A3. 对话历史存在浏览器 localStorage（安全边界不一致）✅ 已修

- **曾经的位置**：`src/app/chat/sse.ts`（键 `relay-chat-history-v1`）+ `ChatClient.tsx`。
- **为什么是安全问题不是体验问题**：本站一直在守「明文凭据永不进浏览器」，
  但 `/chat` 把**对话全文**放在 `localStorage`——同源任意 JS、同机器下一个使用者、
  浏览器扩展都能读到；用户会在对话里贴代码、报错、甚至身份证号。
  而且**服务端没法替用户删**（没有后端记录可删）。
- **附带的结构性问题**（换设备就丢、两个标签页后写覆盖先写、200 条 / 20 万字符拍出来的上限）。
  这三条随服务端存储一起消失了。
- **现在**：服务端存表，全部归到 `user_id` 名下，代码在 `src/lib/chatStore.ts`：

  | 表 | 关键列 | 说明 |
  | --- | --- | --- |
  | `relay_chats` | `id, user_id, title, model, created_at, updated_at, deleted_at` | 会话；`deleted_at` **存在但代码不读不写**（删除是硬删，见 [E3](#e3)） |
  | `relay_chat_messages` | `chat_id, seq, role, content, sent_payload(jsonb), created_at` | `sent_payload` 是**发送时快照**，只写在 user 行 |

  建表迁移 `20261215_relay_chats.sql`，`supabase/schema.sql` 已同步。
  RLS 开启、**零 policy**、`anon` / `authenticated` 显式 revoke，应用只走 service_role。
- **四个细节都照做了，逐条对应**：
  1. **存「发送时快照」** → `saveTurn()` 把真正发给上游的 `messages` 存进 user 行的
     `sent_payload`（assistant 行写 null，避免同一上下文存两份）；
     字节上限 `SENT_PAYLOAD_MAX_BYTES = 64KB`，由 `chatLimits.ts` 的 `trimSentPayload()` 截断。
  2. **token 预算在拼接前算** → 现在是**条数 / 字符**上限（见 [E2](#e2)），
     真正的 token 预算还没做，E2 因此只是部分修。
  3. **截断要告诉前端** → 响应头 `x-chat-truncated`。
  4. **`seq` 单调递增** → `appendMessage()` 按「会话内当前最大 + 1」算，
     `(chat_id, seq)` 唯一索引兜底，不用时间戳。
  **截断不截 system**：`trimHistory()` 无条件保留 system 并放在最前面。
- **越权红线**：`chatStore.ts` 每个查询都把 `user_id` 当查询条件（`.eq`），
  不是查出来再比对；「不存在」和「不属于你」一律返回 `null`，调用方翻译成 404 不区分。
- **旧数据**：localStorage 那批按用户拍板**直接丢弃，不迁移**。
  `relay-chat-history-v1` 的读写代码已删，挂载时还会主动 `removeItem` 清掉浏览器里的残留。
- **相关**：[E3](#e3)（删除 + 多会话）已随它一起做完。
- **明细**：[CHAT-UI.md](../CHAT-UI.md) 的「对话历史：服务端存储」一节。

<a id="a4"></a>
### A4. 网页对话流式渲染每个 delta 一次 setState → 卡顿 ✅ 已修

- **曾经的位置**：`src/app/chat/ChatClient.tsx` 的 `onDelta` 回调。
- **曾经的问题**：上游 SSE 按 token 推，一个 800 字的回答 ≈ 800 次 `setMessages`。
  React 18 的自动批处理只合并**同一事件循环内**的更新，网络 chunk 到达是独立事件，
  **合并不了**。叠加三处放大器：每次复制整个 `messages` 数组；每次变化都同步
  `scrollTo` 并**强制读 `scrollHeight`**（触发布局）；全量写 localStorage。
  **⚠️ 当时代码注释还写错了**——写着「React 会把多次更新合成一次渲染，手机上也不会掉帧」，
  这个假设不成立，正是卡顿来源。**那句注释已经删掉**，不要按它理解现在的代码。
- **现在**（2026-12-05）：
  - `onDelta` 只 `buffer.push(piece)`，**不再 setState**；
  - `sse.ts` 的 `DeltaBuffer` 用 `requestAnimationFrame` 攒增量，**一帧最多一次 `onCommit`**；
  - `MessageBubble` 是 `memo` 的，比较器只比 `role / content / streaming / note?.text / note?.needOrders`
    五个字段，props 没变就不重渲染；
  - 滚动也用 `requestScroll()` 在 rAF 里合并；
  - **2 秒 staleness 兜底**：某帧排了超过 `STALL_MS = 2000` 还没执行
    （后台标签页 rAF 根本不跑）时，`push` 直接同步结算——
    否则用户切回前台会看到回答「卡住不动」，直到下一个 delta 才追上来。
- **顺序**：**[E1](#e1)（Markdown）在 A4 之后做**，否则每帧全量重解析只会更卡。
  这次就是按这个顺序落的。

<a id="a5"></a>
### A5. 白名单模型名未对上游验证 ⏳ 待修｜400 不记上游正文 ✅ 已修

> 这条原来是「模型名可能上游不认」。2026-12-05 实测推翻了那个结论，
> 真正的两个缺口是**观测能力**和**配置校验**。现在前者已修、后者待修。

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
- **缺口一：观测能力 —— ✅ 已修（2026-12-05）**
  - **修法**：`relay_usage` 加一列 `error_body text`，迁移 `20261216_usage_upstream_error.sql`，
    `supabase/schema.sql` 已同步；截断 / 脱敏在 `src/lib/upstreamError.ts`。
  - **写入位置**：`src/lib/forward.ts` 的 `readUpstreamErrorBody()`——
    拿到上游响应后**只在 `res.status >= 400` 时**读一次 `res.clone().text()`，
    经 `truncateErrorBody()` 截到 2048 字节后写进 `relay_usage.error_body`。
    三处 `trackCall` 都填了：502 显式 `null`（fetch 就抛了，本来就拿不到正文）、
    流式、非流式。**成功路径完全不碰**，不影响 `teeForUsage` 和计费。
  - **读取失败一律当「没有正文」**：观测能力是锦上添花，绝不能因为它把一次转发搞挂。
  - **只给管理员看**：`error_body` 不得进任何响应体或前端；
    `maskSecretsInErrorBody()` 会脱敏上游回显的密钥片段。
  - **留档意义**：早期那 7 条 400（2026-12-05 04:42–07:58）**当时没有存正文**，
    所以它们的真实原因**永远查不清了**——这一列的用途是从今往后的 400。
- **缺口二：配置能力（模型名不验证）—— ⏳ 仍待修**
  - 代码**不验证**模型名可用性，管理员填错只会表现为用户看到「HTTP 400」。
  - **修法方向**：在保存 `web_models` 时探测一次上游 `/v1/models` 做校验，
    或在后台加「探测」按钮。两个方向都还没做。
  - **在那之前改名单等于盲改**：加模型前先确认① 上游真实可用（真发一次请求），
    ② 单价表里有非零价。
- **另外发现**：`relay_settings` 里**从来没有 `web_models` 这个键**——生产一直跑的是
  代码里的 18 个默认名单（`deepseek-v4-flash` 排第一）。这也解释了 A6 为什么每次都精确回到它。
- **原结论（已作废，仅存档）**：~~`WEB_MODEL_WHITELIST_DEFAULT` 的名字是从单价表
  （llm24.net 人工抄的）来的，不是上游的模型列表；上线当天实测 `deepseek-v4-flash` 返回 400。~~
- **明细**：[CHAT-UI.md](../CHAT-UI.md) 的「模型名的可信度」。

<a id="a6"></a>
### A6. 刷新后模型选择丢失、显示与实际发送不一致 ✅ 已修

- **曾经的位置**：`ChatClient.tsx` 的 `setModel` 默认值 + `sse.ts` 的 `saveHistory`。
- **用户症状**：在 `/chat` 选了 Claude，**关掉页面再打开，下拉框显示回了 DeepSeek**。
- **✅ 2026-12-05 已实测复现**（Playwright 打线上 `/chat`，`test` 账号）：

  ```
  首次进入的默认选中:   deepseek-v4-flash
  手动选了:             claude-sonnet-5
  选完后 localStorage:  __allKeys__ = ""        ← 空的，什么都没存
  刷新后选中:           deepseek-v4-flash      ← 打回名单第一个
  ```

  **`localStorage` 的键列表是空的**——不是「存了但读不出来」，是**从头到尾没存过**。
- **实测当时澄清的一件事**（留着防止以后再误判）：用户描述「显示 DeepSeek、实际发 Claude」。
  按代码和实测，**新发的消息走的就是下拉框显示的值**，没有第二条路径。
  所以「实际是 Claude」的两种真实来源是：① 旧标签页的请求还在飞（用的是切走前的值）；
  ② **看的是历史记录本身**——历史会恢复、模型选择不会。
  ②的危害更大：用户接着聊，**AI 真的换了人**，而他只会以为「它变笨了」。
- **曾经的根因**：模型选择**从来没有被持久化**——`saveHistory` 只存 `role` + `content`
  （注释还白纸黑字写着「不存模型名」），而 `setModel` 初值是空串，
  刷新后恒回退到 `info.models[0]`。`/api/me/models` **保持白名单顺序**，
  第一个固定是 `deepseek-v4-flash`，所以每次都是同一个「错」的值，看起来像「故意重置」。
  （**`relay_settings` 里从来没有 `web_models` 这个键**，生效的一直是代码里的 18 个默认名单——
  这也是「每次都精确回到 `deepseek-v4-flash`」的原因。管理员想换默认值：
  把想要的模型挪到名单第一个即可。）
- **为什么这不只是显示问题**：老对话是 Claude 答的，刷新后用户看到的是 DeepSeek；
  直接接着打字发送，**这一段就真的转给了 DeepSeek**——AI 换了人，
  而且账单上是另一个模型的单价。**显示什么就发什么，问题是显示的那个不是用户选的。**
- **现在**（2026-12-05）：本地键 `relay-chat-model-v1`，读写都在
  `sse.ts` 的 `loadRememberedModel()` / `rememberModel()`，走 `safeStorage()` + try/catch。
  恢复逻辑（顺序就是代码的顺序）：

  1. 没 storage → `null`
  2. `models.length === 0` → `null`
  3. `getItem` 读不出 / 空 / 抛异常 → `null`
  4. `name = raw.trim()`，空 → `null`
  5. `models.includes(name) ? name : null` —— **精确匹配，大小写不归一**

  调用方是 `setModel(loadRememberedModel(...) ?? info.models[0])`。
  第 5 步的意义：管理员改了名单之后，**别让下拉框停在一个已经不允许发送的值上**。
- **首屏不再闪**：`phase === "loading"` 时整页只渲染「加载中…」，**下拉框根本不出现**，
  所以不会「先闪一下 DeepSeek 再跳回 Claude」。
- **以会话为准**：`relay_chats.model` 是会话自己的模型；进入某个会话时以它为准，
  **本地键只是首屏未加载完时的过渡**，不要两处各存一份当权威。
- **❗ 不要做的事**：**不要把当前模型的标识塞进每条 assistant 消息里**。
  那是 [A3](#a3) 的 `sent_payload`（发送时快照）该管的事。这条只做「记住一个模型名」。
- **明细**：[CHAT-UI.md](../CHAT-UI.md)、[PITFALLS.md](PITFALLS.md) 的「刷新后模型被静默换回默认值」。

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
  [ARCHITECTURE.md](../ARCHITECTURE.md) 的「界面文案不写死上游名字」规则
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
> **2026-12-05 网页对话 V2 之后，E1 / E3 已修，E2 部分修**；E 节现在只剩 E2 的 token 预算
> 和 E4（有意保留）两条。

<a id="e1"></a>
### E1. 缺 Markdown 渲染 / 代码高亮 ✅ 已修

- **曾经**：气泡是纯文本（直接 `{m.content}`，配合 `white-space: pre-wrap`），
  模型返回的 Markdown 原样显示。
- **现在**（2026-12-05，**Markdown 渲染和代码高亮是这一轮一起补的**）：
  - `react-markdown` **AST 渲染** + `skipHtml`，**零 `dangerouslySetInnerHTML`**
    （`src/app/chat/Markdown.tsx` 文件头写死了这条禁令）；
  - **只渲染 assistant 消息**，用户自己的输入走纯文本样式（否则发个 `*星号*` 就变斜体）；
  - **代码高亮是这次新加的**：`rehype-highlight@7.0.2`（底层 `lowlight@3.3.0` +
    `highlight.js@11.11.2`，默认 common 约 40 种语言）；
  - **主题不引外部 CSS**：`styles.ts` 里写 `.ch-md .hljs-*`，token 颜色照抄 GitHub 浅色主题，
    代码块底色 `#f6f8fa`——引一份 CDN 主题就多一个外链、多一次首屏阻塞；
  - **顺序**：`sanitize → 跳过超大块 → highlight`；**双保险**是 sanitize 白名单也放行
    `hljs` / `hljs-*` / `language-*` / `no-highlight`（**正则，不是任意 className**）；
  - **大代码块跳过高亮**：`MAX_HIGHLIGHT_CODE_CHARS = 4096`；
    **整条消息退回纯文本**：`MAX_MARKDOWN_CHARS = 20000`；
  - **不猜语言**：`detect: false`，没标语言的块完全不高亮——
    `highlightAuto` 在中文注释 / 短片段上会猜错，而且长块会掉帧。
  - 顺带加了 `remark-gfm@4.0.1`（**没它表格不解析**）。
  - **数学公式（KaTeX，同日晚补）**：`remark-math@6.0.0` + `rehype-katex@7.0.1` +
    `katex@0.19.1`，样式走 npm 包自带 CSS（不引 CDN）。
    - **顺序硬约束**：`remarkMath` 必须在 `remarkRehype` 之前；
      `rehypeKatex` 必须在 `sanitize` **之后**——它的输出带一堆 `katex-*` 类名，
      放前面会被白名单洗掉，表现是「装了但公式成了乱码」。
    - **单行 `$$...$$` 兼容**：标准 Markdown 要求 `$$` 各自独占一行，但模型和人常写成
      一行。`normalizeDisplayMath()` 在解析前把这种写法规整成块级——
      只处理「整行就是一个公式」的情况，`文字 $$x$$ 文字` 仍按行内处理；
      **代码块和行内代码里的 `$$` 一律不动**（那是字面量）。
- **依赖精确版本**：生产 `react-markdown@10.1.0`、`rehype-sanitize@6.0.0`、
  `rehype-highlight@7.0.2`、`remark-gfm@4.0.1`、`remark-math@6.0.0`、
  `rehype-katex@7.0.1`、`katex@0.19.1`；
  dev `unified@11.0.5`、`remark-parse@11.0.0`、`remark-rehype@11.1.2`。
- **模块边界**：`markdownPipeline.ts` 对外只暴露 `markdownRenderer` 一个门面对象
  （`maxSourceChars` / `normalize` / `remarkPlugins` / `rehypePlugins`），
  组件**不引用任何内部符号**；测试是白盒的，直接引内部函数。
  改内部实现（换库、调阈值、改插件顺序）**不需要动组件**。
  另有一条守卫测试比对「门面配置」和「渲染管线」算出的类名，防止两处走偏。
- **四个坑（当初就在这条里写下的，现在逐条兑现了）**：
  1. **别用「markdown 库转 HTML 字符串 + `dangerouslySetInnerHTML`」**——
     模型输出是不可信输入，能输出 `<img onerror=...>`。用 AST 渲染天然安全。
  2. **流式时每帧全量重解析会卡**——所以 **[A4](#a4) 先做**，这次就是这个顺序。
  3. **样式要重写**：`pre-wrap` 换成给 `p` / `pre` / `code` / `ul` 分别写；
     代码块横向滚动、气泡宽度一起处理。
  4. **只渲染 assistant 消息**。

<a id="e2"></a>
### E2. 上下文不裁剪，越聊越贵 ◐ 部分修（条数 / 字符上限已做，token 预算未做）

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
- **裁剪做了的（2026-12-05）**：`src/lib/chatLimits.ts` 定义两个上限，
  `/api/chat` 在 `forward()` 之前调 `trimHistory()` 裁历史：
  - `MAX_HISTORY_MESSAGES = 40`（约 20 轮问答）；
  - `MAX_HISTORY_CHARS = 40_000`（粗估，先到哪个算哪个）；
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
- **和 [A3](#a3) 的关系**：A3 的第 2 条细节就是这件事，现已按上表落地了「条数 / 字符」那一半。

<a id="e3"></a>
### E3. 不能删单条 / 不能多开 ✅ 已修

- **曾经**：只有一个对话线，只有「清空」（整条一起清、无回收站）；
  没有会话列表 / 新建会话 / 删除单条。
- **现在**（2026-12-05，随 [A3](#a3) 一起落地）：
  - 会话列表、新建、切换、删除都有了。接口 `GET/POST /api/me/chats`、
    `GET/DELETE /api/me/chats/[id]`，数据在 `chatStore.ts`；
  - **会话列表并进站点抽屉 `SiteMenu`**，不是独立侧边栏——手机只有一层可滑，
    抽屉里再套一个侧边栏会出现「抽屉套抽屉」，手指分不清划哪个
    （桌面端 ≥900px 时抽屉固定展开，同一份 DOM 只切样式）；
  - **删除是硬删**，连消息一起真删，**无回收站、无转储**（用户 2026-12-05 的决定）。
    前端有**二次确认**：第一次点垃圾桶 → 整行换红底「删除后无法恢复，确定？」，
    第二次才真删；4 秒不动或关抽屉自动收回；
  - **删除接口 404 当「已经没了」按成功处理**——幂等性要求见下文。
- **删除接口的三个 404 是同一个响应**：不存在 / 不是你的 / id 不合法，**逐字节一致**，
  不区分——区分等于告诉攻击者「这个 id 存在，只是不归你」。
  id 只认 `/^[1-9]\d*$/`（**无前导零**）且不超安全整数，其余一律 404。
  **这是刻意的取舍不是遗漏**：路径参数是**字符串标识符**不是数值，放行 `000012` 和 `12`
  两种写法意味着同一个会话有两条 URL，日志 / 缓存 / 审计里的 id 写法会分裂，
  而前端永远发 `String(chat.id)`，放行不带来任何用户价值。
- **列表接口最多回 200 条**（`chatStore.LIST_LIMIT`，**不是接口参数**），
  超出静默截断、**没有分页**。这是已知限制，不要说成「支持全部会话」。
- **📌 写入边界**：`deleteChat()` 先删消息再删会话（不靠级联），
  成功后才写一条审计 `chat.delete`。细节与理由见 [PITFALLS.md](PITFALLS.md) 的「硬删没有后悔药」。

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

明细：[AFDIAN.md](../AFDIAN.md)。

<a id="f2"></a>
### F2. 「测试连接」按钮恒报 `params was not valid json string` ✅ 已修（2026-12-06）

- **现象**：管理员在后台点「收费管理 → 爱发电充值 → 测试连接」，稳定报
  `{"ec":400003,"em":"params was not valid json string","data":{"explain":"params must be json string"}}`。
- **根因**：`pingAfdian()` 调 `postOpenApi("ping", {})` —— **params 是空对象**。
  爱发电 ping 接口要求 params 里必须有 `user_id`。
- **为什么难查**：那句报错**文案本身在误导**。代码明明 `JSON.stringify` 过了，
  「was not valid json string」看着像序列化坏了，实际是「内容里缺它要的字段」。
  真正的线索是响应里的 `data.explain: "params must be json string"`——
  一起看才明白是「params 这个位置要给一段**含有 user_id 的** JSON 字符串」。
- **验证**：补上 `{"user_id": "..."}` 后立刻 `ec:200, em:"pong"`。
  **用户的凭据和签名一直是对的**，只有这一个按钮走错分支；
  真正的查单链路（`query-order`，params 是 `{page:1}`）**不受影响**。
- **修法**：`postOpenApi` 加一个可选的 `buildParams` 回调（`user_id` 在它内部才读得到），
  `pingAfdian` 用它补上 `user_id`。签名和请求体仍然只用**同一个** `paramsJson`（函数头那条硬约束）。
- **回归测试**：`tests/afdian.test.ts` 的「🔒 pingAfdian 的 params 必须带 user_id」。
  因为 `pingAfdian` 会真连爱发电 + 读 Supabase，单测不能真调，所以用源码断言钉住调用形状。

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

<a id="h0"></a>
## H0. 图片不落库：历史会话看不到图、模型也看不到 ✅ 已修（2026-12-06）

> 2026-12-06 用户实测发现，**这不是「有意不做」，是当初为省存储做的取舍被判定不合格**。
> 方案文档：[CHAT-IMAGES.md](../CHAT-IMAGES.md)（已落地，现为实施记录）。

- **现象**：发图后只在本页面可见。刷新或从侧边栏重新打开会话，
  图的位置只剩 `[N 张图片]` 一行字；此时问模型「我前面发的那张图是什么」，**它答不上来**。
- **成因（2026-12-06 逐行核实，不是推测）**：
  1. `relay_chat_messages` **没有图片列**，`content` 是 `text`；
  2. `/api/chat` 的 `userTextForDb()` 把图片数压成 `[N 张图片]` 写进 `content`，
     **base64 一个字节都不存**；
  3. `GET /api/me/chats/[id]` 只返回 `{seq, role, content, sent_payload, created_at}`；
  4. 前端 `normalizeStoredMessages()`（`chat/sse.ts`）**只保留 `content` 字符串**，
     其它字段一律丢弃。
- **为什么当初这么做**：一张 4MB 的图 base64 是 5MB 文本，直接进 `text` 列会把表撑爆，
  当时没有对象存储。**取舍本身合理，结论错了**——用户的实际用法就是「隔一会儿回来看图、追问图」。

### 落地结果（2026-12-06 本次实现）

| 环节 | 现在 |
| --- | --- |
| 存储 | 字节进 **Cloudflare R2 私有桶**，`relay_chat_messages.images jsonb` 只存 `{key,mime,bytes}` |
| 读图 | `GET /api/img/[...key]` 鉴权代理（只有本人能看自己的图，越权与不存在同 404） |
| 追问历史图 | 服务端从 R2 取回拼回 `image_url`；**全量携带不设张数上限**（用户拍板） |
| 前端 | 历史图走 `/api/img` + `loading="lazy"`；当前页新发的图仍走内存 data URI（零请求） |
| 删会话 | `deleteChat` 先删库再删 R2 对象，删对象失败只记日志不抛 |
| 迁移 | `20261218_chat_images.sql`，**只加列不回填**，2026-12-06 已在生产库执行 |

**两处留下的已知限制**（不是本次引入的，见 [K2](#k2) / [K1](#k1)）：
- `trimHistory` 裁剪时的 `contentWeight` 对图片仍按 2000 字符/折算；
- 本轮新发的图没有体积闸门（`IMAGE_MAX_TOTAL=6` × 4MB 可超 30MB 闸门）。

---

## H. 联网搜索 + 图片（2026-12-06 新增，四个角色审查后登记）

> 这一轮做了网页对话的**联网搜索**（本地 tools 循环）和**图片后端支持**。
> 交付前开了四个角色做独立审查（代码质量 / 红队 / 架构 / 计费），修掉 5 个 P0 之后
> 剩下的这些是**明确决定不在这轮修的**，不是遗漏。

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

- **现状**：联网工具循环加进来之后 POST 函数从 ~200 行长到约 600 行。
  `docs/ARCHITECTURE.md` 的「API 路由层一律很薄」已经不成立。
- **该抽的三块**（纯数据变换、零依赖，能直接配单测）：
  `toolCallsOf()`（含「超限调用必须补 tool 消息」这条协议坑）、
  `runSearchTool()`、`sseFromJson()`。
- **不搬**：`forwardOpts` / `persistTurn` / `savedChatId` 是**编排**，留原地。
- **为什么这轮没做**：属于重构不是修 bug，和 5 个 P0 混在一轮会让 review 失控。

<a id="h2"></a>
### H2. 落库有两条触发路径，互斥靠一个布尔 ⏳ 待修

- **位置**：`route.ts` 的 `needsStreamHook`（一条走 forward 的 `onStreamText`，
  一条走同步 `after(persistTurn)`）。
- **风险**：互斥成立全靠一行 `streamed && localAnswer === null`。
  以后有人加一条新的响应来源却忘了同步这里，结果是**重复落库**或**静默不落库**
  ——两种编译器都拦不住，测试也没覆盖。这正是 PITFALLS 里「两个分支的并集
  是否覆盖了所有记录」那条坑的变体。
- **修法**：改成显式三态 `"hook" | "after" | "none"`，并对不可能组合加断言。

<a id="h3"></a>
### H3. `savedChatId` 闭包注释描述的时机不准 ⏳ 待修

- 注释说「在调用 forward 之后才被填」，实际是 forward **返回后**才填。
  **代码是对的**（钩子在流结束才跑，那时值已确定），纯粹是注释措辞。
- 和 H2 是同一片代码，**一起修才值得单独提交**。

<a id="h4"></a>
### H4. 搜索限流是固定窗口，可双倍 🚫 不修（有意接受，不是遗漏）

- `relay_rate_limit_hit` 的语义是 `reset_at <= now` 才清零，**固定窗口不是滑动窗口**。
  用户可以在窗口末尾用满 50 次、翻窗口后立刻再用 50 次。
- **影响**：`WEB_SEARCH_DAILY_LIMIT = 50` 的实际上界接近 100 次/24h，
  100 个活跃用户的最坏搜索费是 **约 ¥1500/月**（不是 ¥750）。已写进常量的注释。
- **为什么接受**：改成真滑动要新表 + 新迁移 + 改 RPC，收益不足以抵消风险。
  真要省钱就**调小这个常量**（调成 30 → 约 ¥900/月），一处生效。

<a id="h5"></a>
### H5. 单条消息无长度上限 🟡 待修（等产品口径）

- `guard.ts` 对 string content 不限长；`trimHistory` 的预算只约束**历史条数**，
  「最新那条」永远保留。实测一条 29MB 的文本能全绿通过校验并原样发给上游 → 502。
- 图片也一样：`contentWeight` 对图片一律记 2000 字符，与 4MB 的上限脱节。
- **为什么没修**：「一条消息多长算合理」是产品决策，需要站长定数字。

<a id="h6"></a>
### H6. `content` 数组块数无上限 ⏳ 待修

- 单条消息里可以塞几十万个 `{type:"text"}` 块。**性能没问题**
  （实测 20 万块 7ms），但会比预算多送往上游。
- 修法：`checkContent` 里加块数上限（如 16）。低优先级：体积闸门和上游 400 能兜住。

<a id="h7"></a>
### H7. `stream` 字段类型不校验 ⏳ 待修

- `stream: "false"` / `0` / `{}` 都能通过校验，而 `wantsStream` 只认 `=== false`，
  于是 `"false"` 被当成「要流式」。修法：和 `webSearch` 一样要求布尔。

<a id="h8"></a>
### H8. 联网轮次快照不含工具轮 ⏳ 待修

- `sent_payload` 存的是裁剪后的第一轮上下文，**不含**联网追加的 system、
  工具定义和 tool 消息。注释却承诺「照着它重放能还原上游收到的语义」——联网时不成立。

<a id="h9"></a>
### H9. DuckDuckGo 实现保留但已停用 🚫 不修

- **实测不可用**：`html.duckduckgo.com` 现在对非浏览器请求回 HTTP 202 + 人机验证页，
  `result__a` 命中 0 次。现行实现是 DeepSeek Search。
- **保留原因**：站长明确决定先留着对照。**不要再写新的调用方**。
  教训已进 [PITFALLS.md](PITFALLS.md)：「网页抓取型搜索源会被反爬挡掉」。

<a id="h10"></a>
### H10. 联网搜索的进度帧基本到不了用户眼前（`searching` 帧是攒齐一发）⚪ 低 🚫 暂不修（2026-12-08 立）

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

## I. 部署链路（2026-12-06 发现的阻塞项）

<a id="i1"></a>
### I1. 仓库 push 不触发部署，靠手动发布维持 🔴 高 ⏳ 待修

- **现象（2026-12-06 实测）**：`8ab962a` 已推到 `origin/main`，
  GitHub Actions 的 typecheck / test / build **全部 success**，
  但线上 `olysad-relay.site` 仍是**上一个版本**：
  - 线上 `layout-128f191288c88c09.js` ≠ 本地构建的 `layout-8dd636eb1052a3d6.js`；
  - 线上新 chunk `/app/chat/page-2a5284567fded5cf.js` → **404**；
  - GitHub API 查 `/deployments` → **0 条**。
- **原因**：仓库里**没有任何自动部署配置**——
  `.github/workflows/ci.yml` 文件头明确写着「只做检查……**不含任何部署步骤**」，
  本地也没有 `.vercel` 项目关联。所以 Vercel 很可能**没有连这个 GitHub 仓库**，
  或者连了但没开自动部署。
- **后果**：`git push` 成功 ≠ 上线。**这是最容易被误判成「改好了」的地方**——
  代码、测试、CI 全绿，用户看到的却还是老页面。
- **修法（二选一）**：
  1. 在 Vercel 项目设置里关联本仓库并开启 Production 分支自动部署；
  2. 或在 CI 里加上 `vercel deploy --prod`（需要 `VERCEL_TOKEN` 等 secrets）。
- **在那之前的操作约定**：部署要么在 Vercel 后台手动点，要么用 CLI。
  **每次「改完了」都要确认真的上线了**——最省事的判据是**首页底部的构建时间**，
  它比 commit 时间对得上就说明这版上去了（`.next` 是 dev 模式留下的、没有 `BUILD_ID`，
  拿 chunk hash 跟本地比是比不出来的）：
  ```bash
  curl -s https://olysad-relay.site/ | grep -oE '2026-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}' | head -1
  git log -1 --format='%ad' --date=format:'%Y-%m-%d %H:%M'
  ```
- **2026-12-06 复查**：`03a439f`（19:27）已上线——线上构建时间与之完全一致，
  `/api/ping` 正常。但 **GitHub `/deployments` 仍是 0 条**，说明**自动部署依然没开**，
  这版是**手动发的**。所以本条的状态是「靠手动发布维持」：**忘了发文就会停在旧版**，
  自动部署的修法（上面二选一）仍然待做。

<a id="i2"></a>
### I2. 联网搜索 Key 还没配到生产 🟡 中 ⏳ 待办

- 代码从 `relay_settings.web_search_key` 读（加密存储）。
  **没配时用户点联网会明确看到「暂未开放」**（fail-closed，不是 bug）。
- 配法：`/admin` →「网站设置」→「联网搜索」填 Key → 保存。
  本地那份在 `secrets/websearch.toml`，**不要把内容贴进聊天或提交进仓库**。

---

## J. Mermaid 图表渲染（2026-12-06 **已实现**；2026-12-07 扩到 13 种白名单图类型）

> 下面的「现状」一节是**动手前**写的分析，留着说明当时的取舍；
> 实际落地结果见 J0。

<a id="j1"></a>
<a id="j0"></a>
### J0. 落地结果（2026-12-06）

> ⚠️ **2026-12-06 晚：J0 上线当天「图一张都没渲染出来」，根因已查明并修复。
> 下面「体积实测」那段原文是错的，已就地订正。修法见文末「J1」。**

- **文件**：`src/app/chat/mermaid.ts`（纯判断：识别 / 流式判定 / SVG 白名单）
  + `src/app/chat/codeLang.ts`（语言标记解析，从 `Markdown.tsx` 挪出来好测）
  + `src/app/chat/MermaidBlock.tsx`（渲染，从 CDN 动态加载）。
- **体积实测（订正）**：首包 `/chat` 293kB → **297kB**（+4KB）这点是对的；
  但「mermaid 在 312KB 的 chunk `619.*.js` 里」**是错的**——那只数了入口。
  实际 `next build` 把 mermaid 拆成 **46 个 chunk、合计 86MB、最大单个 8.3MB**
  （`ls .next/static/chunks/ | grep mermaid | wc -l` 可复现）。
  2026-12-06 改成从 jsDelivr 加载后，站点产物里**一个字节都不剩**。
- **安全**：`securityLevel: "strict"` + 产物过 `sanitizeSvgElement()`。
  `MermaidBlock.tsx` 的 `dangerouslySetInnerHTML` 是**全项目唯一一处**。
- **流式**：`looksComplete()` 挡住半截语法，写完才渲染；不完整时显示代码块。
- **仍待验证**：真机上的实际观感（流式时「代码→图」的切换是否突兀）还没人眼看过。

### J1. **「mermaid 一张图都渲染不出来」——className 形态不匹配** ✅ 已修（2026-12-06）

> 这是**线上真实发生**的故障，不是假想隐患。上线当天用户反馈
> 「mermaid 仍然无法渲染」，表现是**一整块普通代码块，连降级提示都没有**。

- **根因**：`Markdown.tsx` 的 `langLabelFrom()` 只认**数组**形式的 `className`：
  ```ts
  if (!Array.isArray(className)) return "";   // ← 字符串直接判「没标语言」
  ```
  - HAST 树上 `properties.className` 确实是**数组**（`["hljs","language-mermaid"]`），
    单测跑的也是这条路径，所以一直是绿的；
  - 但 **`react-markdown` 交给 React 组件 props 的是空格拼接的字符串**
    （`"hljs language-mermaid"`）——**真实浏览器里走的是这条**；
  - 于是 `pre` 拿到空 label，`label.toLowerCase() === "mermaid"` 永远不成立，
    **`MermaidBlock` 从来没被渲染过一次**。连「这张图渲染不了」都不会出现，
    因为根本没走到那个组件。
- **为什么难查**：「显示成代码块」和「渲染失败降级成代码块」**用户可见表现完全一样**。
  分不清这两者，就会一直往加载 / 安全 / 体积方向猜。用户补了一句
  「代码块下面什么小字都没有」才把范围切到识别阶段。
- **修法**：
  1. `langLabelFrom` 同时接受数组和字符串两种形态（字符串按空白切）；
  2. 逻辑从 `.tsx` 挪到纯 `.ts` 的 `codeLang.ts`——`node --experimental-strip-types`
     跑不了 `.tsx`，放那边就**永远测不了**，这正是它当时没被测试覆盖的原因；
  3. 加载失败和语法失败**分开报**（前者给重试按钮），不再统一说「渲染不了」。
- **回归测试**：`tests/chat-mermaid.test.ts` 的
  「🔒 langLabelFrom：className 有数组和字符串两种形态」5 条，
  其中第 ② 条就是线上真实路径，改回去立刻红。
- **教训**：**测试跑的是数据层（HAST），线上跑的是渲染层（React props），
  两者形状可以不同。** 只测前者等于没测这条链路。

<a id="j2"></a>
### J2. **「流程图方框里一个字都没有」——`<foreignObject>` 被 sanitize 连壳带字删掉** ✅ 已修（2026-12-07）

> 线上真实反馈（用户截图）：**方框、箭头、布局全对，框里全是空白**；
> 同一个页面里时序图却正常。

- **根因**：mermaid 12 默认 `htmlLabels: true`——流程图节点文字是
  `<foreignObject>` 包着的 HTML `<span>`；`sanitizeSvgElement()` 按安全白名单
  把 `FOREIGNOBJECT` **整个 `remove()`**，**壳和里面的文字一起没了**。
  - `securityLevel: "strict"` **不负责**去掉 `foreignObject`，
    它只禁脚本 / 点击回调 / `javascript:` 链接；所以这一步必删；
  - 时序图用原生 `<text>`，不受影响 → 用户感知成「有时候正常有时候不正常」，
    实际是**按图类型必现**。
- **修法**：`mermaid.initialize({ htmlLabels: false })`——所有图都走原生 `<text>`，
  sanitize 永远不会误伤，且 SVG 里不再有能嵌 HTML 的容器，**比事后删除更安全**。
  - ⚠️ 写法：12.4.1 里 `flowchart.htmlLabels` **已废弃**（控制台有 `ConfigWarning`），
    生效的是**顶层** `htmlLabels`。`node_modules/mermaid/dist/` 的
    `getEffectiveHtmlLabels` 可查证（`config.htmlLabels ?? config.flowchart?.htmlLabels ?? true`）。
  - 🔴 **⚠️ 这一版修法其实没修好线上 —— 见 J3。** 配置传进去了、`console` 里读得到
    `htmlLabels: false`，线上 SVG 仍然是 `<foreignObject>`。J3 才是真根因。
- **同轮扩展**：支持类型从「流程图 + 时序图」扩到 13 种白名单
  （类图 / 状态图 / ER / 饼图 / 甘特 / 旅程 / 思维导图 / 时间线 / 四象限 /
  需求图 / Git 图），见 `src/app/chat/mermaid.ts` 文件头的表。
- **验证**：`tests/chat-mermaid.test.ts` 补了白名单正向 / 反向两类用例。
  真机观感仍需人眼确认（本地 jsdom 跑不了 mermaid 的 `getBBox` 布局）。
- **教训**：**sanitize 的白名单是按「能执行代码」设计的，但删掉的元素可能承载内容。**
  删之前先问一句：这元素里有没有用户想看的文字？

<a id="j3"></a>
### J3. **「改了 `htmlLabels` 还是白框」——jsDelivr `+esm` 构建不认这个配置** ✅ 已修（2026-12-07）

> 用户明确要求「给个准数，到底是库的问题还是别的问题」。查清了：**是这个 CDN 构建的问题。**

- **现象**：J2 的 `htmlLabels: false` 推送上线后，用户反馈流程图 / 类图 / 状态图**仍然没文字**；
  时序图和饼图正常。
- **线上取证（Playwright 真实登录 `test` + 拦截 `DOMParser`）**：
  - 线上 bundle 里确实是 `initialize({securityLevel:"strict",htmlLabels:!1,...})`；
  - 页面里 `mermaidAPI.getConfig()` 读出来 `htmlLabels: false`（**配置真的生效了**）；
  - 但 `sanitizeSvgElement()` **之前**的原始 SVG 里仍是
    `<foreignObject><div><span class="nodeLabel"><p>开始</p></span></div></foreignObject>`；
  - sanitize 之后 `foreignObject` 归零、文字也归零。
- **对照实验（同版本 12.4.1、同一句配置）**：

  | 加载方式 | `getConfig().htmlLabels` | render 出的标签 |
  | --- | --- | --- |
  | `dist/mermaid.esm.min.mjs` | `false` | 原生 `<text>` ×4 ✅ |
  | `+esm`（线上当时用的） | `false` | `<foreignObject>` ×2 ❌ |

  **`+esm` 是 jsDelivr 的转译构建：配置读得出来，渲染时不认。** 换 `fontFamily` / 写法
  / `initialize` 次数都不影响（A/B/C/D 四种写法全试过，全是 `foreignObject`）。
- **修法（两层，缺一不可）**：
  1. **换加载源**：`MERMAID_CDN_SOURCES` 首选 `dist/mermaid.esm.min.mjs`
     （fastly → cdn 各一条），`+esm` 降为最后兜底；
  2. **`sanitizeSvgElement()` 剥壳不连坐**：遇到 `<foreignObject>` 不再整个删，
     而是取其中 `textContent`（自动丢掉全部 HTML 标签）转成原生 `<text>` 放回原位。
     这样即使以后回落到 `+esm`、或某个图类型仍走 foreignObject，**文字也不会丢**。
- **验证**：`tests/chat-mermaid.test.ts` 新增「首选源必须是 dist/，且排在 `+esm` 前面」
  （把源改回 `+esm` 立即红）；剥壳逻辑用 Playwright 实跑真实 `+esm` 产物验证：
  剥壳前 `foreignObject` 4 个、`<text>` 0 个 → 剥壳后 `<text>` 4 个（内容「是/开始/判断/结束」），
  `<span>` / `<div>` 归零。
- **教训（两条）**：
  1. **测的构建必须和线上跑的是同一个。** 第一次做对照实验时我用了 `dist/`，
     而线上用的是 `+esm`，同一句配置在两者结果相反，差点把「库没问题」写进结论。
  2. **配置类修复只能解决「配置生效」这一层；内容丢失类问题的兜底应该放在
     自己的代码里**（这里就是 sanitize），不要指望第三方库的内部实现。

### 动手前的分析（保留作背景）

### 现状与可复用的既有范式

- **代码在** `src/app/chat/markdownPipeline.ts`（纯 TS，零 React 依赖，被测试直接跑）
  + `src/app/chat/Markdown.tsx`（只负责把管线接到 React）。
- **已有的同类先例是 KaTeX**（`remark-math` + `rehype-katex`），它把这套「特殊块」
  做得很完整，**mermaid 应当照抄这个结构**，而不是另起一套：

  | 环节 | KaTeX 现在怎么做 | mermaid 对应做法 |
  | --- | --- | --- |
  | 识别 | remark 插件识别 `$…$` | 识别 ```` ```mermaid ```` 代码块（`pre > code.language-mermaid`） |
  | 渲染 | rehype-katex 在**服务端/解析期**转成 HTML | 必须在**客户端**跑（mermaid 依赖 DOM 和大量代码） |
  | 安全 | sanitize 白名单放行 `katex-*` 类名 | 不能放行 mermaid 产出的 SVG（见下） |

### 必须先想清楚的四个难点（按风险排）

1. **体积**（最要命）：`mermaid` 压缩后仍有 ~1MB+，是 `/chat` 首包的数倍。
   **必须动态 `import()` 且只在真的出现 mermaid 块时才加载**，
   否则没画图的用户也得等它。已在 `Markdown.tsx` 里用动态 import 跳过下载的先例
   （`fetchChatsForStart` 那段）。

2. **安全**：mermaid 会生成 SVG，而 SVG **可以带脚本和外链**。
   - KaTeX 现在的做法是「解析期生成 HTML + sanitize 白名单」，这对 mermaid **不适用**
     （它要在浏览器里生成，sanitize 得在生成之后再做一次）；
   - 必须开 `securityLevel: "strict"`（禁 HTML 标签、禁点击回调）；
   - 生成后的 SVG **仍然要过一遍 sanitize**，只放行 mermaid 自己的元素与属性。
   - 模型的输出是**不可信输入**（这条是 `Markdown.tsx` 文件头写死的禁令）。

3. **流式**：`mermaid` 语法是**逐字增长**的，没写全时 `render()` 会抛错。
   必须「语法看起来完整的块才渲染」，没写完就继续显示代码块
   ——否则流式过程中会连续报错、闪一堆错误占位。

4. **渲染时机与性能**：每帧重渲染 mermaid 会明显掉帧。
   应只在块内容**稳定后**渲染（参照 A4 的 rAF 合并思路），并把结果缓存起来。

### 建议的落地步骤

1. `npm i mermaid`（精确版本，项目所有依赖都是精确版本）；
2. **先只做「识别 + 惰性加载链路」**：识别 `language-mermaid` 块、动态加载、
   语法不完整时降级成代码块——**不接真实渲染**，先确认体积与流式行为；
3. 接 `mermaid.render()`，`securityLevel: "strict"`，结果过 sanitize；
4. 补测试：识别逻辑、语法不完整的降级、sanitize 白名单是否放行了不该放的元素；
5. 文档同步 `CHAT-UI.md` 的 Markdown 一节。

<a id="j4"></a>
### J4. **「旅程图文字糊在左上角」—— journey 不吃 `htmlLabels`** ✅ 已修（2026-12-08）

> 线上真实反馈：输出旅程图（`journey`）时，**所有文字叠在 SVG 左上角刷成一团**。
> 其它图类型都正常。

- **根因**：`journey` 的标签形态由 `journey.textPlacement` 决定（默认 `"fo"`），
  **不走 `getEffectiveHtmlLabels()`**——所以 J2/J3 的 `htmlLabels: false` 对它无效。
  默认 `"fo"` 时它渲染成
  `<foreignObject x y w h><div style="display:table"><div class="label" style="display:table-cell;vertical-align:middle">`,
  **文字的垂直居中靠 div 的 table-cell 做，SVG 里没有任何坐标能表达它**。
- **连锁**：J3 给 `sanitizeSvgElement()` 加了「剥壳保文字」，剥出来的 `<text>`
  既没有自己的 `x`/`y`，父 `<g>` 也没有 `transform` → **落在原点**。
  每个标签都这样，于是整张图的字糊在左上角。
- **修法（两层，缺一不可）**：
  1. **渲染配置**：`MERMAID_CONFIG` 加 `journey: { textPlacement: "old" }`，
     旅程图改走原生 `<text>`；
  2. **sanitize 兜底**：foreignObject **换不出坐标就删掉**，不再硬塞一个原点 `<text>`。
     宁可少几个字（`.ch-mermaid` 里还剩方框和布局），也不要整张图废掉。
- **⚠️ 别用 `"tspan"`**：它同样不产出 foreignObject，但那个分支会给标签写
  `fill=<sectionColours>`（默认 `["#fff"]`；实测 `text.task fill="#fff"`），
  `theme: "default"` 是浅底，白字基本看不见。`"old"` 不写 fill，靠
  `.task-type-N` / `.section-type-N` 的类名继承主题色——视觉正确。
- **验证**：`tests/chat-mermaid.test.ts` 新增「🔒 旅程图文字不能糊在左上角」4 条：
  ① `MERMAID_CONFIG.journey.textPlacement === "old"`（删掉 / 改 fo / 改 tspan 全红）；
  ② sanitize 遇到无坐标 foreignObject 必须删掉，且不留下没有定位属性的 `<text>`；
  ③ 有 transform 的老路径照旧保留文字与位置；④ script / 事件属性 / javascript: 照旧清掉。
  另用 Playwright + 真实 mermaid 12.4.1 端到端核对：修复前所有 `<text>` **没有任何定位属性**
  （截图里全部叠在左上角），修复后 `foreignObject` 0 个、`text.task` 3 个，
  标签分散在各自方框内（如「起床」`(163,116)`、「刷牙」`(319,116)`）。
  顺带实测白名单里其余 12 种图：**只有 journey 会产出 foreignObject**，
  timeline / gantt / pie / mindmap / quadrant 全为 0，没有同类隐患。
  - 独立复核（另一家模型只读审 diff）补了三条测试强度缺口，都已修并验证：
    坐标断言从「有属性就算过」改成钉住具体值 `(325,75)`；补 `<switch>` 包裹的真实层级用例
    （钉住 `closest("g")` 不能被改回 `parentElement`）；`x/y/width/height` 非数字时
    不再写 NaN 进属性。这四条变异（`/2`→`*2`、漏加半宽、closest→parentElement、去掉 NaN 防护）
    现在都会红。
- **同轮追问 ①（2026-12-08）**：用户截图反馈「任务框有字了，但上面的 section 条还是空白」。
  ⚠️ 这一条的 CSS 修法**实际没生效**，真正原因见 [J5](#j5)。
  查出来是**另一个独立问题**：mermaid 12.4.1 的样式把 `.section-type-N` 的 fill
  **同时挂在 `rect` 和 `text` 上**，section 标题因此被染成和它自己底色完全一样的颜色
  （实测两者都是 `rgb(236,236,255)`）。任务框文字走 `.task` 类，命不中这条规则，
  所以只有 section 标题隐形。修法在 `chat/styles.ts`：加一条
  `.ch-mermaid svg text[class*="section-type-"] { fill: #1f2328; }`，只重染文字、不动 rect。
  ⚠️ 选择器必须限定 `text[...]`，写宽了会把 rect 的底色一起改掉。
  两条测试钉住（规则必须存在 + 选择器不能写宽），删规则 / 去掉 `text[` 都会红。
- **教训**：**「关掉了全局开关」不等于「这套逻辑对所有图生效」。** 每种图有自己的
  标签实现，配完要看产物结构验证，别只看 `getConfig()` 读出来对不对（J3 已经栽过一次）。
  另一半教训：**库的样式 bug 也会伪装成「我们的渲染坏了」。** 排查时先量
  `getComputedStyle`，别急着怀疑自己的 sanitize / 配置。

<a id="j5"></a>
### J5. **section 标题仍空白 + 整张图被压扁** —— CSS 特异性与 SVG 宽度 ✅ 已修（2026-12-08；其中「横向滚动」在 [J6](#j6) 被换成缩略图+全屏）

> J4 的修复上线后用户**再次**截图反馈：任务框文字正常，但 section 条依旧空白。
> 这次**没有直接改代码**，先在 Playwright + 线上登录态下抓真实 DOM，量出两条独立原因。

- **取证方法**：Playwright 登录线上（`test` 账号）→ `/chat?chat=28` → 轮询到
  `svg#mmd-8`（真实的 journey 图）→ 读 `getComputedStyle` 和 `document.styleSheets`
  里每条命中的规则。
- **原因 1：CSS 被 mermaid 的 ID 规则压过（J4 的修法没生效）**
  - 我们的：`.ch-mermaid svg text[class*="section-type-"] { fill: #1f2328 }`，特异性 (0,2,1)
  - mermaid：`#mmd-8 .task-type-0, #mmd-8 .section-type-0 { fill: rgb(236,236,255) }`，特异性 (1,1,0)
  - **ID 选择器赢**，section 文字仍被染成和底色相同的颜色。
  - J4 的验证失败在**只看产物字符串里有这条规则**，没看它**在浏览器里是否胜出**——
    典型的「断言账面数，不是结果」。
- **原因 2：整张图被压扁（用户没提，但更严重）**
  - mermaid 给 SVG 写 `width="100%"` + `max-width:<自然宽度>`，意思是「能缩到比自然宽度更窄」；
    `chat/styles.ts` 里又补了 `max-width: 100%`，双重允许收缩。
  - 结果：2100×540 的旅程图被塞进 340px 容器 → **等比缩成 318×82，文字高度只剩 4px**，
    看上去就是「一整条空白」。
- **实测对比（本地 127.0.0.1 + 真实 chatCss + tsc 编译的真实 sanitize + 真实 mermaid）**：

  | CSS 写法 | section 文字计算出的 fill | 是否生效 |
  | --- | --- | --- |
  | 原写法（无 !important） | `rgb(236,236,255)` | ❌ |
  | 提高特异性（双 class） | `rgb(236,236,255)` | ❌ |
  | `:is()` 提权 | `rgb(236,236,255)` | ❌ |
  | **`!important`** | `rgb(31,35,40)` | ✅ |
  | 内联 style 属性 | `rgb(31,35,40)` | ✅（但要改 sanitize，没采用） |

- **修法**：
  1. section 文字规则加 `!important`（`.ch-mermaid svg text[class*="section-type-"] { fill: #1f2328 !important }`）；
  2. `.ch-mermaid svg` 改成 `width:auto; max-width:none`，放开自然尺寸，超宽由
     `.ch-mermaid` 的 `overflow-x:auto` 横向滚动。
- **试过但无效的方案**：`journey.sectionColours: ["#1f2328"]` —— mermaid 会把数组**追加**
  而不是替换（实测变成 `["#fff","#1f2328"]`，仍取第 0 个 `#fff`），且 section 文字本来
  就不消费这个配置，颜色完全来自内嵌 `<style>` 的 `.section-type-N` 规则。
- **验证**：
  - 本地 127.0.0.1 起 `next start`，加载真实页面样式表 + 线上同构的
    `#mmd-8 .section-type-0` 规则：section 文字 `rgb(31,35,40)`、底色 `rgb(236,236,255)`、
    `max-width: none`、`overflow-x: auto` 全部符合预期；
  - 真实 mermaid 渲染：宽旅程图恢复 2100×540（原 318×82），文字高度 19px（原 4px）；
    流程图 185×351 不超宽、不滚动，没有误伤；
  - 4 条变异（去掉 `!important` / 恢复 `max-width:100%` / 去掉 `width:auto` /
    容器去掉 `overflow-x`）全部变红。
- **教训（三条）**：
  1. **验证第三方库的样式覆盖，必须在浏览器里看 `getComputedStyle` 的最终值**，
     不能只看「我写了这条规则」。CSS 特异性、注入顺序、`!important` 都只在运行时见分晓。
  2. **用户的截图要当数据读**：他说「上面的方框空白」，实际是 2100px 的条被压成 82px 高，
     字缩到 4px——「空白」和「压扁」在截图上长得一样。
  3. **先在本地回环地址跑真实 DOM 验证，再推送**（用户明确要求）。这次本地复现出了
     和线上完全一致的现象，才避免了第三次盲改。
- ⚠️ **本条的「自然尺寸 + 横向滚动」只对 journey 一种图，且已被 [J6](#j6) 的
  「缩略图 + 点击全屏」取代**；CSS 里 `overflow-x` 已去掉、SVG 改回 `width:100%`。
  保留 J5 是因为 `!important` 那条规则（section 字色）仍然有效且仍在用。

<a id="j6"></a>
### J6. **13 种图的字号问题 + 缩略图/全屏方案** ✅ 已修（2026-12-08）

> J5 只解决了 journey 一种图。用户追问：「13 种图你只考虑了旅程图看不清，其他的呢？」
> 实测下来 **6 种图都被压到看不清**，而且我之前的「横向滚动」方案本身就是错的。

- **实测（真实容器 340px，13 种图逐一量 viewBox 与渲染后字号）**：

  | 图类型 | viewBox 宽 | 缩放比 | 最矮字号 |
  | --- | --- | --- | --- |
  | timeline | 995 | 0.32 | **6px** |
  | mindmap | 675 | 0.47 | 9px |
  | sequence | 650 | 0.49 | 9px |
  | pie | 580 | 0.55 | 11px |
  | quadrantChart | 500 | 0.64 | 9px |
  | gitGraph | 455 | 0.70 | 13px |
  | gantt | 404 | 0.79 | 9px |
  | flowchart | 360 | 0.88 | 16px |

  凡是 viewBox 宽于容器的图，都会被等比缩——**图越宽字越小**。
- **为什么「横向滚动」不是答案（用户指出）**：一打开只能看到左边一截，
  用户第一反应是**渲染出错**——这和 J4/J5 想修的症状长得一模一样。
  实测饼图滚动模式下**图例被切掉一半**，不滚看不到图例、滚了看不到饼，两头不讨好。
- **最终方案（用户定的）：缩略图完整显示 + 点击看全屏大图**
  1. 气泡内 `.ch-mermaid`：`overflow-x` 去掉，SVG `width:100%` ——
     **整张缩进容器、完整可见**，右下角浮一个 ⤢ 角标提示可点；
  2. 点击（或 Enter / 空格）打开**原生 `<dialog>`**：焦点陷阱、Esc 关闭、背景 inert、
     顶层渲染全部由浏览器负责，不用自己写遮罩；
  3. 全屏里图按 **viewBox 的自然尺寸**铺开，超屏才滚动。

- **⚠️ 两个实测坑（都写进了 CSS / 组件注释）**：
  1. **全屏里 `width:auto` 不work**：SVG 没有固有尺寸时 `width:auto` 取的是**默认 300px**，
     不是 viewBox 宽——实测 gantt / timeline 量到 0 宽。必须在打开时把根 SVG 的
     `width`/`height` **按 viewBox 写死**，并去掉 mermaid 写的 `style="max-width:…"`
     （见 `MermaidBlock.tsx` 的 `expandDialogSvg()`）。
  2. **全屏不能 `justify-content:center`**：flex 居中在内容超宽时会把**两端都切掉**，
     实测 journey 打开后左边「浏览阶段」、右边「支付」全看不见。
     改用 `margin:auto`：不溢出时居中，溢出时从左上开始，滚动才顺手。

- **验证（本地 127.0.0.1）**：
  - 13 种图（`requirementDiagram` 的样本语法本身有误，属测试数据问题，不影响结论）：
    **缩略图全部完整可见 ✅、dialog 全部能打开 ✅**；
  - 全屏字号：timeline 6px→**19px**、journey 7px→**19px**、mindmap 10px→**19px**、
    pie 11px→**20px**；gantt 11px 是它自身的 `taskFontSize: 14`，非缩放所致；
  - 4 条变异（缩略图改回滚动 / 全屏用 `justify-content:center` / 不用 `showModal()` /
    缩略图 `width:auto`）全部变红。
- **教训**：
  1. **「修好一个」不等于「修好一类」。** 改的是通用 CSS，就必须把受影响的所有类型都量一遍——
     这次一口气量了 13 种，才发现 6 种有问题。
  2. **UX 上的「看起来坏了」和技术上的「真的坏了」用户分不出来。** 裁切、压扁、留白三种
     症状在截图上都像 bug。所以显示策略要优先保证「一眼看到完整的东西」。

### 前置条件

- **必须先解决 [I1](#i1)**（push 不自动部署，得手动发一发才上得去）；
- 建议**先手工在真机上验一遍**流式时 mermaid 块的表现再动手——
  这类「渲染器 + 流式」的组合，纸面设计容易漏掉实际的抖动观感。

---

## K. R2 图片存储落地后留下的（2026-12-06 评审登记）

> H0 落地时，三个独立评审各找到一些**不属于本次范围、但值得记下来**的问题。
> 都不是本次引入的 bug，是既有设计的边界。

<a id="k1"></a>
### K1. 本轮新发的图没有体积闸门 🟡 中 ⏳ 待修

- **在哪**：`guard.ts` 的 `IMAGE_MAX_TOTAL = 6`（只管张数）、`forward.ts` 的 `MAX_BODY_BYTES = 30MB`。
- **问题**：6 张 × 4MB 图 base64 后 = **32MB**，光本轮新发的图就能顶穿 30MB 闸门，和历史图无关。
  症状是 413，且发生在额度判定之前（`forward.ts` 注释确认 413 优先于 402）。
- **为什么不是本次引入**：`guard.ts` 本次没改动。历史图的体积由
  `HISTORY_IMAGE_BYTES_BUDGET = 24MB` 兜住，但那是**历史图**的预算，不含本轮新图。
- **修法**：在 `guard.ts` 加一条**本轮请求体总量**检查（按 `content-length` 或
  解码后的 data URI 总长），超了直接 413 并给出可读原因；或把
  `IMAGE_MAX_TOTAL` 从「张数」改成「张数 **且** 字节」双闸。

<a id="k2"></a>
### K2. `trimHistory` 对图片按固定 2000 字符折算 🟡 中 ⏳ 待修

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

<a id="k3"></a>
### K3. 上游间歇性丢图：图发出去了，但模型说看不到，而且失败是静默的 🟡 中 ⏳ 待修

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

---

## 建议的动手顺序

按「影响 × 代价」排，不是按编号。**2026-12-05 网页对话 V2 全部落地后重排**：
A3 / A4 / A6 / E1 / E3 都做完了，网页对话这一块只剩两个尾巴。

1. **[A5](#a5) 的配置能力（模型名验证）** —— 观测能力已补（`error_body`），
   下次再出 400 查得动了；剩下「管理员填错名单没人拦」这一半还没修。
   **这是网页对话现在最贵的盲区**：名单写错只表现为用户看到 HTTP 400。
2. **[A2](#a2) + [C1](#c1)** —— 一起做，补上「悄悄少记账」的口子。
   这是全项目唯一会悄悄少记账的地方，比任何体验问题都该先修。
3. **[E2](#e2) 剩下的 token 预算** —— 现在的条数 / 字符上限能挡住「聊到被上游拒」，
   挡不住「不同模型分词不同导致实际预算差一倍」。量上来再做。
4. **[B1](#b1) / [B4](#b4) / [D2](#d2) / [D3](#d3) / [D4](#d4)** —— 小修，可以攒一批一次做完。
5. 其余按需。

> **已完成、留在这里只为防止有人重做一遍**：
> [A3](#a3)（服务端存储 + 硬删）、[A4](#a4)（rAF 合并流式渲染）、
> [A6](#a6)（模型选择持久化）、[E1](#e1)（Markdown + 代码高亮）、[E3](#e3)（多会话 + 删除）、
> [A5](#a5) 的观测半边（`relay_usage.error_body`）、[E2](#e2) 的裁剪半边。

> **2026-12-05 取证记录**：A5 的「名字不认」结论和 A6 的「显示不符」现象都用实测核对过
> （34 次上游调用 + 1 次 Playwright 页面复现）。**A5 原结论被推翻，A6 被证实。**
> 取证脚本在 `olysad/olysad-test` 仓库（`tests/chat-model.spec.ts`、`tests/upstream-probe.spec.ts`）。
