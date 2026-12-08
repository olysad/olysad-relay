# 部署后验证

> 部署完照着跑一遍。**这一份是操作手册，不是「现在怎么用」**——
> 用法看 [README.md](../README.md)，从 [README.md](../README.md) 的部署步骤跳过来。
> push 到 `main` 由 Vercel 自动构建上线，但**构建失败它不会来找你**，线上会静静停在
> 上一版——所以发完第一件事是对一眼首页底部的构建时间是不是这次，对得上再往下验：
>
> ```bash
> curl -s https://你的域名/ | grep -oE '[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}' | head -1
> git log -1 --format='%ad' --date=format:'%Y-%m-%d %H:%M'
> ```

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

> 上面第 6/7 条验的是**两种不同的限流后端**（安全与限流另有规定的，从其规定，详见 [SECURITY.md](SECURITY.md)）：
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
