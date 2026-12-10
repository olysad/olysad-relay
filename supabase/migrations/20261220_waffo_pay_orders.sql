-- ============================================================
-- 20261220_waffo_pay_orders.sql
--
-- 新建 Waffo Pancake 的本地订单表：`relay_pay_orders`。
--
-- ## 为什么新建表，不改 relay_afdian_orders（2026-12-10，方案见 docs/future/WAFFO.md）
--
-- 爱发电那张表跑着真实付费流程，归户靠 remark、到账靠「实付/应付」比例折算
-- （proRateUsd），每一条语义都是爱发电专属的。为了兼容两套渠道去改它，
-- 风险远大于收益。**两套渠道两套表**，爱发电那条线一行不动。
--
-- Waffo 这条线的口径完全相反：金额由我们在服务端用 `priceSnapshot` 锁死，
-- 用户改不了，所以入账不需要折算——`credited_usd` **恒等于下单时的 `usd_amount`**。
--
-- ## 金额一律是「下单快照」
--
-- `usd_amount` / `fee_usd` / `amount_cny` 三个数全部来自 `serviceFee.ts` 的
-- `calcQuote()`（唯一取整路径），汇率来自 `fetchUsdCnyRate()`，与爱发电同一条路。
-- 入账按这份快照走，**绝不按 Webhook 里报的金额折算**——一旦用回调金额反推额度，
-- 「用户该得多少」就有了两个来源。`paid_amount_cny` 只做对账告警。
--
-- ## 环境必须分得开
--
-- `environment` 取 `test` / `prod`，测试单永不入真额度（入账函数只在 prod 才加额度）。
-- 这一列缺失等于让测试单污染正式额度，所以 not null + check。
--
-- ## `external_id` 是去重最后一道闸
--
-- Waffo 的 `ORD_…` / `PAY_…` 回填到这一列并建唯一约束：同一笔平台单只可能落到一条
-- 本地记录上。付款前它一定是 null（可空），所以唯一约束对 null 不生效——
-- 这正是想要的：多张未付款的 pending 单可以同时存在。
--
-- ## 表级权限：为什么比 20261219 多两条 revoke
--
-- Postgres 对新建表**默认授权给 PUBLIC**，所以 `20261214_revoke_public_all_tables`
-- 那次遍历对「后来才建的表」是**管不到的**。只按它「将来新表自动覆盖」的说法做，
-- 这张订单表会一直挂着 PUBLIC 的表级 SELECT/INSERT 权限。
-- 20261219 已经缩到 anon / authenticated 两行，这里连 public 一起显式收回
-- （三层都收），反正应用只走 service_role，多收两条不影响任何调用方。
--
-- ## 可重复执行
--
-- 全部 `if not exists` / `revoke`（幂等）。最后 `notify pgrst` 刷新 PostgREST 缓存。
-- ============================================================

create table if not exists public.relay_pay_orders (
  id                  bigserial     primary key,
  -- 收款渠道。目前只有 waffo；建列而不是写死在表名里，是为了以后加渠道不加表
  channel             text          not null default 'waffo'
                      constraint relay_pay_orders_channel_check check (channel in ('waffo')),
  user_id             bigint        not null references public.relay_users (id) on delete cascade,
  -- 本地单号。**同时**写进 create-session 的 orderMerchantExternalId 和 metadata.order_no，
  -- 真实付款的 Webhook 会原样带回它，归户就靠它
  order_no            text          not null unique,
  -- 下单快照：目标本金 / 服务费（美元），一律来自 calcQuote()
  usd_amount          numeric(12, 4),
  fee_usd             numeric(12, 4),
  -- 应付人民币，来自 calcQuote().cny（已四舍五入到分，直接填进 priceSnapshot.amount）
  amount_cny          numeric(12, 2) not null
                      constraint relay_pay_orders_amount_check check (amount_cny > 0),
  -- 汇率快照：下单那一刻的 USD→CNY，rate_source 是哪来的、rate_at 是何时取的
  rate_usd_cny        numeric(10, 6),
  rate_source         text,
  rate_at             timestamptz,
  -- 建会话挂靠的一次性商品（PROD_…）；
  -- 两环境各一个商品，所以这一列必须随订单落下来，排障时才知道这单挂的是哪个环境的价
  waffo_product_id    text,
  -- create-session 的回包：会话号 cs_…、收银台地址、会话过期时间
  session_id          text,
  checkout_url        text,
  session_expires_at  timestamptz,
  -- 平台侧单号（ORD_… / PAY_…）。付款前未知 → 可空；唯一约束是去重最后一道闸
  external_id         text          unique,
  -- 测试与正式必须分得开：测试单永不入真额度
  environment         text          not null
                      constraint relay_pay_orders_environment_check check (environment in ('test', 'prod')),
  -- 五态沿用爱发电那套，页面和用户心智都不用改
  status              text          not null default 'pending'
                      constraint relay_pay_orders_status_check
                      check (status in ('pending', 'credited', 'cancelled', 'expired', 'ignored')),
  -- 实际入账额度（美元）。**恒等于下单时的 usd_amount**（Waffo 金额锁死，不折算）
  credited_usd        numeric(12, 4),
  -- Waffo 回报的实付人民币，**只做对账**，不参与折算
  paid_amount_cny     numeric(12, 2),
  paid_at             timestamptz,
  credited_at         timestamptz,
  -- 最近一次入账用的 Webhook 载荷，排障用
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

-- 列表：某账号的订单按创建时间倒序翻页
create index if not exists relay_pay_orders_user_created_idx
  on public.relay_pay_orders (user_id, created_at desc);

-- 对账 / 补账：按状态翻
create index if not exists relay_pay_orders_status_idx
  on public.relay_pay_orders (status);

-- 对账：测试单和正式单分开看
create index if not exists relay_pay_orders_env_status_idx
  on public.relay_pay_orders (environment, status);

alter table public.relay_pay_orders enable row level security;

revoke all on public.relay_pay_orders from public;
revoke all on public.relay_pay_orders from anon;
revoke all on public.relay_pay_orders from authenticated;

notify pgrst, 'reload schema';
