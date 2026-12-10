-- ============================================================
-- 订单状态收口：expired 并入 cancelled，ignored 改名 unexpected
-- 文件名：20261222_order_status_collapse.sql
--
-- ## 为什么动五个状态
--
-- 2026-12-10 用户定的语义：
--
--   1. **expired 取消掉，并进 cancelled**。
--      「超过 24h 没付款」和「用户点 × 主动取消」对订单的**后果完全一样**：
--      钱没来、单子作废。区别只在「谁触发的」——一个是用户，一个是时间。
--      而订单状态要回答的是「这笔单现在算什么」，不是「谁按的按钮」。
--      两个名字并存只会让用户问「过期和取消有什么区别」，也让后台多一条判分支。
--      参考场景（用户原话）：用户没点 ×，直接把浏览器后台清了——24 小时后自动取消，
--      这个语义就是取消，不是「过期」。
--
--   2. **ignored 改名为 unexpected（异常）**。
--      原名描述的是「系统忽略了它」，但实际含义是「这笔单走到了系统没预期的状态，
--      要人看」。而「异常」是通用词：以后所有「自动化走完了但对不上」的订单都归这里，
--      不用再为每种异常造一个新状态。
--
--   最终状态集：pending / credited / cancelled / unexpected
--
-- ## 关键：cancelled 必须可补入账，而且这条要写进 RPC
--
-- 合并后 `cancelled` 的吸收面变大了（用户取消 + 自动超时 + 取消后才付款的竞态）。
-- 爱发电的入账 RPC（relay_afdian_credit_order）的 CAS 本来就含 cancelled，没问题。
-- **Waffo 的 credit_pay_order 原本只认 ('pending','expired')，不含 cancelled**——
-- 不改这一条，合并之后「自动超时的单」就再也入不了账，用户 25 小时后回来点
-- 「我已支付」，钱会卡死。所以本文件必须一起重建那个函数。
--
-- ## 执行顺序（重要）
--
--   **先部署新代码，再跑这个迁移。**
--
-- 反过来做的话，线上旧代码还会写 'expired' / 'ignored'，而约束已经收紧，
-- 写入直接报错（旧代码路径：读列表时标过期、查单发现 0 元单）。
-- 若不得已必须先跑迁移，把下面两处约束的数组保留旧值一轮，下个版本再收紧。
--
-- ## 存量数据
--
-- 执行前实测（2026-12-10）：
--   relay_afdian_orders：credited 1、cancelled 1
--   relay_pay_orders   ：credited 2、pending 1
--   **两张表都没有 expired / ignored 的行**，下面的数据迁移在本库是空操作。
-- 但仍然写进来，因为 staging / 别的环境可能已有数据，不能靠「本库干净」当依据。
--
-- ## 幂等
--
-- 全部 drop / create or replace / 条件 update（where status = 旧值），可重复执行。
-- 末尾 notify pgrst 刷新 PostgREST 缓存。
-- ============================================================

-- ---------------- 一、存量数据映射 ----------------

-- 先搬数据，再收紧约束（顺序反了会失败）
update public.relay_afdian_orders set status = 'cancelled'  where status = 'expired';
update public.relay_afdian_orders set status = 'unexpected' where status = 'ignored';

update public.relay_pay_orders set status = 'cancelled'  where status = 'expired';
update public.relay_pay_orders set status = 'unexpected' where status = 'ignored';

-- ---------------- 二、收紧两个 check 约束 ----------------

alter table public.relay_afdian_orders
  drop constraint if exists relay_afdian_orders_status_check;

alter table public.relay_afdian_orders
  add constraint relay_afdian_orders_status_check
  check (status in ('pending', 'credited', 'cancelled', 'unexpected'));

alter table public.relay_pay_orders
  drop constraint if exists relay_pay_orders_status_check;

alter table public.relay_pay_orders
  add constraint relay_pay_orders_status_check
  check (status in ('pending', 'credited', 'cancelled', 'unexpected'));

-- ---------------- 三、重建 Waffo 入账 RPC：CAS 含 cancelled ----------------

/*
 * 与 20261221_w2_credit_state.sql 里的版本**只有一处不同**：
 *
 *   and status in ('pending', 'expired')
 *   →
 *   and status in ('pending', 'cancelled')
 *
 * 其余三条口径、幂等结构、错误码**一个字没改**，是为了让这次 diff 能一眼看完：
 *   1. credited_usd = usd_amount 由 SQL 取快照，不接受调用方传入；
 *   2. environment 写进 where（不在抢到之后再比）；
 *   3. external_id 校验 + 状态 CAS 双重幂等；prod 才动 relay_users。
 *
 * 为什么 cancelled 现在必须进来：expired 并进 cancelled 之后，
 * 「自动超时作废的单」和「用户点 × 作废的单」都是 cancelled。
 * 这两种单都可能对应一笔真实付款（超时后用户才付、关窗那一刻用户恰好付款），
 * 所以它们必须能被入账事务认回来。这正是 `payOrders.canRecheck()` 把 cancelled
 * 算作可补查的那条口径在 SQL 层的对应实现——两边必须一致，缺一边就会出现
 * 「页面允许补查，但后端 CAS 抢不到→返回 wrong_status→订单永远入不了账」。
 */
create or replace function public.credit_pay_order(
  p_order_id    bigint,
  p_environment text,
  p_external_id text,
  p_paid_amount numeric,
  p_paid_at     timestamptz,
  p_raw         jsonb
) returns text
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_user_id   bigint;
  v_env       text;
  v_status    text;
  v_external  text;
  v_usd       numeric(12, 4);
  v_hit       bigint;
begin
  /*
   * 环境必须是白名单里的两个值之一。调用方（waffoCredit.ts）按**验签结果**算好传进来，
   * 这里再拦一道：传进来一个 'Production' / 'PROD' 之类的值，下面那条
   * `environment = p_environment` 会永远不命中，返回 wrong_status ——
   * 看起来像「订单状态不对」，实际是参数拼错了，排障会绕远路。
   */
  if p_environment is null or p_environment not in ('test', 'prod') then
    raise exception 'bad_environment';
  end if;

  /*
   * CAS 抢单：一条 update 同时完成「状态翻转 + 回填 + 环境校验 + external_id 校验」。
   *
   * 为什么把 environment 写进 where 而不是抢到之后再比：environment 是**订单的固有属性**，
   * 不是这次入账的参数。用 where 表达「这一单必须是这个环境的」，抢不到时
   * 回读分支能按真实 environment 给出 `env_mismatch`——抢到之后再比就要多想一步回滚。
   *
   * `credited_usd = usd_amount` 在 SQL 里赋值，**不接受调用方传入**：
   * 入账额度只有「下单快照」一个来源，回调金额（chargedAmount）只进 paid_amount_cny。
   *
   * `cancelled` 也在 CAS 里：见文件头「关键」一节。
   */
  update public.relay_pay_orders
     set status          = 'credited',
         external_id     = p_external_id,
         paid_amount_cny = p_paid_amount,
         paid_at         = coalesce(p_paid_at, now()),
         credited_usd    = usd_amount,
         credited_at     = now(),
         raw             = p_raw,
         updated_at      = now()
   where id          = p_order_id
     and environment = p_environment
     and status      in ('pending', 'cancelled')
     and (external_id is null or external_id = p_external_id)
  returning user_id, usd_amount into v_user_id, v_usd;

  if not found then
    -- 没抢到：回读真实状态，按情况告诉调用方为什么没抢到（这是幂等的主要出口）
    select user_id, environment, status, external_id
      into v_user_id, v_env, v_status, v_external
      from public.relay_pay_orders
     where id = p_order_id;

    if not found then
      return 'missing';
    end if;

    if v_env is distinct from p_environment then
      return 'env_mismatch';
    end if;

    if v_status = 'credited' and v_external is not null and v_external = p_external_id then
      return 'already';
    end if;

    return 'wrong_status';
  end if;

  /*
   * 金额快照坏了：**整段回滚**（raise 就是回滚，订单的 credited 也不会留下）。
   * 见 20261221 文件头「幂等」一节的说明。
   */
  if v_usd is null or v_usd <= 0 then
    raise exception 'pay_order_amount_invalid';
  end if;

  /*
   * 只有 prod 才动账户额度。
   *
   * 这一条是**环境隔离的唯一实现点**：调用方按 body.mode 决定 p_environment，
   * 而 body.mode 已经和「验中的那把公钥」强绑定（见 webhook 路由）。
   * 所以 Test 私钥签出来的事件最多只能写 test 订单的状态，碰不到 relay_users。
   *
   * 用 `= ... + v_usd` 自增而不是「先读再写」：并发两笔入账互不覆盖。
   */
  if p_environment = 'prod' then
    update public.relay_users
       set credit_limit_usd = round(coalesce(credit_limit_usd, 0) + v_usd, 4)
     where id = v_user_id;

    if not found then
      -- 用户行没了（账号被删，订单本该 on delete cascade 一起走，这里是防御）
      raise exception 'user_not_found';
    end if;
  end if;

  return 'credited';
end;
$function$;

-- 权限与 20261221 一致：只有 service_role 能执行（create or replace 保留原 ACL，这里显式再钉一次）
revoke all on function public.credit_pay_order(bigint, text, text, numeric, timestamptz, jsonb) from public;
revoke all on function public.credit_pay_order(bigint, text, text, numeric, timestamptz, jsonb) from anon;
revoke all on function public.credit_pay_order(bigint, text, text, numeric, timestamptz, jsonb) from authenticated;
grant execute on function public.credit_pay_order(bigint, text, text, numeric, timestamptz, jsonb) to service_role;

-- ---------------- 四、刷新 PostgREST 缓存 ----------------

notify pgrst, 'reload schema';
