-- ============================================================
-- 2026-12-04 计费错账修复（一次性运维脚本，已在生产执行过）
--
-- 背景：596-599 四条记录因旧公式「上游整站累计 − 本地已登记金额」把上游历史花费
-- 也算成待分配，被均分成每条 $3.782098、合计 $15.128392；按单价（gemini-4-hydrogen
-- 1.65 / 8.25 $/Mtok）真实合计应为 $0.099778。
-- 详见 docs/ledger/PITFALLS.md「两个不同起点的绝对数相减当差额」。
--
-- 执行顺序：本脚本 → 迁移 20261212（只加列）→ 部署新代码 → 新代码首次结算会
-- 同刻对齐快照基线。**如果先迁移后修金额，必须把 baseline_initialized_at 置回 null**
-- （人工改过 cost_usd 后「本地已登记增量」会对不上）。
--
-- 可重复执行：update 都带 cost_kind / 旧值条件，重复跑不会覆盖别的数据。
-- ============================================================

begin;

-- 1) 把 4 条 delta 错账改回按单价算的真实金额
update public.relay_usage
   set cost_usd = 0.029616, cost_kind = 'price'
 where id = 596 and cost_kind = 'delta' and cost_usd = 3.782098;

update public.relay_usage
   set cost_usd = 0.005780, cost_kind = 'price'
 where id = 597 and cost_kind = 'delta' and cost_usd = 3.782098;

update public.relay_usage
   set cost_usd = 0.029880, cost_kind = 'price'
 where id = 598 and cost_kind = 'delta' and cost_usd = 3.782098;

update public.relay_usage
   set cost_usd = 0.034502, cost_kind = 'price'
 where id = 599 and cost_kind = 'delta' and cost_usd = 3.782098;

-- 2) 清理一条永远不会有金额的孤儿记录（/v1/models，无 token、无估算），
--    它会让「未结算」计数一直偏高。
update public.relay_usage
   set settled_at = now(), estimated_usd = null
 where id = 553
   and settled_at is null
   and status = 200
   and prompt_tokens is null
   and completion_tokens is null;

-- 3) 人工改过金额后，把基线标记为「需要重新对齐」，让下一次结算同刻重对齐。
--    守卫：只在基线已初始化时才重置，重复跑本脚本不会把已对齐的基线反复清零
--    （否则每跑一次都会吞掉「上次对齐以来」的上游增量）。
--    如果库还没跑 20261212 迁移（没有这一列），删掉本句即可——首轮结算本来就会对齐。
update public.relay_usage_snapshot
   set baseline_initialized_at = null, seq = seq + 1, sampled_at = now()
 where id = 1
   and baseline_initialized_at is not null;

commit;

-- 校验：
-- select round(sum(cost_usd),6) from public.relay_usage where id in (596,597,598,599);  -- 0.099778
-- select round(sum(cost_usd),6) from public.relay_usage where cost_usd is not null;     -- 5.281486
