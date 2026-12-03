-- ============================================================
-- 20261210 爱发电充值订单
--
-- 背景：V2「爱发电赞助充值」（docs/V2/AFDIAN.md）。
-- 第一版不做 Webhook（未认证创作者配不了），改为：
--   用户在 /orders 下单 → 跳爱发电付款 → 回站点点「我已支付」→
--   服务端用 open-api 的 query-order 查单确认后入账。
-- 取消订单同样先查单：只有没付的才能取消。
--
-- 本迁移做两件事：
--   1. 建 relay_afdian_orders（订单表，一单一码，out_trade_no 唯一 = 幂等依据）
--   2. 建 relay_credit_limit_add（原子加额度，防止并发入账丢钱）
--
-- 可重复执行。**先跑本迁移，再部署代码**（代码 select 新表，没表会 500）。
-- 跑完记得 notify pgrst, 'reload schema';
-- ============================================================

-- 订单表。status：
--   pending   已创建，等用户付款 / 等用户点「我已支付」
--   credited  已入账（out_trade_no + paid_amount_cny + credited_usd 已回填）
--   cancelled 用户取消（取消前已查单确认未支付）
--   expired   超 24h 未支付（展示用，记录保留）
--   ignored   实付为 0 / 非订单（兑换码抵扣等），不入账
create table if not exists public.relay_afdian_orders (
  id              bigserial     primary key,
  -- relay 自己的订单号（展示 + 归户码），格式 REL-XXXXXXXX
  order_no        text          not null unique,
  user_id         bigint        not null references public.relay_users (id) on delete cascade,
  -- 用户下单时填的金额（人民币）
  amount_cny      numeric(12, 2) not null constraint relay_afdian_orders_amount_check check (amount_cny > 0),
  -- 查单回来的实际付款金额（用户可在爱发电页面改金额）
  paid_amount_cny numeric(12, 2),
  -- 按「下单时汇率快照」换算出的美元额度
  credited_usd    numeric(12, 4),
  rate_usd_cny    numeric(10, 6),
  rate_source     text,
  rate_at         timestamptz,
  -- 爱发电订单号。付款前未知，查单成功后回填；唯一 = 同一笔只能入账一次
  out_trade_no    text          unique,
  -- 归户码，同时作为爱发电「订单留言」预填值；一次性，唯一
  remark          text          not null unique,
  status          text          not null default 'pending'
                  constraint relay_afdian_orders_status_check
                  check (status in ('pending', 'credited', 'cancelled', 'expired', 'ignored')),
  -- 最近一次查单原始返回，排障用
  raw             jsonb,
  created_at      timestamptz   not null default now(),
  paid_at         timestamptz,
  credited_at     timestamptz
);

create index if not exists relay_afdian_orders_user_created_idx
  on public.relay_afdian_orders (user_id, created_at desc);

-- 对账/查单按 status 拉 pending 单
create index if not exists relay_afdian_orders_status_idx
  on public.relay_afdian_orders (status);

alter table public.relay_afdian_orders enable row level security;

-- ------------------------------------------------------------
-- 原子加额度：credit_limit_usd += delta，返回新值。
--
-- 为什么必须走数据库：入账是「并发点击 / 支付回调 / 对账」可能同时发生的操作，
-- 服务端 read-modify-write 会丢更新（两笔只加一笔）。SQL 的 update ... set x = x + d
-- 在行锁下是原子的，这是唯一可靠做法。
-- 只在服务端（service_role）调；anon / authenticated 一律不能调。
-- ------------------------------------------------------------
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

-- ------------------------------------------------------------
-- 订单入账（一个事务里完成「订单置 credited + 账户加额度」）。
--
-- 为什么不能拆成两步：先 update 订单、再调 relay_credit_limit_add 的话，
-- 中间任何失败（网络超时 / 服务刚重启 / 额度函数报错）都会留下
-- 「订单已标 credited 但钱没加」或「钱加了订单没标」的半截状态，
-- 前者用户付了钱没到账，后者重试会重复加钱。放进同一个函数里，
-- PostgreSQL 一条语句的原子性保证：要么全成，要么全回滚。
--
-- 返回值（调用方按它决定 result）：
--   'credited'  本次成功入账（含加额度）
--   'cancelled' 订单已被取消，没入账
--   'expired'   订单已过期（展示态），没入账
--   'ignored'   订单已被标忽略，没入账
--   'missing'   订单不存在或不属于这个用户
--
-- 为什么 CAS 允许 pending / expired / cancelled 三种状态：
--   - pending：正常入账；
--   - expired：只是「超 24h 未支付」的展示态，用户晚付款回来点「我已支付」要能补入账；
--   - cancelled：取消是「先查单、查不到才取消」，但查单和 CAS 之间有竞态窗口——
--     用户可能在查单返回空之后、CAS 之前完成付款。允许从 cancelled 补入账，
--     用户再点一次「我已支付」就能把钱救回来（out_trade_no 唯一约束仍防重复）。
-- 注意：out_trade_no 唯一约束冲突会让整个事务回滚、订单保持原状态，
-- 调用方按「查单已占号」处理（极少见，交管理员）。
-- ------------------------------------------------------------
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
  -- ① CAS：从 pending / expired / cancelled 抢；抢不到说明别处已处理，返回真实状态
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

  -- ② 同一事务里加额度；用户不存在则抛错，连同 ① 一起回滚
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

-- 跑完刷新 PostgREST 缓存，否则新表 / 新函数可能报「不存在」
notify pgrst, 'reload schema';
