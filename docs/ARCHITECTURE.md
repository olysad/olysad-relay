# 架构与代码组织

> 这份文档讲**代码怎么摆、模块之间什么关系、为什么这么切**。
> 面向改代码的人。功能说明见 [WEB.md](WEB.md)，计费见 [BILLING.md](BILLING.md)。

## 目录结构

```
src/
├── app/
│   ├── [...path]/route.ts          # 核心：转发 + 鉴权 + 记录（计量只依赖 trackCall）
│   ├── page.tsx                    # 首页（调用示例 / 登录引导）
│   ├── layout.tsx                  # 根布局（套站点外壳）
│   ├── login/page.tsx              # 登录
│   ├── register/page.tsx           # 注册已关闭的说明页
│   ├── console/page.tsx            # 控制台：管自己的密钥
│   ├── orders/page.tsx             # 我的订单：爱发电充值（建单 / 付款引导弹窗 / 查单入账 / 取消 / 删除）
│   ├── dashboard/                  # 用量信息
│   │   ├── page.tsx                # 概览（卡片 + 图表 + 最近调用）
│   │   ├── calls/page.tsx          # 记录页（分页 + 筛选）
│   │   ├── (pricing 已并入 /admin，2026-12 删除)
│   │   ├── KeyFilter.tsx           # 密钥筛选器（模态下拉）
│   │   ├── Charts.tsx              # 每日 / 按模型图表
│   │   └── styles.ts               # 共用内联样式
│   ├── admin/page.tsx              # 管理面板（仅 admin）：账单 / 密钥 / 用户
│   ├── not-found.tsx               # 404 页（页面级；内容来自 _components/notFoundPage.ts）
│   ├── robots.ts                   # /robots.txt（放行首页、屏蔽控制台与接口）
│   ├── icon.png                    # 512px 站点图标 → /icon.png
│   ├── apple-icon.png              # 180px，iOS 添加到主屏 → /apple-icon.png
│   ├── favicon.ico                 # 16/32/48 兜底 → /favicon.ico
│   ├── _components/                # 站点外壳、侧边栏、登录表单、404 页面内容
│   └── api/
│       ├── auth/{login,logout,register}/  # 登录 / 退出 / 注册（恒 403）
│       ├── me/                     # 当前用户
│       ├── keys/                   # 密钥增删改查
│       ├── stats/ calls/           # 用量统计与明细（支持 ?key_id=）
│       ├── billing/ pricing/       # 账单（全限 admin）、单价（改操作限 admin）
│       ├── balance/                 # 免登录查账号余额 + 这把 key 的用量（只认 Authorization: Bearer）
│       ├── pay/afdian/             # 爱发电充值：报价 / 建单 / 列表 / 查单入账 / 取消 / 删除
│       ├── admin/{settings,users,audit,afdian,pricing}/  # 站点设置 / 用户管理 / 审计 / 充值配置 / 单价同步（仅 admin）
│       └── ping/                   # 自检
└── lib/
    ├── types.ts      # 共享类型（User / Role / SessionUser）—— 谁都不依赖谁
    ├── config.ts     # 部署配置集中读取（上游地址、Supabase）
    ├── auth.ts       # 密码哈希 + 会话签发校验（只依赖 config/types）
    ├── users.ts      # relay_users 表读写（依赖 auth 的哈希、userStatus 的状态规则）
    ├── userStatus.ts # 账号状态：isBanned / toStatus（纯函数，只依赖 types）
    ├── session.ts    # 会话 → 用户 编排层（auth + users），与 apiAuth 同层
    ├── apiAuth.ts    # 接口鉴权（requireApiUser / requireApiAdmin）
    ├── keys.ts       # relay_keys 表：生成 / 查找 / 停用；鉴权时连带查账号是否被封
    ├── settings.ts   # relay_settings：上游密钥（加密）、单价数据源、服务费阶梯
    ├── ratelimit.ts  # 限流：已验证密钥走数据库共享计数，攻击面路径用进程内
    ├── audit.ts      # 管理操作审计（旁路写 relay_audit_log，失败不影响业务）
    ├── billing.ts    # 账单流水（展示用最近 100 条 / 合计用全量分页）
    ├── meter.ts      # 调用金额结算（单价优先，差值兜底；快照记一对基线；无 usage 先估算占额）
    ├── pricing.ts    # 模型单价表 + 四层匹配（同名→通配→后缀→前缀剥离）+ 按 token 算金额 + 无 usage 的粗估
    ├── priceSync.ts  # 单价自动刷新：抓数据源、解析、比对差异（从不写库）+ SSRF 校验
    ├── serviceFee.ts # 充值服务费：阶梯校验 + 分段累进计算（/orders 充值报价与后台计算器共用）
    ├── stream.ts     # 流式响应 usage 嗅探（兼容 OpenAI / Anthropic / Gemini）+ 字节计数
    ├── supabase.ts   # service_role 客户端
    ├── upstream.ts   # 查上游累计用量（账单和金额结算共用）
    ├── headers.ts    # 自定义上游请求头（多条，加密存，所有上游请求都带）
    ├── afdian.ts     # 爱发电开放 API：签名 / 查单 / 付款页 / 汇率
    ├── orderStore.ts # 充值订单：建单 / 列表 / 查单入账 / 取消 / 删除（并发与幂等核心）
    ├── clientIp.ts   # 取来源 IP（审计用，只作参考，不参与安全判断）
    ├── budget.ts     # 剩余估算余额 + 分配限额的总额校核
    ├── quota.ts      # 用量限额：判定层（按 relay_usage.user_id 求和，删 key 不清零）
    ├── selfUsage.ts  # 用量限额：展示层（给 /dashboard 的余额和百分比）
    └── usage.ts      # 记录、聚合、分页查询、按密钥查用量
supabase/schema.sql             # 建表语句（全量，新库一次建完）
supabase/migrations/            # 增量迁移，已有项目按文件名顺序执行
scripts/hash-password.mjs       # 给首个管理员手工建号时算密码哈希
```

### 管理页脚本为什么这么注入（2026-12-01 踩坑）

管理页的交互逻辑（搜索、新建账号、限额弹窗……）是一大段用 `String.raw` 写的原生 JS，
在 `src/app/admin/pageScript.ts`。注入方式踩过两次坑，**别再改回去**：

| 做法 | 结果 |
| --- | --- |
| `<script dangerouslySetInnerHTML>` 直接写在 JSX 里 | React 水合对不上 `<script>` 节点，抛 `Minified React error #418`，整页重渲染，**原生事件监听绑在旧 DOM 上，全被冲掉** |
| `next/script` 的 `<Script>{code}</Script>` | **压根不执行**。next/script 期待 `src` 外链，children 只当兜底提示 |
| text/plain 哑标签 + 客户端组件取出后插入 | 见 `src/app/admin/AdminBoot.tsx`，当前做法 |

**症状长什么样**（以后看到别奇怪）：用户列表能正常显示（那是 `fetch` + `innerHTML` 重画的），
但**搜索框打字不筛、保存按钮点了没反应、弹窗关不掉**——所有 `addEventListener` 绑定的都失效。
而且 Console 里很难看到报错（打开控制台时水合早完成了）。

这个坑是靠 `olysad-test` 仓库的端到端测试抓出来的（页面加载前就挂 `pageerror` 监听），
只靠肉眼看和 curl 是发现不了的。

### 界面文案不写死上游名字

界面、报错、提示里一律说「**上游**」，不写具体是哪家（`AIHubMix` 只出现在代码注释、
`README` 的技术说明里，解释计费特性时用）。

理由：上游是可以换的（`RELAY_TARGET` 一改就是另一家）。名字写进界面，以后换家就得
把文案翻一遍、还容易漏；界面说「上游」则永远对。

- ✅ 「上游账单」「上游密钥」「上游用量查不到」
- ❌ 「AIHubMix 账单」「AIHubMix 密钥」

> 配置键名和环境变量（`aihubmix_api_key`、`AIHUBMIX_API_KEY`、`aihubmix_billing_header`）
> 是**数据契约**，不要跟着改——改了老数据和老部署就读不出来。
> 它们是字符串标识，不显示给用户，留着不影响。

**地址也一样，不只是名字（2026-12-01 真实漏过）**。首页「调用方式」的 curl 示例
原来拼的是 `${RELAY_TARGET}`，结果**每个匿名访客都能在源码里看到上游域名**
（`api.aihubmix.com`）——这等于把「你在哪儿进的货」公开了，比名字漏在文案里更严重。
现在写死成本站自己的域名，**不读任何环境变量**：

- ❌ `curl ${RELAY_TARGET}/v1/chat/completions`（跟着配置变，换上游就跟着漏）
- ✅ `curl https://你的域名/v1/chat/completions`（写死自己的域名）

**检查口径：`grep -ri "aihubmix" src/app --include="*.tsx"` 应当只剩配置键名。**
注意 `.next` 里搜到的不算——服务端 chunk 和 API 路由本来就必须知道上游地址，
那些不发给浏览器；要看的是 `.next/static`（前端可下载的静态资源）必须干净。

### 模块之间怎么解耦

几个功能互相不 import，避免「改坏一个牵连一片」。**依赖必须单向，不能成环**——
这是硬约束，现在全图无环（改完可以直接扫 `src/lib` 的 import 关系验证）。

**账号体系（单向一条链）**

```
types.ts        ← 只放共享类型，谁都能依赖它，它不依赖任何人
   ↑  ↑
auth.ts  users.ts        auth 只管哈希/签名，users 只管表，互不认识
   ↘   ↙
session.ts       ← 唯一编排层：验签（auth）+ 查库（users）+ 比对 session_version
      ↑
apiAuth.ts       ← 接口鉴权（requireApiUser / requireApiAdmin）
```

- **`auth.ts` 不许 import `users.ts`**，**`users.ts` 不许 import `session.ts`**，方向永远朝上。
- **会话撤销是「验签 + 回库」的附加一步**：Cookie 里签了 `session_version`，
  `session.ts` 回库比对；改密 / 强制下线时 `users.ts` 把版本 +1。判定逻辑仍然只有
  `session.ts` 一处，`auth.ts` 只负责把数字签进去/取出来。
- **审计是旁路，不在任何判定链上**：路由在业务成功后调 `audit.ts`，它只写表、
  吞掉所有异常；不能让它反向被业务模块 import（否则会成环，也会诱导把审计塞进判定）。
- **账号状态抽成了独立模块 `userStatus.ts`**（2026-12-02）：转发鉴权（`keys.ts`）要判断
  「这把密钥的主人是不是被封了」，账号模块（`users.ts`）也要用同一套规则。
  一开始把函数写在 `users.ts` 里，等于让 `keys.ts` 被迫依赖账号模块——两个平行的领域
  （密钥 / 账号）在鉴权路径上直接绑死，`users.ts` 一改可能连转发一起挂。
  现在两边都只依赖 `userStatus.ts`，而它只依赖 `types.ts`（纯函数，不碰数据库）：

  ```
  keys.ts  ──┐
             ├──→ userStatus.ts ──→ types.ts
  users.ts ──┘
  ```

  **账号状态的判断全站只有 `isBanned()` 一个入口**，别在各处直接比较
  `status === "active"`：以后加限时封禁只改这一个函数，调用方全都不用动。
  `users.ts` 仍然转出一份这两个函数，老的 `import ... from "./users"` 继续可用。
- 之前 `auth.ts` 和 `users.ts` 互相 import 过一版，靠 `await import()` 延迟求值「看起来能跑」——
  但那是运行时炸弹：谁先求值决定模块初始化顺序，出问题极难查。现在是真单向。

**用量限额（判定 / 展示分开）**

```
转发路由 ──→ quota.ts（limitOfUser → spentByUser → isOverLimit）
                ↑   （直接按 relay_usage.user_id 分页求和，不经过密钥表）
                │
/dashboard ──→ selfUsage.ts（只加余额、百分比这些给人看的派生值）
/admin 改限额 ──→ budget.ts ──→ billing.ts / upstream.ts
```

- **`quota.ts` 是判定层，`selfUsage.ts` 是展示层**。后者只 import 前者，不反过来——
  「会不会被拦」永远只有一处定义，页面上看到的不可能和真实行为不一致。
- **`quota.ts` 不再依赖 `keys.ts`**（2026-12-02）：限额按记录上的 `user_id` 求和，
  跟这个人现在还有没有密钥无关。以前「先查现存 key 再按 key_id 求和」，
  删 key 会把历史金额一起抹掉。**密钥是入口，不是归属**。
- **`budget.ts` 只负责算余额和做分配校核**，不 import `quota.ts`；
  「谁分配、谁校验」是调用方的事，这样它也能被账单页直接复用。
- **`keys.ts` 是 `relay_keys` 表的唯一入口**：`keyIdsOfUser` 现在只给用量展示
  （`usage.ts` 的可见范围）用，限额判定已经不走它。
- **`headers.ts` → `settings.ts` 单向，`settings.ts` 不反向依赖**：键名在 `settings.ts` 里定义
  （它要把这个键登记进「加密存储」的白名单），`headers.ts` 反过来 import 它。
  一开始写成反向会成环，已经拆掉。

**用量与计费**

```
转发路由 ──→ usage.ts ──(动态 import)──→ meter.ts ──→ pricing.ts / upstream.ts ──→ settings.ts
账单路由 ──→ billing.ts（合计走 sumAllCharges，列表走 loadLedger）──→ upstream.ts
免登录接口 ──→ usage.ts（只调 loadKeyUsage）+ balance.ts（账号余额）
```

- **转发路由只调 `trackCall()`**，不直接碰计量模块；计量内部出错只丢金额，不影响转发和记录。
  它另外直接依赖的几项（`config` / `stream` / `keys` / `settings` / `headers` / `quota` /
  `ratelimit` / `clientIp` / `pricing`）都是只读配置或单点判定，没有横向依赖。
  **2026-12 新增了两条依赖**：`route.ts` → `_components/notFoundPage.ts`（浏览器打错网址回 404），
  以及 `route.ts` → `pricing.estimateCostUsd`（无 usage 时写 `estimated_usd` 占限额）。
  两条都是单向、无环；估算只写一列，不参与结算决策。
- **`usage.ts` 用动态 import + catch** 调 meter，meter 挂了也不影响写库。
- **账单和计量各自依赖 `upstream.ts`**，不互相 import：账单功能坏了不影响金额统计，反之亦然。
- **`meter.ts` 的结算触发点（2026-12-04 改）**：管理员账单走全量 `settleOnce()`（默认
  20 秒超时查上游）；每次调用结束走 `settleAfterCall()`，**只有本轮确实存在「匹配不上
  单价」且能参与分配（有 token 或估算）的待结算记录时**才查一次上游
  （`DEGRADED_FETCH_TIMEOUT_MS = 5 秒`，查不到就本轮不做差值分配）。有单价的正常调用
  不会多发上游请求；不再需要等管理员刷新账单才能拿到钱。
  注意这条路只在 `usage.ts` 的 `trackCall()` 里触发，触发条件是**这次调用成功、
  且有 token 或估算**（2026-12-04 复核后放宽，**不再按路径筛**）：
  `/v1/messages`、`/v1/responses` 这些有 token 的非 chat 调用同样会当场结算；
  `/v1/models` 之类既没 token 也没估算的辅助请求不参与。同一实例两次查上游至少
  间隔 30 秒（`DEGRADED_FETCH_MIN_INTERVAL_MS`），管理员账单不受冷却限制。
- **`relay_usage_snapshot` 记的是一对基线**（2026-12-04 改）：`used_usd`（上次对齐时
  上游累计花费）+ `allocated_usd`（上次对齐时本地已登记金额和）+ `baseline_initialized_at`
  （`null` = 还没对齐过，只对齐、本轮不分配）。差值预算 =
  「上游自上次对齐以来的增量」−「本地自上次对齐以来的增量」，上游历史花费不会分给新记录。
  两条基线**必须同一时刻采样**，所以初始化只由服务端做（刚查到的上游值 + 此刻本地累计），
  迁移 SQL 只加列、不填基线。读快照时**不**在 `allocated_usd` 缺列时兜底成 0
  ——那样等于静默回到旧公式。
- **单价结算完全不碰上游**：上游账单接口连不上时，配了单价的模型照样精确结算。
- **上游密钥只从 `settings.ts` 读**（数据库 + AES-256-GCM），`upstream.ts` 是唯一的出口。
- **`balance.ts` 是 `quota.ts` 的又一个调用方**（免登录余额查询走 `limitOfUser` /
  `spentByUser` / `isOverLimit`），它**不 import `usage.ts`**：余额和用量是两件事，
  `/api/balance` 在路由层把两者的结果并起来，任意一边坏了不会拖垮另一边。
  不直接调 `selfUsage.ts` 是因为那边要传 `role`，而角色和额度无关，配一个假角色回去读太别扭。

**爱发电充值（2026-12-03）**

```
/orders 页面 ──→ /api/pay/afdian/{quote,orders} ──→ orderStore.ts ──→ afdian.ts（签名 / 查单 / 付款页 / 汇率）
                                                              │            settings.ts（创作者凭据 / 服务费阶梯）
                                                              └── supabase（订单表 + 事务化入账 RPC）
/admin「收费管理」──→ settings.ts（afdian_user_id / token / 服务费阶梯）
```

- **加额度只有两个入口**：用户充值走数据库事务 `relay_afdian_credit_order`（CAS 订单 + 原子加额度），
  管理员手工分配走 `setUserLimit()`。两者互不调用；**充值不经过 `checkAllocation`**
  （先垫资、后补仓），`tests/allocation-guard.test.ts` 钉住这条边界。
- **`orderStore.ts` 是订单表的唯一读写入口**：建单 / 列表 / 查单入账 / 取消 / 删除全在这里；
  路由层只做鉴权、限流、审计。`afdian.ts` 只负责开放 API 协议细节（签名、翻页、字段归一化），不碰数据库。
- **审计是旁路**：路由在业务成功后调 `logAudit`（`afdian.order_created` / `credited` / `cancelled` / `deleted`），
  写失败不影响接口；`orderStore` 里不写审计，避免 lib 层依赖请求上下文。

**API 路由层一律很薄**：解析请求 → 调 `lib/` 里的函数 → 返回。路由里不写 SQL、
不做业务判断（比如「能不能看这个 key_id」只在 `usage.ts` 的 `buildScope` 一处判断，
「已花 >= 限额」只在 `quota.ts` 的 `isOverLimit` 一处判断）。

> 现有例外：`/api/pricing` 还直接在路由里写 SQL（早期遗留）。新代码不要再这么写。

### 已知技术债

> 这里记的是「知道不合规、但还没改」的地方，以及**想做但还没做**的改进。
> 新代码按上面的规矩来；有空时按下面写的方案逐个清掉。

**想做：管理页加个「未结算记录」自检指标**

- 为什么：2026-12 踩过一次——「成功但没 token」的记录掉进分支缝里，
  永不结算、一直挂在「待定」，是把数字算歪了才发现的。这类问题从界面上很难看出。
  2026-12-02 已经改成「无 token 先写 `estimated_usd` 占限额、参与 delta 结算」，
  2026-12-04 又改成调用结束就按需触发一次降级结算；但**模型没配单价时估算为 null**，
  这类记录只有在下一轮差值结算碰到上游增量时才会结，仍可能长期「待定」。
- 做法：管理页「上游账单」旁边显示一行「最近 7 天未结算 N 条」，
  N 超过阈值（比如 50）标红。数据直接查 `relay_usage` 里 `settled_at is null` 的行。
- 更进一步的告警：单个模型连续 N 次都没 token（说明上游这个模型不带 usage），
  也该提一句——不然每次调用都只能靠粗估占额。

**`/api/pricing` 在路由层写 SQL**（唯一一处，2026-12 记录）

- 位置：`src/app/api/pricing/route.ts`。`GET` 里直接 `adminClient().from("relay_usage")`
  查「最近 30 天用过但没配单价的模型」，`POST` / `DELETE` 里直接写 `relay_pricing`。
- 违反的规矩：「API 路由层一律很薄，不写 SQL、不做业务判断」。
- 为什么当时这么写：一期一个文件怼出来最快，后来也没被触发修改，就一直留着。
- **怎么修**（照着做就行，风险很低）：
  1. `GET` 里那段「缺单价的模型」逻辑搬进 `src/lib/pricing.ts`，导出一个
     `missingPricedModels(scope, days = 30)`；路由里只剩
     `const missing = await missingPricedModels(scoped.scope)`。
     里面要用 `usage.ts` 的 `applyUsageScope` / `scopeFilterIds`——
     **注意这会引入 pricing → usage 的依赖，要先确认不成环**
     （现在 usage 只依赖 keys/config/supabase，不会成环，但加之前扫一眼）。
  2. `POST` / `DELETE` 的插入、更新、删除搬进 `pricing.ts`（`upsertPrice` / `deletePrice`）。
  3. 改完把这条记录删掉。
- 不影响功能：这是代码组织问题，不是 bug。绕开它的调用方读到的数据是对的。

**鉴权结果用判别联合**，从类型上堵死「判断错字段就放行」：

```ts
export type AuthResult =
  | { user: User; error?: undefined }
  | { user: null; error: Response };

const { user, error } = await requireApiAdmin(req);
if (error) return error;   // ← 判 error，绝不能写 if (!user)
```

> **这条是拿血换来的**：最初 `AuthResult` 是 `{ user: User|null; error?: Response }`，
> 16 个接口都写 `if (!user) return error!`。非管理员时 `user` 有值、`error` 也有值，
> 条件不成立 → **403 被静默丢掉 → 管理员接口对普通用户一路放行**。
> 现在改成判别联合 + 管理员分支返回 `user: null`，写错会直接编译报错。
