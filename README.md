# olysad-relay

AIHubMix 反向代理，跑在 Vercel + Next.js 上。带网站账号、分用户密钥、用量统计、
**按账号计费限额**和管理控制台。

> 📋 **技术债去哪了：见 [docs/TECH-DEBT.md](docs/TECH-DEBT.md)。**
> 全项目的技术债、已知问题、待办改进都集中在那份文件里（按「钱 / 安全 / 前端 / 结构」分组，
> 每条有状态和修法）。各专题文档里的技术债只留结论 + 链接。
> **「某个问题修没修」只以 TECH-DEBT.md 为准**——以前同一件事曾在三处写了三个状态。

> **2026-12-05 站内网页对话（`/chat`）上线：登录就能聊，不产生任何密钥（初级版本）**
>
> ⚠️ **这是初级版本，功能远远不够、细节也谈不上满意。** 它解决的是「有没有入口」，
> 不是「好不好用」。已知的不足（**不要在下一版继续在这版上加功能**）：
>
> - **不支持删除单条对话**，只有「清空」（整条对话线一起清掉，无回收站）；
> - **不支持多开对话**，只有一个对话线，没有会话列表 / 新建会话；
> - **对话存在浏览器 localStorage**：换设备 / 清缓存就丢，两个标签页会互相覆盖，
>   服务端无法替用户删除——这与「凭据永不进浏览器」的边界**不一致**，以后应改成服务端建表；
> - **不支持联网搜索 / 图片 / 附件**（第一阶段有意排除）；
> - **代码不验证模型名上游是否可用**，白名单填错只会表现为「HTTP 400」。
>
> 完整清单见 [docs/CHAT-UI.md](docs/CHAT-UI.md) 的「已知问题清单」。
>
> 左侧菜单（手机上是抽屉）多了一项「**对话**」，`/chat` 是一个**纯文本**聊天框：
> 选模型 → 发消息 → 回答逐字流式出现，顶部常驻「已用 / 限额」。**所有登录用户**都能用，
> 不需要、也不会生成任何 `sk-oly-*` 密钥（身份就是登录 Cookie）。
> **第一阶段只做纯文本**：不联网搜索、不支持图片 / 多模态、无附件 / 语音 / 多会话，
> 页面上没有这些按钮也没有占位；接口**主动 400 拒绝**这类请求（`tools` / `search` 等字段出现即拒），
> 不透传给上游让它自己报错——否则上游报错之前已经记了一笔调用。
>
> **和 API 走同一份计费代码**：转发逻辑已从 `[...path]/route.ts` 抽成 `src/lib/forward.ts`，
> `/v1/*`（认密钥）和 `/api/chat`（认 Cookie）是**两个入口、一份实现**，
> 限流 / 额度闸门 / 记账 / SSE usage 嗅探全在 `forward()` 里，网页版**没有任何单独的计费口径**。
>
> **几件必须知道的事**：
>
> 1. **模型白名单是成本闸门，不是体验取舍**：查不到单价的模型在限额上等于免费，
>    所以网页入口只放行管理员配过的一批。没配过时用**代码里的试点默认名单（18 个）**，
>    管理员在 `/admin` →「网站设置」配过之后以库里为准。**名单为空 = 整个对话不可用（503）**。
>
>    🚨 **但这 18 个名字没有对上游验证过**：上线当天实测 `deepseek-v4-flash` 返回 **400**。
>    原因是 `relay_pricing`（单价表）从 llm24.net 人工抄的，**不是上游的模型列表**——
>    「单价表里有价」只证明我们会算这个模型的钱，没证明上游肯给我们这个模型。
>    历史记录里上游真正成功过的只有 `claude-sonnet-5-5` / `gpt-4o-mini` / `gemini-4-hydrogen`。
>    **管理员必须先对着上游真实可用的名字重配白名单**，否则用户只会看到「HTTP 400」。
>    细节见 [docs/CHAT-UI.md](docs/CHAT-UI.md) 的「模型名的可信度」。
> 2. **`web_models: []` 会被 400 拒掉**：`setWebModelWhitelist([])` 的语义是「删配置 →
>    回退默认名单 → 对话重新打开」，和「清空 = 关闭」的直觉正好相反。真要关闭就配一个
>    不会命中的模型名（如 `__disabled__`），要恢复默认就**不传**这个字段。
> 3. **CSRF 四道**（Origin → Referer → Sec-Fetch-Site → 全无 403），只比 host 不比协议，
>    **没有新增环境变量**。会话 Cookie 是 `SameSite=Lax`（`auth.ts:201,213`），
>    但 Lax 挡不住同站子域和插件，所以这道不能省。
> 4. **用量归属**：网页版记录 `user_id` 正常写、**`key_id` 为 null**。控制台筛选器新增
>    「网页版（无密钥）」一档（`?source=web`）。⚠️ 上线当天就在这踩了一个**越权**：
>    线上 64 条全局令牌时代的老记录也是 `key_id is null`，普通用户只按 `key_id is null` 筛
>    会看到别人的记录——现在普通用户是「`is null` **AND** `user_id`」复合过滤，管理员不加。
> 5. **顺手修的两个统计 bug**：① 用量的 `.limit(5000)` 被 PostgREST 的 max-rows 静默砍到 1000 行，
>    改成翻页到底（`fetchStatsRows`）；② `applyUsageScope` 原来挂完一个条件就 return，
>    没法叠第二个条件，改成在主条件的返回值上继续挂。
>
> **升级须知**：**没有迁移、没有 schema 改动、没有新增环境变量**，直接部署即可。
> 部署后建议核对：`GET /api/me/models` 回的 `open` 是否为 `true`；在 `/chat` 发一句话，
> 去 `/dashboard` 选「网页版（无密钥）」能不能看到这条记录。
> 设计取舍、被否掉的方案、坑在哪：**[docs/CHAT-UI.md](docs/CHAT-UI.md)**；
> 用户视角的页面说明：[docs/WEB.md](docs/WEB.md)；用量归属与筛选：[docs/QUOTA.md](docs/QUOTA.md)；
> 安全：[docs/SECURITY.md](docs/SECURITY.md) 的「`/api/chat` 的 CSRF 防线」；
> 踩过的坑：[docs/PITFALLS.md](docs/PITFALLS.md)。

> **2026-12-04 计费事故：差值把上游历史花费分给了新调用（已修，升级必须先跑迁移）**
>
> 上游只给「整站累计花费」，本地用它减「已登记金额」来估算没配单价的调用。问题是两个数
> **起点不同**：上游从开号就在累计，本地 `relay_usage` 只从 2026-12-01 开始记账，
> 于是本地开始记账之前的历史花费永远落在差值里。**实测 4 条真实合计约 $0.11 的调用，
> 被均分成每条 $3.782098、合计 $15.128392**——用户账上一秒多出十几美元、限额被打爆。
>
> **修了什么**：
>
> 1. **快照从单个绝对值改成一对基线**：`used_usd`（上次对齐时上游累计）+
>    `allocated_usd`（上次对齐时本地已登记金额和）+ `baseline_initialized_at`
>    （是否对齐过）。预算改成两边**增量之差**：
>    `(used_now − used_usd) − (allocated_now − allocated_usd)`，上游历史花费在基线里
>    被扣掉；未初始化时把两条基线**同一时刻**对齐（上游值用刚查到的）、本轮不分配。
>    **两条基线必须同刻采样**：迁移 SQL 拿不到上游当前值，所以初始化只由服务端做。
>    **读快照时缺列不兜底**——静默回到旧公式正是事故来源，现在直接报错、本轮不结算。
> 2. **调用结束就尝试结算没配单价的记录**：只要本轮有「匹配不上单价」且**能参与分配**
>    （有 token 或估算）的待结算记录，就在 `after()` 里查一次上游（**5 秒短超时**），
>    查不到本轮不做差值分配、下一轮再试；不再干等管理员刷新账单。触发**不按路径筛**
>    （`/v1/messages` 等有 token 的非 chat 调用同样享受），同一实例两次查上游至少隔
>    **30 秒**，避免一条挂住的记录让每笔调用都打上游。有单价的正常调用仍然完全不碰上游。
> 3. **delta 分配从按条数均分改成按 token 占比**，单条上限 **$2**；超过上限的部分
>    **本轮直接丢弃、不写进任何记录**（宁可少记，也不给单条一个离谱金额）。
>    没有 token 但有估算的记录按估算折算权重参与，不会被白白丢掉。
> 4. **单价匹配新增第四层「前缀剥离」**：`google-vertex/gemini-4-hydrogen` 能命中
>    表里的 `gemini-4-hydrogen`，不再因为认不出模型名而退回差值。
>
> **升级须知（顺序不能反）**：先跑迁移
> `supabase/migrations/20261212_usage_snapshot_baseline.sql`，**再部署代码**。
> 代码会读写 `allocated_usd` / `baseline_initialized_at`，列不存在时结算直接报错
> （不会静默回到旧公式——那正是事故来源）。**如果库里还有事故误记的 delta 金额，
> 先把那些金额修回真实值，再把快照的 `baseline_initialized_at` 置回 null**
> （或按新的 `sum(cost_usd)` 直接对齐基线）：人工改金额会让「本地已登记增量」对不上，
> 不重对齐就会被下一轮当成「本地少记了」再分配出去。
> 细节见 [docs/BILLING.md](docs/BILLING.md) 与 [docs/PITFALLS.md](docs/PITFALLS.md)。
> 文档技术说明里可以提上游真名，但**界面、报错、提示里一律说「上游」**，规则见
> [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#界面文案不写死上游名字)。

> **2026-12-04 前置 Cloudflare 后登录 IP 限流失效（已修，需要你去后台配一次）**
>
> 用户给站点前置了 Cloudflare。取 IP 的代码没动、仍取 `X-Forwarded-For` 第一段，
> 前置 CF 后那段变成 **CF 节点 IP**：实测同一台机器的两次请求被记成 `162.158.14.22` 和
> `162.158.19.23` 两个节点，**登录 IP 桶被摊成无数个桶，IP 限流彻底失效**——
> 而且完全静默，限流照样回 200，审计里的来源 IP 也全部失真，是人工翻日志才发现的。
>
> **改了什么**：
>
> 1. **「信哪个头」改成由配置声明**，不再由代码猜。库里新增 `ip_trust_mode`：
>    `cloudflare` / `vercel` / `direct` / `none`，**未配置 = `none`**（fail-closed，IP 桶关闭）。
>    三种模式分别信任 `CF-Connecting-IP` / `X-Forwarded-For` 首段 / 谁都不信。
> 2. **新增共享密钥 `origin_verify_key`**（加密存储）：`cloudflare` 模式下只有 CF 注入的
>    `X-Relay-Origin-Key` 与它一致才认 `CF-Connecting-IP`，否则当作「没走 CF」退回 XFF
>    ——挡住「绕开 CF 直连、自己伪造 CF 头」。
> 3. **拿不到可信 IP 就返回 `null`**，登录限流退化成**只按用户名**（宁可这一半失效，不误封）。
> 4. **新增登录 IP 集中度自检**：5 分钟内单 IP 占登录请求 **> 50% 且样本 ≥ 20** 打一条
>    `[ratelimit] 登录 IP 集中度异常` 告警——这次失效完全没有信号，补一道事后发现机制。
> 5. `/api/ping` 新增 `ipTrust` 字段（只回模式字符串，**绝不回密钥**）；
>    `GET /api/admin/settings` 新增 `ip_trust: { mode, configured, origin_key_configured }`。
>
> **需要你做什么（不配 = 没修好）**：全部是**数据库配置，没有新增环境变量**，改完不用重新部署。
>
> 1. 生成密钥：`openssl rand -hex 32`（≥ 8 位、不含空白，否则 400；**只用 ASCII**）。
> 2. CF 控制台 → **Rules → Transform Rules** → 选 **`Modify Request Header`**
>    （⚠️ **别选 `Remove HTTP header from request`**，那是删头的模板，配完不生效）→ 建规则：
>    - If incoming requests match：**All incoming requests**（或 Custom filter 里
>      `Hostname equals <你的域名>`；两种都行，前者覆盖更全）
>    - Then → Modify request header → Operation **`Set static`**
>      → Header name `X-Relay-Origin-Key` → Value 填第 1 步那串
>    - `Place at` 选一个（必填，不填存不下）
>    - **最后一定要点 Deploy / 保存并部署**——Transform Rules 是「保存」和「部署」两步，
>      只保存不部署不生效，这是最常见的坑。
> 3. 写入后台配置。**2026-12-04 起有界面了**：登录 `/admin` →「网站设置」Tab →
>    「可信客户端 IP」小节，下拉选 `cloudflare`、密钥框粘贴第 1 步那串，分别点保存。
>    界面直接显示当前生效模式、共享密钥配没配；**选了 cloudflare 却没配密钥会当场报警**。
>
>    命令行方式仍然可用（应急 / 脚本化时用）：
>
>    ```bash
>    # 先在浏览器登录 /admin，从开发者工具复制 relay_session Cookie
>    curl -X POST https://<你的域名>/api/admin/settings \
>      -H "Cookie: relay_session=<你的会话>" \
>      -H "Content-Type: application/json" \
>      -d '{"ip_trust_mode":"cloudflare","origin_verify_key":"<第 1 步那串>"}'
>    ```
>
>    也可以在能连库的环境里调 `setIpTrustMode()` + `setOriginVerifyKey()` 直接写
>    （密钥会自动加密；**不要手写 SQL 贴明文**，那样 `getSecret` 解不开，等于没配）。
>
> > ⚠️ **两项必须一起配**。只设 `ip_trust_mode=cloudflare` 而不配密钥，
> > 代码无法区分真假 CF 头，会按「密钥没配 → 退回 XFF 首段」= CF 节点 IP = **原来的 bug 原样回来**，
> > 同样静默。这是有意的降级（不把 IP 限流整个关掉），但对前置了 CF 的部署就等于没修。
> > 配完请核对 `origin_key_configured` 是 `true`。
>
> **怎么验证**：
>
> ```bash
> curl -s https://<你的域名>/api/ping       # 期望 "ipTrust":"cloudflare"（回 "none" = 没配 / 配错 / 读配置失败）
> # 管理员身份：期望 "mode":"cloudflare","configured":true,"origin_key_configured":true
> # 同一台机器连登几次，审计 / 用量里的 client_ip 应当是同一个 IP，而不是 162.158.x.x
> ```
>
> > **2026-12-04 生产已验证**：按上面配完后，同一台机器连续 5 次登录，审计里
> > `client_ip` 全部稳定为同一个真实出口 IP（`120.227.33.72`，不再是 CF 节点地址），
> > IP 限流恢复工作。**注意规则保存后 CF 边缘节点同步需要几分钟**，刚配完可能还延用旧的
> > 降级行为，等一会儿再测，别急着判定失败。
>
> **如实提醒**：① 配置有 **60 秒缓存**，其它实例最坏 60 秒后才生效；
> ② 数据库抖动时 `getIpTrustMode()` 读库失败、不回落旧缓存 → 当 `none` → **IP 桶临时关闭**
> （方向是「失效」不是「误封」，但确实存在）；③ 集中度告警是**事后发现**，且采样是进程内的，
> **Vercel 多实例下触发率偏低，只能当弱信号**——判断 IP 是否正常以审计里 `client_ip` 是否稳定为准。
>
> **没有迁移、没有 schema 改动**（`relay_settings` 是现成的 key/value 表），直接部署即可。
> 细节见 [docs/SECURITY.md](docs/SECURITY.md) 的「可信客户端 IP」和
> [docs/PITFALLS.md](docs/PITFALLS.md) 的「CDN 前置后按首段取 IP」。

> **2026-12-03 被爆破了一轮（已处置，零成功）**
>
> 一个湖南联通家宽 IP（`42.48.78.159`）拿通用用户名轮着刷 `/api/auth/login`，
> 17 分钟 **1421 次**失败。**全部失败**，`auth.login` 成功记录里没有它任何一条。
>
> **暴露的问题**：原登录限流只按用户名（20 次/5 分钟），而它每个名字只试几次，
> 1421 次里没有一个用户名到 20 次——**限流一次没触发**。按用户名限流挡的是
> 「盯住一个人猛打」，挡不住「一个人换着名字扫」。
>
> **处置**：登录限流改成**用户名 + IP 双桶**，且计数走**数据库共享**（第一版用进程内
> `Map`，被 Vercel 多实例摊薄、实测没拦住，见 [PITFALLS](docs/PITFALLS.md)）。
> 另在 Vercel 防火墙封了这个 IP（Hobby 免费版支持，最多 10 条）。
> （**注**：IP 桶「取哪个头」的口径 2026-12-04 又改了一次——改成按 `ip_trust_mode` 声明，
> 见上面最新那条。）
>
> **别过度解读**：首页 curl 示例就写着域名，扫全网的机器人撞上来很正常；
> 字典里的 `olysad-relay` / `olysad` 就是**域名本身**拆出来的，不需要看代码。
> 细节见 [docs/SECURITY.md](docs/SECURITY.md) 的限流章节。

> **2026-12-03 爱发电充值 V1（已实施，真实支付已验证）**
>
> 用户自助充值上线：`/orders` 输入**目标美元本金** → 页面实时报价（服务费 + 应付人民币）→
> 跳爱发电付款页（应付人民币 + 归户码已预填）→ 回来点「我已支付」→ 服务端调开放 API 查单确认后入账。
> **V1 不做 Webhook**（未认证创作者配不了），改成用户手动触发查单；
> **取消订单先查单，只有未支付能取消**（已支付的会先入账）。
>
> **真实支付已验证（2026-12-03）**：`test` 账号充 $1 → 应付 ¥7.33（10% 服务费 + 汇率 6.6605）
> → 真实付款 → 点「我已支付」查单入账 → 订单 `credited`、到账 $1.0000、限额 $0 → $1，无重复入账。
>
> **订单管理（2026-12-03 加）**：建单后当前页先弹付款引导模态（「稍等，正在为您创建订单…」），
> 用户点「去这里付款」才在新窗口打开付款页，从爱发电切回来一眼能看到「我已付款」按钮。
> 订单可取消（保留为 `cancelled` 记录）或删除（删除前先查单，已付款的会先入账、不能删）；
> `credited` 不可删。建单 / 入账 / 取消 / 删除都写审计（`afdian.*`，管理页「审计」Tab 可筛）。
>
> **充值口径（2026-12-03 定）**：目标本金 USD → 服务费（后台「收费管理」分段累进阶梯，
> 默认 0 起 10%、$10 起 8%、$30 起 5%）→ 总美元 × 下单时汇率 = **应付人民币**；
> 到账 = 目标本金，用户改付款金额则按「实付/应付」比例折算（向下取整，不超过本金）。
> 报价走 `GET /api/pay/afdian/quote`，与建单用同一套计算。
>
> **配置零新增环境变量**：创作者 `user_id` / API Token / 启用开关全部存 `relay_settings`，
> 在 `/admin` →「收费管理」→「爱发电充值」里配（Token 加密落库、后台只回打码），
> 改完立即生效，不用重新部署；服务费阶梯也在「收费管理」里改，保存后立刻影响新报价。
>
> 迁移 `20261210_afdian_orders.sql`（订单表 + 原子加额度 / **事务化入账** RPC）和
> `20261211_afdian_usd_amount.sql`（`usd_amount` / `fee_usd` 两列 + 旧单回填）要**按顺序先跑、再部署**。
> 入账「订单置 credited + 加额度」在**同一个数据库事务**里完成，失败整体回滚、重试安全（不会重复加钱）。
> 细节见「[爱发电充值](docs/AFDIAN.md)」。

> **2026-12-02 第二轮：会话撤销 / 审计 / 跨实例限流**
>
> 1. **会话可撤销**：`relay_users.session_version` 签进 Cookie，回库不一致就作废。
>    改密码会让该账号所有已登录设备立即掉线；管理员可在用户管理里「下线」，
>    用户可在控制台「退出所有设备」。不用再等 7 天自然过期。
> 2. **审计日志**：建号、改密、改角色、封禁、改限额、删号、改站点设置、调账、
>    改单价、应用费率、登录与强制下线全部留痕（表 `relay_audit_log`，
>    管理页「审计」Tab 可查）。**不记**密码、上游密钥、请求头值。
> 3. **跨实例限流**：已验证密钥的转发和 `/api/balance` 改用数据库共享计数
>    （原子 RPC），多实例不再「各数各的」。这一条上线时**登录仍在进程内计数**，
>    2026-12-03 已单独改成数据库共享（见上面爆破那条）；现在只剩**无效密钥**
>    一条路径是进程内计数（攻击面路径不写库）。可用 `RATE_LIMIT_BACKEND=memory`
>    把所有走共享计数的路径强制回内存实现。
> 4. **`/api/balance` 也查封禁**：被封账号拿密钥查余额同样 401，和转发、登录对齐。
> 5. **CI + 纯函数测试**：GitHub Actions 跑 typecheck / test / build。
>
> 迁移 `20261207` / `20261208` / `20261209` 要**先跑、再部署**，见「升级须知」。

> **2026-12-02 计费加固（六项）**
>
> 1. **删密钥不再清零已花额度**：`relay_usage` 现在记 `user_id`，限额按账号求和。
>    以前限额看 `key_id`，用户到限后删一把、建一把就能把「已花」归零继续刷。
> 2. **流式请求强制带 `stream_options.include_usage`**：客户端传 `{}` 或
>    `{"include_usage":false}` 也不能关掉，上游必须回 usage。
> 3. **usage 解析兼容三种格式**：OpenAI（`prompt_tokens`）、Anthropic
>    （`input_tokens`）、Gemini（`usageMetadata`），`/v1/messages` 等路径不再全记 0。
> 4. **没 usage 的调用先估算占额**：写 `estimated_usd`（按字节粗估 token × 单价），
>    只占限额；管理员刷新账单时用 delta 结出正式金额并清掉估算，不再「拿不到就白送」。
> 5. **充值流水合计不再截断**：列表只显示最近 100 条，余额/校核按全部流水算。
> 6. **502 不再回上游地址**；`schema.sql` 补上漏掉的 `status` 列。
>
> 迁移 `20261206_usage_user_estimate.sql` **必须先跑、再部署**，见「升级须知」。
>

> **2026-12-01 最近一次大改（五项）**
>
> 1. **鉴权头收敛**：调用方用标准 `Authorization: Bearer sk-oly-*` 带自己的密钥；
>    上游密钥仍由服务端统一配置、现场拼上，调用方带来的 `Authorization` 一律不转发。
>    后台「请求头」可配多条，加进**所有**上游请求。
>    另：**鉴权头改为标准 `Authorization`**（2026-12-01 定），自定义头 `X-Relay-Key`
>    **整个取消、不留兼容**——还用旧头的调用方会拿到 `401 {"error":"invalid or missing relay key"}`。
> 2. **账单归位**：`/api/billing` 改为**仅管理员**；`/dashboard` 顶部按角色显示
>    「管理员看全站账单 / 普通用户看自己的限额·已用·余额」。删掉了「初始充值额」。
> 3. **用量限额**：每个账号可设累计花费上限，超了回 `402` 暂停；
>    改限额时会校验「所有用户限额之和 ≤ 剩余估算余额」。详见「[用量限额](docs/QUOTA.md)」。
> 4. **取消「无限额」**：不再有「不设限额 = 不限」这一档。**留空 = $0 = 一律拦**，
>    新账号默认 $0（建号时就要定额度），**读不到限额也按 $0 拦**。
>    以前「忘了设 = 无限花」和「查库出错 = 全站放开」这两条路都堵上了。
>    升级要先跑迁移 `20261204_limit_no_unlimited.sql`，见「[升级须知](docs/QUOTA.md)」。
> 5. **免登录查余额**：`/api/usage/by-key` 更名为 `/api/balance`，并扩展成
>    **出示账号下任意一把 key 就能查这个账号的余额**（同时仍返回这把 key 自己的用量）。
>    见「[免登录查余额与用量](docs/WEB.md#免登录查余额与用量get-apibalance)」。
>
> 另：**首页的 curl 示例不再显示上游地址**（以前直接拼 `RELAY_TARGET`，把上游域名暴露给所有访客），
> 现在写死成本站域名。见「[界面文案不写死上游名字](docs/ARCHITECTURE.md#界面文案不写死上游名字)」。
>
> 更早的一次（2026-12-01 脚手架）：从「一把全局 token + 一个面板口令」改成了
> **网站账号 + 每人自己的 `sk-oly-*` 密钥**。账号由管理员开通（不开放自助注册）。

> **2026-12-01 这一轮（换鉴权头 + 安全加固）**
>
> 1. **鉴权头换成标准 `Authorization: Bearer`**：自定义头 `X-Relay-Key` 整个取消、不留兼容。
>    原因：以前要把调用方的请求头原样透传给上游，`Authorization` 被占用；现在上游密钥由服务端
>    配置、那个头不转发，正好空出来给 SDK 的标准写法用。
> 2. **转发链路加了限流**：已验证密钥 300 次/分钟、无效密钥 100 次/分钟（见「[安全与限流](docs/SECURITY.md)」）。
> 3. **登录加暴力破解防护**：20 次/5 分钟，按用户名限流。
> 4. **请求体限制 30MB**：超过回 `413`。
> 5. **`/api/ping` 不再返回上游地址**（以前把这个公开接口的响应当成「读者看不到了」，
>    实际上谁都能 curl 到）。
> 6. **修了一个记账 bug**：流式调用写库时把模型名整个丢掉了，全记成 `model=null`，
>    配额和统计按「未知模型」算——也就是算错了钱。
> 7. **`spentByUser` 加 2 秒缓存**：它每次转发前都要分页扫金额表，是最大的查询开销。
>
> ⚠️ **部署要注意**：这轮部署后，还在用 `X-Relay-Key` 的调用方会立刻 401
> （包括本机 `~/.dsh/profiles/web/cordis.patch.yml` 里的 DSH 模型配置）。
> **两边要同时换**，见上面「[部署](#部署)」的验证清单。

> **2026-11-30 状态：这个项目现在是唯一在跑的 relay。** 香港服务器已退订停用，
> 原来那台机器上的 `main.py` 已经访问不到了。
>
> 行为兼容：路径转发规则和原版一致，调用方只需改域名（鉴权头按上面那条改成 `Authorization: Bearer sk-oly-*`）。

## 文档地图

README 只讲到「怎么跑起来」。细节都在 `docs/` 里，按你要改的东西选：

| 你想干什么 | 看哪份 |
| --- | --- |
| 调 API、传图片、接入客户端 | 本文「调用方式」「传图片」 |
| 部署到 Vercel、开管理员、配域名 | 本文「部署」 |
| 改前端页面、加接口 | [docs/WEB.md](docs/WEB.md) |
| **网页对话 `/chat` 的设计与取舍** | [docs/CHAT-UI.md](docs/CHAT-UI.md)（2026-12-05 已实施，试点阶段；用户视角的页面说明在 [docs/WEB.md](docs/WEB.md)） |
| 动金额结算、单价、费率刷新 | [docs/BILLING.md](docs/BILLING.md) |
| 动用量限额 | [docs/QUOTA.md](docs/QUOTA.md) |
| 查审计日志 / 加审计动作 | [docs/AUDIT.md](docs/AUDIT.md) |
| **充值 / 订单 / 爱发电** | [docs/AFDIAN.md](docs/AFDIAN.md)（V1 已实施并实付验证） |
| **看以后想做成什么样（未实施）** | [docs/future/](docs/future/)（天一支付已放弃；兑换码规划；爱发电 Webhook 设想在 [docs/AFDIAN.md](docs/AFDIAN.md) 文末） |
| **改鉴权 / 限流 / 转发** | [docs/SECURITY.md](docs/SECURITY.md) **必读** |
| 搞懂代码结构、模块依赖 | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| **看已知技术债 / 打算重构** | [docs/ARCHITECTURE.md 的「2026-12-05 全局审查留下的技术债」](docs/ARCHITECTURE.md#2026-12-05-全局审查留下的技术债)（另有安全类在 [SECURITY.md](docs/SECURITY.md) 的已知局限、计费类在 [BILLING.md](docs/BILLING.md) 的已知局限） |
| 动手前扫一眼别踩已知的坑 | [docs/PITFALLS.md](docs/PITFALLS.md) |

## 它做什么

```
调用方 ──→ https://你的域名/v1/chat/completions
              │        header: Authorization: Bearer sk-oly-xxxx
              │
              ├─ 校验密钥（查 relay_keys，active 才放行）
              ├─ 丢掉调用方的 Authorization，换上站点后台配的上游密钥
              │  （同一个头：先拿来鉴权，鉴权完整个丢掉再换掉，不转发）
              ├─ 转发给 api.aihubmix.com
              ├─ 顺手记录：模型名、token 数、耗时、状态码、**是哪把密钥调用的**
              └─ 原样返回（流式响应也是边转边返回）

浏览器 ──→ /login → /console（管自己的密钥） / /dashboard（看用量） / /orders（爱发电充值） / /admin（管理员）
```

两个身份体系是**分开的**：

| | 网站账号 | API 密钥 |
| --- | --- | --- |
| 用途 | 登录控制台看用量、管密钥 | 调 relay 转发接口 |
| 谁来发 | **管理员**在 `/admin` 创建并分发 | 账号自己登录后在 `/console` 创建 |
| 数量 | 一人一个 | 每人最多 5 把 |
| 存储 | scrypt 哈希（不可逆，管理员也看不到明文） | sha256 哈希（明文只在创建时显示一次） |

## 已知限制

- **管理页的脚本用「哑标签 + 客户端插入」注入**，不能改成直接写 `<script>` 或 `next/script`。
  见下面「管理页脚本为什么这么注入」。
- **`vercel.app` 域名在国内会被 DNS 污染**（实测连续三次解析出三个不相关的 IP，
  `108.160.165.147` / `162.125.2.5` / `118.107.180.216`，全部不可达）。
  **必须绑自定义域名才能在国内稳定用。**
- 控制台访问用**网站账号登录**（Cookie 会话），没有面板口令。
- 侧边栏（左上角「菜单」）里有一项「首页」，所有页面都能回站点首页。
- 调用方用自己的 `sk-oly-*` 密钥，在控制台自助创建，每人最多 5 把。
- **上游密钥全站共用一把**，调用方不能自带：调用方 `Authorization` 里放的是**自己的 relay 密钥**，
  上游密钥由服务端配置并现场换上，所以调用方依然借不了道。
- **没有「无限额」账号**：以前不设限额就不限，现在一律要分配额度，否则调不动。
  代价是 Supabase 读限额出错的瞬间所有账号都会 402（刻意的取舍，见「读不到限额就一律拦」）。
- **限额依赖金额已结算**：没配单价的模型在调用结束后会当场尝试按上游增量结算
  （5 秒短超时，只在确实有未匹配单价的记录时才查）；上游计费延迟或查询失败时仍可能
  短暂「待定」，这段时间它不占限额，判断会略微宽松（宁可晚拦，不乱拦）。
  配了单价就没有这个延迟。
- **拿不到 usage 的调用按估算占额**：客户端断开、上游不回 usage 时，按
  请求/响应字节粗估一个 `estimated_usd` 先占住限额（字节按 64KB 封顶，图片不会估爆）。
  **只有 `/v1/chat/completions` 且模型配了单价**才会写这个估算（没单价就没法估）；
  响应状态码 ≥ 400 的失败调用不估。调用结束后（或管理员刷新账单时）会用上游差额结出
  正式金额并替换掉估算；超过 7 天仍结算不了的，直接按估算转正（`cost_kind='estimate'`），
  不会永久卡限额。估算期间用户看到的「已花」可能略高于真实值。
- **Vercel Hobby 函数上限 5 分钟**：转发路由 `maxDuration = 300`（`vercel.json` 和
  `src/app/[...path]/route.ts` 两处都写了），内部 `fetch` 上游的超时是 290 秒——
  留 10 秒给记账和回包。正常 LLM 调用远到不了，接特别慢的模型要留意。

## 调用方式

只用标准 HTTP 头 `Authorization: Bearer <密钥>`，密钥填你在控制台 `/console` 里创建的 `sk-oly-*`
（明文只显示一次）。也接受不带 `Bearer ` 前缀的裸 token（`Authorization: sk-oly-xxxx`），
但**只有 `Authorization` 这一个头、这一条路**。

```bash
curl https://你的域名/v1/chat/completions \
  -H "Authorization: Bearer sk-oly-你创建的密钥" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}'
```

> **`Authorization` 放的就是你自己的 relay 密钥**，和 OpenAI SDK 等标准客户端的惯例一致。
> 上游的密钥由本站服务端统一配置（管理员在 `/admin` 里填，加密存数据库）：
> 转发路由鉴权完会把调用方带来的 `Authorization` **整个丢掉**，再换成本站那把，
> 所以**这个头永远不会被转发给上游**，调用方借不了道，也不必保管别人的密钥。
>
> 头名按 HTTP 规范大小写不敏感（`Request.headers` 会归一化成小写 `authorization`），
> 写 `Authorization` 或 `authorization` 都认。标准客户端直接可用——OpenAI SDK 的 `apiKey`
> 就是 `Authorization: Bearer`。
>
> 旧的自定义头 `X-Relay-Key` **已彻底取消、不留兼容**，用它带密钥一律
> `401 invalid or missing relay key`。密钥放错头、拼错名字，也是这个报错，一眼能看出是头的问题。

另外还有一条**老调用方式**：URL 第一段带密钥（转发时扣掉）。它跟请求头是并行的，
不是「第二种头」，也不受上面「只有 Authorization 一个头」那条限制：

```bash
# 兼容老 curl；新接入一律用上面的头
curl https://你的域名/sk-oly-xxxx/v1/chat/completions ...
```

也就是说，任何 OpenAI 兼容的客户端，把 `baseURL` 换成 `https://你的域名/v1`、
密钥按标准方式填（OpenAI SDK 的 `apiKey` 就是 `Authorization: Bearer`），就能直接用。

**密钥失效的几种情况**：不存在、被停用、被删除 → 一律 `401 {"error":"invalid or missing relay key"}`。
换钥 / 停用后**立即生效**，不用重启。

> **注意**：这里的「你的域名」必须是用**不跳转**的那个。
> 2026-12-01 起 `olysad-relay.site` 和 `www.olysad-relay.site` **都直连、都不跳转**，
> 两个都能填。但**跳转一旦出现，鉴权头会在跳转时丢掉**，报「API Key 无效 / `no key provided`」，
> 所以换域名 / 加域名后仍然要实测确认（方法见下面「绑域名」一节）。

## 传图片（多模态）

**必须用 OpenAI 的 `image_url` 格式，不能用 Anthropic 原生的 `image` + `base64` 格式。**

AIHubMix 这层是 OpenAI 兼容接口。如果把 Anthropic 原生写法（`{"type":"image","source":{"type":"base64",...}}`）发过来，
它**不会报错**，而是把图片那一段悄悄丢掉，然后正常回一句「我没看到图片」——
`prompt_tokens` 会和纯文字请求一模一样，很容易误判成 relay 坏了。实测 `claude-haiku-5-5` 就是这种情况。

```bash
IMG_B64=$(base64 -w0 photo.png)

curl https://你的域名/v1/chat/completions \
  -H "Authorization: Bearer sk-oly-你创建的密钥" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-haiku-5-5",
    "max_tokens": 300,
    "messages": [{
      "role": "user",
      "content": [
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,'"$IMG_B64"'"}},
        {"type": "text", "text": "这张图里有什么？"}
      ]
    }]
  }'
```

`data:image/png;base64,` 里的 `image/png` 按实际格式换成 `image/jpeg`、`image/webp` 等。

**怎么判断图真的进去了**：看响应里的 `usage.prompt_tokens`。同一段提示词，
带图和不带图的 `prompt_tokens` 应该差出几百（图像 token）；
**如果两个数一模一样，就是图片被上游丢了**，先检查是不是用错了格式。

> 注意：这里的「传图」只是把 base64 塞进 JSON body。Vercel 函数对请求体有大小限制，
> 超了直接回 `413 FUNCTION_PAYLOAD_TOO_LARGE`。实测（2026-11-30）：
> 4.2MB 的 body 能过，4.4MB 就被 413 挡掉——**留点余量，按 4MB 以内来发**。
> base64 会让原图变大约 4/3，所以原图最好压在 2.5MB 以下。大图先压一下再发；纯文字的调用完全不受影响。

## 部署

**从头到尾一共五步，照着顺序做**：

| 步骤 | 干什么 | 大约耗时 |
| --- | --- | --- |
| 1. 建 Supabase 项目 | 执行建表 SQL，拿 URL 和 service_role 密钥 | 10 分钟 |
| 2. 开第一个管理员 | 算密码哈希，SQL 插入一个 admin 账号 | 5 分钟 |
| 3. 导入 Vercel | 连仓库、填环境变量、部署 | 10 分钟 |
| 4. 绑域名 | 国内必须绑，`vercel.app` 会被 DNS 污染 | 看 DNS 生效 |
| 5. 验证 | ping、登录、生成密钥、调一次转发 | 5 分钟 |

> 已经有库、只是升级的，先看下面「已经建过表的老项目」那张迁移表。
> **2026-12 这次升级要跑 `20261202` 和 `20261203` 两个**——
> 前一个是账号体系地基（不跑登录不了），后一个是限额列（不跑则限额静默不生效）。
> **2026-12-03 的充值功能还要按顺序再跑 `20261210` + `20261211`**
> （订单表 / 事务化入账 RPC，以及 `usd_amount` / `fee_usd` 两列；不跑充值接口 500），
> 跑完先在 `/admin`「收费管理」填爱发电凭据，充值入口才对用户可见。
> **2026-12-04 的计费修复要先跑 `20261212_usage_snapshot_baseline.sql`，再部署代码**
> （顺序不能反，见顶部那条升级须知）。
> **`20261214_revoke_public_all_tables.sql` 是 20261213 的完整版**，把其余 9 张表也收回，
> 同样是纯加固、不赶时间（应用全走 service_role，不受影响）。
> **`20261213_afdian_orders_revoke_public.sql` 是纯加固、不赶时间**：
> 收回 `anon` / `authenticated` 对订单表的表级权限，跑不跑都不影响功能（应用全走
> `service_role`）。它的意义是给「RLS 被误关」补一层保险——生产库 2026-12-04 已手工执行。

### 1. 建 Supabase 项目

1. 去 [supabase.com](https://supabase.com) 注册，新建一个免费项目
2. 打开 **SQL Editor**，把 [`supabase/schema.sql`](supabase/schema.sql) 整段贴进去执行
3. 进 **Project Settings → API**，抄下三样：
   - `Project URL` → 环境变量 `SUPABASE_URL`
   - `service_role` 密钥 → 环境变量 `SUPABASE_SERVICE_ROLE_KEY`

> **注意**：`service_role` 密钥权限很大，只能在 Vercel 的服务端环境变量里存，**绝对不能**写进 `NEXT_PUBLIC_` 开头的变量或前端代码。

#### 已经有库的老项目：按文件名顺序执行增量迁移

新装的**跳过这一节**，`schema.sql` 已经是全量结构（最新的那张点表 `relay_usage_snapshot`
已经是「一对基线」形状，带 `allocated_usd` / `baseline_initialized_at`）。

**建过表的老项目**要先把 `supabase/migrations/` 里的迁移按文件名顺序各跑一次
（都是可重复执行的，重复跑不会出错）：

| 迁移文件 | 内容 | 谁需要跑 |
| --- | --- | --- |
| `20261201_usage_cost.sql` | `relay_usage` 加 `cost_usd / cost_kind / settled_at`；新建 `relay_pricing`、`relay_usage_snapshot` | 2026-12-01 之前建过库的 |
| `20261202_accounts_keys.sql` | 新建 `relay_users`、`relay_keys`、`relay_settings`；`relay_usage` 加 `key_id` 列 + 索引 | **所有人**（账号体系的地基，不跑就登录不了） |
| `20261203_user_limits.sql` | `relay_users` 加 `credit_limit_usd`（账号累计花费上限） | **所有人**（不跑的话限额功能不生效） |
| `20261204_limit_no_unlimited.sql` | 取消「null = 不限」：回填 null → 0，列改 `not null default 0` | **所有人**（不跑的话新语义不生效；跑了之后所有「不限」账号都会变成 $0） |
| `20261205_user_ban.sql` | `relay_users` 加 `status`（`active` / `banned`）+ 约束 + 部分索引 | **所有人**（不跑的话封禁功能没有这一列；代码会按 `active` 兼容，但封了不生效） |
| `20261206_usage_user_estimate.sql` | `relay_usage` 加 `user_id`（归属账号，删 key 不清零）+ `estimated_usd`（无 usage 占位）+ 限额用的部分索引（`user_id where cost_usd/estimated_usd 非空`），并回填 `user_id` | **所有人**（不跑的话限额按 `user_id` 查不到记录、等同于全站放开；代码写新列会静默丢记录） |
| `20261207_session_version.sql` | `relay_users` 加 `session_version`（改密 / 强制下线让旧会话立即失效） | **所有人**（不跑的话代码 select 这一列会 500，登录都进不去） |
| `20261208_audit_log.sql` | 新建 `relay_audit_log`（管理操作审计）+ 索引 | **所有人**（不跑的话审计写失败被吞，只是没有日志） |
| `20261209_rate_limits.sql` | 新建 `relay_rate_limits` + 原子计数函数 `relay_rate_limit_hit` | **所有人**（不跑的话数据库限流降级回进程内，多实例仍各数各的） |
| `20261210_afdian_orders.sql` | 新建 `relay_afdian_orders`（爱发电充值订单）+ 原子加额度函数 `relay_credit_limit_add` + **事务化入账** `relay_afdian_credit_order` + 订单状态 / 时间索引 | **所有人**（不跑的话 `/orders` 和 4 个充值接口 500，后台配置块也存不进去） |
| `20261211_afdian_usd_amount.sql` | 订单表加 `usd_amount`（目标本金）/ `fee_usd`（服务费），`amount_cny` 语义改为应付人民币；旧单按汇率快照回填 | **所有人**（不跑的话建单 500；列表 / 查单 / 报价只读旧列，不受影响。必须在 `20261210` 之后跑） |
| `20261212_usage_snapshot_baseline.sql` | 快照加 `allocated_usd`（本地已登记金额基线）+ `baseline_initialized_at`（是否对齐过）；**只加列不初始化**，基线由服务端在首次结算时同刻对齐 | **所有人**（不跑的话差值结算报错、没配单价的调用永远「待定」，因为读快照缺列会直接报错而不是静默降级；**必须先跑本迁移再部署代码**） |
| `20261213_afdian_orders_revoke_public.sql` | **收回 `anon` / `authenticated` 对订单表的全部表级权限**（只 revoke，不动 RLS、不动 `service_role`） | **所有人**（不跑不会坏，只是少一层防护：订单表以前只靠「RLS 开启 + 无策略」兜底，一旦 RLS 被误关，这两个角色就能直接读全表订单与支付流水。**已部署的生产库 2026-12-04 已手工执行过**） |
| `20261214_revoke_public_all_tables.sql` | **收回 `anon` / `authenticated` 对 public schema 全部表 + 全部 SECURITY DEFINER 函数的权限**（遍历 pg_tables，将来新表也自动覆盖） | **所有人**（20261213 只救了订单表，其余 9 张是同一个洞——`relay_users` 的密码哈希、`relay_keys` 的密钥哈希、`relay_settings` 里加密的上游密钥都只靠 RLS 单层兜底。**生产库 2026-12-05 已执行并做了反证**：关掉 RLS 后 authenticated 仍是 permission denied） |

> ⚠️ **`20261202` 漏跑的症状**：登录接口 500、`/api/keys` 报错、
> 后台设置读不出来。因为它建的是 `relay_users` 表——没有表就没有账号。
> 跑完记得 `notify pgrst, 'reload schema';`（Supabase 的 PostgREST 缓存要刷一下，
> 不然新列可能报 `column does not exist`）。

> ⚠️ **快照初值不用再手工对齐了（2026-12-04 改）**。`schema.sql` 里
> `insert ... values (1, 0, 0)` 只是占位：`baseline_initialized_at` 为 null 时，
> 服务端第一次做差值结算会先把**两条基线**（上游累计花费 / 本地已登记金额和）
> **同一时刻**对齐到当前值、本轮不分配任何金额；之后按「上游增量 − 本地已登记增量」
> 结算，上游历史花费不会算给新调用。
>
> **对齐故意不写进迁移 SQL**：一对基线必须同刻采样，而 SQL 里拿不到上游当前累计
> （要调上游账单接口）。迁移（`20261212_usage_snapshot_baseline.sql`）只加列，
> 初始化交给服务端。拿旧 `used_usd` 配新 `allocated_usd` 会把中间那段花费重复分配。
> 上游当前已用金额仍可以打开 `/admin` 的「上游账单」看，或者用管理员身份
> `curl` 一次 `/api/billing`。

### 2. 开第一个管理员

**没有自助注册**（`POST /api/auth/register` 恒返回 403），账号一律由管理员在 `/admin` 创建。
但「第一个管理员」没法自己开通自己，所以要在 SQL 里手工建一次：

**第 1 步：算密码哈希**（直接用明文密码会被登录接口拒绝，因为库里只认 scrypt 哈希）

```bash
node scripts/hash-password.mjs '你的密码'
# → scrypt$16384$8$1$<盐>$<哈希>
```

脚本会拒绝**少于 8 位**的密码（和后端校验一致），位数上限 128。

**第 2 步：把账号插进库**（Supabase SQL Editor）

```sql
insert into public.relay_users (username, password_hash, role)
values ('你的用户名', '把上一步整串粘这里', 'admin');
```

**第 3 步**：去 `/login` 用这个账号登录，之后所有账号都在 `/admin` →「用户管理」里创建，
**再也不用碰 SQL**。管理员可以给账号设密码、重置密码、改角色、删账号；
密码只存哈希，**管理员也看不到别人的密码**，朋友忘了密码就给他重置一个新的。

> 密码不可逆是有意的设计：数据库万一泄露，别人的密码不会跟着泄露。
> 代价是「查看原密码」做不到，只能重置。

### 3. 导入 Vercel

1. Vercel → **Add New → Project** → 选 `olysad/olysad-relay` 仓库
2. Framework 会自动识别成 Next.js，**不用改构建配置**
3. 在 **Environment Variables** 里加下面这些（Production / Preview 都勾上）

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `SUPABASE_URL` | 必填 | Supabase 项目地址（账号、密钥、用量都靠它） |
| `SUPABASE_SERVICE_ROLE_KEY` | 必填 | Supabase service_role 密钥 |
| `SESSION_SECRET` | 强烈建议 | 登录会话的签名密钥。不配会退回用 service_role 派生，多实例部署**必须**配 |
| `SETTINGS_SECRET` | 可选 | 加密数据库里上游密钥的密钥。不配从 `SESSION_SECRET` 派生 |
| `RELAY_TARGET` | 可选 | 上游地址，默认 `https://api.aihubmix.com` |
| `BILLING_TARGET` | 可选 | 查账单 / 上游用量的地址，默认跟 `RELAY_TARGET` 一样 |
| `AIHUBMIX_API_KEY` | **仅首次迁移用** | 库里还没有上游密钥时，启动后第一次读设置会把这里的值加密写进数据库，之后**只读数据库**，这个变量可以删 |
| `AIHUBMIX_BILLING_HEADER` | 老字段 | 早期「计费请求头」只能配一条时的兜底。现在在 `/admin`「请求头」里配（可多条），库里配过就用库里的 |
| `RELAY_TOKEN` | 可选 / 老机制 | 全局令牌，一般留空。**留空不会因此放行任何人** |

4. 点 **Deploy**

> **这张表之外，代码还会读这三个环境变量**（都是可选 / 应急用，普通部署不用配）：
>
> | 变量 | 什么时候用 |
> | --- | --- |
> | `RATE_LIMIT_BACKEND` | 只有填 `memory` 时生效：强制所有走共享计数的限流退回进程内实现（本地调试 / 应急）。不填 = 走数据库 |
> | `NEXT_PUBLIC_BUILD_TIME` | **不要手配**。`next.config.ts` 在构建时自动写死一个时间戳，首页底部「最后更新」就是它 |
> | `AIHUBMIX_BILLING_HEADER` | 见上表「老字段」那条 |
>
> 注意 `RATE_LIMIT_BACKEND=memory` **管不到无效密钥那一条**——它本来就固定用进程内计数。

> **上游密钥、单价、充值额都存数据库**（`relay_settings`），登录管理员后在 `/admin` 改，
> 改完不用重新部署。环境变量 `AIHUBMIX_API_KEY` 只是「第一次把老密钥搬进库」的跳板。
>
> **生效延迟（2026-12-03 加缓存后）**：`relay_settings` 带 60 秒进程内缓存
> （`src/lib/settings.ts` 的 `SETTINGS_CACHE_MS`，转发链路上游密钥 / 自定义请求头要用），
> 所以**本实例保存后立刻生效，其它实例最多晚 60 秒**。多实例部署下排查
> 「改了没生效」时，先等一分钟再下结论，或者直接看新实例的行为。
> 单价表另有 5 分钟缓存（`src/lib/pricing.ts`），那是另一个数。

### 4. 绑域名（**这步不能省**）

`xxx.vercel.app` 在国内访问不稳定。要国内稳定访问，必须绑自己的域名：

1. Vercel 项目 → **Settings → Domains → Add**
2. 填你的域名，按提示去 DNS 商加记录
3. 等证书签发（一般几分钟）

> 域名要一个正常买来的域名。`eu.org` 之类的免费二级域名虽然免费，但申请要人工审核、时间不确定。

#### ⚠️ 填 baseURL 前先确认这个域名「不跳转」

跳转是这里最容易踩的坑：很多 HTTP 客户端在跳转时会把鉴权头（包括 `Authorization`）一起丢掉，
于是到了 relay 那边等于没带密钥，回 `401 {"error":"invalid or missing relay key"}`，
调用方界面上往往显示成「API Key 无效或已过期」，很容易误判成密钥坏了。

**当前状态（2026-12-01 实测）：根域名和 `www` 都直连，都不跳转，两个都能填。**

> | 域名 | 结果 |
> | --- | --- |
> | `https://olysad-relay.site/api/ping` | `HTTP/2 200`，无跳转，`{"ok":true,"stats":"enabled"}`（2026-12-01 实测，当时还没有 `time` / `ipTrust`；现在实际返回 4 个字段，见「5. 验证」第 8 条） |
> | `https://www.olysad-relay.site/api/ping` | `HTTP/2 200`，无跳转 |
> | `https://olysad-relay.site/v1/models`（不带密钥） | `401 invalid or missing relay key` —— 说明请求真的打到了转发路由，头没在跳转里丢 |
>
> 更早（2026-11-30）情况不是这样：根域名 308 跳到 `www.`，跳完变成 `{"error":{"message":"no key provided"}}`。
> 两种情况都出现过，说明**这个状态会变**（改 Vercel 域名设置 / 加域名都会动它），所以别靠记。

**判断方法**（绑完域名、换域名、加域名之后都跑一遍）：

```bash
curl -sI https://你的域名/api/ping | head -3
```

- 返回 `HTTP/2 200` → 这个域名能直接填
- 返回 `HTTP/2 308`（或 301 / 307）且带 `location:` → **这个不能填**，换成 `location` 里那个，
  或者去 Vercel 把主域名改成它

再补一脚「真的到没到转发路由」的验证——只有 200 的首页 / ping 还不够：

```bash
curl -s -o /dev/null -w '%{http_code} redirects=%{num_redirects}\n' \
  https://你的域名/v1/models
```

期望输出 `401 redirects=0`。**`redirects` 不是 0 就说明中间有跳转**，那 `Authorization` 大概率已经被丢了。

**两头的规则**：

- 调用方（App / SDK / 客户端）的 `baseURL` 填哪个域名，就照那个**一字不差**填，`www` 该有就有；
- 想换主域名，去 **Vercel → Settings → Domains** 改，
  **不要**自己在 DNS 面板里手改 CNAME / A 记录 —— 那样 Vercel 侧的跳转规则没跟着变，只会更乱。
  改完 DNS 和 Vercel 的域名设置要对得上，两边一起改才算数。

### 5. 验证

```bash
# 1) 健康检查：应该返回 ok:true，且 stats:enabled（disabled = Supabase 没配好）
curl https://你的域名/api/ping

# 2) 注册必须已经关掉：应该返回 403
curl -X POST https://你的域名/api/auth/register \
  -H "content-type: application/json" -d '{"username":"x","password":"12345678"}'

# 3) 没密钥的转发必须 401
curl -o /dev/null -w '%{http_code}\n' -X POST https://你的域名/v1/chat/completions \
  -H "content-type: application/json" -d '{}'

# 4) 头里是假的 / 不存在的密钥，也必须 401
curl -o /dev/null -w '%{http_code}\n' -X POST https://你的域名/v1/chat/completions \
  -H "Authorization: Bearer sk-oly-随便" \
  -H "content-type: application/json" -d '{}'

# 5) 旧的 X-Relay-Key 头不再认：必须 401
curl -o /dev/null -w '%{http_code}\n' -X POST https://你的域名/v1/chat/completions \
  -H "X-Relay-Key: sk-oly-随便" \
  -H "content-type: application/json" -d '{}'
```

第 4 条验的是「密钥不存在 → 401」；第 5 条验的是「旧头已彻底失效 → 401」，两条都输出 `401` 才算对。

```bash
# 6) 安全：无效密钥狂刷应当被限流（100 次/分钟后返回 429）
for i in $(seq 1 110); do
  curl -s -o /dev/null -w '%{http_code}\n' -X POST https://你的域名/v1/chat/completions \
    -H "Authorization: Bearer sk-oly-$(printf '%032d' $i)" \
    -H "content-type: application/json" -d '{}'
done | sort | uniq -c
#   期望：前 100 次 401，第 101 次起 429。
#   注意「快 429」不等于正常：这一桶是**进程内计数**（见文末说明），多实例下
#   429 会晚出现，属预期；真正的共享计数只在数据库不可用时才退回进程内。

# 7) 安全：登录暴力破解应当被限流（20 次/5 分钟）
for i in $(seq 1 25); do
  curl -s -o /dev/null -w '%{http_code}\n' -X POST https://你的域名/api/auth/login \
    -H "content-type: application/json" -d '{"username":"不存在的人","password":"x"}'
done | sort | uniq -c
#   期望：前 20 次 401，第 21 次起 401 且带 Retry-After 头。
#   （被限流时状态码仍是 401、文案与「密码错」完全相同，只靠 Retry-After 分辨，
#     所以看状态码计数是看不出区别的，要加 -D 或 %header{retry-after} 才看得到。
#   这一桶是数据库共享计数，多实例下也不会被摊薄。）

# 8) 安全：公开的 ping 不能泄露上游地址
curl -s https://你的域名/api/ping
#   期望 {"ok":true,"stats":"enabled","time":"<ISO>","ipTrust":"<模式>"} 四个字段：
#   stats 为 disabled = Supabase 没配好；ipTrust 是 cloudflare / vercel / direct / none
#   （none = 没配或读配置失败，IP 限流等于关闭）。绝不能有上游域名，也绝不能有
#   origin_verify_key 或其任何派生信息。

# 9) 站点图标与 robots.txt：必须可达（以前会被 catch-all 网关拦成 401）
for p in /robots.txt /icon.png /apple-icon.png /favicon.ico; do
  curl -s -o /dev/null -w "$p %{http_code}\n" https://你的域名$p
done
#   期望四条全是 200

# 10) 浏览器打错网址应当看到 404 页面，而不是一坨 JSON
curl -s -H 'Accept: text/html' -o /dev/null -w '%{http_code} %{content_type}\n' https://你的域名/随便一个不存在的路径
#   期望：404 text/html
#   ⚠️ 必须带 Accept: text/html。网关判断的是「Accept 里有 text/html、JSON 不优先、
#      且没带 Authorization」，不是「客户端是不是浏览器」；头都发齐了 curl 同样拿到 404 页面。

# 11) 但接口路径的鉴权行为不能变：仍然必须是 JSON 401
curl -s https://你的域名/v1/models
#   期望：{"error":"invalid or missing relay key"}，且是 application/json
```

封禁功能上线后，**手动在后台验一次**（这条不好用 curl 做，因为要先登录拿 Cookie）：

1. 建一个测试账号，给它建一把密钥，确认这把密钥调用 `/v1/models` 能通（不是 401）
2. 在 `/admin` 的「用户管理」里点这个账号的「封禁」
3. 用**同一把密钥**再调 `/v1/models` → **必须是 401**（这是「封禁后 key 失效」的核心）
4. 用这个账号登录 → **必须失败**，`401`，提示「用户名或密码不对（如果账号已被停用，请联系管理员）」
5. 点「解封」→ 同一把密钥再调 `/v1/models` 应当**恢复可用**（密钥本身没被改动）

> 第 5 步是关键：封禁**不删也不停用**密钥，只加一道账号状态检查，所以解封后自动恢复。
> 如果这里需要用户重新建密钥，说明有人把实现改成了「封禁时禁用密钥」，那是行为变更。

> 上面第 6/7 条验的是**两种不同的限流后端**（见「[安全与限流](docs/SECURITY.md)」）：
>
> | 路径 | 计数存在哪 | 多实例下的实际放行量 |
> | --- | --- | --- |
> | 已验证密钥的转发（300 次/分钟） | 数据库 `relay_rate_limits`（原子 RPC） | 真的 300 |
> | `/api/balance`（60 次/分钟） | 同上 | 真的 60 |
> | 登录（用户名 + IP 双桶，20 次/5 分钟） | 同上 | 真的 20 |
> | **无效密钥**（第 6 条，100 次/分钟） | **进程内 Map** | **约「实例数 × 100」** |
>
> 所以只有第 6 条会「429 比阈值晚出现」，属正常；第 7 条多实例下也是第 21 次就被拦。
> 共享计数在数据库 RPC 失败时会**退回进程内计数**并打日志（宁可少拦，不让转发挂掉），
> 那一刻所有路径都退化成「实例数 × 阈值」。用 `RATE_LIMIT_BACKEND=memory` 可强制全部走内存。

然后用手工建的那个管理员账号登录 `https://你的域名/login`，逐项确认：

- [ ] 能看到侧边栏：用量信息 / 控制台 / 管理面板
- [ ] **控制台**里能新建密钥，明文只弹一次
- [ ] 拿新密钥调一次转发（带 `Authorization: Bearer` 头），
      **用量信息**里能查到这次调用
- [ ] 用量信息顶部切到那把密钥，数字跟着变
- [ ] 用量信息顶部有**额度区**：不分角色都只显示**自己的**限额 / 已用 / 余额 + 进度条
      （全站账单在 `/admin` 的「上游账单」Tab，`/dashboard` 上没有）
- [ ] **管理面板 →「网站设置」→ 上游密钥**显示「已配置」（打码）
- [ ] 管理面板 → 用户管理里能新建账号，用新账号登录看不到管理面板
- [ ] 管理面板 → 用户管理顶部有「已分配限额 / 剩余估算余额」总览
- [ ] 点某行的「限额」能弹出设置框；设一个超过余额的数应当被拒绝并说明差多少
- [ ] **拿新账号的密钥调一次应当被 402**（额度默认 $0 = 不给用）；去「限额」给一个数之后再调就通了
- [ ] 限额弹窗里**留空保存**会先确认「设为 $0」，确认后这个人立刻调不动
- [ ] **管理面板 →「网站设置」→ 请求头**能新增第二条并保存（保存后值只显示掩码）

> **迁移别忘**：`20261203_user_limits.sql` / `20261204_limit_no_unlimited.sql` 没跑的话，
> 限额读不出来——2026-12-01 起这种情况**一律按 $0 拦**，症状是「所有人都调不动」，
> 而不是「谁都拦不住」。看到全站 402 先查这两个迁移跑没跑。

> 首页（`/`）底部会显示「最后更新：构建时间」。部署完刷新首页，
> 时间变了就说明新版本已经生效，不用靠猜。

## 本地开发

```bash
pnpm install
cp .env.example .env.local   # 填自己的值
pnpm dev                     # http://localhost:3000
```

改了 `.env.local` 之后要**重启** dev server，Next 不会热更新环境变量。

本地要能跑起来，`.env.local` 至少要填 `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`，
并先在 Supabase 执行过 `supabase/schema.sql`（含账号/密钥三张表）。
`SESSION_SECRET` 不填也能跑（会退回派生），但建议填一个固定值，免得每次重启会话都换。

**第一个本地管理员**：按「部署 → 2. 开第一个管理员」那一节用 SQL 插一条，
`node scripts/hash-password.mjs '密码'` 生成 `password_hash`。

> ⚠️ **同一个仓库里不要同时跑 `pnpm dev` 和 `next build`**：两者共用 `.next` 目录会互相踩
> （构建到一半被 dev 改写缓存，报一堆莫名其妙的「找不到模块」「路由不存在」）。
> 也不要随手 `rm -rf .next`——如果确实要清，先确认没有别的进程在构建。
> 只想检查类型就 `pnpm -s typecheck`（就是 `tsc --noEmit`，不碰 `.next`）。
> 单元测试是 `pnpm test`（`node --test` + `tests/*.test.ts`，纯函数为主，不连库）；
> CI 三个都跑，见 `.github/workflows/ci.yml`。
