-- ============================================================
-- 2026-12-02 会话可撤销（session_version）
-- 在 Supabase 控制台 → SQL Editor 里整段执行（可重复执行）
--
-- 问题：会话是自签 HMAC Cookie，仓库里没有服务端状态。改密码、管理员踢人、
-- 登出都只影响下一次登录，手里已签发的 Cookie 照样能用满 7 天。
--
-- 修法：账号上加一个整数版本号，登录时签进 Cookie；每次回库校验时比对，
-- 版本不一致直接作废。改密码 / 强制下线时 +1 即可让该账号**所有**旧会话立即失效。
--
-- 兼容：现有 Cookie 没有版本字段，按 0 处理；库里默认也是 0，
-- 所以部署瞬间不会把所有人踢下线（部署后第一次改密才开始生效）。
--
-- ⚠️ 执行顺序：先跑这个迁移，再部署代码。代码会 select / 比对这一列，
-- 列不存在时所有需要登录的接口都会 500。
--
-- 校验：下面应该返回 0 行
--   select count(*) from public.relay_users where session_version < 0;
-- ============================================================

alter table public.relay_users
  add column if not exists session_version integer not null default 0;

comment on column public.relay_users.session_version is
  '会话版本：登录时签进 Cookie，改密码 / 强制下线时 +1，旧会话立即失效';
