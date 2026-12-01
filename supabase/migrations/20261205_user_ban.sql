-- ============================================================
-- 2026-12-02 账号封禁
-- 在 Supabase 控制台 → SQL Editor 里整段执行（可重复执行）
--
-- 需求：管理员能封禁一个账号；被封禁的账号**名下所有 key 立即失效**，
-- 解封后自动恢复（key 本身不动，只加一道「用户状态」的检查）。
--
-- 为什么用 status 而不是加一个 boolean 的 is_banned：
--   boolean 只有两态，以后想到「限时封禁」「只读」这类状态就得再开一列，
--   然后每一处判断都要同时看两个字段，迟早漏一个。
--   status 是一列多态，「封到什么时候」这种扩展只要再加一个 banned_until
--   列即可（见文件末尾的预留说明），判断函数只认一个入口。
--
-- 取值：
--   active  正常（默认）
--   banned  封禁：不能登录、已登录的会话失效、名下所有 key 拒绝服务
--
-- 与删除的关系：删除账号走 relay_users 的物理删除，
--   relay_keys.user_id 上挂的是 on delete cascade，key 会跟着一起消失，
--   所以「删号 → key 失效」这条本来就成立，不需要额外代码。
--
-- ⚠️ 执行顺序：这个迁移必须**先于**新代码部署，否则库里没有 status 列，
--    users.ts 查询会报错，所有接口一起挂。先跑 SQL，再部署。
--
-- 校验：下面应该返回 0 行
--   select count(*) from public.relay_users where status not in ('active','banned');
-- ============================================================

-- 1) 加列。default 'active' 会把现有账号自动回填成 active，不需要单独 update
alter table public.relay_users
  add column if not exists status text not null default 'active';

-- 2) 取值约束：只允许已知状态。
--    没有约束的话，写错一个字母（比如 'baned'）会静默生效成「既不是 active 也不是 banned」，
--    判断函数按「不是 active 就拒」处理虽然安全，但排查起来极其费劲。
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'relay_users_status_check'
  ) then
    alter table public.relay_users
      add constraint relay_users_status_check
      check (status in ('active', 'banned'));
  end if;
end $$;

-- 3) 注释，把语义钉在库里
comment on column public.relay_users.status is
  '账号状态：active 正常 / banned 封禁（不能登录、会话失效、名下所有 key 拒绝服务）。解封改回 active';

-- 4) 索引：转发路由每一次 key 鉴权都要读这个字段，按 id 主键查已经够快，
--    但管理员列表要按状态筛，加一个部分索引成本很低。
create index if not exists relay_users_banned_idx
  on public.relay_users (status)
  where status = 'banned';

-- ------------------------------------------------------------
-- 【预留】以后要做「限时封禁」时，只需要：
--
--   alter table public.relay_users
--     add column if not exists banned_until timestamptz;
--
--   然后 users.ts 的 isBanned() 里多判一句：
--     status = 'banned' and (banned_until is null or banned_until > now())
--   —— banned_until 为 null 就表示**永久**封禁，正好和现在只做永久封禁对得上，
--      现有数据不需要回填。代码里 already 按「不是 active 就拒」预留了这个语义。
-- ------------------------------------------------------------
