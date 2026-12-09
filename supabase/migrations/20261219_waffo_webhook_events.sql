-- ============================================================
-- 20261219_waffo_webhook_events.sql
--
-- 新建 Waffo Pancake Webhook 事件表：`relay_pay_webhook_events`。
--
-- ## 为什么（2026-12-10）
--
-- 方案见 docs/future/WAFFO.md。第一步只做「收 Webhook、验签、落库」，
-- **不入账**（没有下单、还没有 relay_pay_orders），所以这里只建事件表。
--
-- 这张表承担两件事，缺一件都不行：
--
--   1. **去重**。官方交付契约：同一投递会重试（最多 3 次），同一个 URL 也可以挂多个
--      webhook 记录，所以 `(eventType, eventId)` 相同的事件会到多次。去重必须持久——
--      Vercel 每个 lambda 一份内存，进程内计数量挡不住重复到达。
--   2. **先落盘再回 2xx**。官方要求「持久化之后才回 2xx」；先回 200 再异步写，
--      写失败就是丢事件，而对方已经认为送达。
--
-- 事件正文整份留存（`raw`），因为**入账还没写**：这批样本就是入账逻辑的输入样本。
--
-- ## 唯一约束为什么是单列拼接而不是 (event_type, event_id) 复合
--
-- PostgREST 的 upsert / 冲突判定按单列名更直接，且 `(eventType, eventId)` 的拼法
-- 收在代码一处（lib/waffo.ts 的 `eventKey`），表里存拼好的结果，两边不会各拼各的。
-- 拼接用的分隔符 `|` 不出现在任何一方的 id 里（`PAY_…` / `SUB_…` / 事件名都只用
-- 字母数字下划线与点），不会撞。
--
-- ## 安全（照 20261214 的样子做，一条都不能漏）
--
--   1. `enable row level security` + **不写任何 policy**（RLS 开启 + 无策略 = 默认拒绝）；
--   2. `revoke all ... from anon` / `from authenticated`（双层防护）；
--   3. 应用只走 `service_role`，不给 service_role 做任何 revoke。
--
-- ## 可重复执行
--
-- 全部 `if not exists` / `revoke`（幂等）。最后 `notify pgrst` 刷新 PostgREST 缓存。
-- ============================================================

create table if not exists public.relay_pay_webhook_events (
  id            bigserial    primary key,
  -- 收款渠道。目前只有 waffo；建列而不是写死在表名里，是为了以后加渠道不加表
  channel       text         not null default 'waffo'
                constraint relay_pay_webhook_events_channel_check check (channel in ('waffo')),
  -- 去重键：`<eventType>|<eventId>`，拼法见 lib/waffo.ts 的 eventKey
  event_key     text         not null unique,
  event_type    text         not null,
  event_id      text         not null,
  -- 事件属于哪个店铺（STO_…）。验签只证明「来自 Waffo」，店铺归属靠它
  store_id      text         not null,
  -- `test` / `prod`。**验签通过之后**才敢读它；入账时按它把测试单和真钱分开
  mode          text,
  -- 事件时间（信封里的 timestamp，不是入库时间）：重试到达时两者会差几十分钟
  event_time    timestamptz,
  -- 事件正文（整份信封）
  raw           jsonb        not null,
  -- 原始 body 字符串：验签用的是原始字节，重放验签只能靠它
  raw_body      text         not null,
  received_at   timestamptz  not null default now()
);

-- 按事件类型翻（排障时最常问「order.completed 收到过没有」）
create index if not exists relay_pay_webhook_events_type_time_idx
  on public.relay_pay_webhook_events (event_type, received_at desc);

-- 按 store + 环境翻（区分测试与正式）
create index if not exists relay_pay_webhook_events_store_mode_idx
  on public.relay_pay_webhook_events (store_id, mode);

alter table public.relay_pay_webhook_events enable row level security;

revoke all on public.relay_pay_webhook_events from public;
revoke all on public.relay_pay_webhook_events from anon;
revoke all on public.relay_pay_webhook_events from authenticated;

notify pgrst, 'reload schema';
