-- ============================================================
-- 20261215_relay_chats.sql
--
-- 新建服务端对话表：`relay_chats`（会话）+ `relay_chat_messages`（消息）。
--
-- ## 为什么（2026-12-05）
--
-- 网页对话 `/chat` 的历史原来只存在浏览器 `localStorage`
-- （键 `relay-chat-history-v1`）。用户拍板：**那批历史没有价值，直接丢弃**，
-- 从现在起服务端存。这个迁移是 `TECH-DEBT.md` A3 的落地，也是 E3 的前置。
--
-- localStorage 版本的四条致命问题（见 A3）：
--   1. 换设备 / 清缓存就丢——而对话是用户付过费产出的东西；
--   2. 隐私边界不一致：全站守「明文凭据不进浏览器」，却把对话全文放在浏览器里；
--   3. 没有删除能力：没有后端记录可删，服务端也拿不出「这个用户聊过什么」；
--   4. 两个标签页共用一个键、都全量写，**后写覆盖先写**。
--
-- ## 表结构（字段名与 docs/CHAT-UI.md / TECH-DEBT.md A3 完全一致，不要改名）
--
--   relay_chats          id, user_id, title, model, created_at, updated_at, deleted_at
--   relay_chat_messages  id, chat_id, seq, role, content, sent_payload(jsonb), created_at
--
-- ## 两个刻意的设计决定（改之前先读）
--
-- ### 决定 1：第一版**不做软删**——`deleted_at` 列保留但恒为 null
--
-- 用户 2026-12-05 明确要求「删除现阶段走硬删」：删了就真的没了，
-- 服务端不保留转储（`relay_usage` 照旧留着这次调用花了多少钱，
-- 但不再留着说了什么）。`deleted_at` 这一列**现在不用**，留着是为了以后
-- 想改成软删时不用再加列——但**代码里不要写它**，否则会出现
-- 「有的删了有的没删」两套语义。
--
-- ### 决定 2：硬删 = 先删消息再删会话（不靠级联之外的多余动作）
--
-- `relay_chat_messages` 用 `on delete cascade` 跟着会话一起删；
-- 但 `chatStore.deleteChat()` 仍然**显式先删消息**，理由写在那个函数里。
--
-- ## 安全（照 20261214 的样子做，一条都不能漏）
--
-- 三件事必须同时成立，少一件这张表就裸奔：
--
--   1. `enable row level security` + **不写任何 policy** —— 「RLS 开启 + 无策略 = 默认拒绝」；
--   2. `revoke all ... from anon` / `from authenticated` —— 双层防护，
--      即使哪天 RLS 被误关，这两个角色也在权限层被拒
--      （20261213 的教训：只开 RLS 不 revoke，关一次 RLS 就全暴露）；
--   3. 应用只走 `service_role`（`src/lib/supabase.ts` 只有一个 client），
--      **不要**给 service_role 做任何 revoke。
--
-- ⚠️ 这张表比其它表更敏感：里面是**用户对话框全文**，用户会在里面贴代码、
-- 报错、甚至身份证号。`20261214` 是遍历 `pg_tables` 做 revoke 的，
-- 本迁移的文件名排在它之后，正常情况下会被自动覆盖到——**但这次仍然显式再 revoke 一遍**，
-- 因为「靠另一个迁移顺带覆盖」不是可靠保证（万一有人只挑着跑迁移）。
--
-- ## 可重复执行
--
-- 全部 `if not exists` / `revoke`（幂等）/ `drop constraint if exists` 再重建，
-- 重复跑不会报错。最后 `notify pgrst` 刷新 PostgREST 的权限缓存。
-- ============================================================

-- ── 会话表 ────────────────────────────────────────────────────────────
create table if not exists public.relay_chats (
  id          bigserial primary key,
  -- 归到账号名下：换设备、换浏览器都能接着聊；删账号时的处理策略不在本迁移范围
  user_id     bigint      not null references public.relay_users (id) on delete cascade,
  -- 会话标题：首条用户消息截断生成（服务端做，见 chatStore.ts）；
  -- 允许 null 是为了兼容「首条内容为空串」这种边角，读的时候兜底成「新对话」
  title       text,
  -- 这个会话用的模型：A6（刷新后模型静默打回白名单第一个）的持久化落点。
  -- **必须能记住**——否则老对话是 Claude 答的，刷新后用户接着聊会真的转给 DeepSeek。
  model       text,
  created_at  timestamptz not null default now(),
  -- 每追加一条消息就刷新，列表按它倒序排
  updated_at  timestamptz not null default now(),
  -- 第一版不做软删（见文件头「决定 1」），这列恒为 null，代码不读不写
  deleted_at  timestamptz
);

-- 会话列表：`where user_id = ? order by updated_at desc, id desc`
-- 带 id 兜底是为了同秒更新的两条顺序稳定（翻页 / 列表不跳）
create index if not exists relay_chats_user_updated_idx
  on public.relay_chats (user_id, updated_at desc, id desc);

alter table public.relay_chats enable row level security;

-- ── 消息表 ────────────────────────────────────────────────────────────
create table if not exists public.relay_chat_messages (
  id          bigserial primary key,
  chat_id     bigint not null references public.relay_chats (id) on delete cascade,
  -- 会话内的单调序号（1 起）。**不能用时间戳**：同毫秒并发会乱序，
  -- 而且时间戳在回填 / 重放时没法保证唯一。唯一约束见下。
  seq         integer not null,
  role        text    not null
    constraint relay_chat_messages_role_check
    check (role in ('user', 'assistant', 'system')),
  -- 正文。本阶段只支持纯文本，所以是 text 不是 jsonb
  content     text    not null,
  -- **发送时快照**：真正发给上游的那份 messages（含 system prompt、截断结果）。
  -- 出账单纠纷 / 复现 bug 全靠它，因为它和 content 不一定一样。
  -- user 消息的 sent_payload 就是「发出去那一刻的完整上下文」，assistant 消息存上游原始帧不现实，
  -- 所以这一列只有 user 行有意义，assistant 行写 null（见 chatStore.ts 的注释）。
  sent_payload jsonb,
  created_at  timestamptz not null default now()
);

-- 同一会话内 seq 唯一：并发写同一条应该是 upsert 而不是插两条
create unique index if not exists relay_chat_messages_chat_seq_idx
  on public.relay_chat_messages (chat_id, seq);

-- 按会话取全量消息（`where chat_id = ? order by seq asc`）
create index if not exists relay_chat_messages_chat_idx
  on public.relay_chat_messages (chat_id, seq asc);

alter table public.relay_chat_messages enable row level security;

-- ── 双层防护：收回 anon / authenticated 的表级权限 ─────────────────────
-- 显式写出来，不依赖 20261214 的遍历覆盖（见文件头「安全」第 2 点）
revoke all on table public.relay_chats from anon;
revoke all on table public.relay_chats from authenticated;
revoke all on table public.relay_chat_messages from anon;
revoke all on table public.relay_chat_messages from authenticated;

-- ── 让 PostgREST 立刻看到新表与权限变化 ────────────────────────────────
notify pgrst, 'reload schema';
