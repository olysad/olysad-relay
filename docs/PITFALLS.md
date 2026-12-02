# 踩过的坑

> 每条都是真踩过的，不是理论风险。**动手改相关代码前先扫一眼这里**，
> 能省掉一次线上翻车。

**鉴权判断错字段 = 全站放行（2026-12-01 真实踩过）**。`requireApiAdmin` 返回
`{ user, error }` 时，非管理员分支 `user` 有值；所有接口写 `if (!user) return error!`，
条件不成立 → 403 被丢掉 → 普通用户能读改管理员设置、能改充值额。16 个接口都是这个写法。
现在 `AuthResult` 是判别联合，`if (error) return error;` 是唯一正确写法，写错编译不过。

**页面关了不等于功能关了**。关闭注册时先改了 `/register` 页面成提示页，
但 `POST /api/auth/register` 一行没动，直接 `curl` 还是能自助注册。功能开关要落在接口上。

**本地跑服务会连生产数据库（2026-12-01 真实踩过）**。`.env.local` 里的
`SUPABASE_URL` 指向的就是线上那个 Supabase 库——本地起 `next start` 既是「测试」，
也是在**直接操作生产数据**。那次本地服务把上游密钥用本地的 `SETTINGS_SECRET`
加密写进了线上库，部署后线上用另一个 `SETTINGS_SECRET` 就解不开了，
表现是管理面板显示上游密钥「未配置」、账单查不出来。
**两个防护**：

- 本地 `.env.local` 的 `SESSION_SECRET` / `SETTINGS_SECRET` 要与线上一字不差，
  否则加解密对不上（或者干脆别在本地读写 `relay_settings`）；
- 真要隔离就另建一个 Supabase 测试项目，别拿生产库练手。

**Vercel Hobby 函数上限 5 分钟**（官方文档写明 300 秒）。正常 LLM 调用远到不了，但如果接了特别慢的模型要留意。

**流式调用的统计要兜底**。上游 SSE 有时在最后几个分片里带 `usage`，有时压根不带
（实测 `claude-sonnet-5-5` 就不带）。所以：

1. 转发时给流式请求补 `stream_options.include_usage: true`（客户端自己传了就不动），
   让上游把 usage 回出来，token 才统计得到；
2. `src/lib/stream.ts` 用 `tee()` 复制一条流旁路嗅探，不影响返回给客户端的字节流；
3. **不管有没有嗅到 usage 都记一行**——拿不到就只留空 token，绝不能整条丢掉，
   否则那次调用会在控制台上凭空消失（这个坑真踩过）；
4. 写库放在 Next 的 `after()` 里，响应（含流）结束后还能跑完，不被 Vercel 提前掐掉。

**写库失败不能影响转发**。`recordUsage` 全包了 try/catch，Supabase 挂了最多丢统计，不会让请求失败。

**同类查询写两遍 = 迟早漏一处（2026-12 真实踩过）**。给「用量限额」写
`spentByUser` 时，按用户查密钥 id 的 SQL 又在 `quota.ts` 里写了一版——
`usage.ts` 的 `buildScope` 早就有一份一模一样的。两份都在就得同步改，
漏一处就是「用量页看到的是自己的、限额算的是别人的」。现在收归 `keys.ts` 的 `keyIdsOfUser`。
**判断逻辑同理**：`spent >= limit` 一度在三个地方各写一遍，现在只有 `quota.ts` 的 `isOverLimit`。

**PostgREST 不翻页会静默截断（这个是拿钱做判断，尤其危险）**。`quota.ts` 第一版用
`.limit(50_000)` 一次取回金额求和——数据一多就少算，少算 = 让人白花超支。
现在用 `.order("id").range(from, to)` 一页页翻，`.range` 是闭区间所以 `to = from + 页大小 - 1`。
`pricing.ts` 早就因为同样的原因踩过一次（单价表 500+ 条只读到前 500）。

**自定义请求头曾经明文落库（2026-12 真实踩过）**。`settings.ts` 只对白名单里的键加密，
新加的「请求头」键没登记进去，JSON 里全是密钥却按明文存了。同一个坑还导致一次奇怪的 bug：
测试时手工按加密格式写入，读取时却按明文解析，最后上游收到一个叫 `v1` 的头（密文的第一段）。
**新增设置项时，先想清楚它要不要加密、要不要登记进 `SECRET_KEYS`。**

**「待定」永远挂着 = 结算逻辑漏了一类记录（2026-12 真实踩过）**。控制台有 5 条记录一直显示「待定」，
查库发现是 `status=200` 但 token 全是空的。原因是两处筛选各管一半：
`settleFailed` 只处理 `status >= 400`，`loadPending` 只处理**有 token** 的——
两边都不认「成功但没 token」，这些记录就成了永久孤儿，还把「+N 待定」计数撑高。
**定这类规则时要反问一句：两个分支的并集覆盖了所有记录吗？** 现在合到 `settleFailed` 里统一收口。

**点了没反应 ≠ 按钮坏了，可能是在等上游（2026-12 真实踩过）**。改限额要查上游算余额，
`fetchUsage` 默认超时 20 秒。那 20 秒里按钮只是变灰、文字不变，人的判断就是「没反应」。
两件事都要做：**给慢操作设可见的进行中状态**，以及**别让非关键的外部查询拖住主流程**
（超时 → 按「未知」处理，让人先拿到结果）。

**`AbortSignal.timeout` 不等于请求立刻结束**。它只保证「我们不再等了」，
底层 socket 的收尾（尤其建连卡死时）仍可能拖住事件循环，外面测出来照样慢好几秒。
要真正掐时间，得**同时**把超时传进 `fetch` 和在外面 race 一个硬时限。
另外 `Promise.race` 里那个 `setTimeout` 用完记得 `clearTimeout`，不然请求一多就攒一堆待触发定时器。

**Route Handler 里不能引用 `react-dom/server`（2026-12 真实踩过）**。想在 `[...path]/route.ts`
里渲染一个 React 组件当 404 页面，写了 `renderToStaticMarkup`，`next build` 直接拒绝：

```
You're importing a component that imports react-dom/server.
```

`tsc --noEmit` 不报错，**只有 build 才会拦**——所以改完路由一定要跑一次 `pnpm build`，
别只看类型检查过了就放心。解决办法：把页面内容抽成纯字符串
（`src/app/_components/notFoundPage.ts`），组件和 route handler 各取所需。

**重命名路径后记得重新核对相对导入**。`notFoundPage.ts` 建在 `_components/` 里，
却写了 `from "./_components/styles"`，编译报 `Module not found`。
移动文件时，`./x` 和 `../x` 这种相对导入最容易出错，而且报错信息指向的是**引用方**不是定义方，
要按 import trace 往上找。

**别在 Next.js Route Handler 里指望「头名严格区分大小写」**。`Request.headers` 是标准 `Headers`，
会把头名归一化成小写、同名头合并成 `"a, b"`（`Authorization` 也被归一化成小写 `authorization`）；
原始头名只在 undici 的 `#private` 字段里，
没有公开访问器。想做「只认一种写法」只能靠「**只有这一条路**」（现在是 `Authorization`），
而不是靠大小写比较——后者在运行时根本做不到。

**Supabase 免费项目 7 天不活动会暂停**。只要还在调 relay 就不会触发；长期不用的话被暂停了，要在控制台里点一下恢复。

**免费版 500MB 数据库**。一条记录大概几百字节，够存几百万次调用。`schema.sql` 末尾留了 90 天清理语句，需要的话在 Supabase 里配个定时任务。

**「拿不到用量」就是一条免费通道（2026-12-02 真实修过）**。计费链路有三个口子，共同点是
**上游已经扣钱、本地记 0**：客户端传 `stream_options: {}` 阻止注入 `include_usage`；
catch-all 转发 `/v1/messages` 时只认 OpenAI 的 token 字段；客户端中途断开拿不到末帧 usage。
现在分别是：服务端强制 `include_usage`、多格式解析、无 token 时写 `estimated_usd` 占限额。
**定这类规则时默认客户端参数不可信**，计费开关不能放在调用方手里。

**删密钥会清零已花额度（2026-12-02 真实修过）**。`relay_usage.key_id` 是 `on delete set null`，
限额又按「现存 key 的金额」求和——用户到限后删一把、建一把，已花归零，可以无限刷。
金额必须记在**账号**上（`user_id`），不能只记在密钥上；密钥是入口，不是归属。

**同一份数据既给页面展示又拿来算钱（2026-12-02 真实修过）**。`loadLedger()` 又给列表又求和，
而且 `limit(100)` 只取最早 100 条：第 101 笔充值起完全不计入充值额，余额和总额校核一起错。
展示要分页/截断，**金额合计必须单独全量求和**，两个用途拆成两个函数。

**分页结束条件别用「这一页不满一页」（2026-12-02 修过）**。`rows.length < PAGE_SIZE` 看起来
能判断到底，但 PostgREST 的 max-rows 一旦比 PAGE_SIZE 小，第一页就「不满」，剩下的静默丢掉。
正确写法是「取到空页才停」；反正只多一次查询。

**`schema.sql` 和迁移会漂移，新库照 README 建完直接 500（2026-12-02 发现）**。封禁功能在
`migrations/20261205` 给 `relay_users` 加了 `status`，但全量 `schema.sql` 没同步，而
`users.ts` 的每条查询都 select 它。新库只跑 `schema.sql` 就没有这一列，登录/会话全挂。
**加列时两处一起改**：迁移管老库，schema 管新库，缺一不可。
