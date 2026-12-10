-- ============================================================
-- 20261221_w2_credit_state.sql
--
-- W2 入账：事件表加「入账结果」三列 + 新增事务函数 `credit_pay_order`。
--
-- ## 这一步补的是哪个洞（2026-12-10）
--
-- 20261219 那张 `relay_pay_webhook_events` 只做到「收、验、存」，没有任何一列记录
-- **这条事件到底入没入账**。而 Webhook 的语义是「先落库、再回 2xx」，重试到达时
-- 落库会因为 `event_key` 唯一约束命中 duplicate ——**duplicate 只说明事件存过了，
-- 说明不了钱加上了**。首次投递时入账失败（回 503 让对方重试），重试那一次如果
-- 只看 duplicate 就直接回 200，这笔钱就永远悬着。所以要给事件行自己一个状态：
--
--   credit_state = pending          已落库，入账还没开始（首次写入时的默认值）
--   credit_state = credited         已经入账（含「本来就是我这一条入的」的幂等命中）
--   credit_state = awaiting_order   事件先到、订单行还没落，回 200 等补账
--   credit_state = anomaly          撞单 / 状态对不上，需要人工
--   credit_state = unattributable   连归户键都没有，重试也没用，回 200
--   credit_state = recorded_only    退款 / 拒付 / 争议：按口径只记录、不动额度
--   credit_state = null             非入账类事件（`subscription.*` 等），从未尝试过入账
--
-- 有了它，「duplicate 时要不要重新尝试入账」这个问题就不存在了：每次到达都先读一行，
-- 已经是 `credited` / `anomaly` / `unattributable` / `recorded_only` 就直接幂等返回，
-- 其余（pending / awaiting_order / null）都重新尝试。见 src/lib/waffoCredit.ts。
--
-- ## 为什么事务函数是新写的，不复用 `relay_afdian_credit_order`
--
-- 那个函数的签名里带着爱发电专属语义（`p_user_id` + `p_out_trade_no` +
-- `p_credited_usd` 由调用方算好、CAS 条件含 cancelled）。Waffo 这条线有三条口径不同：
--
--   1. **金额只来自订单快照**：`credited_usd = usd_amount` 由 SQL 自己取，
--      调用方**不能**传额度进来——传得进来就有「按 Webhook 金额折算」的口子；
--   2. **环境隔离**：只有 `p_environment = 'prod'` 才动 `relay_users.credit_limit_usd`，
--      test 单只改订单状态。用户已确认：测试单永远不占真额度；
--   3. **external_id 唯一约束 + 状态 CAS 双重幂等**，撞了要能分辨「就是这一笔」。
--
-- 在一个函数里塞两套渠道必然长出一堆 if，谁改都会碰到对方的语义。
--
-- ## 幂等怎么保证（三层，缺一层都会重复加钱）
--
--   1. `update ... where id = … and environment = … and status in ('pending','expired')`
--      这条 CAS 同一时刻只有一个事务能抢到；抢不到的走回读分支；
--   2. `(external_id is null or external_id = p_external_id)`：同一笔平台单只落到一行；
--   3. 额度加法在 SQL 里自增（`credit_limit_usd = round(coalesce(...) + v, 4)`），
--      不做服务端 read-modify-write，天然不丢更新。
--
-- 抢到 CAS 之后如果 `credited_usd`（= usd_amount）是空 / 非正数，**整个事务回滚**并抛错
-- （`pay_order_amount_invalid`）。宁可让 Waffo 重试 + 我方 503，也不能把一张金额快照坏了
-- 的单按 0 入账——那等于用户付了钱却什么都没得到，而且订单已经翻成 credited 再也补不回来。
--
-- ## 可重复执行
--
-- 全部 `if not exists` / `create or replace` / `revoke`（幂等）。
-- 末尾 `notify pgrst` 刷新 PostgREST 缓存，否则新列在接口层会报 column does not exist。
-- ============================================================

-- ---------------- 一、事件表加三列 ----------------

-- 入账结果。可空：非入账类事件（subscription.*）永远不会被赋值，留着 null 就是「没入账这回事」
alter table public.relay_pay_webhook_events
  add column if not exists credit_state text;

-- 人看的一句话说明：失败原因、撞单说明、对账差额。排障时先看这一列，再去看 raw
alter table public.relay_pay_webhook_events
  add column if not exists credit_note text;

-- 入账完成时刻（不是事件到达时刻：两者在 awaiting_order 之后补账时会差出几天）
alter table public.relay_pay_webhook_events
  add column if not exists credited_at timestamptz;

comment on column public.relay_pay_webhook_events.credit_state is
  '入账结果：pending/credited/awaiting_order/anomaly/unattributable/recorded_only；null = 非入账类事件';
comment on column public.relay_pay_webhook_events.credit_note is
  '一句话说明：失败原因、撞单说明、对账差额。只给人看，不参与任何判断';
comment on column public.relay_pay_webhook_events.credited_at is
  '入账完成时刻（不是事件到达时刻）';

-- 补账入口按它翻：「还有哪些事件在等订单 / 在等重试」
create index if not exists relay_pay_webhook_events_credit_state_idx
  on public.relay_pay_webhook_events (event_type, credit_state);

-- 取值域**故意不加 check 约束**：状态是代码侧 `CreditState` 联合类型管的事。
-- 库上多一条约束，以后加一个状态就得同时改迁移和代码，改漏一处是运行时才炸；
-- 而这一列只给自己人看、不参与任何 SQL 判断，写错一个词也不会让账算错。

-- ---------------- 二、入账事务函数 ----------------

create or replace function public.credit_pay_order(
  p_order_id     bigint,
  p_environment  text,
  p_external_id  text,
  p_paid_amount  numeric,
  p_paid_at      timestamptz,
  p_raw          jsonb
)
returns text
language plpgsql
security definer
set search_path = public
as $$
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
     and status      in ('pending', 'expired')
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
   * 见文件头「幂等」一节的说明。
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
$$;

-- 说明：下面是**两个相邻的字符串字面量、共用一个分号**。换行分隔的相邻字面量按 SQL 标准
-- 隐式拼接（等价于把两段直接连成一个字符串），所以两句都会生效——生产库实测这条注释
-- 长度 126 字符，两句话完整落在 pg_description 里。
-- **别删掉第二句，也别改成一条语句两个分号**：前者丢内容，后者才是真正的语法错误。
-- 这一处曾被当成语法问题误判过一次，实测证明现在的写法合法。
comment on function public.credit_pay_order(bigint, text, text, numeric, timestamptz, jsonb) is
  'Waffo 订单入账（事务）：CAS 订单 pending/expired→credited + 回填 + 仅 prod 加额度。'
  '返回 credited / already / missing / env_mismatch / wrong_status';

/*
 * 权限：revoke 三层 + 显式 grant 给 service_role，**成对出现**，照
 * `relay_credit_limit_add` / `relay_afdian_credit_order` 的现成写法。
 *
 * 为什么两层都必须写：
 *   - 新建函数时 Postgres 默认把 `execute` 授予 PUBLIC，而 `20261214` 那次遍历是
 *     **一次性快照**，覆盖不到之后才建的函数——不 revoke，anon / authenticated 就能调
 *     `security definer` 的入账函数（等于谁都能给自己加额度）；
 *   - 只 revoke 不 grant，本函数就成了「谁都不能调」，应用走 service_role 也调不动，
 *     症状是每次入账都报 permission denied——所以 grant 那一段同样不能省。
 */
revoke all on function public.credit_pay_order(bigint, text, text, numeric, timestamptz, jsonb) from public;
revoke all on function public.credit_pay_order(bigint, text, text, numeric, timestamptz, jsonb) from anon;
revoke all on function public.credit_pay_order(bigint, text, text, numeric, timestamptz, jsonb) from authenticated;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.credit_pay_order(bigint, text, text, numeric, timestamptz, jsonb) to service_role';
  end if;
end;
$$;

notify pgrst, 'reload schema';
