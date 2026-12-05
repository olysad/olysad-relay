import { NextRequest } from "next/server";
import { jsonError, serverError } from "@/lib/apiAuth";
import { forward } from "@/lib/forward";
import { getWebModelWhitelist } from "@/lib/modelWhitelist";
import { requireUser } from "@/lib/session";
import { checkOrigin, chatSegs, validateChatBody } from "./guard";

// 跟 /[...path] 一样：Vercel Hobby 上限 5 分钟。流式对话可能聊很久，
// 不声明就会用默认超时（10 秒级），长回答直接断流。
export const maxDuration = 300;
export const dynamic = "force-dynamic";

/**
 * 站内网页对话的**适配层**。
 *
 * 只做三件小事：**认人（Cookie 会话）→ 查白名单 → 把 body 校验后交给 `forward()`**。
 * 真正的转发、限流、额度闸门、计费、记账、SSE 嗅探全在 `src/lib/forward.ts` 里，
 * 这里是**第二个入口**，和 `/v1/*`（认 `sk-oly-*` 密钥）共用同一份实现。
 *
 * ```
 * 浏览器 POST /api/chat { model, messages }
 *    → CSRF（Origin 必须本站）
 *    → requireUser()          未登录 401
 *    → getWebModelWhitelist() 空 = 503
 *    → validateChatBody()     纯文本 / 反多模态 / 反联网
 *    → forward({segs:写死, keyId:null, userId}, req, {rateKey, allowedModels})
 *    → 响应原样透传（含 SSE）
 * ```
 *
 * ## 三件它**绝对不做**的事
 *
 * 1. **不生成任何 key。** 身份就是会话里的 userId，`keyId` 恒为 `null`
 *    （记账里 `key_id = null` 就是「网页版」，见 docs/CHAT-UI.md）。
 * 2. **不走 HTTP。** `forward()` 是普通函数调用，没有「后端 fetch 自己的域名」
 *    那一环，也就没有 Host 匹配、超时、多实例一致性这些问题。
 * 3. **不解析响应。** 流式 SSE 原样透传——`teeForUsage` 已经在 `forward()` 里
 *    嗅探 usage 了，这里再包一层只会破坏流。
 *
 * ## 本阶段的接口范围（2026-12-05 用户明确）
 *
 * **只做纯文本聊天**：不联网搜索、不图片 / 多模态。
 * 这些请求在**入口直接 400 拒绝**，不透传给上游让它自己报错——
 * 上游报错之前 `forward()` 会先记一笔调用（读库 + 写库），
 * 而联网还会带来额外上游计费和不可控延迟，试点期成本必须可控。
 * 完整拒绝清单见 `./guard.ts`。
 */

/** 只收 POST。其余方法一律 405（含 GET：这个口子不提供任何读取能力） */
function methodNotAllowed(): Response {
  return new Response(JSON.stringify({ error: "method not allowed", detail: "只支持 POST" }), {
    status: 405,
    headers: { "content-type": "application/json", allow: "POST" },
  });
}

export async function POST(req: NextRequest): Promise<Response> {
  // ── ① CSRF：同源校验 ──────────────────────────────────────────────
  //
  // **必须排在鉴权之前**：跨站页面诱导浏览器发来的请求根本不该走到「查会话」那一步
  // （那是一次验签 + 一次回库查用户）。先挡掉，省一次库，也少一处日志噪音。
  //
  // decided 细节在 guard.ts 的 checkOrigin：Origin → Referer → Sec-Fetch-Site，
  // 三者都没有 → 403。会话 Cookie 是 SameSite=Lax（auth.ts:201），
  // 但那挡不住同站子域和插件，所以这一道不能省。
  const origin = checkOrigin(req.headers);
  if (!origin.ok) {
    // 原因只进服务端日志（排查用），响应里不回——不告诉探测者「你差哪一个头」。
    // 回 403「请求来源不被接受」而不是 401：这不是登录问题。
    console.warn("[chat] CSRF 拒绝:", origin.reason);
    return jsonError(403, "请求来源不被接受", "只能从本站页面发起对话请求");
  }

  // ── ② 认人：Cookie 会话 ──────────────────────────────────────────
  //
  // 用 requireUser()（session.ts:60）而不是 requireApiUser(req)：
  // 前者走 `cookies()`，后者从 req 的 Cookie 头手工解析（apiAuth.ts:85）。
  // 两者等价，但 task-4 契约指定的是 requireUser，而且它能顺带受益于
  // Next 对 `cookies()` 的上下文处理。未登录 → 401。
  //
  // 注意 requireUser 内部有「查库失败退回签名」的降级（session.ts:69-75）。
  // 那个降级**可以接受**：这里要的只是「这个人是谁」，
  // 真正能花钱的闸门（额度 / 上游密钥 / 记账）都在 forward() 里，
  // 每一个都会回库，不会因为降级而漏算钱。
  const user = await requireUser();
  if (!user) return jsonError(401, "未登录", "请先登录再使用网页对话");

  // ── ③ 模型白名单（成本闸门）──────────────────────────────────────
  //
  // 注意 `getWebModelWhitelist()` 的语义（modelWhitelist.ts:143）：
  //   - 库里**没配过** → 回退到代码里的试点默认名单（**非空**，18 个模型）；
  //   - 库里**配成空数组** → `[]`（主动关闭）；
  //   - **读库失败** → `[]`（fail-closed，不拿默认名单顶上）。
  //
  // 所以「返回 `[]`」的含义是「现在不能开」，而不是「没配就不限制」。
  // 这里把它当成**总开关**：空名单 → 503，连 body 都不读。
  //
  // 503 的文案刻意**不写「请联系管理员」**（lead 2026-12-05 定的）：
  // 普通用户看到那句会真的去问，而管理员未必知道自己在 /admin 里关了什么。
  // 用户只需要知道「现在用不了」。
  let whitelist: string[];
  try {
    whitelist = await getWebModelWhitelist();
  } catch (e) {
    // getWebModelWhitelist 自己已经兜了读库异常并回 []，这里只是防御性兜底：
    // 万一以后它改成会抛，绝不能让它冒成 500（500 会让人去查错方向）。
    return serverError("读取模型名单失败", e);
  }
  if (!Array.isArray(whitelist) || whitelist.length === 0) {
    return jsonError(503, "网页对话暂未开放");
  }

  // ── ④ 请求体校验（纯文本 / 反多模态 / 反联网）─────────────────────
  //
  // **必须在 forward() 之前**：forward 一旦被调用就会查限流、查额度、查上游密钥，
  // 而多模态 / 联网请求是「本阶段不支持」而不是「这次失败」，
  // 不该占用任何一次库查询，也不该在记账里留下任何痕迹。
  //
  // **体积闸门必须在这里先判一次**（2026-12-05，对抗复核抓到的线上挂风险）。
  //
  // 为什么不靠 forward() 里那个 30MB 闸门：`forward()` 的闸门在它自己读 body 时
  // 才生效，位置在「白名单 / 额度」之后。而这个入口为了校验 `content` 必须提前把
  // body 读成 JSON——`clone().json()` 会**先把整条流读满内存**，819MB 的 body
  // 在走到 forward 的闸门之前就已经全部进来了，外加 clone 的 tee 缓冲还会翻倍。
  // 结果是网页入口绕过了 forward 里那道「防撑爆 Vercel 内存」的防线。
  //
  // 这里判完，forward 的闸门仍然保留（API 入口还要用），两边都挡不冲突。
  // 优先看 `content-length`（不用读 body 就能拒）；拿不到时（分块传输）
  // 退化到读完之后再看实际字节数——那种情况仍然会读满，但至少会被拒。
  const CHAT_MAX_BODY_BYTES = 30 * 1024 * 1024;
  const declaredLen = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLen) && declaredLen > CHAT_MAX_BODY_BYTES) {
    return jsonError(413, "request body too large", "请求体不能超过 30 MB");
  }

  // 这里读的是**克隆出来**的请求体，不是 `req` 自己的 body。
  //
  // ⚠️ 这个 clone 是必须的，不是保险措施：`forward()` 内部会 `await req.arrayBuffer()`
  // （forward.ts 里那处）把 body 原样读出来转发，而一个 Request 的 body 流**只能读一次**。
  // 直接 `await req.json()` 会先把流读空，接着 forward 里读到的就是
  // `TypeError: Body is unusable: Body has already been read`（实测踩到）。
  // `req.clone()` 会 tee 出两条独立的流，校验用一条，转发用另一条，互不影响。
  //
  // 注意 clone **必须在向前读之前**做，而且只做一次。
  let raw: unknown;
  try {
    raw = await req.clone().json();
  } catch {
    return jsonError(400, "invalid body", "请求体必须是合法的 JSON");
  }

  const checked = validateChatBody(raw);
  if (!checked.ok) {
    return jsonError(checked.status, checked.error, checked.detail);
  }

  // ── ⑤ 交给转发核心 ───────────────────────────────────────────────
  //
  // `segs` **写死**（guard.ts 的 chatSegs()）：前端传什么都影响不了打哪个上游接口。
  // `keyId: null`：网页版不属于任何一把密钥（记账 key_id = null 即「网页版」）。
  // `userId`：计费归属与限额求和的**唯一依据**。
  //
  // `rateKey` 必须传 `relay:user:<id>`：不传的话 `keyId` 恒为 null，
  // 所有网页用户会挤进同一个 `relay:global` 桶（300 次/分钟全站共享），互相限流。
  //
  // `allowedModels` 传给 forward 再判一次模型（`forward.ts:388`）：
  //   - 这里传的 `whitelist` **必然非空**（空的上一步已经 503 了）；
  //   - 不在名单 → 400 `model not allowed`，**不转发、不记账、不查额度**；
  //   - 判定用的是 body 里的原始 model，**不改模型名、不做大小写归一化**
  //     （正常转发时也不改——`forward()` 只注入 `stream_options`）。
  //
  // 已知的选择：如果前端偷传了 `path` / `segs` / `url` 这类字段，
  // 它们会**原样跟着 body 转发给上游**（我们没有任何字段是「从 body 里取路径」的），
  // 所以既不会改变实际打哪个接口，也不会造成越权；上游多半会忽略它们。
  // **不删字段**是有意的：这一版的原则是「只校验、不改造」，
  // 悄悄删字段会让前端排查时找不到自己发的东西去哪了。
  //
  // 响应（含 SSE 流）**原样返回**，不包装、不改形状、不重算 usage。
  return forward(
    { segs: chatSegs(), keyId: null, userId: user.id },
    req,
    { rateKey: `relay:user:${user.id}`, allowedModels: whitelist },
  );
}

/** 405：这个口子只收 POST */
export const GET = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
export const HEAD = methodNotAllowed;
export const OPTIONS = methodNotAllowed;
