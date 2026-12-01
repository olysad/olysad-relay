export const dynamic = "force-dynamic";

/**
 * 自助注册已关闭：账号统一由管理员在 /admin 的「用户管理」里创建并分发。
 * 保留这个路由只为给老客户端一个明确答复，不再创建任何账号。
 *
 * 为什么连参数都不收：这是道关上的门，不该先解析请求体再判断。
 * 不支持的方法（PUT 等）由 Next 自动回 405，也不用在这里操心。
 */
export async function POST() {
  return Response.json(
    { error: "注册已关闭，请联系管理员开通账号" },
    { status: 403 },
  );
}
