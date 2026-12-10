# 审计日志

> 管理操作留痕：谁、什么时候、对谁、做了什么。表 `relay_audit_log`，
> 写点在 `src/lib/audit.ts`，查询接口 `GET /api/admin/audit`（仅管理员），
> 管理页「审计」Tab 展示。

## 定位

**旁路记录，不是主流程。** 写失败只打日志，绝不让业务接口报错、也绝不改变响应。
调用方约定：

- 在**业务成功之后**再写（登录失败那条是唯一例外，它记录的就是失败本身）；
- 审计失败不能把 200 变成 500，也不能把 401 变成 500。

## 记录什么

`AuditAction` / `AUDIT_ACTIONS`（`src/lib/audit.ts`）一共 **27 个**动作，与下表一一对应。
`target_type` / `detail` 列的是调用点的实际字段名：

| 动作 | 触发点 | target_type / target_id | detail 里放什么 |
| --- | --- | --- | --- |
| `auth.login` | 登录成功（`POST /api/auth/login`） | 无 | `null` |
| `auth.login_failed` | 登录失败（同上） | 无 | `{username}`（**不含密码**） |
| `auth.logout_all` | 用户「退出所有设备」（`POST /api/auth/logout-all`） | `user` / 用户 id | `{reason}` |
| `user.create` | 管理员建号（`POST /api/admin/users`） | `user` / 新用户 id | `{username, role, limit_usd}` |
| `user.password` | 改密码（`PATCH /api/admin/users/[id]`） | `user` / 用户 id | `{username, password:"已修改"}` |
| `user.role` | 改角色（同上） | `user` / 用户 id | `{username, before, after}` |
| `user.ban` / `user.unban` | 封禁 / 解封（同上） | `user` / 用户 id | `{username, before, after}` |
| `user.limit` | 改限额（同上） | `user` / 用户 id | `{username, before, after}` |
| `user.delete` | 删号（`DELETE /api/admin/users/[id]`） | `user` / 用户 id | `{username, role}` |
| `user.force_logout` | 管理员强制下线（`POST /api/admin/users/[id]/sessions`） | `user` / 目标用户 id | `{reason}` |
| `settings.update` | 改站点设置（`POST /api/admin/settings`） | `settings` / null | `{fields: [...]}`，**只记改了哪些字段名** |
| `pricing.upsert` | 改模型单价（`POST /api/pricing`） | `pricing` / 模型名 | `{model, prompt_per_mtok, completion_per_mtok}` |
| `pricing.delete` | 删模型单价（`DELETE /api/pricing?model=`） | `pricing` / 模型名 | `{model}` |
| `pricing.sync` | 应用费率刷新（`POST /api/admin/pricing/sync`） | `pricing` / null | `{applied, mode}`（`mode` = `"auto"` / `"selected"`） |
| `billing.charge` | 调整充值（`POST /api/billing`） | `billing` / null | `{amount, note}` 或 `{set, delta, note}` |
| `billing.delete` | 撤回充值流水（`DELETE /api/billing?id=`） | `billing` / 流水 id | `{id}` |
| `afdian.order_created` | 用户创建充值订单（`POST /api/pay/afdian/orders`） | `afdian_order` / 订单号 | `{orderNo, usdAmount, feeUsd, amountCny, rateUsdCny}` |
| `afdian.order_credited` | 充值入账：查单确认（`POST …/orders/[id]/check`）、取消或删除时发现已付款（`…/[id]/cancel`、`DELETE …/[id]`） | `afdian_order` / 订单号 | `{orderNo, paidAmountCny, creditedUsd, outTradeNo}` |
| `afdian.order_cancelled` | 用户取消充值订单（`POST /api/pay/afdian/orders/[id]/cancel`） | `afdian_order` / 订单号 | `{orderNo, amountCny, usdAmount}` |
| `afdian.order_deleted` | 用户删除充值订单（`DELETE /api/pay/afdian/orders/[id]`） | `afdian_order` / 订单号 | `{orderNo, prevStatus, usdAmount, amountCny}` |
| `chat.delete` | 用户删除网页对话（`DELETE /api/me/chats/[id]`） | `chat` / 会话 id | 只有会话 id 与操作者，**不含对话内容** |
| `waffo.order_created` | 用户创建 Waffo 充值订单（`POST /api/pay/waffo/orders`） | `waffo_order` / 订单号 | `{orderNo, usdAmount, feeUsd, amountCny, rateUsdCny, environment}`——**环境必须记**，test / prod 的钱性质完全不同 |
| `waffo.orders_reconciled` | 管理员点「补录入账」（`POST /api/admin/waffo/reconcile`） | `waffo_webhook_events` / null | 只有计数：`{scanned, credited, stillAwaiting, needsAttention, skipped, errors, limit}`。**每次调用都写**，包括「一条没补」和「跑挂了」 |

> `pricing.sync` 有一条例外：**`applied === 0` 时不写审计**（没有任何写入，不算一次「应用费率」）。
>
> `billing.charge` 的 `set` 模式还有一个静默分支：目标值和当前充值额差 < **0.0001** 时
> 直接返回 `{ok:true, changed:false}`，**不写流水、也不写审计**。
>
> 管理动作的 actor 是管理员；`afdian.*` / `waffo.*` 这几个是**用户自己**的充值动作，
> actor 记的是下单人（`target_type` 是渠道订单、`target_id` 是 relay 订单号），
> 管理员在审计 Tab 里也能按这些动作筛出来。`waffo.orders_reconciled` 例外：那是管理员点的。
>
> **三个动作目前没有调用点，但都是有原因的预留，不是漏写、别当 bug 删掉：**
>
> - `waffo.order_credited` —— **平台推送触发的入账不记**：那是**系统事件**，不是「有人干了什么」。
>   给它挂审计等于往管理员审计里塞系统事件，会稀释这份日志的定位。
>   **要查平台推送的入账，看事件表自己的入账状态与入账时刻**（列结构见 [ref/schema.md](ref/schema.md)）。
>   但**用户动作触发的入账要记**：点「我已支付」补查、或关付款弹窗时核对出已付款，
>   都是用户促成的一次真实状态翻转，和上面的系统事件不是一回事。
>   判定口径是「**调用前不是已入账、这次才翻成已入账**」——对早就到账的单再点一次补查不会留痕。
> - `waffo.order_cancelled` —— **已有调用**：用户关闭付款弹窗（右上角 ×）时，
>   统一取消接口按渠道记这一条（爱发电同一条路径记 `afdian.order_cancelled`）。
> - `waffo.order_deleted` —— **还没有调用点**。Waffo 订单目前不给删除入口，
>   动作先登记好，真要开放删除时直接接上。
>
> 换句话说：白名单里有、暂时不产生日志，**每一条都写清了什么时候会有**。
> 看到某条迟迟没日志，先回来对这一节，而不是去补一个假的调用点。
>
> 登录失败那条的 `actor` 是 `null`（`actor_id` / `actor_username` 都空），用户名只落在 `detail` 里，
> 因为这时账号还没验证通过、不该拿它当「谁做的」。`auth.logout_all` / `user.force_logout` / `auth.login`
> 记的是真 actor。

## 隐私红线（写埋点前必看）

**绝不写进 detail：**

- 密码明文或哈希；
- 上游密钥（`aihubmix_api_key`）；
- 自定义请求头的**值**；
- 用户密钥明文。

设置类操作只记「改了哪些字段名」。审计表是给多人查/导出/备份的，
一旦密钥落进去，等于凭空多了一个长期留存的泄露面。

## 表结构

`relay_audit_log` 的列（`actor_id` / `actor_username` 快照、`target_type` / `target_id`、
`detail`、`client_ip`）和索引见 [ref/schema.md](ref/schema.md)。这里只记**写入时的归一化行为**
（`lib/audit.ts`）：

- `detail` 序列化失败（循环引用等）落 `null`，整条日志照样写；
- `detail` 为 `{}` 或空串也落 `null`；
- `target_id` 超过 **200 字符**截断（`MAX_TARGET_ID_CHARS`），空串落 `null`；
- `target_type` / `actor_username` 空串或纯空白落 `null`。

RLS 开启、零 policy：只有服务端 service_role 能读写。

保留策略：默认不自动删。需要的话在 Supabase 配定时任务：

```sql
delete from public.relay_audit_log where created_at < now() - interval '180 days';
```

## 查询接口

```
GET /api/admin/audit?limit=50&offset=0&action=user.ban
→ { total: number, rows: [{ id, created_at, actor_id, actor_username,
     action, target_type, target_id, detail, client_ip }] }
```

- `limit` 1–200（默认 50，越界钳到边界，非整数 400）；
- `offset` >= 0（默认 0，负数钳 0，非整数 400）；
- `action` 只接受 `lib/audit.ts` 的 `AUDIT_ACTIONS` 白名单，其余 400（**不是静默忽略**：
  白名单外的值会让调用方以为筛成功了、实际拿到全量所以直接拒绝）；不传 / 空串 = 不过滤；
- 排序 `created_at desc, id desc`，同一秒内的记录靠自增 id 保证翻页不重不漏；
- `total`（`count: "exact", head: true`）与行查询使用**同一个** action 过滤，否则筛选后的 total 会按全表算；
- 行是表字段原样（snake_case），不做字段改名映射；
- 没配 Supabase（`statsEnabled()` 为 false）时返回 stats disabled，不查表。

界面上：`/admin` 的「审计」Tab 按 50 条一页往后 append（「加载更多」），
筛选下拉的选项来自 `AUDIT_ACTION_LABELS`，所以那份表漏一项 = 那个动作筛不出来。

## 加新动作的流程

1. 在 `src/lib/audit.ts` 的 `AuditAction` 和 `AUDIT_ACTIONS` 里各加一项（两处必须同步）；
2. 在业务成功的分支里调 `logAudit`（传 `req` 以记录来源 IP）；
3. 在 `src/app/admin/pageScript.ts` 的 `AUDIT_ACTION_LABELS` 加中文名；
4. 更新本文件的动作表。

> `tests/audit.test.ts` 只钉住「白名单能识别、未知动作拒绝、无重复项」，
> **它不会发现「漏加某个动作」**——所以第 1、3、4 步只能人工同步。
> 加完建议在 `src/` 里搜一遍 `logAudit({` 数一下调用点的 action 集合。
