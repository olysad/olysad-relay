import { NextRequest } from "next/server";
import { requireApiUser, serverError } from "@/lib/apiAuth";
import { getWebModelWhitelist } from "@/lib/modelWhitelist";

export const dynamic = "force-dynamic";

/**
 * 网页对话可用的模型清单。
 *
 *   GET → 200 { models: string[], open: boolean }
 *   401 → 未登录（requireApiUser 给）
 *   500 → 读配置失败
 *
 * ## 为什么要有这个接口
 *
 * 前端对话页得知道「现在能用哪些模型」才能画下拉框、选默认值。
 * 不给的话前端只能把名单写死一份 —— 那管理员在后台改了名单，页面就不对了。
 *
 * ## `open` 字段
 *
 * `open = models.length > 0`。**名单为空时仍然回 200**（不是 503）：
 * 这个接口的语义是「读配置」，不是「开服务」；返回空数组让前端能显示
 * 「对话未开放」的说明页，而不是一句报错。真正的 503 在 `/api/chat` 上
 * （名单为空时那里连 `forward()` 都不进）。
 * 前端不用自己算 `models.length`，少一个容易写错的地方。
 *
 * ## 顺序
 *
 * **保持白名单顺序**，不排序、不去重（`getWebModelWhitelist` 内部已去重）：
 * 名单里第一个就是前端要默认选中的那个。管理员想换默认模型，
 * 把想用的那个挪到第一行即可，不需要额外配置项。
 *
 * ## 为什么不复用 `getWebModelWhitelistState()`
 *
 * 那个函数多返回一个 `configured`，是**管理端**才需要的信息
 * （「现在用的到底是代码里的默认名单，还是库里配的」）。
 * 普通用户不需要知道，知道了也只是让前端多一个不该由用户判断的分支。
 * 这里用 `getWebModelWhitelist()` 就行，两者读的是同一份数据。
 */
export async function GET(req: NextRequest) {
  // AuthResult 是判别联合：先判 error，收窄之后 user 才一定存在
  const { error } = await requireApiUser(req);
  if (error) return error;

  let models: string[];
  try {
    models = await getWebModelWhitelist();
  } catch (e) {
    // getWebModelWhitelist 自己兜了读库异常（回 []），这里防御性兜底：
    // 万一以后它改成会抛，也绝不能冒成 500 —— 500 会让人去查错方向。
    return serverError("读取模型名单失败", e);
  }

  // 防御性判断：以后有人把返回值改成别的东西，也不要让前端拿到一个非数组
  const list = Array.isArray(models) ? models : [];
  return Response.json({ models: list, open: list.length > 0 });
}

/** 只读接口：写方法一律 405，并声明允许的方法 */
function methodNotAllowed(): Response {
  return new Response(JSON.stringify({ error: "method not allowed", detail: "只支持 GET" }), {
    status: 405,
    headers: { "content-type": "application/json", allow: "GET" },
  });
}

export const POST = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
