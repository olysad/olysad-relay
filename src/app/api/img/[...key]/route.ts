import { NextRequest } from "next/server";
import { jsonError } from "@/lib/apiAuth";
import { getImage, r2Configured } from "@/lib/r2";
import { requireUser } from "@/lib/session";

export const dynamic = "force-dynamic";

/**
 * 聊天图片的**鉴权代理**：`GET /api/img/<key>` → R2 里的原字节。
 *
 * ```
 * 浏览器 <img src="/api/img/u1/c7/<uuid>.jpg">
 *    → requireUser()           没登录 401
 *    → r2Configured()          没配 R2 → 404（和「没有这张图」同一个响应）
 *    → key 前缀必须是 u<userId>/   否则 404
 *    → getImage(key)           取不到 → 404
 *    → 200 + 原 content-type + etag + 长缓存
 * ```
 *
 * ## 为什么是代理，不直接把 R2 地址给前端
 *
 * 聊天图是私密内容。桶是私有的，前端如果拿到签名 URL，等于「拿到链接谁都能看」，
 * 而且 URL 会进浏览器历史、进 referer、被中间代理缓存。代理这一跳多花的是我们
 * 自己的出口流量（R2 出口免费），换来的是**只有本人能看到自己的图**。
 * 详细取舍见 `docs/future/R2-CHAT-IMAGES.md` 3.3。
 *
 * ## 🚨 越权红线（改这个文件前先读）
 *
 * 1. **归属只认 `u<userId>/` 前缀**（契约 1.2）。`userId` 只从会话取
 *    （`requireUser()`），绝不从路径 / 查询串 / 请求体里取——路径是**要什么**，
 *    不是**你要谁的数据**。中间段（`c<chatId>`）**不参与鉴权**判断：
 *    会话 id 可猜，但前缀里的用户 id 猜不了；而且落库时 chatId 可能还是 `c0`（新会话第一轮）。
 * 2. **不属于自己、不存在、R2 没配，一律同一个 404**。区分开（403 / 503 / 404 各一种）
 *    等于给攻击者一个「这个 key 存在、只是不归你」的探测器。
 *    503 也不行：那会告诉对方「服务器上有这个功能，只是暂时不可用」。
 * 3. **绝不回传 `Error.message`**：`serverError()` 只在**真出错**（R2 配置齐了但取图抛错）时用，
 *    否则一律走 `notFound()`。
 *
 * ## 缓存策略（`private, max-age=31536000, immutable`）
 *
 * - `private`：**只有浏览器自己**能缓存，中间代理不许存——这是私密内容。
 * - `immutable` + 一年：对象 key 里带 UUID，**内容永远不会变**（同一 key 绝不覆盖写），
 *   所以可以放心长缓存。删会话时 R2 对象会被删，但那时数据库消息也没了，
 *   不会再有人请求这个 key。
 * - `etag` 用 `getImage()` 回来的 mime 合成——**不用字节算哈希**：
 *   key 本身已经唯一，重新算一遍哈希只是多烧 CPU。浏览器拿着 ETag 再来时
 *   我们仍然会去 R2 取一次（没法只凭 key 回 304，因为不知道内容有没有变），
 *   所以这里的 ETag 主要是**给下游缓存层**对齐用的，省的是传输，不是取图。
 *
 * ## 为什么不是 catch-all 就一定不行
 *
 * key 里带 `/`（`u1/c7/xxx.jpg`）。普通动态段 `[key]` 匹配不了斜杠，
 * 只能是 `[...key]`（catch-all）。catch-all 给的 `params.key` 是**已解码的段数组**，
 * 用 `join("/")` 还原——注意不能再 `decodeURIComponent` 一次，否则 `%2F` 会被二次解码。
 */

/** 所有「不给看」的情况共用这一个响应：逐字节一致，不做任何区分 */
function notFound(): Response {
  return jsonError(404, "找不到");
}

/**
 * 校验 key 归属 + **形状**。
 *
 * ## 为什么不能只判 `startsWith`
 *
 * 2026-12-06 评审 A 实测出来的越权（🟡-3，是真能复现的）：
 *
 * ```
 * GET /api/img/u1%2F..%2Fu12/c5/secret.jpg
 *   → catch-all 的 segs 是**已解码**的：["u1/../u12", "c5", "secret.jpg"]
 *   → join 回去 key = "u1/../u12/c5/secret.jpg"
 *   → startsWith("u1/") 成立 ✅ 放行
 *   → r2.ts 的 objectUrl() 用 new URL() 拼路径，**URL 规范化把 `..` 吃掉**
 *   → 实际请求 /chat-images/u12/c5/secret.jpg  ← 用户 12 的图
 * ```
 *
 * 前缀判断通过、实际对象却是别人的——**校验用的字符串和请求用的路径不是同一个东西**。
 * 同族的还有 `//`、反斜杠、`%`（segs 已解码一次，再带 `%` 会和 `encodeKeyPath` 对不上）。
 *
 * ## 做法：**完全匹配生成侧的形状**
 *
 * `r2.ts` 的 `putImage` 只会拼出 `u<id>/c<chatId>/<uuid>.<ext>`（`randomUUID()` + 四类扩展名），
 * 所以合法 key 的集合是**封闭的**。这里按这个形状整串匹配，`..` / `%` / `//` / `\`
 * 自然一个都进不来——比「禁止某些字符」的黑名单更可靠（黑名单总有漏的写法）。
 *
 * 正则里的 `(\\d+)` 把 user id **整体**抓出来再比数值：`u1` 不会匹配上 `u12`
 * （`u12/...` 的整串形状虽然合法，但分组抓出来是 `12`，和 `1` 不等）。
 */
const KEY_SHAPE = /^u(\d+)\/c\d+\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|gif)$/;

function ownedByUser(key: string, userId: number): boolean {
  const m = KEY_SHAPE.exec(key);
  if (!m) return false;
  return Number(m[1]) === userId;
}

type Ctx = { params: Promise<{ key: string[] }> };

export async function GET(_req: NextRequest, ctx: Ctx): Promise<Response> {
  // ① 认人：Cookie 会话。没登录回 401（前端据此跳登录页）
  const user = await requireUser();
  if (!user) return jsonError(401, "unauthorized");

  // ② 路径里的 key：catch-all 给的是段数组，段里不会有 `/`，join 回去还原原始 key
  const { key: segs } = await ctx.params;
  const key = (segs ?? []).join("/");
  if (!key) return notFound();

  // ③ 归属：**先判形状 + 归属，再去问 R2**。顺序是有意的——
  //    越权的 key 不该产生一次 R2 请求（既省流量，也不给攻击者拿「响应时间差」探测的机会）
  if (!ownedByUser(key, user.id)) return notFound();

  // ④ R2 没配置：整个功能关闭，图片就是「没有」。不能回 503（那等于告诉对方「这里本来有东西」）
  let configured = false;
  try {
    configured = await r2Configured();
  } catch {
    // 读配置的异常同样按「没有这个功能」处理：图片是锦上添花，不该在页面里炸成 500
    configured = false;
  }
  if (!configured) return notFound();

  // ⑤ 取图（不存在时 getImage 返回 null）
  let obj: { bytes: Uint8Array; mime: string } | null;
  try {
    obj = await getImage(key);
  } catch (e) {
    // 配置齐了但取图抛错：这是真故障，记日志后仍然回 404——
    // 前端对这个 key 只有「有图 / 没图」两种处理，回 500 会让 <img> 显示裂图占位，
    // 而用户能做的只有刷新，多一个状态码没有价值。日志里才有排查信息。
    console.error("[img] 读取 R2 对象失败:", key, (e as Error).message);
    return notFound();
  }
  if (!obj) return notFound();

  /*
   * ⑥ 正常返回原字节。
   *
   * `content-type` 用 R2 里存的那份（落库时已校验过白名单，见 guard.ts 的 IMAGE_ALLOWED_MIME），
   * 不根据 key 的扩展名猜——猜错会让浏览器按 HTML 去解析一张图（还是私密内容）。
   * `content-length` 由 Uint8Array 自动算好。
   *
   * 无 `Content-Disposition`：这是给 <img> 内联用的，不是下载。
   * `X-Content-Type-Options: nosniff`：万一哪天 mime 被污染成文本类型，
   * 也不让浏览器去嗅探成可执行的东西。
   */
  return new Response(new Uint8Array(obj.bytes), {
    status: 200,
    headers: {
      "content-type": obj.mime,
      "cache-control": "private, max-age=31536000, immutable",
      etag: `"${obj.mime}-${key}"`,
      "x-content-type-options": "nosniff",
    },
  });
}

/** 只支持 GET / HEAD：图片是只读资源，其它方法一律 405 并声明允许的方法 */
function methodNotAllowed(): Response {
  return new Response(JSON.stringify({ error: "method not allowed", detail: "只支持 GET / HEAD" }), {
    status: 405,
    headers: { "content-type": "application/json", allow: "GET, HEAD" },
  });
}

/**
 * HEAD 与 GET **行为一致**，只是不带 body（RFC 9110 §9.3.2）。
 *
 * 为什么不直接 405：有些缓存层 / CDN 用 HEAD 探测资源，拿到 405 可能判定
 * 「这个资源不可缓存」，让 `immutable` 的承诺打折；而且同一条 URL
 * GET 能取、HEAD 不能，本身就违反 HTTP 语义。
 * 实现上**复用 GET**（同一份鉴权 / 前缀 / 存在性判断），只把 body 抹掉 ——
 * 两份实现迟早分叉，那正好是越权的温床。
 */
export async function HEAD(req: NextRequest, ctx: Ctx): Promise<Response> {
  const res = await GET(req, ctx);
  // 状态码和头原样保留（缓存层要看的就是这些），body 换成空的；
  // `content-length` 由新的空 body 重算，不能沿用 GET 的
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(null, { status: res.status, headers });
}

export const POST = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
export const OPTIONS = methodNotAllowed;
