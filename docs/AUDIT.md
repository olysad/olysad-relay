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

| 动作 | 触发点 | detail 里放什么 |
| --- | --- | --- |
| `auth.login` | 登录成功 | 无 |
| `auth.login_failed` | 登录失败 | 用户名（**不含密码**） |
| `auth.logout_all` | 用户「退出所有设备」 | 无 |
| `user.create` | 管理员建号 | 用户名、角色、初始额度 |
| `user.password` | 改密码 | 用户名 +「已修改」 |
| `user.role` | 改角色 | 前后角色 |
| `user.ban` / `user.unban` | 封禁 / 解封 | 前后状态 |
| `user.limit` | 改限额 | 前后额度 |
| `user.delete` | 删号 | 被删用户名、角色 |
| `user.force_logout` | 管理员强制下线 | 目标用户 |
| `settings.update` | 改站点设置 | **只记改了哪些字段名** |
| `pricing.upsert` / `pricing.delete` | 改 / 删模型单价 | 模型名、价格 |
| `pricing.sync` | 应用费率刷新 | 应用数量、模式 |
| `billing.charge` / `billing.delete` | 调整 / 撤回充值 | 金额 / 流水 id、备注 |
| `afdian.order_created` | 用户创建充值订单（爱发电） | 订单号、目标额度、服务费、应付人民币、汇率快照 |
| `afdian.order_credited` | 充值入账（查单确认 / 取消或删除时发现已付款） | 订单号、实付、到账额度、爱发电单号 |
| `afdian.order_cancelled` | 用户取消充值订单 | 订单号、目标额度、应付人民币 |
| `afdian.order_deleted` | 用户删除充值订单 | 订单号、删除前状态、目标额度、应付人民币 |

> 管理动作的 actor 是管理员；`afdian.*` 这几个是**用户自己**的充值动作，
> actor 记的是下单人（`target_type = afdian_order`、`target_id` 是 relay 订单号），
> 管理员在审计 Tab 里也能按这些动作筛出来。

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
  target_type text, target_id text,
  detail text,                            -- JSON 字符串，超 4000 字符截断
  client_ip text
)
```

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
- `action` 只接受 `lib/audit.ts` 的 `AUDIT_ACTIONS` 白名单，其余 400；
- 排序 `created_at desc, id desc`，同一秒内的记录靠自增 id 保证翻页不重不漏；
- `total` 与行查询使用**同一个** action 过滤，否则筛选后的 total 会按全表算。

## 加新动作的流程

1. 在 `src/lib/audit.ts` 的 `AuditAction` 和 `AUDIT_ACTIONS` 里各加一项（两处必须同步）；
2. 在业务成功的分支里调 `logAudit`（传 `req` 以记录来源 IP）；
3. 在 `src/app/admin/pageScript.ts` 的 `AUDIT_ACTION_LABELS` 加中文名；
4. 更新本文件的动作表。
