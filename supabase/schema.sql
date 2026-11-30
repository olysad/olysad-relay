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
  client_ip   text
);

-- 面板按时间倒序查，这个索引必须有
create index if not exists relay_usage_created_at_idx
  on public.relay_usage (created_at desc);

-- 服务端用 service role key 访问，绕过 RLS；
-- 但默认不开 RLS 会让 anon key 也能读，所以显式开 RLS 且不加任何 policy。
alter table public.relay_usage enable row level security;

-- 只保留 90 天，避免免费版 500MB 撑爆（可在 Supabase 里加定时任务执行）
-- delete from public.relay_usage where created_at < now() - interval '90 days';
