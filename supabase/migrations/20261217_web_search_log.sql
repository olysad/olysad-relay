-- 联网搜索的调用记账（2026-12-06）
--
-- 背景：网页对话的「联网搜索」是**站长自己出钱**（DeepSeek Search 每 1000 次
-- 成功请求 5 元），这笔钱不进用户额度。对抗审查指出它原来**完全没有记账**——
-- 站长只能等 DeepSeek 账单出异常才能发现，属于账目黑洞。
--
-- 为什么单独一张表，不往 relay_usage 加列：
--   1. 搜索**不产生 token**，而 `spentByUser()` 是按 `relay_usage` 求和做限额判定的
--      （docs/QUOTA.md）。往那里插 0-token 的行会让「已花金额」的口径变脏，
--      而那是判定层，不该为了统计方便去动它；
--   2. 搜索费**不进用户额度**，本来就不是一个账本里的东西；
--   3. 这张表只读来做展示 / 对账，不参与任何判定，坏了不影响服务。
--
-- 计费口径：**按成功请求次数**（DeepSeek 的规则：失败 / 无结果 / 超时不计费），
-- 所以 `billable` 为 true 的行才是真正花钱的。金额用人民币记，因为供应商按人民币计价。
-- USD 折算值一并存下来，方便以后和站内的美元账本合并展示（当前汇率写死，仅供展示）。

create table if not exists public.relay_web_search_log (
  id           bigserial primary key,
  created_at   timestamptz not null default now(),
  -- 谁触发的：网页对话属于某个账号，可空（将来 API 入口也能用这张表）
  user_id      bigint,
  -- 哪次对话：方便「这笔搜索是哪个会话花掉的」追溯，可空
  chat_id      bigint,
  model        text,
  query        text,          -- 搜索词（截断到 200 字，见 webSearch.ts）
  ok           boolean not null default false,
  -- 是否计费：ok 且拿到结果才算（供应商规则：无结果不计费）
  billable     boolean not null default false,
  result_count integer not null default 0,
  duration_ms  integer not null default 0,
  -- 供应商计费口径：每次成功搜索 5 元 / 1000 次
  cost_cny     numeric(12,6) not null default 0,
  cost_usd     numeric(12,6) not null default 0
);

-- 按天看花费（管理页「今日搜索花费」）和按用户排查都要走它
create index if not exists relay_web_search_log_created_idx
  on public.relay_web_search_log (created_at desc);
create index if not exists relay_web_search_log_user_created_idx
  on public.relay_web_search_log (user_id, created_at desc);

alter table public.relay_web_search_log enable row level security;
-- 跟其他表一致：零 policy，应用只走 service_role（见 20261214_revoke_public_all_tables.sql）
revoke all on public.relay_web_search_log from anon, authenticated;

-- 表注释：让人在 Supabase 控制台一眼看出这是干什么的
comment on table public.relay_web_search_log is
  '网页对话联网搜索的调用流水（站长出钱、不进用户额度），用于对账与成本展示';
