-- ============================================================
-- 2026-12-02 用量归属到账号 + 无 usage 调用的估算占位
-- 在 Supabase 控制台 → SQL Editor 里整段执行（可重复执行）
--
-- 解决两个漏洞：
--   1. 删密钥可以清零「已花额度」：以前 relay_usage 只记 key_id，而限额按
--      「这个人现存密钥名下的金额」求和。用户到限后删掉自己的 key，历史记录
--      的 key_id 变成 null（外键 on delete set null），spent 归零，再建新 key
--      就能继续花，可无限循环。
--      修法：记录**当场记下 user_id**，限额按 user_id 求和，跟密钥还在不在无关。
--
--   2. 拿不到 usage 的调用（客户端断开、上游不回 usage 等）零计费：
--      以前这类记录 5 分钟后被当成「无金额」结清，既不计账也不占限额。
--      修法：加 estimated_usd，按请求/响应字节估算一个临时金额，只用于限额；
--      管理员刷新账单后由上游差额（delta）结出真实 cost_usd，并清掉估算。
--
-- ⚠️ 执行顺序：必须**先于**新代码部署。代码会写 user_id / estimated_usd，
--   列不存在时 recordUsage 会静默丢记录（它吞异常），表现为「调用成功但没记录」。
--
-- 回填说明：只回填 key 还在的历史记录（能从 relay_keys 反推 user_id）。
--   已经被删掉 key 的历史记录无法归属，user_id 保持 null——那部分损失追不回来，
--   迁移只能保证从现在起不再被删 key 抹掉。
--
-- 校验（下面两条都应返回 0 行）：
--   select count(*) from public.relay_usage
--    where key_id is not null and user_id is null
--      and exists (select 1 from public.relay_keys k where k.id = relay_usage.key_id);
--   select count(*) from public.relay_usage where estimated_usd < 0;
-- ============================================================

-- 1) 加列
alter table public.relay_usage
  add column if not exists user_id bigint,
  add column if not exists estimated_usd numeric(12,6);

comment on column public.relay_usage.user_id is
  '这次调用属于哪个账号；限额按它求和，删 key 不影响。null = 老记录或全局令牌';
comment on column public.relay_usage.estimated_usd is
  '没有 usage 时的临时估算金额（只用于限额，不参与账单）；结算出真实 cost_usd 后清空';

-- 2) 回填 user_id：只处理 key 还在的记录
update public.relay_usage u
   set user_id = k.user_id
  from public.relay_keys k
 where u.key_id = k.id
   and u.user_id is null;

-- 3) 外键：删账号时保留调用记录（金额是真实发生的），只把归属置空
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'relay_usage_user_id_fkey'
  ) then
    alter table public.relay_usage
      add constraint relay_usage_user_id_fkey
      foreign key (user_id) references public.relay_users (id) on delete set null;
  end if;
end;
$$;

-- 4) 限额求和用的索引：按账号找「有金额或有估算」的行
create index if not exists relay_usage_user_cost_idx
  on public.relay_usage (user_id)
  where cost_usd is not null or estimated_usd is not null;
