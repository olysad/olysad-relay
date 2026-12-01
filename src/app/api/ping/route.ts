import { statsEnabled } from "@/lib/config";

export const dynamic = "force-dynamic";

/**
 * 健康检查 / 首页「测试连通性」按钮。
 *
 * 2026-12-01 起**不再返回上游地址**。以前这里带着 `target: relayTarget()`，
 * 这个接口是公开的，等于把「你的上游是谁、在哪儿」告诉所有访客——
 * 和首页 curl 示例泄露上游域名是同一类问题，只是更隐蔽（不在页面上，在接口里）。
 * 现在只回「活没活 + 统计开没开」，这两个不敏感；
 * 上游地址只有管理员在 /admin（要登录）里才看得到。
 */
export async function GET() {
  return Response.json({
    ok: true,
    stats: statsEnabled() ? "enabled" : "disabled",
    time: new Date().toISOString(),
  });
}
