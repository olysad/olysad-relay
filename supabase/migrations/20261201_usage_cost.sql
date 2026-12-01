-- ============================================================
-- 2026-12-01 每次调用的金额统计
-- 在 Supabase 控制台 → SQL Editor 里整段执行一次（可重复执行）
--
-- 金额来源优先级：
--   price —— 配了单价：按这条记录的 token 直接算，最准，并发也不会串
--   delta —— 没单价：从「上游花费 − 已登记金额」的余额里分摊，属于估算
-- 空值表示还没结清，后面的查询会继续尝试
-- ============================================================

-- 1. 调用记录加上金额字段
alter table public.relay_usage
  add column if not exists cost_usd  numeric(12,6),
  add column if not exists cost_kind text,
  add column if not exists settled_at timestamptz;

comment on column public.relay_usage.cost_usd  is '这次调用估算花费的美元；null = 还没结清（或没有 usage）';
comment on column public.relay_usage.cost_kind is 'price = 按单价算；delta = 按上游余额分摊';
comment on column public.relay_usage.settled_at is '金额确定的时间';

-- 结算时按落库顺序找待结记录
create index if not exists relay_usage_settle_idx
  on public.relay_usage (id)
  where settled_at is null;

-- 2. 模型单价表（美元 / 百万 tokens，1M = 1,000,000 个 token）。
--    面板上没单价就让这个模型走余额分摊
create table if not exists public.relay_pricing (
  model                text primary key,
  prompt_per_mtok      numeric(12,6) not null,   -- 输入单价
  completion_per_mtok  numeric(12,6) not null,   -- 输出单价
  note                 text,
  updated_at           timestamptz not null default now()
);

alter table public.relay_pricing enable row level security;

-- 3. 上游累计用量快照：只保留一行
--    used_usd 是 AIHubMix billing 给的「从开号到现在的累计花费」
--    seq 每次更新 +1，结算时做乐观锁
--    真正能分配给调用的额度 = used_usd − （所有已登记的 cost_usd 之和）
create table if not exists public.relay_usage_snapshot (
  id         smallint primary key default 1,
  seq        bigint   not null default 0,
  used_usd   numeric(12,6) not null default 0,
  sampled_at timestamptz not null default now(),
  constraint relay_usage_snapshot_single_row check (id = 1)
);

alter table public.relay_usage_snapshot enable row level security;

insert into public.relay_usage_snapshot (id, seq, used_usd)
values (1, 0, 0)
on conflict (id) do nothing;

-- 迁移这次改动之前的历史记录先标记成已结清（金额留空），
-- 否则它们会被当成「待结算」，把第一批余额全吸走。
update public.relay_usage
   set settled_at = created_at
 where settled_at is null;

-- 4. 快照初值必须等于「上游当前累计花费」，否则第一次结算会把历史花费
--    全部分给第一条新调用。上面 insert 的 0 只是占位，执行完迁移后到面板上
--    打开一次账单（会立刻用真实值覆盖），或者直接执行：
--      update relay_usage_snapshot set used_usd = <上游当前已用金额>, seq = seq + 1 where id = 1;
--    （2026-12-01 部署时已手工初始化为 15.1539）
