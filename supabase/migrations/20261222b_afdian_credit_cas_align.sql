-- ============================================================
-- 对齐 relay_afdian_credit_order 的 CAS 到四态收口后的口径
-- 文件名：20261222b_afdian_credit_cas_align.sql
--
-- ## 为什么单开一个文件
--
-- 上一个迁移 `20261222_order_status_collapse.sql` 只重建了 Waffo 的
-- `credit_pay_order`，漏了爱发电的 `relay_afdian_credit_order`。
-- 但 `supabase/schema.sql` 里那份已经改成 `('pending', 'cancelled')`，
-- 也就是说**新装的库和生产库的函数定义不一致**。这条漂移必须抹平，
-- 否则以后照 schema.sql 推断生产行为会推错（复核抓到的）。
--
-- ## 行为上本来没有差别
--
-- 收口之后库里不可能再有 `expired` 行（check 约束已经拒绝），
-- 所以 `('pending','expired','cancelled')` 和 `('pending','cancelled')` 抢到的行完全一样。
-- 这里改的是**定义要跟 schema.sql 一致**，不是修一个正在漏钱的 bug。
-- 但漂移本身是个雷：下次有人照着生产函数的 `expired` 去推行为，就会得出错的结论。
--
-- ## 只改这一处
--
-- 函数其余部分与 `supabase/schema.sql` **逐字相同**，包括：
--   - 抢不到时回读真实状态返回（调用方据此区分 already / wrong_status / missing）；
--   - 同事务里加额度，用户不存在就 raise（整段回滚）；
--   - 权限只给 service_role。
-- 所以这次 diff 应当只有 where 里那句 status in (...)。
--
-- ## 幂等
-- create or replace + revoke/grant，可重复执行。末尾 notify 刷新 PostgREST 缓存。
-- ============================================================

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
  /*
   * CAS 抢单。`cancelled` 在列内是**故意**的：
   * cancelled 里既有用户关掉付款弹窗（×）的单，也有超 24h 自动取消的单，
   * 两者都可能对应一笔真实付款（关窗那一刻付完 / 超时后才付）。
   * 不含 cancelled = 「页面允许补查、后端 CAS 抢不到」→ 钱永远卡在 cancelled 里。
   *
   * `expired` 已废除（并入 cancelled，见 20261222_order_status_collapse.sql），
   * 留在这里只会让人以为它还活着。
   */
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
    -- 没抢到：回读真实状态，调用方据此分辨 already / wrong_status / missing
    select status into v_status
      from public.relay_afdian_orders
     where id = p_order_id and user_id = p_user_id;
    return coalesce(v_status, 'missing');
  end if;

  -- 同一事务里加额度；用户不存在则抛错，连同上面的状态翻转一起回滚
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

notify pgrst, 'reload schema';
