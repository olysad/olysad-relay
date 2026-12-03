import type { NextRequest } from "next/server";

/**
 * 取调用方的客户端 IP。
 *
 * 2026-12-01 单独成模块的原因：
 *   - 原来这段写在转发路由里，而「限流」也需要 IP。但**默认**不能拿这里的值做限流：
 *     `x-forwarded-for` / `x-real-ip` 是请求头，在自建服务器上调用方可以随便伪造，
 *     拿它当限流键等于把「换一个假 IP 就绕过限流」的钥匙送给对方。
 *     所以限流一律按**密钥 / 用户名**这类攻击者改不了的东西做键（见 ratelimit.ts 的注释）；
 *   - 这个函数的结果主要进 relay_usage.client_ip 和审计日志，给人看。
 *
 * **例外（2026-12-03 加）**：登录限流的 IP 桶（`ratelimit.hitLoginRateLimit`）用的也是这里
 * 取到的值。依据是实测——**Vercel 会覆盖 x-forwarded-for**，客户端自带的段不生效
 * （发 `X-Forwarded-For: 1.2.3.4` 或 `9.9.9.9, 8.8.8.8`，审计里记的都是真实 IP）。
 * 所以在本项目当前部署下它是可信的。⚠️ 这条前提来自部署环境，迁出 Vercel 或前面
 * 加了自己的反代时要重新确认，见 docs/SECURITY.md 的「限流的键为什么（默认）不用 IP」。
 *
 * 取值顺序：x-forwarded-for 的第一段（Vercel 写入的真实客户端 IP）→ x-real-ip。
 */
export function clientIp(req: NextRequest): string | null {
  const fwd = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (fwd) return fwd.slice(0, 64);
  const real = req.headers.get("x-real-ip")?.trim();
  return real ? real.slice(0, 64) : null;
}
