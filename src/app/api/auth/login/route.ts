import { NextRequest } from "next/server";
import { badRequest, jsonError, statsDisabled } from "@/lib/apiAuth";
import { logAudit } from "@/lib/audit";
import { SESSION_COOKIE, sessionCookieOptions, serializeCookie, signSession } from "@/lib/auth";
import { statsEnabled } from "@/lib/config";
import { hitLoginRateLimit, recordLoginIpSample } from "@/lib/ratelimit";
import { clientIp } from "@/lib/clientIp";
import { login, normalizeUsername } from "@/lib/users";

export const dynamic = "force-dynamic";

/**
 * 登录。成功发一个 httpOnly 会话 Cookie。
 *
 * body: { username, password }
 *   200 → { ok: true, user }
 *   401 → 用户名或密码不对（故意不区分是哪一项）
 *
 * 暴力破解防护（2026-12-01 加）：
 *   - 按**用户名**限流：20 次 / 5 分钟。账号体系跟运营环境（Vercel）绑在一起，
 *     代理链路上拿 IP 头不可信（客户端能伪造 x-forwarded-for，拿它当限流键等于送一把钥匙），
 *     所以用「打谁」当键，直接护住账号本身；
 *   - 密码校验是 scrypt（约 50~100ms 一次），限流同时也挡住「用登录接口打满 CPU」。
 *   - 进程内计数，多实例各数各的：实际放行量是「实例数 × 20」。这是可用性和精度的取舍，
 *     见 ratelimit.ts 文件头；真要卡死可以换共享存储。
 *   - 响应仍然是 401 的同一句文案（改 429 会让客户端把「被限流」当成「密码错了」，
 *     反而更容易误判成账号问题），但带 Retry-After，脚本能看出是被限了。
 */
const LOGIN_LIMIT = 20;
const LOGIN_WINDOW_MS = 5 * 60_000;

export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();

  let body: { username?: unknown; password?: unknown };
  try {
    body = await req.json();
  } catch {
    return badRequest("请求格式不对");
  }

  const username = normalizeUsername(body.username);
  const password = typeof body.password === "string" ? body.password : "";

  // 限流：**双桶**——按用户名 + 按 IP 各一份额度，任一超限就拒（见 ratelimit.hitLoginRateLimit）。
  //
  // 原先是只按用户名。2026-12-03 一个 IP 用 admin/root/olysad/test/demo... 这些通用名
  // 轮着刷了 250+ 次，**每个名字都没到 20 次，限流一次没触发**——「盯住一个人猛打」
  // 挡住了，「一个人换着名字扫」没挡住，IP 桶就是补这个缺口。
  //
  // 用户名先归一化再当键：大小写 / 首尾空格的变体算同一个桶，否则「Bob」「bob」
  // 就能各刷一份额度。空用户名不算用户名桶（但要算 IP 桶）。
  //
  // clientIp() 自 2026-12-04 起是 async（要读 IP 信任配置，见 clientIp.ts）：
  // **只取一次存进 ip**，限流和后面的采样共用同一个值——取两次等于白白多跑一遍解析，
  // 而且两次之间的配置若刚好过期，同一个请求还会被算出两个不同的 IP。
  const ip = await clientIp(req);
  const rl = await hitLoginRateLimit(username, ip, LOGIN_LIMIT, LOGIN_WINDOW_MS);
  // 登录 IP 采样（自检旁路，2026-12-04）：记的就是**这个请求拿到的 IP**，与放不放行无关。
  //
  // 位置：在**限流计数之后、拒绝分支之前**（不是「限流判定之前」——上面的
  // `hitLoginRateLimit` 已经先把两个桶都记了一票）。放在 `if (!rl.allowed)` 之前，
  // 是为了让「被限流挡掉的请求」也进样本——爆破时最需要的正是这批。
  // 注意：**顺序无助于样本准确性**（`ip` 在限流调用之前就算好了，放前放后样本内容一样），
  // 只是为了让样本更完整。别把「放在这里」误读成「这样采到的 IP 更准」。
  //
  // 调用本身同步、无 I/O、自己不抛；外面再包一层 try/catch 是双保险，
  // 理由只有一个：这是旁路，采样怎么坏都不许影响登录，连响应都不许变。
  try {
    recordLoginIpSample(ip);
  } catch {
    // 吞掉：旁路失败只丢这一次样本
  }
  if (!rl.allowed) {
    // 文案与密码错**完全一致**，不告诉对方「是被限流了还是密码错了」——
    // 否则等于确认「这个用户名存在且我在爆破它」。Retry-After 保留，脚本能看出节奏。
    return Response.json(
      { error: "用户名或密码不对" },
      { status: 401, headers: { "Retry-After": String(rl.resetInSeconds) } },
    );
  }

  try {
    const result = await login(username, password);
    if (!result.ok) {
      // 登录失败留痕（审计旁路，包 try/catch：审计再怎么坏也不能把 401 变成 500）。
      // detail 只记用户名，**绝不记密码**——哪怕是错的密码，也常是用户在别处的真实密码。
      try {
        await logAudit({
          action: "auth.login_failed",
          actor: null,
          detail: { username },
          req,
        });
      } catch {
        // logAudit 内部已经吞过异常，这里再兜一层，杜绝任何改变响应的可能
      }
      // 和 _components/LoginForm.tsx 的 401 文案**必须一致**：
      // 前端看到中文就直接显示，两边写法不同会在页面上露出两套说法。
      // 这句对「密码错 / 账号被封」是同一条，不泄露账号状态。
      return jsonError(401, "用户名或密码不对（如果账号已被停用，请联系管理员）");
    }
    // 登录成功留痕：actor 是刚验过的用户（id + 用户名快照）
    await logAudit({
      action: "auth.login",
      actor: { id: result.user.id, username: result.user.username },
      detail: null,
      req,
    });
    // 响应里不要带内部的 sessionVersion（前端用不到，也不该成为对外契约的一部分）；
    // 签名用的仍是完整 user（signSession 内部会取 sessionVersion）。
    const publicUser = {
      id: result.user.id,
      username: result.user.username,
      role: result.user.role,
      status: result.user.status,
      created_at: result.user.created_at,
    };
    const res = Response.json({ ok: true, user: publicUser });
    res.headers.append(
      "Set-Cookie",
      `${SESSION_COOKIE}=${encodeURIComponent(signSession(result.user))}; ${serializeCookie(
        sessionCookieOptions(req),
      )}`,
    );
    return res;
  } catch (e) {
    console.error("[auth/login] 失败:", (e as Error).message);
    return jsonError(500, "登录失败", (e as Error).message);
  }
}
