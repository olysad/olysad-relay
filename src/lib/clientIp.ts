import type { NextRequest } from "next/server";

/**
 * 取调用方的客户端 IP（只用来「记一笔」，**不做任何安全判断**）。
 *
 * 2026-12-01 单独成模块的原因：
 *   - 原来这段写在转发路由里，而「限流」也需要 IP。但**限流不能用这里的值**：
 *     `x-forwarded-for` / `x-real-ip` 是请求头，调用方可以随便伪造，
 *     拿它当限流键等于把「换一个假 IP 就绕过限流」的钥匙送给对方。
 *     所以限流一律按**密钥 / 用户名**这类攻击者改不了的东西做键（见 ratelimit.ts 的注释）；
 *   - 这个函数的结果只进 relay_usage.client_ip 给人看，不参与放行与否。
 *
 * 取值顺序：x-forwarded-for 的第一段（最靠近客户端的那个）→ x-real-ip。
 * 不在可信代理后面时它就是调用方自报的，所以**只当参考信息**。
 */
export function clientIp(req: NextRequest): string | null {
  const fwd = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (fwd) return fwd.slice(0, 64);
  const real = req.headers.get("x-real-ip")?.trim();
  return real ? real.slice(0, 64) : null;
}
