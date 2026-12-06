import { NextRequest } from "next/server";
import { jsonError, requireApiUser, serverError } from "@/lib/apiAuth";
import { deleteChat, getChat } from "@/lib/chatStore";
import { logChatDelete } from "@/lib/upstreamError";

export const dynamic = "force-dynamic";

/**
 * 单个会话：读取 + **硬删**。
 *
 *   GET    /api/me/chats/<id> → 200 { chat: { id, title, model, created_at, updated_at, messages: [...] } }
 *          （`messages[]` 每项含 `images: [{key,mime,bytes}] | null`，R2 存图 2026-12-06）
 *   DELETE /api/me/chats/<id> → 200 { ok: true }     并写一条审计 `chat.delete`
 *   401  → { error: "未登录" }（两个方法都是，requireApiUser 给）
 *   404  → { error: "会话不存在" }（两个方法都是：不存在 / 不是你的 / id 不合法，同一个响应）
 *   500  → { error: "读取会话失败" } / { error: "删除会话失败" }
 *   405  → 其余方法（带 allow 头）
 *
 * 契约见 `docs/CHAT-V2-CONTRACT.md` 3.3 / 3.4，字段名和状态码**不要自己发挥**。
 *
 * ## 🚨 越权红线（改这个文件前先读）
 *
 * 1. **`userId` 只从会话取**（`requireApiUser(req)` 的 `user.id`），
 *    绝不从请求体 / 查询串 / 路径里取。这个路由**没有请求体参数**，GET / DELETE 都不读 body。
 * 2. `[id]` 只是「要哪一条」的**选择器**，不是身份的来源。
 *    数据层的 `getChat()` / `deleteChat()` 都把 `user_id` 当查询条件（`.eq`），
 *    所以「拿别人的 id」查出来是 null，不是「查出来再比一下」。
 * 3. **「不存在」「不是你的」「id 不是正整数」一律 404，响应体逐字节一致**。
 *    区分开（例如别人的会话回 403、不存在的回 404）等于给攻击者一个
 *    「这个 id 存在、只是不归你」的探测口。所以 `[id]` 解析失败也**不回 400**——
 *    400 和 404 的差异本身就是信息。
 * 4. 404 用的是**字面常量** `CHAT_NOT_FOUND`，不把数据层的 `Error.message` 透出去
 *    （那条 message 里可能带 PostgREST 的原文，见 `apiAuth.serverError` 的注释）。
 *
 * ## 硬删语义（用户 2026-12-05 拍板，不要推翻）
 *
 * - **删了就是真的没了**：没有回收站、没有转储、不做软删。
 *   `relay_chats.deleted_at` 这一列存在但**代码不读不写**。
 * - 删的消息由 `chatStore.deleteChat()` **先删消息再删会话**，理由写在那个文件头。
 * - 幂等性：删第二次拿到 404（记录真的没了），前端据此把本地状态也删掉。
 * - 删除成功后写审计 `chat.delete`：只记「谁、什么时候、哪个会话 id」，
 *   **不记标题不记内容**——否则硬删就成了自欺欺人（内容在审计表里躺着）。
 *   审计是旁路记录，`logAudit` 内部已经吞掉所有写库失败，
 *   所以它**不会**把一次成功的删除变成 500；这里的 try/catch 只是多一层保险。
 *
 * ## 为什么 GET 直接回整份消息
 *
 * 侧边栏点开一个会话就要一次性画完，分页反而要多一个「加载更多」的状态分支。
 * 条数受 `chatLimits.MAX_HISTORY_MESSAGES` 约束的是**发给上游**的那部分，
 * 库里的历史可以更长；真到了几千条再讨论分页（契约 3.3 没有分页字段）。
 */

/** `[id]` 解析失败时的统一响应（不要改成 400，理由见文件头 3） */
const CHAT_NOT_FOUND = () => jsonError(404, "会话不存在");

type Ctx = { params: Promise<{ id: string }> };

/**
 * 路径里的 `[id]`：只认**正整数**（十进制、无符号、无小数、无指数）。
 *
 * **前导零等其他写法一律 404，避免同一个 id 出现多条路径写法。**
 * 路径参数是字符串标识符，不是数值：`/chats/12` 与 `/chats/000012` 若都放行，
 * 同一个会话就有两条 URL，日志、缓存、审计里的 id 写法会分裂，
 * 而前端永远发 `String(chat.id)`、放行不带来任何用户价值。只认一种写法。
 *
 * 为什么不用 `Number(id) > 0 && Number.isInteger`：那样 `"1e3"`（1000）、`"0x10"`（16）、
 * `" 12 "`（空白）都会被接受，路径和数据库 id 之间多出一层没人预期的换算。
 * 直接卡正则，只放行「人手输入的那个数」。
 *
 * 还要卡 `MAX_SAFE_INTEGER`：`Number("9007199254740993")` 会丢精度，
 * 静默映射到另一个 id 上——那等于放行了一个「看起来是数字、实际是别人 id」的路径。
 */
function parseChatId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/* ------------------------------------------------------------------ */
/* images 透传（2026-12-06，契约 3.2）                                  */
/* ------------------------------------------------------------------ */

/** 一条落库的图片引用（契约 1.1 的唯一形状：只有 key / mime / bytes） */
interface StoredImageRef {
  key: string;
  mime: string;
  bytes: number;
}

/**
 * 把库里的 `images`（jsonb）洗成契约 1.1 的形状：**只认三字段，其它一律剥掉**。
 *
 * ## 为什么要洗而不是原样透传
 *
 * `images` 是 jsonb，写进去的时候是我们控制的，但读出来的东西**不该无条件信任**：
 *   - 老数据 / 手改数据可能是任何形状（字符串、对象、缺字段）；
 *   - 未来如果有人手滑多写了字段，前端就会跟着多一个「不知道谁在用」的字段。
 *
 * 这里只做**形状**过滤，**不做归属校验**——
 * 数据层 `getChat(chatId, user.id)` 已经把 `user_id` 当查询条件筛过了（文件头红线 1），
 * 所以读出来的消息必然是本人的。再加一道前缀校验只会让「两处逻辑迟早分叉」
 * （PITFALLS 里同类查询写两遍的坑）。
 *
 * 无法识别的条目**丢掉**而不是塞一个空对象：前端拿着空 key 去请求 `/api/img/` 只会得 404。
 *
 * @returns 没有合法条目时返回 `null`（= 这条消息没有图，老数据全是这样）
 */
function normalizeImages(raw: unknown): StoredImageRef[] | null {
  if (!Array.isArray(raw)) return null;
  const out: StoredImageRef[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const o = item as Record<string, unknown>;
    if (typeof o.key !== "string" || !o.key) continue;
    if (typeof o.mime !== "string" || !o.mime) continue;
    // bytes 只用于展示 / 配额，不是鉴权依据；不是数字就当 0，不让它把整条记录丢掉
    const bytes = typeof o.bytes === "number" && Number.isFinite(o.bytes) && o.bytes > 0 ? o.bytes : 0;
    out.push({ key: o.key, mime: o.mime, bytes });
  }
  return out.length > 0 ? out : null;
}

export async function GET(req: NextRequest, ctx: Ctx) {
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  const { id: raw } = await ctx.params;
  const chatId = parseChatId(raw);
  if (chatId == null) return CHAT_NOT_FOUND();

  try {
    // userId 来自会话；不属于这个人的会话在数据层就是 null
    const chat = await getChat(chatId, user.id);
    // 不存在 / 不是你的：同一个 404，不做任何区分
    if (!chat) return CHAT_NOT_FOUND();
    /*
     * 契约 3.2：`messages[]` 每项多一个 `images`（或 `null`）。
     *
     * 数据层（`chatStore.ts`）读出来的 `StoredMessage` 形状由**它那边**负责，
     * 以后加字段不用改这里；这里只保证 `images` 这一个字段的形状是契约 1.1。
     * 用 `as` 而不是改数据层的类型：那个类型是别人的地盘（文件分工），
     * 这边多认一个可选字段不会让两边的定义互相对不上。
     */
    const messages = chat.messages.map((m) => {
      const src = m as unknown as { images?: unknown };
      return { ...m, images: normalizeImages(src.images) };
    });
    return Response.json({ chat: { ...chat, messages } });
  } catch (e) {
    return serverError("读取会话失败", e);
  }
}

export async function DELETE(req: NextRequest, ctx: Ctx) {
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  const { id: raw } = await ctx.params;
  const chatId = parseChatId(raw);
  if (chatId == null) return CHAT_NOT_FOUND();

  try {
    const { deleted } = await deleteChat(chatId, user.id);
    if (!deleted) return CHAT_NOT_FOUND();

    // 先业务成功、再记审计（顺序不能反，见 audit.ts 的约定）。
    // actor 从会话取，不能来自请求体；审计失败不影响下面的 200。
    try {
      await logChatDelete({ id: user.id, username: user.username }, chatId);
    } catch {
      // logAudit 自己已经打了日志，这里静默：删除已经发生了，不能因此回 500
    }

    return Response.json({ ok: true });
  } catch (e) {
    return serverError("删除会话失败", e);
  }
}

/** 只支持 GET / DELETE：其余方法一律 405，并声明允许的方法 */
function methodNotAllowed(): Response {
  return new Response(JSON.stringify({ error: "method not allowed", detail: "只支持 GET / DELETE" }), {
    status: 405,
    headers: { "content-type": "application/json", allow: "GET, DELETE" },
  });
}

export const POST = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
