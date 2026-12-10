-- ============================================================
-- 20261214_revoke_public_all_tables.sql
--
-- 收回 anon / authenticated 对 **public schema 全部表**的表级权限。
--
-- ## 为什么（2026-12-05）
--
-- 20261213 只救了订单表，其余 9 张是同一个洞。生产库实测（改之前）：
--
--   relay_users / relay_keys / relay_settings / relay_usage / relay_audit_log /
--   relay_charge_ledger / relay_pricing / relay_rate_limits / relay_usage_snapshot
--   —— anon 和 authenticated 各有全表 7 项权限（SELECT/INSERT/UPDATE/DELETE/
--      TRUNCATE/REFERENCES/TRIGGER）
--
-- 这些表平时安全，靠的是「RLS 开启 + 没有任何策略 = 默认拒绝」这一层兜底。
-- 但那是**单层**防护：迁移写错、控制台手滑、排查时临时关掉忘了开回来，
-- 任何一次都会让下面的东西直接暴露：
--
--   relay_users        → password_hash（scrypt 哈希，可离线爆破）
--   relay_keys         → key_hash（sha256，可还原成可用密钥？不能，但能比对）
--   relay_settings     → 上游密钥 / CF 共享密钥 / 爱发电 token（AES-GCM 密文）
--   relay_usage 等     → 全站用量与金额
--
-- 加上这一层之后变**双层**：即使 RLS 被误关，这两个角色也会在权限层就被拒
-- （permission denied for table），而不是读到数据。
--
-- ## 为什么用动态遍历而不是写死表名
--
-- 写死 9 个表名，下次建表又漏。这里遍历 public schema 下所有表，
-- **只 revoke anon / authenticated，service_role 一律不动**
-- （应用全部走 service_role，见 src/lib/supabase.ts —— 项目只有一个 client）。
--
-- ⚠️ **它管不到后来的表（2026-12-10 更正）。** 本站原先写的是「新表也会被覆盖到」，
-- 那是错的：迁移是一次性执行的快照，遍历范围只到**执行那一刻**已存在的表。
-- 之后新建的表仍会从 Postgres 拿到默认的 `PUBLIC` 授权，**必须在那张表自己的迁移里
-- 单独写 `revoke`**——`20261220_waffo_pay_orders.sql` 就是正面例子。
-- 别指望改这张表来兜底：它不会重跑。
-- 已登记在 docs/ledger/PITFALLS.md。
--
-- ## 安全性
--
-- REVOKE 是幂等的：权限本来就没有时执行不报错，可重复跑。
-- 不影响应用：代码里没有一处用 anon / authenticated 身份访问数据库。
--
-- ## 顺手的一条：函数权限
--
-- 几个 RPC（relay_rate_limit_hit / relay_credit_limit_add / relay_afdian_credit_order）
-- 在各自迁移里已经 revoke 过了，这里再兜一遍，防止将来有人新建函数忘了收。
-- ============================================================

do $$
declare
  t record;
begin
  for t in
    select tablename
      from pg_tables
     where schemaname = 'public'
  loop
    execute format('revoke all on table public.%I from anon', t.tablename);
    execute format('revoke all on table public.%I from authenticated', t.tablename);
    raise notice 'revoked public grant: %', t.tablename;
  end loop;
end;
$$;

-- 现有 RPC 再兜一遍（不存在就跳过，所以按 schema 里实际有的函数遍历）
do $$
declare
  f record;
begin
  for f in
    select p.proname, pg_get_function_identity_arguments(p.oid) as args
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.prosecdef  -- 只处理 SECURITY DEFINER 函数
  loop
    execute format('revoke all on function public.%I(%s) from anon', f.proname, f.args);
    execute format('revoke all on function public.%I(%s) from authenticated', f.proname, f.args);
    raise notice 'revoked public function grant: %', f.proname;
  end loop;
end;
$$;

-- 让 PostgREST 立刻看到权限变化（它缓存了权限）
notify pgrst, 'reload schema';
