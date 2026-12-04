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

`AuditAction` / `AUDIT_ACTIONS`（`src/lib/audit.ts`）一共 **21 个**动作，与下表一一对应。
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

> `pricing.sync` 有一条例外：**`applied === 0` 时不写审计**（没有任何写入，不算一次「应用费率」）。
>
> `billing.charge` 的 `set` 模式还有一个静默分支：目标值和当前充值额差 < **0.0001** 时
> 直接返回 `{ok:true, changed:false}`，**不写流水、也不写审计**。
>
> 管理动作的 actor 是管理员；`afdian.*` 这几个是**用户自己**的充值动作，
> actor 记的是下单人（`target_type = afdian_order`、`target_id` 是 relay 订单号），
> 管理员在审计 Tab 里也能按这些动作筛出来。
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

```sql
relay_audit_log (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  actor_id bigint, actor_username text,  -- username 是快照，账号删了也认得出
  action text not null,
  target_type text, target_id text,       -- target_id 是 text，兼容非数字（模型名 / 订单号）
  detail text,                            -- JSON 字符串，超 4000 字符截断（MAX_DETAIL_CHARS）
  client_ip text
)
```

截断/归一化的实际行为（`lib/audit.ts`）：
- `detail` 序列化失败（循环引用等）落 `null`，整条日志照样写；
- `detail` 为 `{}` 或空串也落 `null`；
- `target_id` 超过 **200 字符**截断（`MAX_TARGET_ID_CHARS`），空串落 `null`；
- `target_type` / `actor_username` 空串或纯空白落 `null`。

两个索引：`created_at desc`、`(action, created_at desc)`。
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
