-- ============================================================
-- 2026-12-01 用户用量限额
-- 在 Supabase 控制台 → SQL Editor 里整段执行（可重复执行）
--
-- relay_users 加一列 credit_limit_usd：
--   管理员在 /admin「用户管理」里给每个账号设一个美元上限，
--   转发时按「这个账号所有密钥累计花掉多少」判断，超了就回 402 暂停服务。
--
-- null = 不限（默认）。设成数字 = 该账号的总额度。
--
-- 语义（跟代码里的判断保持一致）：
--   - 累计口径：relay_usage 里 key_id 属于该账号、且已经登记了金额（cost_usd not null）
--     的所有记录之和，**不按时间窗口、不自动清零**；
--   - 允许最后一笔超额：调用前检查「当前累计 >= 限额」才拦，
--     所以正好卡在限额边上时，下一笔仍会放行，超了之后的那一笔起才暂停。
--     （先放行再记账，才可能出现「这次超了」，符合「下一次才暂停」的要求。）
-- ============================================================

alter table public.relay_users
  add column if not exists credit_limit_usd numeric(12, 4);

comment on column public.relay_users.credit_limit_usd is
  '该账号的累计花费上限（美元）。null = 不限；超了之后转发接口回 402';

-- 负数没有意义，直接拦在库里（管理员误填也不会变成「倒欠」）
alter table public.relay_users
  drop constraint if exists relay_users_credit_limit_check;
alter table public.relay_users
  add constraint relay_users_credit_limit_check
  check (credit_limit_usd is null or credit_limit_usd >= 0);
