import { NextRequest } from "next/server";
import { jsonError, requireApiUser, serverError } from "@/lib/apiAuth";
import { createChat, listChats } from "@/lib/chatStore";

export const dynamic = "force-dynamic";

/**
 * 我的对话会话：列表 + 新建。
 *
 *   GET  → 200 { chats: [{ id, title, model, created_at, updated_at }] }   （最多 200 条）
 *   POST → 201 { chat: { id, title: "新对话", model, created_at, updated_at } }
 *   401  → { error: "未登录" }（两个方法都是，requireApiUser 给）
 *   500  → { error: "读取对话列表失败" } / { error: "新建会话失败" }
 *   405  → 其余方法（带 allow 头）
 *
 * 契约见 `docs/CHAT-V2-CONTRACT.md` 3.1 / 3.2，字段名和状态码**不要自己发挥**。
 *
 * ## 为什么要这个接口
 *
 * 2026-12-05 之前对话历史存在浏览器 `localStorage`（键 `relay-chat-history-v1`），
 * 换设备就丢、还删不掉。现在历史落到 `relay_chats` / `relay_chat_messages`，
 * 这两个路由就是前端唯一的会话入口（`src/lib/chatStore.ts` 是它们的数据层）。
 *
 * ## 🚨 越权红线（改这个文件前先读）
 *
 * 1. **`userId` 只从会话里取**（`requireApiUser(req)` 返回的 `user.id`）。
 *    这里**没有** `?user_id=` 之类参数，请求体里带了也**一律忽略**——
 *    多接受一个来源就多一处越权入口。`adminClient()` 是 service_role、绕过 RLS，
 *    数据库层不会替我们挡「A 看 B 的会话」。
 * 2. `listChats(userId)` 内部把 `user_id` 当**查询条件**（`.eq`），不是查出来再比。
 *    这个路由不自己拼查询，只调 `chatStore`，就是为了不让越权写法在这里繁殖。
 * 3. 返回的只有**自己的**会话，所以这里不存在「404 还是不区分」的问题；
 *    按 id 取单个会话的接口在 `[id]/route.ts`，那里才有 404 不区分的规矩。
 *
 * ## 新建会话的语义
 *
 * - 建出来是**空会话**（`title = null`，读的时候兜底成「新对话」），
 *   第一条 user 消息落库时由 `chatStore.appendMessage()` 生成真标题。
 * - `model` 可选，只接受**非空字符串或 null / 省略**：它是给前端「记住上次选的模型」（A6）
 *   用的便利字段，不是安全边界，所以不校验白名单——真正的白名单在 `/api/chat` 那道闸门。
 *   形状不对（数字 / 对象 / 数组）就当成 null，**不因此回 400**：
 *   前端要的是「立刻拿到 id」，不该因为一个可选字段的形状把「新建对话」按钮弄挂。
 * - 请求体本身坏掉（不是 JSON）同样按「没传 model」处理，理由同上。
 *   这里也不读用户 id，所以请求体被忽略是**刻意的安全设计**。
 *
 * ## 为什么 GET 不传 `searchParams` 给数据层
 *
 * 分页 / 搜索以后要加，但**不是现在**：加上去就得同步改契约和前端的调用方式。
 * 现在固定「最近更新的 200 条」（`chatStore` 里的 `LIST_LIMIT`），侧边栏够用。
 */

/**
 * 从请求体里取 `model`：只认非空字符串，其余（缺字段 / null / 数字 / 对象 / 坏 JSON）一律 null。
 *
 * `req.json()` 失败不抛出去：新建会话不依赖 body，body 坏了就当作没传。
 */
async function readModel(req: NextRequest): Promise<string | null> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const model = (body as { model?: unknown }).model;
  if (typeof model !== "string") return null;
  const trimmed = model.trim();
  return trimmed ? trimmed : null;
}

export async function GET(req: NextRequest) {
  // AuthResult 是判别联合：先判 error，收窄之后 user 才一定存在
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  try {
    // userId 来自会话，不来自任何请求参数
    const chats = await listChats(user.id);
    return Response.json({ chats });
  } catch (e) {
    return serverError("读取对话列表失败", e);
  }
}

export async function POST(req: NextRequest) {
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  try {
    const model = await readModel(req);
    const { id } = await createChat(user.id, model);
    // 兜底：数据层承诺一定回数字 id（`chatStore.createChat` 拿不到就抛），这里再挡一次。
    // 201 里带一个 undefined / NaN 的 id 比 500 更糟——前端会拿它去建会话、去拼 URL。
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      throw new Error("新建会话没有返回合法的 id");
    }

    // createChat 只回 id，其余字段按库里的默认值回给前端。
    // **不回库再查一遍**：多一次往返就多一个失败点，而这些默认值在迁移里是确定的
    // （title 可为 null、created_at / updated_at 都是 now()，前端只拿它画列表，
    // 下次 GET 列表时会用库里的真值覆盖）。
    const now = new Date().toISOString();
    return Response.json(
      {
        chat: {
          id,
          title: "新对话",
          model,
          created_at: now,
          updated_at: now,
        },
      },
      { status: 201 },
    );
  } catch (e) {
    return serverError("新建会话失败", e);
  }
}

/** 只支持 GET / POST：其余方法一律 405，并声明允许的方法 */
function methodNotAllowed(): Response {
  return new Response(JSON.stringify({ error: "method not allowed", detail: "只支持 GET / POST" }), {
    status: 405,
    headers: { "content-type": "application/json", allow: "GET, POST" },
  });
}

export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
