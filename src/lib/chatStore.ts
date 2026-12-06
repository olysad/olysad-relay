/**
 * 对话存储：`relay_chats`（会话）+ `relay_chat_messages`（消息）。
 *
 * ## 这是什么
 *
 * 网页对话 `/chat` 的**唯一数据来源**。2026-12-05 之前历史只存在浏览器
 * `localStorage`（键 `relay-chat-history-v1`），用户拍板「那批历史没用，直接丢弃」，
 * 改成服务端存。这个文件就是那次迁移的对陆地。
 *
 * 设计背景、取舍、为什么硬删，见 `docs/CHAT-UI.md` 的「对话历史」一节和
 * `docs/TECH-DEBT.md` 的 A3。
 *
 * ## 两条铁律（改这个文件前先看）
 *
 * ### 1. 每个查询都必须带 `user_id`
 *
 * 这是**越权红线**。`adminClient()` 用的是 service_role，**绕过 RLS**，
 * 数据库层面没有任何东西会替我们挡「A 读 B 的对话」。
 * 所以：
 *   - `getChat` / `deleteChat` / `appendMessage` 拿到的 `userId` 一律进 `where`，
 *     **不是**「查出来再比一下属于谁」——那是典型的越权写法（查询条件漏了，
 *     代码看着还在比对，实际已经读出来了）。
 *   - 辅助函数 `getOwnedChat()` 是唯一的「取会话」入口，所有写操作都先过它。
 *   - 「不存在」和「不属于你」**一律回 `null` / 不做任何事**，调用方翻译成 404，
 *     **不要**区分开来（区分等于告诉攻击者「这个 id 存在，只是不归你」）。
 *
 * ### 2. 删除是**硬删**，而且先删消息再删会话
 *
 * 用户 2026-12-05 明确要求「删除现阶段走硬删」：删了就是真的没了，
 * 不保留转储。`relay_chats.deleted_at` 这一列**现在不用、代码不许写它**，
 * 留着只是以后想改软删时不用再加列。写它会让库里同时存在两套删除语义。
 *
 * 表上有 `on delete cascade`，理论上删会话就带走消息——**但仍然显式先删消息**：
 *   - 级联发生在数据库内部，代码这边拿不到「删了几条」，也没法判断是否删干净；
 *   - 万一以后有人为了排查临时去掉外键，级联静默失效，消息就变成孤儿行
 *     （`chat_id` 指向一个已经不存在的会话），从此再也没人清得掉。
 * 显式删两步，每步都能检查返回，也留了口子给「消息删了但会话没删」的补偿。
 *
 * ## 为什么 `sent_payload` 只写在 user 行
 *
 * 需求是「把真正发给上游的 `messages` 原样存一份，出账单纠纷、复现 bug 全靠它」。
 * 但一次请求只产生**一条** user 消息，而当时的完整上下文是 `[历史..., 这条 user]`：
 *   - 写在 user 行上 → 重放这次请求时能一字不差地重建出发出去的 body；
 *   - 写在 assistant 行上 → 同一个上下文的第二份拷贝，纯冗余；
 *   - 流式回答是逐帧 SSE，把原始帧全存下来会把表撑爆，且本阶段没有这个需求。
 * 所以：**user 行存「发送时快照」，assistant 行 `sent_payload = null`**。
 *
 * `sent_payload` 的字节上限由 `src/lib/chatLimits.ts` 的 `trimSentPayload()` 管，
 * 超了截断并标记，**不要**在这里自己另写一套截断。
 */
import { adminClient } from "./supabase";
import { trimSentPayload, chatTitleFrom } from "./chatLimits";
import { deleteImages } from "./r2";

/** 一条消息的角色。与 `api/chat/guard.ts` 的 `ALLOWED_ROLES` 必须一致 */
export type ChatRole = "user" | "assistant" | "system";

/**
 * 一条历史图片引用（服务端 R2 里的对象）。
 *
 * 形状是契约（docs/future/R2-CHAT-IMAGES.md 1.1 + /tmp 契约 1.1）定死的：
 * **只有** `key` / `mime` / `bytes` 三个字段。不要加 `w` / `h`——
 * 落库前不说解码，加了就得为一个展示细节引一个图像库。
 */
export interface ImageRef {
  /** R2 对象 key，形如 `u<userId>/c<chatId>/<uuid>.<ext>`。前缀是鉴权依据，别改格式 */
  key: string;
  /** 支持的四类：image/jpeg、image/png、image/webp、image/gif */
  mime: string;
  /** 实际字节数，给配额 / 展示用 */
  bytes: number;
}

/** 存进库的一条消息（读出来的形状） */
export interface StoredMessage {
  seq: number;
  role: ChatRole;
  content: string;
  sent_payload: unknown;
  created_at: string;
  /**
   * 这条消息带的图（R2 引用）。`null` = 没有图。
   *
   * **老数据全是 null，不回填**：迁移只加列不补数据（方案文档 §四第 4 条）。
   * 前端拿到 null 时继续显示 `content` 里的 `[N 张图片]`。
   */
  images: ImageRef[] | null;
}

/** 会话列表里的一个会话 */
export interface ChatSummary {
  id: number;
  title: string;
  model: string | null;
  created_at: string;
  updated_at: string;
}

/** 打开一个会话时返回的完整内容 */
export interface ChatDetail extends ChatSummary {
  messages: StoredMessage[];
}

const TABLE_CHATS = "relay_chats";
const TABLE_MESSAGES = "relay_chat_messages";

/** 标题兜底：老数据 / 首条为空串时用它 */
const UNTITLED = "新对话";

/** 会话列表一页最多几条。列表是侧边栏，不需要无限滚 */
const LIST_LIMIT = 200;

/* ------------------------------------------------------------------ */
/* 读                                                                  */
/* ------------------------------------------------------------------ */

/** 行形状（只用于类型断言，字段名与迁移严格对应，改一处要改两处） */
interface ChatRow {
  id: number;
  user_id: number;
  title: string | null;
  model: string | null;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  seq: number;
  role: ChatRole;
  content: string;
  sent_payload: unknown;
  created_at: string;
  images: unknown;
}

function toSummary(r: ChatRow): ChatSummary {
  return {
    id: r.id,
    title: r.title && r.title.trim() ? r.title : UNTITLED,
    model: r.model ?? null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

/**
 * 列出某个账号的全部会话（按最近更新倒序）。
 *
 * ⚠️ **`user_id` 是查询条件，不是事后过滤。** 见文件头铁律 1。
 * 排序带 `id desc` 兜底：同秒更新的两条顺序要稳定，否则列表每次刷新会跳。
 */
export async function listChats(userId: number): Promise<ChatSummary[]> {
  const { data, error } = await adminClient()
    .from(TABLE_CHATS)
    .select("id,user_id,title,model,created_at,updated_at")
    .eq("user_id", userId)
    .order("updated_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(LIST_LIMIT);
  if (error) throw new Error(error.message);
  return ((data ?? []) as ChatRow[]).map(toSummary);
}

/**
 * 取「属于这个账号」的会话行。**不存在 / 不归你，一律 null。**
 *
 * 所有写操作（追加消息、改标题、删除）都必须先过这里，不要自己在各函数里
 * 再写一遍 `.eq("user_id", ...)`——一处漏了就是越权。
 */
async function getOwnedChat(chatId: number, userId: number): Promise<ChatRow | null> {
  const { data, error } = await adminClient()
    .from(TABLE_CHATS)
    .select("id,user_id,title,model,created_at,updated_at")
    .eq("id", chatId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as ChatRow | null) ?? null;
}

/**
 * 把库里的 `images` 列（jsonb，形状未受信任）清洗成 `ImageRef[] | null`。
 *
 * 为什么要在读出侧清洗，而不是直接 `as ImageRef[]`：
 *   - 这一列是**老库新建的**，历史值为 null；也有人在 Supabase 表格页手工改过它；
 *   - 前端会直接拿 `key` 拼 `<img src="/api/img/<key>">`，一个形状不对的 key
 *     会变成 404 裂图甚至打到别的路径。
 *
 * 只认三个字段都合法的项，其余丢弃；全被丢掉就退化成 `null`（= 这条消息没图），
 * 而不是空数组——前端判断「有没有图」只看 null 一种形态，少一个分支。
 */
function normalizeImageRefs(raw: unknown): ImageRef[] | null {
  if (!Array.isArray(raw)) return null;
  const out: ImageRef[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const r = item as Record<string, unknown>;
    if (typeof r.key !== "string" || !r.key) continue;
    if (typeof r.mime !== "string" || !r.mime) continue;
    // 字节数只用于展示 / 配额，缺失或不是数字时记 0，不值得为它丢掉整张图的引用
    const bytes = typeof r.bytes === "number" && Number.isFinite(r.bytes) && r.bytes >= 0 ? r.bytes : 0;
    out.push({ key: r.key, mime: r.mime, bytes });
  }
  return out.length > 0 ? out : null;
}

/**
 * 打开一个会话：会话信息 + 全部消息（按 seq 升序）。
 *
 * 返回 null 表示「不存在或不属于你」——调用方一律翻译成 404，不要区分。
 *
 * `images` 是 2026-12-06 加的列（图片落 R2 之后，消息上只存引用）。
 * **这里只透传 key，不取字节**：打开会话不该等 N 次 R2 往返，
 * 图片由前端逐个走 `/api/img/<key>` 懒加载。
 */
export async function getChat(chatId: number, userId: number): Promise<ChatDetail | null> {
  const chat = await getOwnedChat(chatId, userId);
  if (!chat) return null;

  const { data, error } = await adminClient()
    .from(TABLE_MESSAGES)
    .select("seq,role,content,sent_payload,created_at,images")
    .eq("chat_id", chat.id)
    .order("seq", { ascending: true });
  if (error) throw new Error(error.message);

  return {
    ...toSummary(chat),
    messages: ((data ?? []) as MessageRow[]).map((m) => ({
      seq: m.seq,
      role: m.role,
      content: m.content,
      sent_payload: m.sent_payload,
      created_at: m.created_at,
      images: normalizeImageRefs(m.images),
    })),
  };
}

/* ------------------------------------------------------------------ */
/* 写                                                                  */
/* ------------------------------------------------------------------ */

/**
 * 新建一个会话。返回新会话的 id。
 *
 * `model` 可以传 null（前端还没选）；`title` 也允许先空着，
 * 由第一次 `appendMessage()` 用首条用户消息截断生成。
 */
export async function createChat(
  userId: number,
  model: string | null,
): Promise<{ id: number }> {
  const { data, error } = await adminClient()
    .from(TABLE_CHATS)
    .insert({ user_id: userId, model: model ?? null, title: null })
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  const id = (data as { id: number } | null)?.id;
  if (typeof id !== "number") throw new Error("新建会话没有返回 id");
  return { id };
}

/**
 * 往会话里追加**一条**消息。`seq` 由本函数算（当前最大 +1），调用方不要自己传。
 *
 * 为什么 seq 在这里算而不是让数据库算：需要「单调递增且不重」，
 * 数据库侧只有自增主键，但那是全表自增，不是会话内自增。
 * 唯一索引 `(chat_id, seq)` 兜底并发：两个并发请求算到同一个 seq 时，
 * 后到的那次会撞唯一约束而报错——**报错是可以接受的**（这一次消息没存上，
 * 用户看到的回答照常显示），比静默乱序好。
 *
 * 同时做两件事：
 *   - 刷新 `relay_chats.updated_at`（列表排序靠它）；
 *   - 会话没有标题时，用这条消息生成标题（**只在第一条 user 消息时**）。
 *
 * @param sentPayload user 消息传「发送时快照」；assistant 传 null（见文件头）
 * @param images 这条消息带的图（R2 引用）。不传 / 空数组 = 没有图，列写 null
 *   （**不要写空数组**：前端判断「有没有图」只看 null，两种「没图」会多一个分支）
 */
export async function appendMessage(
  chatId: number,
  userId: number,
  msg: { role: ChatRole; content: string; sentPayload?: unknown; images?: ImageRef[] | null },
): Promise<void> {
  const chat = await getOwnedChat(chatId, userId);
  if (!chat) return; // 不是你的会话：静默不做，调用方那边表现为这一条没存上

  /*
   * **空内容不写**（2026-12-05 加）。
   *
   * 起因：第一版流式落库拿不到正文、一律写空串，结果历史里每条 assistant
   * 都是长度 0——用户点开会话只看得到自己说的话，AI 的回复全是空白。
   *
   * 除了「别再写空串」之外，这一条还兜住另一种情况：上游中途断流、一个字都没
   * 收到。那种时候写一条空 assistant，用户看到的就是「我说了一句，AI 没理我」，
   * 但界面上其实是显示了错误的——库里和界面不一致比不存更糟。
   *
   * 所以：**没内容的 assistant 不落库**，用户重发即可。
   * user 消息不受影响（空串的 user 本来就被 `guard.ts` 放过，是前端的事）。
   */
  if (msg.role !== "user" && !msg.content.trim()) return;

  // 当前最大 seq。用 order desc + limit 1 而不是 count：count 拿不到「最大的那个数」
  const { data: last, error: e1 } = await adminClient()
    .from(TABLE_MESSAGES)
    .select("seq")
    .eq("chat_id", chatId)
    .order("seq", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (e1) throw new Error(e1.message);
  const nextSeq = ((last as { seq: number } | null)?.seq ?? 0) + 1;

  const payload =
    msg.role === "user" && msg.sentPayload !== undefined
      ? trimSentPayload(msg.sentPayload)
      : null;

  /*
   * 图片引用只保留三个契约字段（见 ImageRef）。这里再挑一遍不是多此一举：
   * 调用方（`/api/chat`）拿到的对象是从上传结果拼出来的，多带一个字段
   * （比如上传时的临时错误信息）就会永久写进 jsonb，落库形状就漂移了。
   */
  const images =
    msg.images && msg.images.length > 0
      ? msg.images.map((r) => ({ key: r.key, mime: r.mime, bytes: r.bytes }))
      : null;

  const { error: e2 } = await adminClient()
    .from(TABLE_MESSAGES)
    .insert({
      chat_id: chatId,
      seq: nextSeq,
      role: msg.role,
      content: msg.content,
      sent_payload: payload,
      images,
    });
  if (e2) throw new Error(e2.message);

  // 标题：只在「还没有标题」且这条是 user 消息时生成，之后不再改
  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (!chat.title && msg.role === "user") {
    patch.title = chatTitleFrom(msg.content);
  }
  const { error: e3 } = await adminClient()
    .from(TABLE_CHATS)
    .update(patch)
    .eq("id", chatId)
    .eq("user_id", userId);
  if (e3) throw new Error(e3.message);
}

/** 一次「这轮请求」要追加的消息：一个 user + 一个 assistant（assistant 可能为空串） */
export interface TurnMessages {
  /**
   * `images` 是这一轮用户消息带的图（已落 R2 的引用）。
   * 一张都没传上去 = 不传这个字段（列写 null），**不要传空数组**。
   */
  userIdMessage: { content: string; sentPayload: unknown; images?: ImageRef[] | null };
  assistantMessage: { content: string };
  /** 前端没传 chatId：这一轮顺便把会话建出来 */
  newChatModel?: string | null;
}

/**
 * 把一整轮（user + assistant）写进库，会话不存在就先建。
 *
 * 返回真正落库的 `chatId`——前端靠它把「临时会话」换成真 id。
 * 建会话失败 / 用户没有这个会话 → 抛错，**由调用方决定怎么降级**
 * （`/api/chat` 的做法是整轮不存、但回答照常返回给用户，见那个文件的注释）。
 *
 * ⚠️ 这个函数**不做任何鉴权判断**，`userId` 必须由调用方从会话里取，
 * 绝不能来自请求体。
 */
export async function saveTurn(
  userId: number,
  input: { chatId: number | null; turn: TurnMessages },
): Promise<{ chatId: number }> {
  let chatId = input.chatId;

  if (chatId != null) {
    // 有 id 但归不到这个人：当作「这个会话不存在」处理。
    // 不能默默新建一个——那会让用户以为自己还在原来的对话里，实际上下文断了。
    const owned = await getOwnedChat(chatId, userId);
    if (!owned) throw new Error("会话不存在");
  } else {
    const created = await createChat(userId, input.turn.newChatModel ?? null);
    chatId = created.id;
  }

  // 顺序不能反：先 user 再 assistant。seq 是「当前最大 +1」，
  // 反过来会让 assistant 拿到更小的序号，读出来正好前后颠倒。
  await appendMessage(chatId, userId, {
    role: "user",
    content: input.turn.userIdMessage.content,
    sentPayload: input.turn.userIdMessage.sentPayload,
    images: input.turn.userIdMessage.images ?? null,
  });
  await appendMessage(chatId, userId, {
    role: "assistant",
    content: input.turn.assistantMessage.content,
  });

  return { chatId };
}

/**
 * 查出这个会话里所有消息的图片 key（删除对象之前用）。
 *
 * 读失败**抛错**：拿不到 key 就去删数据库，会让对象全部变成再也找不到谁的孤儿。
 * 宁可让用户重试一次删除，也不要静默漏掉一批图。
 *
 * `images` 形状未受信任（老数据 null / 手工改过），所以只从中挑出字符串 key；
 * 用 `Set` 去重——同一条 key 理论上不会重复，但重复的 key 会让批量删多带一份。
 */
async function listChatImageKeys(chatId: number): Promise<string[]> {
  const { data, error } = await adminClient()
    .from(TABLE_MESSAGES)
    .select("images")
    .eq("chat_id", chatId);
  if (error) throw new Error(error.message);

  const keys = new Set<string>();
  for (const row of (data ?? []) as { images: unknown }[]) {
    if (!Array.isArray(row.images)) continue;
    for (const item of row.images) {
      const key = (item as { key?: unknown } | null)?.key;
      if (typeof key === "string" && key) keys.add(key);
    }
  }
  return [...keys];
}

/**
 * **硬删**一个会话（连同它的全部消息和 R2 里的图）。删了就是真的没了，没有回收站。
 *
 * 返回 `{ deleted: true }` 表示真的删掉了一个；`{ deleted: false }` 表示
 * 「不存在或不属于你」——调用方一律翻译成 404，**不要区分**。
 *
 * 为什么先删消息再删会话：见文件头铁律 2。
 * 两步各自检查返回值：第一步失败就别往下走了（会话还在、消息也在，用户重试即可）；
 * 第二步失败会抛错——那种情况消息已删、会话还在（空会话），
 * 比「会话没了消息还在」好收拾得多（空会话下次点进去只是空的）。
 *
 * ## 图片对象的删除顺序（2026-12-06 加，**顺序不能反**）
 *
 * ```
 * 1. 先查出这个会话所有消息的 images key
 * 2. 删数据库消息 + 会话（原逻辑，失败照原样抛）
 * 3. 再删 R2 对象 —— 失败只记日志，不回滚数据库删除
 * ```
 *
 * - **第 3 步必须排在第 2 步之后**：先删对象再删记录，如果第 2 步失败，就成了
 *   「记录在、对象没了」，用户点开会话看到一排裂图；反过来最坏是
 *   「记录没了、对象还在」，那是一份**用户已经看不到的孤儿数据**，
 *   按 `u<userId>/` 前缀清理的任务能处理掉。
 * - **删除对象失败不影响返回值**：`deleteImages` 本身就不抛（见 lib/r2.ts），
 *   这里也不做「删不干净就报错」——用户看到的已经是删掉了，告诉他失败只会让他重试，
 *   而重试拿到的是 404。孤儿对象的费用问题归清理任务，不归用户。
 * - 第 1 步读失败会抛：那样一条都没删，用户重试即可，不会留下没人认领的图。
 */
export async function deleteChat(
  chatId: number,
  userId: number,
): Promise<{ deleted: boolean }> {
  const chat = await getOwnedChat(chatId, userId);
  if (!chat) return { deleted: false };

  // ① 先拿到图，才谈得上删。失败就整单放弃（数据库还什么都没动）
  const imageKeys = await listChatImageKeys(chat.id);

  const { error: e1 } = await adminClient()
    .from(TABLE_MESSAGES)
    .delete()
    .eq("chat_id", chat.id);
  if (e1) throw new Error(e1.message);

  const { error: e2 } = await adminClient()
    .from(TABLE_CHATS)
    .delete()
    .eq("id", chat.id)
    .eq("user_id", userId);
  if (e2) throw new Error(e2.message);

  // ② 数据库这边已经删干净了，再去清对象。这一句不能挪到上面两步之前
  if (imageKeys.length > 0) {
    await deleteImages(imageKeys);
  }

  return { deleted: true };
}
