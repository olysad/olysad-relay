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
--
-- 状态机（2026-12-22 收口，见 migrations/20261222_order_status_collapse.sql）：
--
--   pending ──付款确认──→ credited（终态：对账依据，不可再改、不可删）
--      │
--      ├──用户点 ×──────┐
--      └──超 24h 未付───┴──→ cancelled ──补查确认已付款──→ credited
--                              （cancelled 可补入账，见下方入账函数的 CAS）
--
--   unexpected（异常）：走到系统没预期的状态（如实付 0 的兑换码/测试单），
--      **不可补查**，等人工核对。可以删。
--
-- 为什么只有四个状态：
--   - 原 `expired` 并入 `cancelled`：「超 24h 没付款」和「用户点 × 取消」后果完全一样
--     （钱没来、单子作废），区别只在触发者。状态回答「这笔单现在算什么」，不回答
--     「谁按的按钮」；两个名字并存只会让人问「过期和取消有什么区别」，也让每处判断
--     多一条分支。自动过期现在写 cancelled。
--   - 原 `ignored` 改名 `unexpected`：原名像「系统忽略」，真实含义是「走到系统没预期的
--     状态、要人看」。「异常」是通用词，以后各种对不上的单都归这里，不必再造新状态。
--
-- ⚠️ cancelled 必须能被入账 CAS 认回来（本文件两处入账函数都是）：
--   「关窗那一刻恰好付完款」「超时之后才付款」都会留下「已作废但其实付过钱的单」。
--   收窄任何一处 CAS 等于吞掉已付的钱。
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
                  check (status in ('pending', 'credited', 'cancelled', 'unexpected')),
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
comment on column public.relay_afdian_orders.status is
  'pending 待支付 / credited 已入账（对账依据）/ cancelled 作废（用户取消或超时自动取消，仍可补入账）/ unexpected 异常待人工';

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
--
-- CAS 条件含 cancelled 是**故意**的：cancelled 里既有用户点 × 的单，也有超时自动取消的单，
-- 两者都可能对应一笔真实付款（关窗那一刻付完 / 超时后才付）。不含 cancelled =
-- 「页面允许补查、后端 CAS 抢不到」，钱永远卡在 cancelled 里。
-- 与迁移 20261222 保持一致，也是 credit_pay_order 同一条口径。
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
   where id = p_order_id and user_id = p_user_id and status in ('pending', 'cancelled')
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

-- ============================================================
-- relay_pay_orders —— Waffo Pancake 充值订单（2026-12-10，见 migrations/20261220）
--
-- 为什么不改造 relay_afdian_orders：那张表跑着真实付费流程，归户靠 remark、
-- 到账按「实付/应付」比例折算，每条语义都是爱发电专属的。**两套渠道两套表**。
-- Waffo 的金额由服务端 priceSnapshot 锁死、用户改不了，所以 credited_usd
-- 恒等于下单时的 usd_amount，入账不需要折算。
--
-- 金额三件套（usd_amount / fee_usd / amount_cny）全部来自 calcQuote()，
-- 汇率来自 fetchUsdCnyRate()，与爱发电同一条路——**不许有第二条取整路径**。
--
-- 权限三层都要收（RLS + revoke anon / authenticated + revoke public）：
-- Postgres 对新建表默认授权给 PUBLIC，20261214 那次遍历管不到后来才建的表。
-- ============================================================
create table if not exists public.relay_pay_orders (
  id                  bigserial     primary key,
  channel             text          not null default 'waffo'
                      constraint relay_pay_orders_channel_check check (channel in ('waffo')),
  user_id             bigint        not null references public.relay_users (id) on delete cascade,
  order_no            text          not null unique,
  usd_amount          numeric(12, 4),
  fee_usd             numeric(12, 4),
  amount_cny          numeric(12, 2) not null
                      constraint relay_pay_orders_amount_check check (amount_cny > 0),
  rate_usd_cny        numeric(10, 6),
  rate_source         text,
  rate_at             timestamptz,
  waffo_product_id    text,
  session_id          text,
  checkout_url        text,
  session_expires_at  timestamptz,
  external_id         text          unique,
  environment         text          not null
                      constraint relay_pay_orders_environment_check check (environment in ('test', 'prod')),
  status              text          not null default 'pending'
                      constraint relay_pay_orders_status_check
                      check (status in ('pending', 'credited', 'cancelled', 'unexpected')),
  credited_usd        numeric(12, 4),
  paid_amount_cny     numeric(12, 2),
  paid_at             timestamptz,
  credited_at         timestamptz,
  raw                 jsonb,
  created_at          timestamptz   not null default now(),
  updated_at          timestamptz   not null default now()
);

comment on column public.relay_pay_orders.order_no is
  '本地单号；同时是 create-session 的 orderMerchantExternalId 与 metadata.order_no，Webhook 原样带回';
comment on column public.relay_pay_orders.amount_cny is
  '应付人民币，来自 calcQuote().cny（下单快照），直接填进 priceSnapshot.amount';
comment on column public.relay_pay_orders.usd_amount is
  '目标本金（美元），来自 calcQuote().usd';
comment on column public.relay_pay_orders.credited_usd is
  '实际入账额度，恒等于 usd_amount；Waffo 金额由 priceSnapshot 锁死，不需要按实付折算';
comment on column public.relay_pay_orders.paid_amount_cny is
  'Waffo 回报的实付人民币，只做对账告警，不参与折算';
comment on column public.relay_pay_orders.external_id is
  '平台侧单号（ORD_… / PAY_…），唯一约束是去重最后一道闸；付款前为 null';
comment on column public.relay_pay_orders.environment is
  'test / prod；测试单永不入真额度（入账函数只在 prod 加额度）';
comment on column public.relay_pay_orders.status is
  'pending 待支付 / credited 已入账 / cancelled 作废（仍可被入账事务补认）/ unexpected 异常待人工；四态与 relay_afdian_orders 同一套';

create index if not exists relay_pay_orders_user_created_idx
  on public.relay_pay_orders (user_id, created_at desc);
create index if not exists relay_pay_orders_status_idx
  on public.relay_pay_orders (status);
create index if not exists relay_pay_orders_env_status_idx
  on public.relay_pay_orders (environment, status);

alter table public.relay_pay_orders enable row level security;
revoke all on table public.relay_pay_orders from public;
revoke all on table public.relay_pay_orders from anon;
revoke all on table public.relay_pay_orders from authenticated;

-- ============================================================
-- relay_pay_webhook_events —— Waffo Webhook 事件（2026-12-10，见 migrations/20261219、20261221）
--
-- 这张表承担两件事：**(eventType, eventId) 去重**（唯一约束落在 event_key 上，
-- 拼法只在 lib/waffo.ts 的 eventKey 一处）与**先落盘再回 2xx**（官方交付契约要求）。
--
-- 20261221 加了入账结果三列（credit_state / credit_note / credited_at）：
-- 落库去重只能证明「这条事件存过了」，证明不了「钱加上了」——重试到达时落库会命中
-- duplicate，而首次投递的入账可能刚失败并回了 503。状态必须写在事件行上，
-- 重试那一次才知道该不该重新尝试入账。语义见 src/lib/waffoCredit.ts。
--
-- 权限三层都收，理由同上面的订单表。
-- ============================================================
create table if not exists public.relay_pay_webhook_events (
  id            bigserial    primary key,
  channel       text         not null default 'waffo'
                constraint relay_pay_webhook_events_channel_check check (channel in ('waffo')),
  event_key     text         not null unique,
  event_type    text         not null,
  event_id      text         not null,
  store_id      text         not null,
  mode          text,
  event_time    timestamptz,
  raw           jsonb        not null,
  raw_body      text         not null,
  received_at   timestamptz  not null default now(),
  -- 入账结果（迁移 20261221）。可空：非入账类事件永远是 null，就是「没入账这回事」
  credit_state  text,
  credit_note   text,
  credited_at   timestamptz
);

comment on column public.relay_pay_webhook_events.credit_state is
  '入账结果：pending/credited/awaiting_order/anomaly/unattributable/recorded_only；null = 非入账类事件';
comment on column public.relay_pay_webhook_events.credit_note is
  '一句话说明：失败原因、撞单说明、对账差额。只给人看，不参与任何判断';
comment on column public.relay_pay_webhook_events.credited_at is
  '入账完成时刻（不是事件到达时刻）';

create index if not exists relay_pay_webhook_events_type_time_idx
  on public.relay_pay_webhook_events (event_type, received_at desc);
create index if not exists relay_pay_webhook_events_store_mode_idx
  on public.relay_pay_webhook_events (store_id, mode);
create index if not exists relay_pay_webhook_events_credit_state_idx
  on public.relay_pay_webhook_events (event_type, credit_state);

alter table public.relay_pay_webhook_events enable row level security;
revoke all on table public.relay_pay_webhook_events from public;
revoke all on table public.relay_pay_webhook_events from anon;
revoke all on table public.relay_pay_webhook_events from authenticated;

-- ============================================================
-- credit_pay_order —— Waffo 订单入账事务（2026-12-10，见 migrations/20261221）
--
-- 一个事务里完成「订单 CAS（pending/cancelled → credited）+ 回填 + 加额度」，
-- 任何一步失败整体回滚。返回 credited / already / missing / env_mismatch / wrong_status。
--
-- CAS 含 cancelled 的理由与 relay_afdian_credit_order 完全相同：收口后 cancelled
-- 吸收了「超时作废」和「用户取消」，这两种单背后都可能有真实付款。
-- 20261222 之前这里是 ('pending','expired')——那时超时单是 expired 所以还能入账；
-- 收口后若不改成 cancelled，自动超时的单就再也入不了账，用户 25 小时后回来付款，钱会卡死。
--
-- 三条口径（和 relay_afdian_credit_order 的区别）：
--   1. 入账额度由 SQL 自己取 usd_amount，**不接受调用方传入**——回调金额不参与折算；
--   2. 只有 p_environment = 'prod' 才动 relay_users.credit_limit_usd，test 只改订单状态；
--   3. 金额快照缺失 / 非正数时整段回滚并抛 pay_order_amount_invalid，不按 0 入账。
-- 全部理由见迁移文件的文件头。
-- ============================================================
create or replace function public.credit_pay_order(
  p_order_id     bigint,
  p_environment  text,
  p_external_id  text,
  p_paid_amount  numeric,
  p_paid_at      timestamptz,
  p_raw          jsonb
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id   bigint;
  v_env       text;
  v_status    text;
  v_external  text;
  v_usd       numeric(12, 4);
begin
  if p_environment is null or p_environment not in ('test', 'prod') then
    raise exception 'bad_environment';
  end if;

  update public.relay_pay_orders
     set status          = 'credited',
         external_id     = p_external_id,
         paid_amount_cny = p_paid_amount,
         paid_at         = coalesce(p_paid_at, now()),
         credited_usd    = usd_amount,
         credited_at     = now(),
         raw             = p_raw,
         updated_at      = now()
   where id          = p_order_id
     and environment = p_environment
     and status      in ('pending', 'cancelled')
     and (external_id is null or external_id = p_external_id)
  returning user_id, usd_amount into v_user_id, v_usd;

  if not found then
    select user_id, environment, status, external_id
      into v_user_id, v_env, v_status, v_external
      from public.relay_pay_orders
     where id = p_order_id;

    if not found then
      return 'missing';
    end if;
    if v_env is distinct from p_environment then
      return 'env_mismatch';
    end if;
    if v_status = 'credited' and v_external is not null and v_external = p_external_id then
      return 'already';
    end if;
    return 'wrong_status';
  end if;

  if v_usd is null or v_usd <= 0 then
    raise exception 'pay_order_amount_invalid';
  end if;

  if p_environment = 'prod' then
    update public.relay_users
       set credit_limit_usd = round(coalesce(credit_limit_usd, 0) + v_usd, 4)
     where id = v_user_id;
    if not found then
      raise exception 'user_not_found';
    end if;
  end if;

  return 'credited';
end;
$$;

revoke all on function public.credit_pay_order(bigint, text, text, numeric, timestamptz, jsonb) from public;
revoke all on function public.credit_pay_order(bigint, text, text, numeric, timestamptz, jsonb) from anon;
revoke all on function public.credit_pay_order(bigint, text, text, numeric, timestamptz, jsonb) from authenticated;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.credit_pay_order(bigint, text, text, numeric, timestamptz, jsonb) to service_role';
  end if;
end;
$$;
