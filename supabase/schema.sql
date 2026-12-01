-- olysad-relay 用量表
-- 在 Supabase 控制台 → SQL Editor 里整段执行一次

create table if not exists public.relay_usage (
  id          bigserial primary key,
  created_at  timestamptz not null default now(),
  path        text        not null,
  model       text,
  status      integer     not null default 200,
  prompt_tokens     integer,
  completion_tokens integer,
  total_tokens      integer,
  duration_ms integer     not null default 0,
  streamed    boolean     not null default false,
  client_ip   text,
  -- 每次调用的估算金额，见 migrations/20261201_usage_cost.sql
  cost_usd    numeric(12,6),
  cost_kind   text,
  settled_at  timestamptz
);

-- 面板按时间倒序查，这个索引必须有
create index if not exists relay_usage_created_at_idx
  on public.relay_usage (created_at desc);

-- 服务端用 service role key 访问，绕过 RLS；
-- 但默认不开 RLS 会让 anon key 也能读，所以显式开 RLS 且不加任何 policy。
alter table public.relay_usage enable row level security;

-- 只保留 90 天，避免免费版 500MB 撑爆（可在 Supabase 里加定时任务执行）
-- delete from public.relay_usage where created_at < now() - interval '90 days';


-- ============================================================
-- 充值额记账流水
-- 面板上的「记一笔 / 直接调成 / 撤回」都写这张表
-- 当前充值额 = 所有 amount 之和；已用金额由上游 billing 接口给
-- ============================================================

create table if not exists public.relay_charge_ledger (
  id          bigserial primary key,
  created_at  timestamptz not null default now(),
  amount      numeric(12,4) not null,   -- 正数=充值，负数=扣减/修正
  note        text
);

create index if not exists relay_charge_ledger_created_at_idx
  on public.relay_charge_ledger (created_at desc);

alter table public.relay_charge_ledger enable row level security;

-- ============================================================
-- 模型单价（美元 / 百万 tokens，1M = 1,000,000 个 token）与上游用量快照
-- 详细说明见 migrations/20261201_usage_cost.sql
-- ============================================================

create table if not exists public.relay_pricing (
  model                text primary key,
  prompt_per_mtok      numeric(12,6) not null,
  completion_per_mtok  numeric(12,6) not null,
  note                 text,
  updated_at           timestamptz not null default now()
);

alter table public.relay_pricing enable row level security;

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


