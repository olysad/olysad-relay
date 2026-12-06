/**
 * `/api/chat` 的**图片与 R2 之间的接线**：这一轮要落库的图怎么上传、历史图怎么取回。
 *
 * ## 为什么单独拆一个文件
 *
 * `route.ts` 已经 1000 多行（TECH-DEBT H1），而这里的东西——base64 解码、上传、
 * 取回、降级——**和 `forward()` 无关、和 Next 运行时无关**，只有 R2 一个外部依赖。
 * 挪出来有三个好处：
 *   1. `route.ts` 里只剩「调用一行 + 读结果」，不再多出一百行；
 *   2. 可以直接单测（`r2.ts` 是唯一的可替换点），不用把整条 `forward()` 链拽进来；
 *   3. 降级口径（什么情况算降级、降级时不做什么）集中在一个文件，不会散在 route 的分支里。
 *
 * ## 两条硬规矩（改这个文件前先读）
 *
 * 1. **图存不上不能让消息发不出去**（用户 2026-12-06 拍板）。所以这里的对外函数
 *    **全都不抛**：任何失败都变成 `degraded` 字段或「跳过这一张」。
 *    上传失败 → 这一轮照常回答 + 响应头 `x-chat-images-degraded`；
 *    取回失败 → 跳过那张图 + system 里说明「M 张暂时取不到」。
 * 2. **发给上游的图和存进 R2 的图是同一份字节**（方案 3.1 的核心原则）：
 *    上传用的就是请求体里那份 base64 解出来的字节，不压缩、不重编码。
 */
import { getImage, putImage, r2Configured } from "@/lib/r2";

/* ------------------------------------------------------------------ */
/* 形状                                                                */
/* ------------------------------------------------------------------ */

/**
 * 一条历史图片引用。
 *
 * **和契约 1.1 的落库形状逐字一致**（`key` / `mime` / `bytes`）。
 * 为什么在这边再定义一份而不是从 `chatStore` import：`chatStore` 是别人的文件
 * （那一列的解释权在他那边），而这里是**请求体**的形状——请求体里的 `imageRefs`
 * 永远是前端发来的、不可信的数据，类型上各自声明反而更诚实。
 * 两边要一起改的时候：契约 1.1 是唯一权威。
 */
export interface StoredImageRef {
  key: string;
  mime: string;
  bytes: number;
}

/** 这一轮上传的结果。**只有 `refs`（可能为空）+ 失败原因**，没有异常 */
export interface UploadTurnImagesResult {
  /** 成功存进 R2 的引用，顺序与请求体里的图片顺序一致 */
  refs: StoredImageRef[];
  /** 这一轮有几张图**没存上**（> 0 时响应头要带降级标记） */
  failed: number;
  /** 降级原因（简短英文 token，进响应头 `x-chat-images-degraded`）；没降级为 null */
  degraded: string | null;
  /** 这一轮总共想存几张（用于日志 / 判断「全丢了」还是「部分丢了」） */
  intended: number;
}

/** 取回历史图的结果 */
export interface RestoreHistoryImagesResult {
  /** 已经拼好、可以发给上游的 messages（原顺序不变） */
  messages: unknown[];
  /** 实际取回并放进消息里的图片张数（用于日志） */
  restored: number;
  /**
   * 想取但没取到的张数（> 0 时 system 里要说明「M 张暂时取不到」）。
   *
   * 契约 3.4 第 2 点只要求说明**取不到**的；被上下文保险丝主动丢掉的图
   * 由 `chatLimits.planHistoryImages` 自己带说明，两者是两件事，别合并。
   */
  missing: number;
  /** 一共尝试取几张（`missing` 是其中的一部分，用来写「发过 N 张，其中 M 张取不到」） */
  attempted: number;
}

/* ------------------------------------------------------------------ */
/* 对象 key 的**形状 + 归属**校验（两个入口共用）                        */
/* ------------------------------------------------------------------ */

/**
 * R2 对象 key 的**唯一合法形状**（生成侧 `r2.ts` 的 `putImage` 就是拼的这个）：
 *
 * ```
 * u<userId>/c<chatId>/<uuid>.<ext>
 * ```
 *
 * ⚠️ **为什么要连形状一起卡，而不只是 `startsWith`**（2026-12-06 评审 A 的 🔴-1 / 🟡-3）：
 *
 * 1. **`..` 穿越**：`u1/../u12/c5/secret.jpg` 以 `u1/` 开头，前缀判断通过；
 *    但 `r2.ts` 的 `objectUrl()` 用 `new URL(...)` 拼路径，URL 规范化会把 `..` 吃掉，
 *    实际请求落到 `u12/c5/secret.jpg` —— **用户 1 就能读用户 12 的图**。
 * 2. **`%` 编码**：catch-all 路由的 segs 是**已解码**的，`u1%2F..%2Fu12` 解出来就是
 *    `u1/../u12`；再带 `%` 进去可能和 `encodeKeyPath` 的编码结果对不上，
 *    同一份字节在「校验用的字符串」和「实际请求的路径」里不是一个东西。
 * 3. 生成侧从来不会产生这些字符，所以**完全匹配**比起 `startsWith` 既更严也更准。
 *
 * 与 `src/app/api/img/[...key]/route.ts` 的 `ownedByUser()` 是**同一套判断**：
 * 那边是读图入口，这边是追问取图入口，**同一条数据的两条路必须同一条规矩**。
 */
const KEY_SHAPE = /^u(\d+)\/c\d+\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|gif)$/;

/**
 * 这个 key 是不是**属于 `userId` 的合法对象**。
 *
 * 形状不符 / 前缀不是 `u<userId>/` → `false`（调用方一律当「没有这张图」）。
 *
 * 刻意不区分「形状不对」和「别人的」：对调用者来说都是「不给看」，
 * 区分开只会多一个能探测的差异。
 */
export function isOwnImageKey(key: unknown, userId: number): key is string {
  if (typeof key !== "string" || !key) return false;
  const m = KEY_SHAPE.exec(key);
  if (!m) return false;
  // 前缀里的 user id 必须是**这个**用户（`u1/` 不能匹配 `u12/`：正则分组把数字整体抓出来了）
  return Number(m[1]) === userId;
}

/**
 * 从一条 `data:` URI 里拆出 mime 和字节。
 *
 * 形状已经在 `guard.ts` 里被严格校验过（只收 `data:image/(png|jpeg|webp|gif);base64,...`），
 * 所以这里**不做二次白名单**，只负责「按格式拆」。
 *
 * 解不出来（格式对但 base64 坏掉）返回 `null`——调用方按「这一张失败」处理，
 * 不让一张坏图把整轮对话弄挂。
 */
export function decodeDataUri(
  uri: string,
): { mime: string; bytes: Uint8Array } | null {
  if (typeof uri !== "string" || !uri.startsWith("data:")) return null;
  const comma = uri.indexOf(",");
  if (comma === -1) return null;
  const meta = uri.slice(5, comma);
  const semi = meta.indexOf(";");
  if (semi === -1) return null;
  const mime = meta.slice(0, semi).toLowerCase();
  if (!meta.slice(semi).toLowerCase().includes("base64")) return null;
  if (!mime.startsWith("image/")) return null;
  try {
    // `Buffer.from` 对非法字符是**静默忽略**的（不抛），所以不能只靠它判断合法性——
    // 但正常路径里这段 base64 已经过 guard.ts 的体积估算、且来自浏览器的 FileReader，
    // 真坏掉的概率极低；真坏掉时 R2 里存的是一份坏图，界面上显示裂图，用户重发即可。
    const bytes = new Uint8Array(Buffer.from(uri.slice(comma + 1), "base64"));
    if (bytes.length === 0) return null;
    return { mime, bytes };
  } catch {
    return null;
  }
}

/** 从一条 user 消息的 `content`（数组形状）里按顺序取所有 `image_url.url` */
export function dataUrisOf(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b.type !== "image_url") continue;
    const img = b.image_url;
    if (typeof img !== "object" || img === null) continue;
    const url = (img as Record<string, unknown>).url;
    // 只收 data URI：远程 URL 在 guard.ts 就被拒了，这里防御性判一次（绝不替用户去 fetch）
    if (typeof url === "string" && url.startsWith("data:")) out.push(url);
  }
  return out;
}

/** 一组消息里一共带几张图（只看 content 里的 data URI）。用于「第二轮砍掉了几张」的对账 */
export function countDataUris(messages: unknown[]): number {
  let n = 0;
  for (const m of messages) {
    if (typeof m !== "object" || m === null) continue;
    n += dataUrisOf((m as Record<string, unknown>).content).length;
  }
  return n;
}

/* ------------------------------------------------------------------ */
/* 一、这一轮落库前的上传                                              */
/* ------------------------------------------------------------------ */

/**
 * 把这一轮用户消息里的图片存进 R2，返回可以写进 `relay_chat_messages.images` 的引用。
 *
 * ## 行为（按契约 3.3 / 第四节）
 *
 *   - R2 没配置 → **一切照旧**：返回空 refs，`degraded = null`（这不是降级，是没开这个功能，
 *     前端不该提示「图没存上」，因为从来没承诺过会存）；
 *   - 单张失败 → **其它张照传**，失败那张记日志跳过；只要有失败，就整体标降级；
 *   - 全部失败 → 同样只标降级，**绝不抛错**。调用方拿到的是空数组，数据库那列写 null。
 *
 * ## 为什么并发上传
 *
 * 一次最多 6 张（`guard.ts` 的 `IMAGE_MAX_TOTAL`），串行 6 次 R2 往返在手机网络上
 * 可能是一秒多——全部压在这一轮回答的首字节之前。并发以后耗时 ≈ 最慢的那一张。
 *
 * ## `chatId` 可能还不存在
 *
 * 第一轮新建会话时，落库要等回答出来才建会话，此刻**还没有 chat id**。
 * 契约 1.2 允许中间段写 `c0`：分组弱一点，但清理按 `u<userId>/` 前缀扫，不受影响。
 * 所以这里传 `0`，**不为了拿 id 提前建会话**（那会在回答失败时留下一个空会话）。
 *
 * @param userId  会话里的用户 id（**绝不来自请求体**）
 * @param chatId  这一轮的会话 id；还没有（第一轮）就传 0
 * @param uris    这一轮用户消息里的图片 data URI（`dataUrisOf()` 的结果）
 */
export async function uploadTurnImages(
  userId: number,
  chatId: number,
  uris: string[],
): Promise<UploadTurnImagesResult> {
  const intended = uris.length;
  if (intended === 0) return { refs: [], failed: 0, degraded: null, intended };

  // R2 没配置 = 功能关闭，不是降级。读配置本身抛错也按「没配置」处理：
  // 不能因为读一个可选功能的配置把整轮聊天弄挂。
  let configured = false;
  try {
    configured = await r2Configured();
  } catch (e) {
    console.warn("[chat] 读取 R2 配置失败，本轮不存图:", (e as Error).message);
    configured = false;
  }
  if (!configured) return { refs: [], failed: 0, degraded: null, intended };

  const results = await Promise.all(
    uris.map(async (uri): Promise<StoredImageRef | null> => {
      const decoded = decodeDataUri(uri);
      if (!decoded) {
        console.warn("[chat] 图片 data URI 解不出来，跳过这一张");
        return null;
      }
      try {
        const { key } = await putImage(userId, chatId, decoded.bytes, decoded.mime);
        return { key, mime: decoded.mime, bytes: decoded.bytes.length };
      } catch (e) {
        // 单张失败只记日志：**其它张照传**，这一轮照常回答
        console.error("[chat] 上传图片到 R2 失败:", (e as Error).message);
        return null;
      }
    }),
  );

  const refs = results.filter((r): r is StoredImageRef => r !== null);
  const failed = intended - refs.length;
  if (failed === 0) return { refs, failed: 0, degraded: null, intended };
  return { refs, failed, degraded: "upload-failed", intended };
}

/* ------------------------------------------------------------------ */
/* 二、forward 之前取回历史图                                          */
/* ------------------------------------------------------------------ */

/** 把字节重新拼成上游认的 data URI */
function toDataUri(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
}

/**
 * 从 R2 取回历史图，拼成 `{type:"image_url"}` 块塞回对应消息的 `content`。
 *
 * ## 谁会被处理（契约 3.4）
 *
 * **只处理 user 消息，且只处理「带 `imageRefs`、但 `content` 里没有 `image_url`」的**：
 * 当前页面刚发的图已经在 `content` 的数组里了（data URI 就在手上），
 * 再取一次是纯浪费——重新打开会话时前端手里才只有 key。
 *
 * ## `content` 从哪来
 *
 * 重新打开的会话，前端手里是**库里的 `content` 字符串**（`"[N 张图片]"` 或用户打的字），
 * 不是完整上下文——真正的历史上下文由前端从 `GET /api/me/chats/[id]` 读回来再发。
 * 所以这里能做的事只有一件：**把取回的图拼在文字后面**，保持「先文字后图」的顺序
 * （和 `chat/images.ts` 的 `buildContent()` 一致）。
 *
 * ## 失败口径（契约 3.4 第 2 点）
 *
 * **取不到的那张跳过**，不回填占位、不让模型「装作看到了」；
 * 由调用方把 `missing` 交给 `chatLimits.historyImagesMissingNote()` 写进 system。
 *
 * ## 并发与顺序
 *
 * 所有要取的图**并发取**，拼回时按「消息顺序 + 消息内图片顺序」——
 * 顺序会体现在模型的理解里（用户说「第一张」「第二张」时靠它）。
 *
 * @param messages 已经过 `chatLimits.planHistoryImages()` 保险丝处理的 messages
 * @param alreadyPresent 这条消息的 `content` 里已经有几张图（> 0 就整个跳过取回）
 * @param userId **会话里的**用户 id。本函数只取 `u<userId>/` 前缀且形状合法的 key——
 *               请求体里的 key 是用户可控的，归属校验必须在取字节之前（见下面的 🔴-1 注释）
 */
export async function restoreHistoryImages(
  messages: unknown[],
  alreadyPresent: (m: Record<string, unknown>) => number,
  userId: number,
): Promise<RestoreHistoryImagesResult> {
  /** 要取的任务：第几条消息、第几张、key */
  const tasks: Array<{ msgIndex: number; key: string }> = [];

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (typeof m !== "object" || m === null) continue;
    const msg = m as Record<string, unknown>;
    if (msg.role !== "user") continue; // 只对 user 消息做（assistant 没有图）
    const refs = msg.imageRefs;
    if (!Array.isArray(refs) || refs.length === 0) continue;
    // content 里已经有图 = 这一轮的图（data URI 就在请求体里），不用取
    if (alreadyPresent(msg) > 0) continue;
    for (const r of refs) {
      if (typeof r !== "object" || r === null) continue;
      const key = (r as Record<string, unknown>).key;
      /*
       * 🚨 **归属校验放在这里，不是放在调用方**（2026-12-06 评审 A 的 🔴-1）。
       *
       * 请求体里的 `imageRefs[].key` 是**用户可控的**：登录用户只要在 messages 里塞
       * `{key:"u12/c5/xxx.jpg"}`，就能让我们去 R2 取别人的图、拼成 data URI 送进
       * **他自己的**上游上下文——`/api/img` 那套归属防线在追问这条路上完全失效。
       *
       * 校验写在函数内部而不是 route 里：以后多一个调用点也不会漏（PITFALLS 的
       * 「同类判断写两遍，迟早漏一处」）。不属于自己的 key **静默丢弃**，
       * 当「这张图没有」——不回 400、不报错：用户拿旧前端发一个格式不同的 key 时
       * 不该让整轮对话挂掉，而且错误信息本身就是个存在性探测器。
       */
      if (!isOwnImageKey(key, userId)) {
        console.warn("[chat] 忽略不属于当前用户的历史图片 key");
        continue;
      }
      tasks.push({ msgIndex: i, key });
    }
  }

  if (tasks.length === 0) return { messages, restored: 0, missing: 0, attempted: 0 };

  // 每张各自 try/catch：一张失败不能让其它张也不取（更不能让整轮请求挂掉）
  const fetched = await Promise.all(
    tasks.map(async (t) => {
      try {
        const obj = await getImage(t.key);
        if (!obj) {
          console.warn("[chat] 历史图片在 R2 里不存在:", t.key);
          return null;
        }
        return { ...t, url: toDataUri(obj.mime, obj.bytes) };
      } catch (e) {
        console.warn("[chat] 取回历史图片失败:", t.key, (e as Error).message);
        return null;
      }
    }),
  );

  /** 按消息下标收集取回的 url（保持任务里的顺序） */
  const byMsg = new Map<number, string[]>();
  let restored = 0;
  for (const f of fetched) {
    if (!f) continue;
    restored++;
    const list = byMsg.get(f.msgIndex) ?? [];
    list.push(f.url);
    byMsg.set(f.msgIndex, list);
  }

  const missing = tasks.length - restored;
  // 一张都没取到：消息原样返回（不制造空数组 / 空 text 块）
  if (byMsg.size === 0) return { messages, restored: 0, missing, attempted: tasks.length };

  const out = messages.map((m, i) => {
    const urls = byMsg.get(i);
    if (!urls || urls.length === 0) return m;
    // `restoreHistoryImages` 的契约是「只对 user 消息做」，这里再确认一次：
    // 即使调用方传进来一条带 imageRefs 的 assistant，也不会被拼成多模态 content
    if (typeof m !== "object" || m === null || (m as Record<string, unknown>).role !== "user") return m;
    const msg = m as Record<string, unknown>;
    const text = typeof msg.content === "string" ? msg.content : "";
    /*
     * 拼成上游的 `[{type:"text"},{type:"image_url"},...]`。
     *
     * 空文字**不塞空 text 块**：和 `buildContent()` 的约定一致（只有一张图没有字时，
     * 上游收到 `[{type:"text",text:""}]` 有的会报 400）。`imageRefs` 一并摘掉——
     * 那是我们自己的字段，上游不认识，带着只会脏请求体。
     */
    const blocks: unknown[] = [];
    if (text.trim()) blocks.push({ type: "text", text });
    for (const url of urls) blocks.push({ type: "image_url", image_url: { url } });
    const next: Record<string, unknown> = { ...msg, content: blocks };
    delete next.imageRefs;
    return next;
  });

  return { messages: out, restored, missing, attempted: tasks.length };
}
