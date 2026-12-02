-- ============================================================
-- 2026-12-02 管理操作审计日志
-- 在 Supabase 控制台 → SQL Editor 里整段执行（可重复执行）
--
-- 问题：建号、改密码、改角色、封禁、改限额、改上游密钥、调账、改单价
-- 全都没有留痕。出了事只能看「现在是什么状态」，查不出「谁在什么时候改的」。
--
-- 设计取舍：
--   - actor_username 存**快照**：账号后来被删/改名，日志里还能认出当时是谁；
--   - detail 存 JSON 字符串，**绝不放**密码、上游密钥、自定义请求头值、用户密钥明文；
--     设置类操作只记「改了哪些字段名」；
--   - 写入失败不影响业务（lib/audit.ts 内部 catch），审计是旁路，不是主流程。
--
-- 只保留最近 180 天（可选，在 Supabase 里配定时任务）：
--   delete from public.relay_audit_log where created_at < now() - interval '180 days';
-- ============================================================

create table if not exists public.relay_audit_log (
  id             bigserial primary key,
  created_at     timestamptz not null default now(),
  -- 操作者；登录失败 / 未登录操作时 id 为 null，用户名照记
  actor_id       bigint,
  actor_username text,
  -- 动作名：auth.login / user.create / user.ban / settings.update …
  action         text   not null,
  -- 目标类型（user / setting / pricing / charge …）与 id（字符串，兼容非数字）
  target_type    text,
  target_id      text,
  -- JSON 字符串，只放不敏感的结构化信息
  detail         text,
  client_ip      text
);

create index if not exists relay_audit_log_created_at_idx
  on public.relay_audit_log (created_at desc);

create index if not exists relay_audit_log_action_idx
  on public.relay_audit_log (action, created_at desc);

alter table public.relay_audit_log enable row level security;
