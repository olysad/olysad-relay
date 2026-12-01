-- ============================================================
-- 2026-12-01 取消「不设限额 = 不限」
-- 在 Supabase 控制台 → SQL Editor 里整段执行（可重复执行）
--
-- 背景：credit_limit_usd 原来是 nullable，null = 不限。
-- 建号时不写这一列 → 新账号是 null → 「忘了设限额 = 无限花」，出了事故。
-- 现在这条语义没了：0 就是 0，也就是一律拦；留空 = 0。
--
-- 这个迁移做三件事，顺序不能反：
--   1) 先把现有的 null 回填成 0（不然加 not null 会直接失败）
--   2) 加 not null + default 0
--   3) 把列注释改掉，免得以后有人照着旧注释以为 null 是不限
--
-- ⚠️ 执行顺序：**先跑这个迁移，再部署代码**（或者一起做，中间会短暂全站 402）。
--    代码先上的话，limitOfUser 读不到列会按 0 处理，所有账号都会被 402，
--    直到迁移跑完为止——不会出错，但期间调不动。
--
-- ⚠️ 回填会把「以前故意设成不限」的账号也变成 0。
--    如果确实有这种账号（按旧逻辑他们是 null），迁移后需要管理员手工再分一次额度。
--    这是故意的：那张「不限名单」本来就没法从库里分辨是「故意」还是「忘了」。
-- ============================================================

-- 1) 回填：null → 0
update public.relay_users
   set credit_limit_usd = 0
 where credit_limit_usd is null;

-- 2) 收紧：不能为空，默认 0
alter table public.relay_users
  alter column credit_limit_usd set default 0;
alter table public.relay_users
  alter column credit_limit_usd set not null;

-- 3) 修注释，跟新语义对齐
comment on column public.relay_users.credit_limit_usd is
  '该账号的累计花费上限（美元）。0 = 不给用（新账号默认 0）；没有「不限」，超了转发接口回 402';

-- 校验：下面两条都应该返回 0 行
--   select count(*) from public.relay_users where credit_limit_usd is null;
--   select count(*) from public.relay_users where credit_limit_usd < 0;
