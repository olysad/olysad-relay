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

create index if not exists relay_usage_created_at_idx
  on public.relay_usage (created_at desc);

alter table public.relay_usage enable row level security;
