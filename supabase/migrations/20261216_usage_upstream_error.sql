-- ============================================================
-- 20261216_usage_upstream_error.sql
--
-- `relay_usage` 加一列：`error_body`（上游 4xx / 5xx 响应正文的截断快照）。
--
-- ## 为什么（2026-12-05，TECH-DEBT.md A5 第 1 项）
--
-- 2026-12-05 上线当天，`/api/chat` 有 7 条 `status = 400` 的记录，
-- 当时直接判断成「上游不认 `deepseek-v4-flash` 这个名字」，
-- 这个结论被写进了 5 份文档。**后来 34 次实测全部 200，结论是错的。**
--
-- 为什么会判断错：`relay_usage` **不保存上游响应正文**，
-- 没有任何证据能把「模型名问题」和「上游瞬时故障」区分开——只能猜。
-- 这一列补的就是这个观测能力：下一次再出 400，能直接看到上游说了什么。
--
-- ## 设计要点
--
--   - **只在上游状态码 >= 400 时写**，200 不写（省空间，也避免把正常回答灌进日志表）；
--   - 写入方是 `src/lib/forward.ts`，截断到 `UPSTREAM_ERROR_BODY_MAX = 2048` 字节，
--     由 `src/lib/upstreamError.ts` 统一做（**不要**在调用点各写一份截断逻辑）；
--   - **不保证是合法 JSON**：502 可能是反代吐的 HTML，所以列类型是 text 不是 jsonb；
--   - **可能含上游内部信息**（请求 id、上游地址、限流说明）。
--     ⚠️ 这一列**只给管理员看**：`/dashboard` 的调用记录里**不要**把它直接展示给普通用户，
--     转发响应里也**绝不能**带出去（`forward.ts` 早就规定「上游地址只进日志不进响应」，
--     这一列同一条规矩）。
--   - 失败写库**只打日志**，绝不影响这次转发的结果（照 `trackCall` 里现有 errLog 的风格）。
--
-- ## 可重复执行
--
-- `add column if not exists` + `create index if not exists`，重复跑不报错。
-- ============================================================

alter table public.relay_usage
  add column if not exists error_body text;

comment on column public.relay_usage.error_body is
  '上游 4xx/5xx 的响应正文快照（截断 2048 字节）。仅管理员可看，不得外发。见 migrations/20261216 与 TECH-DEBT.md A5。';

-- 排障用：最近一段时间有哪些上游错误、分别是什么。
-- 部分索引只收有 error_body 的行，正常流量不进索引，体积可控。
create index if not exists relay_usage_error_body_idx
  on public.relay_usage (created_at desc)
  where error_body is not null;

notify pgrst, 'reload schema';
