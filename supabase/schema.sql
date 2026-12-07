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
  settled_at  timestamptz,
  -- 这次调用用的密钥，见 migrations/20261202_accounts_keys.sql
  key_id      bigint,
  -- 这次调用属于哪个账号：限额按它求和，删密钥不影响，见 migrations/20261206
  user_id     bigint,
  -- 没有 usage 时的临时估算金额（只用于限额，不参与账单），见 migrations/20261206
  estimated_usd numeric(12,6),
  -- 上游 4xx/5xx 响应正文快照（截断 2048 字节），见 migrations/20261216。
  -- 排障用：没有它，400 只能猜（TECH-DEBT.md A5 的教训）。
  -- ⚠️ 只给管理员看，不得进响应 / 前端。
  error_body  text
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

-- used_usd / allocated_usd 是一对基线，不是绝对值：
--   used_usd      上次对齐时上游的累计花费
--   allocated_usd 上次对齐时本地已登记金额之和
-- 差值预算 = (used_now - used_usd) - (allocated_now - allocated_usd)，
-- 这样上游的历史花费（本地没有对应记录的那一段）不会被分给新记录。
-- baseline_initialized_at 为 null 表示基线还没对齐过（服务端会先对齐、本轮不分配）。
-- 详见 migrations/20261212_usage_snapshot_baseline.sql。
create table if not exists public.relay_usage_snapshot (
  id                      smallint primary key default 1,
  seq                     bigint   not null default 0,
  used_usd                numeric(12,6) not null default 0,
  allocated_usd           numeric(12,6) not null default 0,
  baseline_initialized_at timestamptz,
  sampled_at              timestamptz not null default now(),
  constraint relay_usage_snapshot_single_row check (id = 1)
);

alter table public.relay_usage_snapshot enable row level security;

insert into public.relay_usage_snapshot (id, seq, used_usd)
values (1, 0, 0)
on conflict (id) do nothing;


-- ============================================================
-- 账号 / 密钥 / 站点设置
-- 详细说明见 migrations/20261202_accounts_keys.sql（那份可重复执行，内容与这里一致）
-- ============================================================

create table if not exists public.relay_users (
  id               bigserial primary key,
  username         text        not null unique,
  password_hash    text        not null,
  role             text        not null default 'user'
                   constraint relay_users_role_check check (role in ('admin', 'user')),
  -- 累计花费上限（美元）。0 = 不给用（新账号默认 0）；没有「不限」这一档。
  -- 超了转发接口回 402，见 migrations/20261203_user_limits.sql 和 20261204_limit_no_unlimited.sql
  credit_limit_usd numeric(12, 4) not null default 0
                   constraint relay_users_credit_limit_check check (credit_limit_usd >= 0),
  -- 账号状态：active 正常 / banned 封禁（名下密钥立即失效），见 migrations/20261205
  status           text        not null default 'active'
                   constraint relay_users_status_check check (status in ('active', 'banned')),
  -- 会话版本：登录时签进 Cookie，改密码 / 强制下线时 +1，旧会话立即失效，见 migrations/20261207
  session_version  integer     not null default 0,
  created_at       timestamptz not null default now()
);

alter table public.relay_users enable row level security;

-- 账号状态索引。用 DO 判断列存在：老库如果没跑 20261205 迁移，
-- 直接 create index 会报 column does not exist，把后面整段 schema 一起中断。
do $$
begin
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'relay_users' and column_name = 'status'
  ) then
    execute 'create index if not exists relay_users_status_idx on public.relay_users (status)';
  end if;
end;
$$;

create table if not exists public.relay_keys (
  id           bigserial primary key,
  user_id      bigint      not null references public.relay_users (id) on delete cascade,
  key_hash     text        not null unique,
  key_prefix   text        not null,
  key_suffix   text        not null default '',
  name         text,
  status       text        not null default 'active'
               constraint relay_keys_status_check check (status in ('active', 'disabled')),
  created_at   timestamptz not null default now(),
  last_used_at timestamptz
);

create index if not exists relay_keys_user_created_idx
  on public.relay_keys (user_id, created_at desc);

alter table public.relay_keys enable row level security;

-- 每用户最多 5 把（并发下靠触发器兜底）
create or replace function public.relay_keys_limit()
returns trigger
language plpgsql
as $$
begin
  if (select count(*) from public.relay_keys where user_id = new.user_id) >= 5 then
    raise exception 'key_limit';
  end if;
  return new;
end;
$$;

drop trigger if exists relay_keys_limit_trg on public.relay_keys;
create trigger relay_keys_limit_trg
  before insert on public.relay_keys
  for each row execute function public.relay_keys_limit();

create table if not exists public.relay_settings (
  key        text primary key,
  value      text,
  updated_at timestamptz not null default now()
);

alter table public.relay_settings enable row level security;

-- relay_usage.key_id 的外键和索引
-- 迁移文件里是建列时直接带 references；这里是给老库补外键，
-- 先用 to_regclass 判断列在不在，免得重复执行时报错
do $$
begin
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'relay_usage' and column_name = 'key_id'
  ) and not exists (
    select 1 from pg_constraint where conname = 'relay_usage_key_id_fkey'
  ) then
    alter table public.relay_usage
      add constraint relay_usage_key_id_fkey
      foreign key (key_id) references public.relay_keys (id) on delete set null;
  end if;
end;
$$;

create index if not exists relay_usage_key_created_idx
  on public.relay_usage (key_id, created_at desc);

-- relay_usage.user_id 的外键与限额索引（见 migrations/20261206）
do $$
begin
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'relay_usage' and column_name = 'user_id'
  ) and not exists (
    select 1 from pg_constraint where conname = 'relay_usage_user_id_fkey'
  ) then
    alter table public.relay_usage
      add constraint relay_usage_user_id_fkey
      foreign key (user_id) references public.relay_users (id) on delete set null;
  end if;
end;
$$;

-- 限额求和的索引：同样要判列存在（老库可能没跑 20261206）。
do $$
begin
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'relay_usage' and column_name = 'estimated_usd'
  ) then
    execute 'create index if not exists relay_usage_user_cost_idx
               on public.relay_usage (user_id)
               where cost_usd is not null or estimated_usd is not null';
  end if;
end;
$$;

-- ============================================================
-- 审计日志与跨实例限流（见 migrations/20261208、20261209）
-- ============================================================

create table if not exists public.relay_audit_log (
  id             bigserial primary key,
  created_at     timestamptz not null default now(),
  actor_id       bigint,
  actor_username text,
  action         text   not null,
  target_type    text,
  target_id      text,
  detail         text,
  client_ip      text
);

create index if not exists relay_audit_log_created_at_idx
  on public.relay_audit_log (created_at desc);
create index if not exists relay_audit_log_action_idx
  on public.relay_audit_log (action, created_at desc);

alter table public.relay_audit_log enable row level security;

create table if not exists public.relay_rate_limits (
  bucket   text primary key,
  count    integer     not null default 0,
  reset_at timestamptz not null
);

alter table public.relay_rate_limits enable row level security;

create or replace function public.relay_rate_limit_hit(
  p_bucket    text,
  p_limit     integer,
  p_window_ms integer
) returns table (allowed boolean, current_count integer, reset_in integer)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_win interval := (p_window_ms || ' milliseconds')::interval;
  v_row public.relay_rate_limits%rowtype;
begin
  insert into public.relay_rate_limits as t (bucket, count, reset_at)
  values (p_bucket, 1, v_now + v_win)
  on conflict (bucket) do update set
    count = case when t.reset_at <= v_now then 1 else t.count + 1 end,
    reset_at = case when t.reset_at <= v_now then v_now + v_win else t.reset_at end
  returning t.* into v_row;

  return query select
    (v_row.count <= p_limit),
    v_row.count,
    greatest(1, ceil(extract(epoch from (v_row.reset_at - v_now))))::integer;
end;
$$;

revoke all on function public.relay_rate_limit_hit(text, integer, integer) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.relay_rate_limit_hit(text, integer, integer) to service_role';
  end if;
end;
$$;

-- ============================================================
-- 爱发电充值订单（2026-12，见 migrations/20261210_afdian_orders.sql）
-- 新装全量跑这里；老库跑迁移文件。
-- ============================================================

create table if not exists public.relay_afdian_orders (
  id              bigserial     primary key,
  order_no        text          not null unique,
  user_id         bigint        not null references public.relay_users (id) on delete cascade,
  -- 目标本金（美元）与服务费快照（2026-12-03 起；见 migrations/20261211）
  usd_amount      numeric(12, 4),
  fee_usd         numeric(12, 4),
  -- 应付人民币 =（usd_amount + fee_usd）× rate_usd_cny
  amount_cny      numeric(12, 2) not null constraint relay_afdian_orders_amount_check check (amount_cny > 0),
  paid_amount_cny numeric(12, 2),
  credited_usd    numeric(12, 4),
  rate_usd_cny    numeric(10, 6),
  rate_source     text,
  rate_at         timestamptz,
  out_trade_no    text          unique,
  remark          text          not null unique,
  status          text          not null default 'pending'
                  constraint relay_afdian_orders_status_check
                  check (status in ('pending', 'credited', 'cancelled', 'expired', 'ignored')),
  raw             jsonb,
  created_at      timestamptz   not null default now(),
  paid_at         timestamptz,
  credited_at     timestamptz
);

comment on column public.relay_afdian_orders.usd_amount is
  '目标本金（美元）；到账按实付/应付比例折算，实付一致时就是它';
comment on column public.relay_afdian_orders.fee_usd is
  '下单时按服务费阶梯算出的服务费（美元），随订单快照';
comment on column public.relay_afdian_orders.amount_cny is
  '应付人民币 =（usd_amount + fee_usd）× rate_usd_cny，预填到爱发电付款页';

create index if not exists relay_afdian_orders_user_created_idx
  on public.relay_afdian_orders (user_id, created_at desc);

create index if not exists relay_afdian_orders_status_idx
  on public.relay_afdian_orders (status);

alter table public.relay_afdian_orders enable row level security;

create or replace function public.relay_credit_limit_add(p_user_id bigint, p_delta numeric)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_new numeric;
begin
  update public.relay_users
     set credit_limit_usd = round(coalesce(credit_limit_usd, 0) + p_delta, 4)
   where id = p_user_id
   returning credit_limit_usd into v_new;

  if v_new is null then
    raise exception 'user_not_found';
  end if;
  return v_new;
end;
$$;

revoke all on function public.relay_credit_limit_add(bigint, numeric) from public;
revoke all on function public.relay_credit_limit_add(bigint, numeric) from anon;
revoke all on function public.relay_credit_limit_add(bigint, numeric) from authenticated;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.relay_credit_limit_add(bigint, numeric) to service_role';
  end if;
end;
$$;

-- 订单入账（事务内完成「订单置 credited + 账户加额度」，见 migrations/20261210）
create or replace function public.relay_afdian_credit_order(
  p_order_id     bigint,
  p_user_id      bigint,
  p_out_trade_no text,
  p_paid_amount  numeric,
  p_credited_usd numeric,
  p_paid_at      timestamptz,
  p_raw          jsonb
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
begin
  update public.relay_afdian_orders
     set status          = 'credited',
         out_trade_no    = p_out_trade_no,
         paid_amount_cny = p_paid_amount,
         credited_usd    = p_credited_usd,
         paid_at         = p_paid_at,
         credited_at     = now(),
         raw             = p_raw
   where id = p_order_id and user_id = p_user_id and status in ('pending', 'expired', 'cancelled')
  returning status into v_status;

  if v_status is null then
    select status into v_status
      from public.relay_afdian_orders
     where id = p_order_id and user_id = p_user_id;
    return coalesce(v_status, 'missing');
  end if;

  update public.relay_users
     set credit_limit_usd = round(coalesce(credit_limit_usd, 0) + p_credited_usd, 4)
   where id = p_user_id;

  if not found then
    raise exception 'user_not_found';
  end if;

  return 'credited';
end;
$$;

revoke all on function public.relay_afdian_credit_order(bigint, bigint, text, numeric, numeric, timestamptz, jsonb) from public;
revoke all on function public.relay_afdian_credit_order(bigint, bigint, text, numeric, numeric, timestamptz, jsonb) from anon;
revoke all on function public.relay_afdian_credit_order(bigint, bigint, text, numeric, numeric, timestamptz, jsonb) from authenticated;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.relay_afdian_credit_order(bigint, bigint, text, numeric, numeric, timestamptz, jsonb) to service_role';
  end if;
end;
$$;

-- ==============================================================
-- 站内网页对话（/chat）的服务端存储，见 migrations/20261215_relay_chats.sql
--
-- 字段名与 docs/CHAT-UI.md、docs/ledger/TECH-DEBT.md 的 A3 **完全一致，不要改名**。
-- 三件事必须同时成立（少一件这张表就裸奔，见 20261213 / 20261214 的教训）：
--   1. RLS 开启且**不写任何 policy**（默认拒绝）；
--   2. revoke anon / authenticated 的表级权限（双层防护，RLS 被误关也读不到）；
--   3. 应用只走 service_role，不给 service_role 做任何 revoke。
-- ⚠️ 这里全是**用户对话框全文**，比其它表更敏感。
-- ==============================================================

create table if not exists public.relay_chats (
  id          bigserial primary key,
  user_id     bigint      not null references public.relay_users (id) on delete cascade,
  title       text,
  model       text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  -- 第一版**不做软删**：用户明确要求硬删，这列恒为 null，代码不读不写。
  -- 留着只是以后想改软删时不用再加列。
  deleted_at  timestamptz
);

create index if not exists relay_chats_user_updated_idx
  on public.relay_chats (user_id, updated_at desc, id desc);

alter table public.relay_chats enable row level security;

create table if not exists public.relay_chat_messages (
  id           bigserial primary key,
  chat_id      bigint not null references public.relay_chats (id) on delete cascade,
  -- 会话内单调序号（1 起）。不能用时间戳：同毫秒并发会乱序
  seq          integer not null,
  role         text    not null
    constraint relay_chat_messages_role_check
    check (role in ('user', 'assistant', 'system')),
  content      text    not null,
  -- 发送时快照：只有 user 行有意义（assistant 行写 null，见 lib/chatStore.ts 文件头）
  sent_payload jsonb,
  -- 图片引用（2026-12-06，迁移 20261218）：[{key, mime, bytes}]，字节存在 R2 里。
  -- null = 没有图（老数据全是 null，不回填）。只有这三个字段，别加 w/h。
  images       jsonb,
  created_at   timestamptz not null default now()
);

create unique index if not exists relay_chat_messages_chat_seq_idx
  on public.relay_chat_messages (chat_id, seq);
create index if not exists relay_chat_messages_chat_idx
  on public.relay_chat_messages (chat_id, seq asc);

alter table public.relay_chat_messages enable row level security;

-- 显式 revoke：不指望 20261214 的遍历覆盖（万一有人只挑着跑迁移）
revoke all on table public.relay_chats from anon;
revoke all on table public.relay_chats from authenticated;
revoke all on table public.relay_chat_messages from anon;
revoke all on table public.relay_chat_messages from authenticated;

-- ============================================================
-- relay_web_search_log —— 网页对话联网搜索的调用流水（2026-12-06，迁移 20261217）
--
-- 为什么单独一张表、不往 relay_usage 加列：
--   搜索不产生 token，而限额是按 relay_usage 求和判定的（那是个判定层），
--   往里插 0-token 的行会把「已花金额」的口径弄脏；而且搜索费由站长承担、不进用户额度，
--   本来就不是同一个账本里的东西。这张表只用于对账与成本展示，不参与任何判定。
--
-- ⚠️ 这张表当初只写进了迁移、漏了这里。漏掉的表现不是报错，而是
--    「按 README 新建的库能跑，但搜索流水一条都写不进去」——又一个静默失效，所以补上。
-- ============================================================
create table if not exists public.relay_web_search_log (
  id           bigserial primary key,
  created_at   timestamptz not null default now(),
  -- 谁触发的：网页对话属于某个账号，可空（将来 API 入口也能用这张表）
  user_id      bigint,
  -- 哪次对话：方便追溯「这笔搜索是哪个会话花掉的」，可空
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

create index if not exists relay_web_search_log_created_idx
  on public.relay_web_search_log (created_at desc);
create index if not exists relay_web_search_log_user_created_idx
  on public.relay_web_search_log (user_id, created_at desc);

alter table public.relay_web_search_log enable row level security;
revoke all on table public.relay_web_search_log from anon;
revoke all on table public.relay_web_search_log from authenticated;
