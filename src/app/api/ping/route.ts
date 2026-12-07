import { statsEnabled } from "@/lib/config";
import { getIpTrustMode, type IpTrustMode } from "@/lib/settings";

export const dynamic = "force-dynamic";

/**
 * 健康检查 / 首页「测试连通性」按钮。
 *
 * 2026-12-01 起**不再返回上游地址**。以前这里带着 `target: relayTarget()`，
 * 这个接口是公开的，等于把「你的上游是谁、在哪儿」告诉所有访客——
 * 和首页 curl 示例泄露上游域名是同一类问题，只是更隐蔽（不在页面上，在接口里）。
 * 现在只回「活没活 + 统计开没开」，这两个不敏感；
 * 上游地址只有管理员在 /admin（要登录）里才看得到。
 *
 * 2026-12-04 加了 `ipTrust`（见 docs/ledger/PITFALLS.md 里 CDN 前置那条）：
 * 现在「拿到的客户端 IP 可不可信」由后台的 `ip_trust_mode` 决定，
 * 这值配错了的表现是**静默降级**——限流照样回 200，只是按 CF 节点 IP 计数、
 * 等于没生效。放在这个公开健康检查里，是为了让部署完成后一条 curl 就能确认
 * 「这台实例现在到底按哪种方式取 IP」，不用先去登录后台。
 */

/**
 * 读模式值。**任何异常都兜成 "none"，绝不往外抛**：
 * 这个接口是公开的、匿名可访问、首页挂着按钮会调它，
 * 读配置炸了（数据库挂了 / 表还没建 / 解密钥匙换了）最多是「IP 模式显示不认识」，
 * 不能把健康检查变成 500 —— 那样监控会以为整站倒了，而实际上转发还好好的。
 *
 * 兜成 "none" 而不是别的值：它跟运行时的实际行为一致（读不到配置时
 * resolveClientIp 本来就 fail-closed 当 none），报出来的就是真实情况，不是谎言。
 */
async function ipTrustModeOrNone(): Promise<IpTrustMode> {
  try {
    return await getIpTrustMode();
  } catch (e) {
    console.error("[ping] 读 ip_trust_mode 失败，按 none 上报:", (e as Error)?.message);
    return "none";
  }
}

/**
 * 响应形状（**公开接口，只加不改**，前端 HomeActions 只读 ok / stats）：
 *
 *   { ok: true, stats: "enabled" | "disabled", time: "<ISO>", ipTrust: "<模式>" }
 *
 * `ipTrust` ∈ "cloudflare" | "vercel" | "direct" | "none"，就是解析后的生效模式。
 * **只回这一个词，绝不回 `origin_verify_key`**，也不回它的打码预览 / 长度 / 配没配——
 * 密钥本身以及任何能缩小猜测范围的派生信息都不该出现在匿名接口里
 * （「配没配」只在管理员可见的 /api/admin/settings 的 ip_trust.origin_key_configured 里回）。
 */
export async function GET() {
  return Response.json({
    ok: true,
    stats: statsEnabled() ? "enabled" : "disabled",
    time: new Date().toISOString(),
    ipTrust: await ipTrustModeOrNone(),
  });
}
