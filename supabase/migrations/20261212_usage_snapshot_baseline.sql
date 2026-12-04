-- ============================================================
-- 2026-12-04 快照加基线：修「差值把历史花费全倒给新记录」
-- 在 Supabase 控制台 → SQL Editor 里整段执行（可重复执行）
--
-- 问题（2026-12-04 真实踩过）：
--   `relay_usage_snapshot.used_usd` 记的是「上游整站累计花费」，这个数从
--   账号开号那一刻就开始累加；而本地 `relay_usage` 只从记账那一刻（2026-12-01）
--   才有记录。旧公式 `budget = used_usd - sumAllocated()` 把两段不同起点的
--   数字直接相减，于是上游的历史花费（本地根本没有对应记录的那一段）
--   永远算在 budget 里。
--
--   后果：只要出现「匹配不上单价」的记录，管理员一刷新账单，那一大坨历史
--   花费就被均分给这几条记录。实测 4 条真实合计 $0.11 的调用被记成
--   每条 $3.782098、合计 $15.128392。
--
-- 修法：快照从「一个绝对值」升级成「一对基线 + 一个已初始化标记」——
--   used_usd                 上次对齐时上游的累计花费
--   allocated_usd            上次对齐时本地已登记金额之和（本轮新增列）
--   baseline_initialized_at  基线是否已经对齐过（null = 还没，需要先对齐）
--   budget = (used_now - used_usd) - (allocated_now - allocated_usd)
-- 即「上游自上次对齐以来涨了多少」减去「本地自上次对齐以来已自己登记了多少」。
-- 历史花费在基线里被扣掉，不会再被分配。
--
-- **初始化故意不写在这份 SQL 里**：一对基线必须**同一时刻**采样——上游累计值
-- 在 SQL 里读不到（要调上游账单接口），只能由服务端在结算时用「刚查到的上游值 +
-- 当前本地累计」同刻写入。如果在 SQL 里只填 allocated_usd、used_usd 留着上一次
-- 采样的旧值，这两段时间戳不同，中间那段的金额会被重复分配（2026-12-04 复核发现的 P0）。
--
--   所以本迁移只加列；`baseline_initialized_at` 默认 null，服务端第一次做差值结算时
--   会把两条基线同刻对齐、本轮不分配任何金额。之后才开始正常结算。
--   为什么需要 initialized 标记：光靠 `allocated_usd = 0` 判断「没初始化」是不够的——
--   上游账号本来就有历史花费、而本地一笔金额都没记过时（新站接手旧账号），
--   allocated_usd 确实是 0，判成「没初始化」就会每轮都只对齐、不分配，永远分不到钱。
--
-- 迁移可重复执行（alter ... if not exists）；重复跑不会改动已经对齐好的基线。
-- ============================================================

alter table public.relay_usage_snapshot
  add column if not exists allocated_usd numeric(12,6) not null default 0;

alter table public.relay_usage_snapshot
  add column if not exists baseline_initialized_at timestamptz;
