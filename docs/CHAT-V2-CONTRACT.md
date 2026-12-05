# 契约：网页对话 V2（服务端存储 + 硬删 + 多会话 + Markdown）

> **这份文件是并行开工的唯一契约来源。Lead 已落盘，3 个代理各自只认这份。**
> 2026-12-05 定。任何一条要改，先跟 Lead 说，不要自己就地改接口形状——
> 改一处另一方就白写。

## 0. 已完成的前置（代理不用做，也不要重跑）

| 项 | 状态 |
| --- | --- |
| 迁移 `20261215_relay_chats.sql`（`relay_chats` + `relay_chat_messages`） | ✅ **已在生产库执行并校验** |
| 迁移 `20261216_usage_upstream_error.sql`（`relay_usage.error_body`） | ✅ **已在生产库执行并校验** |
| `supabase/schema.sql` 同步新表 + 新列 | ✅ Lead 已改 |
| `src/lib/chatStore.ts`（读写库，含越权红线、硬删） | ✅ Lead 已写 |
| `src/lib/chatLimits.ts`（共享限额与纯函数：`MAX_HISTORY_MESSAGES` / `MAX_HISTORY_CHARS` / `trimHistory` / `trimSentPayload` / `chatTitleFrom`） | ✅ Lead 已写 |
| `src/lib/upstreamError.ts`（`truncateErrorBody` / `maskSecretsInErrorBody`） | ✅ Lead 已写 |
| `src/lib/audit.ts` 加动作 `chat.delete` | ✅ Lead 已改 |

**数据现状（2026-12-05 只读预检）**：`relay_usage` 177 行、7 条 400、`relay_users` 2 个账号、
新表 0 行。库里**没有任何对话数据要迁移**——localStorage 那批按用户拍板直接丢弃。

## 1. 产品决定（用户 2026-12-05 拍板，不要推翻）

1. **删除走硬删**：删了就是真的没了，不保留转储，不做回收站。`deleted_at` 列存在但**代码不许读写**。
2. **localStorage 立刻删掉**：旧历史没有价值，不迁移、不兜底恢复。
   `relay-chat-history-v1` 这个键**连同读它的代码一起删**，还要主动 `removeItem` 清掉用户浏览器里的残留。
3. 三个体验缺口一起做：**Markdown 渲染、删除、多会话**。
4. 顺序不能乱：**A4（流式卡顿）必须先在 E1（Markdown）之前完成**。

## 2. 数据库表（已建好，字段名不许改）

```sql
relay_chats          id bigserial, user_id bigint NOT NULL (→ relay_users ON DELETE CASCADE),
                     title text, model text, created_at, updated_at, deleted_at(不用)
relay_chat_messages  id bigserial, chat_id bigint NOT NULL (→ relay_chats ON DELETE CASCADE),
                     seq integer NOT NULL, role text CHECK(user|assistant|system),
                     content text NOT NULL, sent_payload jsonb, created_at
```

- `(chat_id, seq)` 唯一。`seq` = 会话内「当前最大 + 1」，由 `chatStore.appendMessage` 算。
- 已开 RLS、零 policy、`anon`/`authenticated` 已 revoke。应用只走 service_role。

## 3. 接口契约（前端和后端必须以这份为准）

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
> 实际用不到可以不做——`/api/chat` 在第一轮时会自动建会话（见 3.5）。
> **本版要求做**，因为前端「新建对话」希望立刻拿到 id 而不必先发一条消息。

### 3.3 `GET /api/me/chats/[id]`

```jsonc
200 → { "chat": { id, title, model, created_at, updated_at,
                  "messages": [ { "seq": 1, "role": "user", "content": "...",
                                  "sent_payload": ..., "created_at": "..." } ] } }
404 → { error: "会话不存在" }        // 不存在 / 不是你的，同一个响应
500 → { error: "读取会话失败" }
```

### 3.3.1 `[id]` 的解析规则（实现定稿，按这个写文档）

路径参数只认 **`/^[1-9]\d*$/`**，且不超过 `Number.MAX_SAFE_INTEGER`：
- `12` → 正常
- `000012`（前导零）、`0`、`-1`、`1e3`、`0x10`、` 12 `、`9007199254740993` → **一律 404**

理由：路径参数是**字符串**，「是不是正整数」必须先定义解析规则，而每种额外写法都是
「同一个 id 的第二条路径」。放行它们不增加用户价值（前端永远发 `String(chat.id)`），
只给探测面多加分支。**不要为了「宽容」把它改宽。**

### 3.4 `DELETE /api/me/chats/[id]`

**硬删**，连同全部消息。成功 `200 { "ok": true }`，并写一条审计 `chat.delete`。

```jsonc
404 → { error: "会话不存在" }
500 → { error: "删除会话失败" }
```

> 幂等性：删第二次会得到 404（因为记录真的没了）。前端据此把本地状态也删掉。

### 3.5 `POST /api/chat`（**已有接口，只扩不破**）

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

### 3.6 `GET /api/me/models`（不变）

## 4. 文件作用域（**同一文件同一时间只有一个 owner**）

| 代理 | 独占文件 |
| --- | --- |
| **backend** | `src/app/api/me/chats/route.ts`、`src/app/api/me/chats/[id]/route.ts`、（新增 tests）`tests/chat-store.test.ts`、`tests/chat-api.test.ts` |
| **frontend** | `src/app/chat/` 整个目录（`ChatClient.tsx` / `api.ts` / `sse.ts` / `styles.ts` / `page.tsx` 及**新建**文件）、`package.json`、`pnpm-lock.yaml`、`tests/chat-sse.test.ts`（新建） |
| **docs** | `docs/CHAT-UI.md`、`docs/TECH-DEBT.md`、`docs/WEB.md`、`docs/PITFALLS.md`、`README.md`、`docs/HISTORY.md` |
| **Lead**（自己干） | `src/app/api/chat/route.ts`、`src/app/api/chat/guard.ts`、`src/lib/forward.ts`、`src/app/_components/SiteMenu.tsx`、`docs/CHAT-V2-CONTRACT.md`（本文件） |

`src/lib/chatStore.ts` / `chatLimits.ts` / `upstreamError.ts` 归 **Lead**，
代理**只读引用，发现要改先回报**，不要自己改。

## 4.5 已知边界（已决定接受，不要当 bug 修）

1. **会话列表最多 200 条**（`chatStore.LIST_LIMIT`），超出静默截断、不分页。
   单账号超过 200 个会话时侧边栏看不全——出现真实用户再说，别提前做分页。
2. **`POST /api/me/chats` 返回的 `created_at` / `updated_at` 是应用进程的 `now()`**，
   不是数据库里的值。前端**不得**拿它做「是否已同步」之类的判断；
   下次 `GET` 列表时会被库里的真值覆盖。
3. **删除是硬删、没有转储**：用户 2026-12-05 的决定，不是遗漏。
   `relay_chats.deleted_at` 列存在但代码不读不写。
4. **审计 `chat.delete` 只记会话 id**，不记标题不记内容——否则硬删就是自欺欺人。
   审计写库失败不影响删除结果（`logAudit` 内部吞异常）。

## 5. 验收（每个代理交活前自己先跑）

```bash
cd /root/workspace/olysad/olysad-relay
npx tsc --noEmit          # 必须 exit 0
npm test                  # 必须 fail 0（Lead 实测基线：438 条全绿）
```

**禁止**：`npm run build` / `next dev`（会连生产库）、commit、push、连生产库写数据。

## 6. 已知坑（别踩，详见 `docs/PITFALLS.md` 与 `TECH-DEBT.md`）

1. **越权**：所有查询的 `user_id` 必须是查询条件（`.eq`），不是查出来再比。
2. **`req.clone()` 只能做一次**，且在读取 body 之前；`/api/chat` 现在就是这么写的。
3. **流式响应不能读 body 两次**：加响应头用 `new Response(res.body, ...)`，不要 `await res.arrayBuffer()`。
4. **Markdown 禁止 `dangerouslySetInnerHTML`**：模型输出是不可信输入，用 `react-markdown` + `rehype-sanitize`（AST 渲染）。
5. **流式时每帧全量重解析 Markdown 会卡**——A4 用 `requestAnimationFrame` 合并后才准上 Markdown。
6. **模型选择必须持久化**（A6）：前端用 `localStorage` 键 `relay-chat-model-v1` 记住模型；
   恢复前校验仍在白名单里，否则回退第一个。首屏 `loading` 阶段下拉框不要先渲染默认值。
7. **不要往旧 localStorage 结构里加字段**（已整体废弃）。
8. `web_models: []` 是「恢复默认」不是「关闭」（见 `modelWhitelist.ts`），别碰。
9. 前端只渲染 assistant 消息的 Markdown；用户自己的输入按纯文本渲染。
