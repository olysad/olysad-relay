-- ============================================================
-- 2026-12-02 账号 / 密钥 / 站点设置
-- 在 Supabase 控制台 → SQL Editor 里整段执行（可重复执行）
--
-- 三张新表：
--   relay_users    网站账号（控制台从「一个口令」改成真正的登录）
--   relay_keys     每用户发自己的 sk-oly-* 密钥，转发时按它鉴权、记账
--   relay_settings 站点设置（上游 AIHubMix 密钥等），值加密后存这里
--
-- 所有表都开 RLS 且不加 policy：anon key 一律读不到，
-- 服务端用 service_role（绕过 RLS）访问。跟 relay_usage 的规矩一致。
-- ============================================================


-- ============================================================
-- 1. 账号
-- password_hash 是 scrypt 的输出（见 src/lib/auth.ts），不是明文也不是可逆加密
-- ============================================================

create table if not exists public.relay_users (
  id            bigserial primary key,
  username      text        not null unique,
  password_hash text        not null,
  role          text        not null default 'user'
                constraint relay_users_role_check check (role in ('admin', 'user')),
  created_at    timestamptz not null default now()
);

comment on table  public.relay_users               is '网站账号；控制台登录、发密钥都靠它';
comment on column public.relay_users.password_hash is 'scrypt 哈希（含盐），格式见 src/lib/auth.ts';
comment on column public.relay_users.role          is 'admin = 可改上游密钥 / 单价 / 充值额；user = 只能看自己的';

alter table public.relay_users enable row level security;


-- ============================================================
-- 2. 密钥
-- 明文 sk-oly-* 只在创建那一刻返回给用户一次，库里只存 sha256。
-- 拿明文算 sha256 能直接命中唯一索引，不用逐行比对。
-- ============================================================

create table if not exists public.relay_keys (
  id           bigserial primary key,
  user_id      bigint      not null references public.relay_users (id) on delete cascade,
  key_hash     text        not null unique,           -- sha256(明文)，唯一索引兼当查找索引用
  key_prefix   text        not null,                  -- sk-oly-xxxxxx，明文开头一小截
  key_suffix   text        not null default '',       -- 明文最后 4 位，跟 key_prefix 一起拼出打码串
  name         text,
  status       text        not null default 'active'
               constraint relay_keys_status_check check (status in ('active', 'disabled')),
  created_at   timestamptz not null default now(),
  last_used_at timestamptz
);

comment on table  public.relay_keys            is '转发密钥；active 才放行（禁用是软删，保留历史调用记录）';
comment on column public.relay_keys.key_hash   is 'sha256(明文 token)，明文不落库';
comment on column public.relay_keys.key_prefix is '明文开头一小截（sk-oly- 加 6 位），只用来辨认是哪把';
comment on column public.relay_keys.key_suffix is '明文最后 4 位；跟 key_prefix 一起拼成 sk-oly-xxxxxx…wxyz 的打码串';

-- 「我的密钥」按创建时间倒序列
create index if not exists relay_keys_user_created_idx
  on public.relay_keys (user_id, created_at desc);

alter table public.relay_keys enable row level security;


-- 每用户最多 5 把。放在库里 enforce，而不是只在应用层数一遍：
-- 并发同时点两次「创建」，应用层「先数后插」会同时通过，最后还是 6 把。
create or replace function public.relay_keys_limit()
returns trigger
language plpgsql
as $$
begin
  if (select count(*) from public.relay_keys where user_id = new.user_id) >= 5 then
    raise exception 'key_limit';
  end if;
  return new;
end;
$$;

-- 先删后建，保证可重复执行
drop trigger if exists relay_keys_limit_trg on public.relay_keys;
create trigger relay_keys_limit_trg
  before insert on public.relay_keys
  for each row execute function public.relay_keys_limit();


-- ============================================================
-- 3. 站点设置
-- value 是密文（AES-256-GCM，见 src/lib/settings.ts），所以列名不叫 api_key
-- 直接用 key 作主键：一张小表，键名就是业务名，不需要另加 id
-- ============================================================

create table if not exists public.relay_settings (
  key        text primary key,
  value      text,
  updated_at timestamptz not null default now()
);

comment on table public.relay_settings is '站点设置；aihubmix_api_key 等敏感值加密后存 value';

alter table public.relay_settings enable row level security;


-- ============================================================
-- 4. 调用记录关联到密钥
-- 用 on delete set null：删密钥不能连带删掉调用记录（钱是按记录算的）
-- ============================================================

alter table public.relay_usage
  add column if not exists key_id bigint references public.relay_keys (id) on delete set null;

comment on column public.relay_usage.key_id is '这次调用用的密钥；null = 旧记录或全局 RELAY_TOKEN';

-- 用量页按密钥筛选：key_id 过滤 + 时间倒序，走这一个索引
create index if not exists relay_usage_key_created_idx
  on public.relay_usage (key_id, created_at desc);
