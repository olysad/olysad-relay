-- ============================================================
-- 20261211 充值改为「用户输入目标美元额度」
--
-- 背景：V1 的 /orders 让用户直接输入人民币，服务费阶梯只放在后台
-- 「算给你看」，没接进充值链路。正确口径是：
--
--   用户输入目标本金 USD
--   → 服务费 = 分段累进阶梯(USD)（美元）
--   → 总美元 = USD + 服务费
--   → 应付人民币 = 总美元 × 下单时汇率
--
-- 所以订单表要同时记住三样：目标本金、服务费、应付人民币。
-- amount_cny 列保留（语义变为「应付人民币」），新增 usd_amount / fee_usd。
--
-- 可重复执行。先跑本迁移，再部署代码（代码 select 新列，没列会 500）。
-- 跑完记得 notify pgrst, 'reload schema';
-- ============================================================

alter table public.relay_afdian_orders
  add column if not exists usd_amount numeric(12, 4),
  add column if not exists fee_usd    numeric(12, 4);

comment on column public.relay_afdian_orders.usd_amount is
  '用户想要到账的目标本金（美元）。到账时按实付/应付比例折算，实付一致时就是它';
comment on column public.relay_afdian_orders.fee_usd is
  '下单时按服务费阶梯算出的服务费（美元），随订单快照';
comment on column public.relay_afdian_orders.amount_cny is
  '应付人民币 =（usd_amount + fee_usd）× rate_usd_cny，预填到爱发电付款页';

-- 回填旧订单（V1 人民币口径）：旧单的 amount_cny 是用户输入的人民币，
-- 按当时的汇率快照折回目标本金；服务费当时没进链路，记 0。
update public.relay_afdian_orders
   set usd_amount = round(amount_cny / nullif(rate_usd_cny, 0), 4),
       fee_usd    = 0
 where usd_amount is null
   and rate_usd_cny is not null
   and rate_usd_cny > 0;

notify pgrst, 'reload schema';
