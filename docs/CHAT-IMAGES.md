# 网页对话的图片存储（Cloudflare R2）· 方案与实施记录

> **状态：✅ 已实施（2026-12-06），已上线到生产库（迁移 `20261218` 已执行）。**
> 起因：用户实测发现「重新打开会话后问模型『我前面发的那张图是什么』，它答不上来」。
> 技术债登记：[TECH-DEBT.md 的 H0](ledger/TECH-DEBT.md#h0)（已含落地结果）。
> 本文件上半部分是**设计依据**（为什么这么设计、最容易错在哪），
> 末尾的「实施差异」一节记**实际做出来和原计划不一样的地方**——以代码和那节为准。

---

## 一、现在是什么样（2026-12-06 逐行核实）

| 环节 | 现状 | 文件 |
| --- | --- | --- |
| 选图 | 浏览器内压到 4MB 内，转成 data URI 放在页面内存 | `src/app/chat/images.ts` |
| 发送 | `content` 发 `[{type:"text"}, {type:"image_url"}]` | `src/app/chat/images.ts` 的 `buildContent()` |
| **落库** | **只存文本**，图片数压成 `[N 张图片]` 写进 `content` 列 | `src/app/api/chat/route.ts` 的 `userTextForDb()` |
| 读取 | `GET /api/me/chats/[id]` 只返回 `{seq, role, content, sent_payload, created_at}` | `src/app/api/me/chats/[id]/route.ts` |
| 前端还原 | `normalizeStoredMessages()` **只保留 `content` 字符串**，其它字段丢弃 | `src/app/chat/sse.ts` |

**用户能感知到的后果**：

1. 当前页面里图能正常显示（内存里的 data URI，`ChatClient.tsx` 的 `<img src={src}>`）；
2. 刷新 / 从侧边栏重新打开 → 只剩 `[N 张图片]` 一行字；
3. **追问历史图片，模型答不上来**——它的上下文里只有那行占位文字。

## 二、为什么要改

`[N 张图片]` 不是设计意图，是**当初没有对象存储时的省事做法**（一张 4MB 图 base64 是 5MB
文本，直接进 `text` 列会把表撑爆）。用户的实际用法就是「隔一会儿回来看图、追问图」，
这个取舍被判定不可接受。

**另外还有一个误导性注释要一起修**：`src/app/chat/sse.ts` 的 `buildOutgoing()` 写着
「历史里的图片要一起带上」，**只在同一会话的内存里成立**——重新打开后 `images`
已经被 `normalizeStoredMessages()` 丢掉了。代码没坏，注释骗人。

## 三、方案

### 3.1 总体链路

```
选图 → 浏览器压到 1600px → data URI → POST /api/chat
                                         │
                          ┌──────────────┴───────────────┐
                          │                             │
                    发给上游（原样）              落库前上传 R2
                  data URI 进 content            拿到 key 写 images 列
                          │                             │
                          ▼                             ▼
                     forward()                relay_chat_messages.images
                                                        │
                                     ┌──────────────────┴─────────────┐
                                     │                                │
                              界面显示                         下一轮追问时
                        GET /api/img/<key>               服务端从 R2 取字节
                        （鉴权后代理）                     重新拼成 image_url
```

**核心原则：发给上游的图，和存进 R2 的图，是同一份字节。**
不存缩略图、不做二次压缩——这样「模型看到的」和「你当时发的」永远一致，
也不会因为存了两份而产生「界面清晰但模型看不清」这种解释不清的差异。

### 3.2 数据模型

`relay_chat_messages` 加一列：

```sql
alter table public.relay_chat_messages
  add column if not exists images jsonb;
```

形状（**只存 key 和元数据，不存字节**）：

```jsonc
[
  {
    "key": "u1/c7/0193c1a2-....jpg",  // R2 对象 key，已含 user_id 与 chat 前缀
    "mime": "image/jpeg",
    "bytes": 182344,                   // 实际字节数，用于配额和展示
    "w": 1600, "h": 1067               // 可选：落库前不解码就不要，别为了它多引一个库
  }
]
```

- `null` / 缺省 = 这条消息没有图（老数据全是这样，**不需要回填**）。
- **key 带 `user_id` 前缀**：对象存储本身不做鉴权，前缀让我们能按用户批量清理，
  并且两个用户的 key 永远不会撞（UUID 兜底）。

### 3.3 接口契约

**新增 `src/lib/r2.ts`**（纯服务端，不 import React）：

| 函数 | 说明 |
| --- | --- |
| `r2Configured()` | 四个配置齐全才 true，**缺一个就整体关闭**（fail-closed，和 `statsEnabled()` 同款） |
| `putImage(userId, bytes, mime)` | 返回 `{key}`；内部生成 key、算 SigV4、PUT |
| `getImage(key)` | 返回 `{bytes, mime}`；不存在返回 `null` |
| `deleteImages(keys)` | 批量删，**失败只记日志不抛**（删会话不能被它卡住） |

**新增 `GET /api/img/<key>`**（读图代理）：

| 情况 | 响应 |
| --- | --- |
| 未登录 | 401 |
| key 不属于当前用户（前缀对不上） | **404**，和「不存在」同一个响应 |
| 对象不存在 | 404 |
| 正常 | 200 + `content-type` + `cache-control: private, max-age=31536000, immutable` + `etag` |

> **为什么走代理而不是直接给 R2 地址**：聊天图是私密内容。
> 直接暴露 `r2.olysad-relay.site/<key>` 等于「拿到链接谁都能看」，
> 而且 URL 会进浏览器历史、进 referer、被中间代理缓存。
> 代理那一跳多花的是我们自己的流量，换的是**只有本人能看到自己的图**。

**`GET /api/me/chats/[id]`** 的 `messages[]` 增加 `images` 字段（透传 3.2 的形状）。

**`POST /api/chat`** 的行为变化：

1. 校验通过后，`content` 数组里的 `image_url` 逐个取出 base64 → 解成字节 → `putImage()`；
2. 落的 user 消息 `content` 仍然写 `[N 张图片]`（**保留**，因为界面在没有图时要有话说，
   而且 `sent_payload` 重放时需要这行文字）；
3. 同时把 `images` 数组写进新列；
4. **上传失败怎么办**：**不能让这条消息发不出去**。降级成「这一轮不存图但照常回答」，
   并在响应头带 `x-chat-images-degraded: 1`，前端提示「这一轮的图没存上，刷新后会看不到」。
   —— 这条是**硬要求**：图存不上是体验问题，答不出来是功能问题，不能用体验问题换功能问题。

### 3.4 追问历史图片（关键难点）

`/api/chat` 收到新一轮请求时，`messages` 里的历史 user 消息来自前端。
**重新打开的会话，前端手里只有 `images` 的 key，没有字节**。所以：

```
服务端在 forward() 之前，把 messages 里带 images key 但 content 里没有 image_url 的，
从 R2 取回来，重新拼成 {type:"image_url", image_url:{url:"data:..."}}
```

**必须注意的三点**：

1. **只对 user 消息做**，assistant 消息没有图；
2. **取图失败的那张直接跳过，并在 system 里追加一句「用户此前发过 N 张图片，其中 M 张暂时取不到」**——
   不要让模型装作看到了；
3. **全量携带，不设张数上限**（2026-12-06 用户明确决定，**不要再写回「只带最近 K 张」**）：
   历史里用户发过几张图，就带几张。
   代价是**每轮追问都会把全部历史图重新发给上游，按图计费**，且张数多时可能超出模型上下文窗口。
   所以配一道**上下文保险丝**：按估算的字符预算判断，**只有快超出模型窗口时才从最旧的开始丢**，
   并在 system 里明确告诉模型「更早的 N 张图因上下文限制未随本次发送」。
   **正常情况下（没触到预算）行为就是全量，模型一张都看不到丢。**
   预算常量放 `chatLimits.ts`，不要散在代码里。

> **这条是用户拍板的，与「省钱优先」的直觉相反，别自作主张加回来。**
> 他明确说：「历史当中用户上传了几张图片，我们就要全量提交几张图片。」

### 3.5 删会话要连图一起删

项目铁律是**硬删**（用户删除 = 真的没了，没有回收站）。
所以 `deleteChat()` 里必须连带删 R2 对象：

```
1. 先查出这个会话所有消息的 images key
2. 删数据库消息 + 会话（现有逻辑，事务内）
3. 再删 R2 对象 —— 失败只记日志，不回滚数据库删除
```

**顺序不能反**：先删对象再删记录，如果第二步失败，就成了「记录在、对象没了」，
用户点开会看到裂图；先删记录再删对象，最坏是「记录没了、对象还在」，
那是一份**用户已经看不到的孤儿数据**，后续用清理任务处理。

**孤儿清理**：`docs` 里记一条 SOP——按 key 前缀 `u<id>/` 扫 R2，
比对 `relay_chat_messages.images`，超过 7 天不在库里的直接删。**先做个脚本，别一上来就上 cron**。

### 3.6 配置：走管理面板，环境变量只做兜底

用户 2026-12-06 明确要求：**新增的配置一律放管理面板**（`/admin` → 网站设置），
不要逼着去 Vercel 改环境变量。

沿用 `settings.ts` 现有的双通道（`aihubmix_api_key` 就是这么做的）：

| 键（`relay_settings`） | 是否加密 | 说明 |
| --- | --- | --- |
| `r2_account_id` | 明文 | 账号 id |
| `r2_bucket` | 明文 | 桶名，默认 `olysad` |
| `r2_endpoint` | 明文 | `https://<account>.r2.cloudflarestorage.com`，默认按 account id 拼 |
| `r2_access_key_id` | 明文 | S3 access key（本身不是秘密，但和 secret 配套） |
| `r2_secret_key` | **加密**（加进 `SECRET_KEYS`） | S3 secret |

**读取优先级**：面板值 → 环境变量 `R2_*` → 都没有 = `r2Configured()` 为 false，
整个功能关闭（历史里回到 `[N 张图片]`，**不报错、不白屏**）。

> ⚠️ **漏登记 `SECRET_KEYS` 不会报错，只会静悄悄地明文落库**——
> 这是 [PITFALLS.md](ledger/PITFALLS.md) 记过的坑，加配置时第一件事就是登记。

**管理页要加的**：一张「图片存储」卡片，五个输入框 + 一个「测试连接」按钮
（复用 `lib/r2.ts` 的 `headBucket()`，只验证签名，不写任何东西）+ 开启/关闭开关。

## 四、必须一起决定的四件事

| # | 问题 | 建议 |
| --- | --- | --- |
| 1 | 桶公开还是私有 | **私有**。只走 `/api/img` 代理。`r2.olysad-relay.site` 这个自定义域名**不要**直接给前端用 |
| 2 | 追问时带几张历史图 | **全量，不设张数上限**（用户 2026-12-06 定）。只配上下文保险丝，快超窗口才从最旧的开始丢 |
| 3 | 存哪一版 | **存发给上游的那一版**（1600px JPEG）。不另存缩略图 |
| 4 | 旧数据怎么办 | **不迁**。迁移前的消息就是没图，保持 `[N 张图片]`。迁移 SQL 只加列不回填 |

## 五、踩坑清单（动手前读）

1. **`r2.dev` 公共开发域名要关掉**。2026-12-06 已关（返回 401），但它是个独立开关，
   换桶时要重新检查——开着等于多一个公网入口。
2. **自定义域名按对象 key 直连**，路径里**不带桶名**：
   `r2.olysad-relay.site/test/x.png` ✅ / `r2.olysad-relay.site/olysad/test/x.png` ❌404。
3. **Cloudflare 会拦非浏览器 UA**（`error 1010`）。调试用 curl 时记得带浏览器 UA，
   否则会误判成「图挂了」。
4. **SigV4 签名用 `payload_hash`**：空 body 也要算 `sha256("")`，不是省略。
   `region` 固定 `auto`，`service` 固定 `s3`。
5. **不要在前端放任何 R2 凭据**。上传全部在服务端做；签名 URL 也不发给前端
   （那等于把私有桶的地址泄露出去）。
6. **`content-length` 与体积闸门**：`/api/chat` 的请求体本来就有 data URI，
   带图请求会很大。加取回历史图之后**请求体不会变大**（取回是服务端行为），
   但要确认 `forward()` 的体积闸门算的是**发往上游的体**，不是收到的体。
7. **`contentWeight()` 要改**：现在图片一律记 2000 字符（[TECH-DEBT.md H5](ledger/TECH-DEBT.md#h5)）。
   改存 key 之后，历史图的真实成本是「取回后发给上游的字节」，权重得跟着重算，
   否则裁剪会裁错。
8. **`trimHistory()` 可能把带图消息裁掉**：裁掉之后追问就看不到图了。
   要么给带图消息更高保留优先级，要么在「前面的对话被裁掉了 N 条」的提示里说明。
9. **`/api/chat` 已经 1000 行**（[TECH-DEBT.md H1](ledger/TECH-DEBT.md#h1)）。
   这次**必须**只留一行调用，逻辑全进 `lib/r2.ts`，不要再往 route 里塞。

## 六、改动清单

| 文件 | 改动 |
| --- | --- |
| `supabase/migrations/20261218_chat_images.sql` | `relay_chat_messages` 加 `images jsonb` |
| `supabase/schema.sql` | 同步这张表结构 |
| `src/lib/r2.ts` | **新建**：SigV4、`putImage` / `getImage` / `deleteImages` / `headBucket` |
| `src/lib/settings.ts` | 加 5 个 `SETTING_KEYS` + `r2_secret_key` 登记进 `SECRET_KEYS` + 读取函数（面板 → env 兜底） |
| `src/lib/config.ts` | `r2Configured()`（或放 r2.ts） |
| `src/lib/chatStore.ts` | 读写 `images` 列；`deleteChat()` 连带删对象 |
| `src/app/api/chat/route.ts` | 落库前上传；`forward` 前取回历史图；降级响应头 |
| `src/app/api/img/[key]/route.ts` | **新建**：鉴权代理读图 |
| `src/app/api/me/chats/[id]/route.ts` | 透传 `images` |
| `src/app/admin/pageScript.ts` | 「图片存储」卡片 + 测试连接 |
| `src/app/api/admin/settings/route.ts` | R2 五个字段读写 |
| `src/app/chat/api.ts` / `sse.ts` | `normalizeStoredMessages` 保留 `images`（**现在是丢掉的**） |
| `src/app/chat/ChatClient.tsx` | 历史图渲染、懒加载、降级提示 |
| `tests/r2.test.ts`（新建） | 签名正确性、key 归属校验、降级路径 |
| `tests/chat-images.test.ts` | 补：重新打开会话后 `images` 还在、追问会取回 |

## 七、验收标准

**必须全部通过才算完成**：

1. 发一张图 → 发第二条追问「这张图里是什么」→ 模型**能回答**（当前就在这个功能）；
2. **刷新页面**后再问「我前面发的图是什么」→ 模型**还能回答**（这是本次要修的核心）；
3. 刷新页面后界面上**能看到那张图**，不是 `[N 张图片]`；
4. 用**别的账号**的 Cookie 访问别人图的 `/api/img/<key>` → **404**；
5. 删掉会话后，R2 里对应的对象**也没了**（从桶里查 key 确认）；
6. 桶**不公开**：直接访问 `r2.olysad-relay.site/<key>`（不带隧道）应当拿不到内容；
7. R2 配置清空后，发图仍然能聊天，只是历史里看不到图（降级不崩）；
8. 迁移前的旧会话打开正常，`images` 为 null 时界面还是 `[N 张图片]`。

## 八、为什么不用别的方案（别重新讨论）

| 方案 | 为什么没选 |
| --- | --- |
| **缩略图存数据库** | 图片放大就糊；用户明确说「只存缩略图影响体验」。而且仍要扩列、仍要改前端 |
| **Cloudinary 直连** | 2026-12-06 实测：`res.cloudinary.com` 10 次约 1 次能连上，TLS 握手被 reset，**国内不可用** |
| **GitHub + jsDelivr** | 图片必须**公开**，和私密聊天内容、和「删就是真删」的规矩直接冲突 |
| **Supabase Storage** | 改动更小（内置客户端），但免费只有 1GB ≈ 3000 张，且出口流量计费；R2 是 10GB + 出口免费 |
| **R2 公共读 + 前端直连** | 拿到 URL 谁都能看，私密内容不能这么放 |
| **原图直接进数据库 `bytea`** | 一张 4MB，几百条就把库撑满，备份和迁移都会被拖死 |

---

## 附：R2 接入现状（2026-12-06 已验证）

| 项 | 状态 |
| --- | --- |
| 桶 | `olysad`（空桶） |
| 自定义域名 | `https://r2.olysad-relay.site`，CNAME → R2，**国内实测可用** |
| `r2.dev` 公共开发域名 | **已关闭**（访问返回 401） |
| S3 凭据 | 已验证：列出对象 / PUT / DELETE 全通（SigV4） |
| 已知行为 | 路径不带桶名；非浏览器 UA 会被 CF 拦成 `error 1010` |
| 凭据存放 | 工作区 `secrets/cloudflare-r2.ini`（**不进仓库**） |

---

## 实施差异（2026-12-06 实际落地 vs 上面的计划）

> 开工时按本文件走，三个独立评审又各抓到一些东西，最终版和计划有出入。
> **以本节为准**，上面的正文是设计依据。

| 项 | 计划 | 实际 | 为什么改 |
| --- | --- | --- | --- |
| 历史图预算 | 字符预算 600_000（≈300 张） | **真实字节预算 24MB**（`HISTORY_IMAGE_BYTES_BUDGET`） | 2000 字符/张 会把 4MB 图低估两千多倍，保险丝形同虚设；24MB 对齐 30MB 闸门留 6MB 余量 |
| 预算轮次 | 一轮 | **两轮**：取图前按 `ref.bytes`、取图后按 data URI 真实长度 | 防脏数据（bytes 缺失/谎报）漏过闸门 |
| key 校验 | 只查前缀 `u<id>/` | **前缀 + 完整形状正则** | `u1%2F..%2Fu12` 能过前缀校验，但 S3 的 URL 规范化会把 `..` 吃掉，实际落到 `u12` |
| `/api/chat` 的 imageRefs | 没写 | **必须校验归属**（静默丢弃） | `/api/img` 有门、`/api/chat` 没门 = 可跨用户读图（评审实测复现过） |
| `trimHistory` 裁掉的消息 | 没提 | **补进 system 说明** | 模型不知道自己少看了东西，会装作看到 |
| HEAD `/api/img` | 没提 | **复用 GET 逻辑** | RFC 9110 要求 HEAD 与 GET 一致；405 会让缓存层判定「不可缓存」 |
| 前端字段 | 改 `images` | **新增 `imageRefs`，`images` 语义不动** | `images` 是 data URI，混进 key 就是裂图 |

**SigV4 踩到的两个真实坑**（都写进了回归测试）：
1. `canonicalURI` **必须含桶名**（R2 走路径式访问），漏了会得到**恒定**的 `SignatureDoesNotMatch`，
   而本地算出来的 CanonicalRequest 看起来完全正常；
2. `x-amz-date` 必须固定 16 字符，毫秒正好 `.000` 时曾漏掉末尾 `Z`，约千分之一请求随机失败。

**测试上的一个教训**：`awsVectorSignature()` 自己拼 CanonicalRequest，**不经过 `signRequest`**。
把 `signRequest` 的 payload hash 写坏，两条 AWS 官方向量仍然全绿，只有那条
「R2 真实用法 `726c5c48…`」会红。**所以那条不是备胎，是唯一真正测产线的**，
注释里已标注「删了它 = 对 `signRequest` 的覆盖归零」。
