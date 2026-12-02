-- ============================================================
-- 2026-12-02 跨实例限流（数据库计数）
-- 在 Supabase 控制台 → SQL Editor 里整段执行（可重复执行）
--
-- 问题：限流计数在进程内 Map 里，Vercel 多实例时每个实例各数各的，
-- 实际放行量 ≈ 实例数 × 阈值。
--
-- 修法：共享一张计数表 + 一个原子 RPC，多实例看到同一份计数。
-- 只给「已验证密钥的转发」和「/api/balance」用；**无效密钥和登录仍走进程内**
-- ——那两条是攻击者最容易打的路径，让它们每次都写数据库等于帮攻击者放大压力。
--
-- 失败策略：RPC 出错时调用方退回进程内计数并打日志（宁可少拦一次，
-- 也不让限流故障把整站转发拖挂）。
--
-- 清理：桶数 ≈ 活跃密钥 + 活跃用户名，长期不会太大；需要的话配定时任务：
--   delete from public.relay_rate_limits where reset_at < now() - interval '1 day';
-- ============================================================

create table if not exists public.relay_rate_limits (
  bucket   text primary key,
  count    integer     not null default 0,
  reset_at timestamptz not null
);

alter table public.relay_rate_limits enable row level security;

-- 原子计数：窗口过期就重置为 1，否则 +1；返回是否放行 / 当前计数 / 剩余秒数。
-- 用 clock_timestamp()（真实时间），不用 now()（事务开始时间）。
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

-- 只让服务端（service_role）调，网页 anon key 不能拿它刷计数。
-- 注意：revoke public 之后 service_role 也会失去默认继承的 execute，必须显式 grant；
-- 本地/自建 Postgres 没有 service_role 角色，所以用 DO 判存在再授权。
revoke all on function public.relay_rate_limit_hit(text, integer, integer) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.relay_rate_limit_hit(text, integer, integer) to service_role';
  end if;
end;
$$;
