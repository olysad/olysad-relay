/**
 * 网页对话的**共享限额与纯函数**：三个地方都要用同一份数字，所以单独放一个文件。
 *
 * ## 谁会引它
 *
 *   - `src/lib/chatStore.ts` —— 写库时截断 `sent_payload`、生成标题；
 *   - `src/app/api/chat/guard.ts` —— 校验请求体时判断「这一轮能带多少历史」；
 *   - `src/app/api/chat/route.ts` —— **2026-12-15 起不再调 `trimHistory()`**（全量历史照发），
 *     历史图仍走 `planHistoryImages()` 的真实字节预算；
 *   - `src/app/chat/`（前端）—— 展示和截断提醒。
 *
 * ## 为什么单独一个文件
 *
 * 以前这些数字散在各处（`sse.ts` 里的 200 条 / 20 万字符就是拍出来的），
 * 前端一套、后端一套，对不上时现象是「界面上有 200 条、发出去只剩 50 条」，
 * 而没有任何报错告诉用户为什么。现在**只有这一个地方定义数字**，
 * 改限额只改这里。
 */

/**
 * 这一轮最多带多少条历史消息发给上游。
 *
 * ⚠️ **2026-12-15 起 `trimHistory()` 停用**（`route.ts` 不再调用它），
 * 全量历史照发；这两个上限暂时不生效，等重做裁剪时再启用。
 *
 * **这是产品取舍，不是技术上限**：每轮全量重发（后端无状态），
 * 带得越多越贵越慢。超了从**最老的**开始裁，**永远保留 system**
 * （system 是「AI 的人格 / 规则」，截掉了行为会突变）。
 *
 * 40 条 ≈ 20 轮问答，试点期够用。以后要做真正的 token 预算（E2），
 * 换的是「怎么算」而不是「留不留这个数」。
 */
export const MAX_HISTORY_MESSAGES = 40;

/**
 * 这一轮最多带多少**字符**的历史（粗略上限，真正的 token 预算见 E2）。
 *
 * 和条数上限**两个都生效**，先到哪个算哪个：一句话很长的用户，
 * 40 条可能就有几十万字；40 条短的却可能才两千字。
 */
export const MAX_HISTORY_CHARS = 40_000;

/**
 * `sent_payload`（发送时快照）单条最大字节数。
 *
 * 存快照的目的是「出账单纠纷 / 复现 bug 时能重建发出去的 body」，
 * 它**不需要完整**——截断后的前半段已经足够定位问题，而完整存会让
 * 一次 30MB 的请求把整张表撑爆（body 上限本身就是 30MB，见 guard.ts）。
 */
export const SENT_PAYLOAD_MAX_BYTES = 64 * 1024;

/**
 * 发给上游的请求体体积上限（字节）。`forward()` 的 `MAX_BODY_BYTES` 就是 30MB，
 * 超过直接回 413。这里**复制**一份而不是 import `forward.ts`：`forward.ts` 会牵进
 * 记账 / 限额 / Supabase 一整条链，而本文件要能被纯函数测试直接 import。
 * 两边都是「30MB」这个事实由**测试**钉住（`tests/r2-routes.test.ts` 比对源码）。
 */
export const FORWARD_MAX_BODY_BYTES = 30 * 1024 * 1024;

/**
 * 历史图片的**真实字节**预算：全量携带，只有快撞「上游请求体 30MB 闸门」时才从最旧的开始丢。
 *
 * ## 为什么是字节，不是「估算字符」
 *
 * 2026-12-06 评审 B 抓到的 P0：最早这版按「一张图 = 2000 字符」估算，
 * 600_000 / 2_000 = **300 张**才动手。但真实的图一张最大 4MB，base64 后 ≈ 5.33MB；
 * `forward()` 的闸门是 30MB，**实际 6 张就顶穿**。
 * 于是 6～300 张之间是纯盲区：保险丝一张都不丢，图全取回来拼进 body，
 * 最后 `forward()` 回 413——不是「多花钱」，而是**这一轮彻底答不出来**
 * （用户看到「打开带图的老会话，问什么都 413」）。
 *
 * 现在改成按**真实字节**算：
 *   - 取图**之前**用 refs 里已有的 `bytes` 字段累加（落库时记的真实字节数，零成本）；
 *   - 取图**之后**再按拼好的 data URI 实际长度兜一次（`planHistoryImages` 的第二步），
 *     防脏数据 / 手改库。
 *
 * ## 为什么是 24MB
 *
 * `forward` 的闸门是 30MB，这里留 **6MB** 余量：历史文字、system prompt、
 * 本轮新发的图（最多 6 张）、工具定义都还在同一个 body 里。按 4MB/张算，24MB ≈ **4 张**
 * （一张 4MB 图 base64 是 5.33MB，6MB 余量只够再塞 1 张 + 文字），
 * 正常手机截图（几百 KB～1MB）则是几十张——**日常会话依然全量，碰不到这道保险**。
 *
 * ⚠️ 这不是「省钱逻辑」，是**功能可用性**底线：宁可少带几张旧图（并在 system 里说明），
 * 也不能让这一轮请求被 413 打回来。用户拍板的「全量携带」在前一种情况下完整成立。
 */
export const HISTORY_IMAGE_BYTES_BUDGET = 24 * 1024 * 1024;

/** data URI 里 base64 对二进制的膨胀系数（4/3），再加 `data:<mime>;base64,` 前缀的少量浪费 */
const BASE64_OVERHEAD = 4 / 3;

/** 会话标题最大字符数（按字符算，不是字节；中文一个字算一个） */
export const CHAT_TITLE_MAX_CHARS = 30;

/** 一条消息能存进库的最大字符数。超了前端该先拦，这里是兜底 */
export const MESSAGE_MAX_CHARS = 200_000;

/**
 * 从首条用户消息生成会话标题：压平空白、去掉首尾空格、截断到 `CHAT_TITLE_MAX_CHARS`。
 *
 * 为什么压平空白：用户输入多行时，标题变成 `第一行\n第二行` 会在侧边栏里撑成两行，
 * 列表高度不齐。
 */
export function chatTitleFrom(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "新对话";
  const chars = Array.from(flat); // 按码点切，避免把 emoji 劈成半个
  if (chars.length <= CHAT_TITLE_MAX_CHARS) return flat;
  return chars.slice(0, CHAT_TITLE_MAX_CHARS).join("") + "…";
}

/**
 * 把「发送时快照」截断到 `SENT_PAYLOAD_MAX_BYTES` 以内，返回**可安全写进 jsonb 的值**。
 *
 * 规则（顺序有意义）：
 *   1. 序列化后不超过上限 → 原样返回（绝大多数请求走这条）；
 *   2. 超过 → 换成 `{ truncated: true, originalBytes, preview }`，
 *      `preview` 是原文的前 2000 个字符——**保留形状差异**，
 *      读到 `truncated: true` 的人一眼知道「这不是完整快照」，不会当成真数据去复算。
 *
 * ⚠️ **刻意不存半个 JSON**：直接把字符串截断成 2000 字符会把 JSON 截断成非法格式，
 * 读的时候解析失败，比没有更糟。
 *
 * ⚠️ 写不进去的值（undefined / 函数等）序列化成 `null`，不会抛。
 */
export function trimSentPayload(payload: unknown): unknown {
  let json: string;
  try {
    json = JSON.stringify(payload ?? null);
  } catch {
    return { truncated: true, originalBytes: null, preview: "[无法序列化]" };
  }
  const bytes = new TextEncoder().encode(json).byteLength;
  if (bytes <= SENT_PAYLOAD_MAX_BYTES) return payload ?? null;
  return {
    truncated: true,
    originalBytes: bytes,
    preview: json.slice(0, 2000),
  };
}

/** 裁剪历史的返回值：既有结果，也告诉调用方「裁掉了多少」 */
export interface TrimHistoryResult {
  messages: unknown[];
  /** 被丢掉的消息条数（0 = 没裁） */
  dropped: number;
}

/**
 * 按「条数 + 字符」两个上限裁掉最老的上下文，**永远保留 system**。
 *
 * 规则：
 *   - 从最新往最老收集，凑够 `MAX_HISTORY_MESSAGES` 条或 `MAX_HISTORY_CHARS` 个字符就停；
 *   - 所有 `role === "system"` 的消息**无条件保留**，且放在最前面
 *     （顺序：system 原顺序在前，其余保留下来的按原顺序）；
 *   - 被裁掉的是**最老的用户 / 助手消息**，从头发截而不是中间挖洞
 *     （中间挖洞会让一问一答对不上）。
 *
 * 返回的 `messages` 是**原对象的引用**（不复制、不改造），调用方拿去直接发上游。
 * `dropped` 由调用方负责告诉用户「前面的被裁了」——**必须告诉**，
 * 否则用户会以为 AI 失忆。
 *
 * 这个函数不认 `content` 是不是 string（那是 `guard.ts` 的事），
 * 只按 `role` 判断 system；`content` 长度取 `String(content).length`，纯为估算字符数。
 */
export function trimHistory(messages: unknown[]): TrimHistoryResult {
  const total = messages.length;
  const systems: unknown[] = [];
  const rest: unknown[] = [];

  for (const m of messages) {
    const role = (m as { role?: unknown } | null)?.role;
    if (role === "system") systems.push(m);
    else rest.push(m);
  }

  const kept: unknown[] = [];
  let chars = 0;
  for (let i = rest.length - 1; i >= 0; i--) {
    const m = rest[i]!;
    const len = contentWeight(m);
    // 至少保留一条：最新那条哪怕是超长单条也要发（否则这一轮就没有内容可问了）
    const first = kept.length === 0;
    if (!first && (kept.length >= MAX_HISTORY_MESSAGES || chars + len > MAX_HISTORY_CHARS)) break;
    kept.unshift(m);
    chars += len;
  }

  const out = [...systems, ...kept];
  return { messages: out, dropped: total - out.length };
}

/**
 * 一条消息在「字符预算」里占多少。
 *
 * 2026-12-06 修：以前只认 `typeof content === "string"`，
 * 图片消息（content 是数组）**一律记 0**——等于图片完全不占预算，
 * 几十张图也能挤进历史，而那正是体积闸门最怕的东西（base64 每条都很大）。
 *
 * 图片那个 data URI 也**不按它的字符数算**：一个 4MB 的图就是 500 多万字符，
 * 按字面算会让「带一张图」直接超预算、把整段历史裁光。图片是按张数
 * 单独限的（`guard.ts` 的 IMAGE_MAX_*），这里只给一个折算权重，
 * 让「很多轮都带图」仍然会被裁掉。
 */
export const IMAGE_CHAR_WEIGHT = 2_000;

/**
 * 一条消息在字符预算里占多少（**供 route 和 `trimHistory` 共用同一个口径**）。
 *
 * 刻意导出：`/api/chat` 取回历史图之后要按同一个权重判断「这一轮的图加进去还装不装得下」，
 * 自己另写一份的话，两处口径一旦分叉（比如这边记 2000、那边记 0），
 * 判断出来的结果就和真正的裁剪对不上——那正是 PITFALLS 里「同类查询写两遍」的坑。
 */
export function contentWeight(m: unknown): number {
  const content = (m as { content?: unknown } | null)?.content;
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const block of content) {
    if (typeof block === "object" && block !== null) {
      const b = block as Record<string, unknown>;
      if (b.type === "image_url") n += IMAGE_CHAR_WEIGHT;
      else if (b.type === "text" && typeof b.text === "string") n += b.text.length;
    }
  }
  return n;
}

/* ------------------------------------------------------------------ */
/* 历史图片的字节预算保险丝（R2 存图，2026-12-06）                      */
/* ------------------------------------------------------------------ */

/**
 * 一条历史图片引用：只要 R2 的 key 和**字节数**。
 *
 * 用结构化类型而不是 import `chatStore.ImageRef`：本文件要能被纯函数测试直接 import，
 * 引了 `chatStore` 就等于把 Supabase 整条链拽进来。字段名与契约 1.1 一致。
 */
export interface HistoryImageRef {
  key: string;
  /** R2 里的真实字节数（落库时记的）。缺省 / 非数字按 0 算，就当「很便宜」 */
  bytes?: number;
}

/** 一条历史用户消息：`imageRefs` 是这一轮要重新取回的图 */
export interface HistoryImageMessage {
  role: string;
  imageRefs?: HistoryImageRef[] | null;
}

/** 保险丝的结果：按原顺序排好的消息列表 + 要写进 system 的说明 */
export interface HistoryImagePlan<T extends HistoryImageMessage> {
  /**
   * 原样保留的消息（顺序不变）。
   *
   * 没触发保险丝时**就是入参本身**（同一个引用）；触发了会是新数组，
   * 其中被丢掉图的消息换成了「摘掉 imageRefs」的新对象，其余仍是原引用。
   */
  kept: T[];
  /** 被保险丝丢掉的最旧图片数（> 0 时 system 里要说明「更早的 N 张图未随本次发送」） */
  droppedImages: number;
  /**
   * 新加的一段 system 说明；`null` 表示**不需要加**。
   *
   * 时刻记住：**没有触发保险丝时它必须是 null**。全量携带是用户拍板的行为，
   * 「什么都没丢」却往 system 里塞一句「有图没带上」会让模型以为自己看漏了。
   */
  note: string | null;
  /** 保险丝之后还允许发送的图片字节数（第二轮按 data URI 实测时用；第一轮没意义） */
  budgetBytes: number;
}

/** 一张图按 4MB 上限算，base64 后要占多少请求体字节 */
export const IMAGE_BASE64_MAX_BYTES = Math.ceil(4 * 1024 * 1024 * BASE64_OVERHEAD);

/**
 * 按「真实字节」挑出还能带的历史图——**全量携带的保险丝**。
 *
 * ## 为什么必须按真实字节
 *
 * 2026-12-06 评审 B 抓到的 P0：第一版按「一张图 = 2000 字符」估算，
 * 600_000 / 2_000 = 300 张才动手；但 4MB 的图 base64 后 5.33MB，
 * `forward()` 的 30MB 闸门 **6 张就顶穿**。6～300 张之间是纯盲区，
 * 保险丝不动手 → 图全取回来 → 413 → **这一轮彻底答不出来**。
 *
 * 现在 `cost` 来自 refs 的 `bytes` 字段（落库时记下的真实大小），不是拍的常数。
 *
 * ## 规则（顺序有意义）
 *
 *   1. 只认 `role === "user"` 的消息——assistant 没有图（契约 3.4 第 1 点）；
 *   2. **从不丢最新那条 user 消息**：这一轮用户就是在问它，丢了自己的图等于答非所问
 *      （和 `trimHistory` 的「至少保留一条」同一条道理）；
 *   3. 从**最旧**的 user 消息开始丢图：丢掉一**整条**消息的 `imageRefs`，
 *      而不是半张——「这条消息带 3 张、只带 2 张」既解释不清，也没什么意义；
 *      被丢图的消息**本身还留着**（它的文字是上下文的一部分），只是不再重发图；
 *   4. 一条消息的图全丢了，才去动下一条更旧的；预算足够时一张都不丢。
 *
 * ## 两轮，同一个函数
 *
 *   - **第一轮（取图之前）**：用 refs 里的 `bytes` 预估，决定「哪几条消息的图不带」。
 *     这时还不用取字节，零 R2 请求成本；
 *   - **第二轮（取图之后）**：拼好的 `content` 里是真实 data URI，按**实际字符数**
 *     （一个字符就是一个 body 字节）再兜一次。防的是脏数据：
 *     `bytes` 字段写错 / 手改过库 / 老数据没有这个字段（按 0 算）。
 *
 * 两轮都调这个函数，所以「怎么挑、丢哪些」只有一处规则。
 *
 * @param messages  要处理的消息列表（原顺序）
 * @param imageRefsOf 怎么从一条消息里取「这一轮要算的图」——**同一个函数两轮都要能用**：
 *                  第一轮读 `imageRefs` 里落库时记的 `bytes`（二进制大小）；
 *                  第二轮读 `content` 里 data URI 的**实际长度**（已经是 body 字节）。
 * @param budget    字节预算，默认 `HISTORY_IMAGE_BYTES_BUDGET`
 * @param options   **这两项必须和 `imageRefsOf` 配对**，否则会摘错地方 / 双重换算：
 *
 * ```
 * 第一轮（图在 imageRefs 里，bytes 是二进制大小）
 *   imageRefsOf: refBytesOf
 *   options:     { strip: "refs" }                       // 默认，乘 4/3
 *
 * 第二轮（图已经在 content 的 image_url 块里，bytes 是 data URI 长度）
 *   imageRefsOf: (m) => dataUriBytesOf(m.content)
 *   options:     { strip: "content", bytesAreFinal: true } // 过滤 content，不乘 4/3
 * ```
 *
 * ## 两个坑（2026-12-06 评审 B 复验抓到的，都实测复现过）
 *
 * 1. **摘错地方**：第一版摘除写死成 `{ ...m, imageRefs: undefined }`。第二轮里图早就不在
 *    `imageRefs` 上了（在 `content` 的 `image_url` 块里），摘 `imageRefs` 等于**什么都没删**
 *    ——函数却照样返回 `droppedImages > 0`（账面数），`kept` 里的图一张没少，
 *    端到端照样 413。而「第二轮」存在的**唯一理由**就是防脏 bytes，
 *    结果它只在唯一该生效的场景里完全失效。现在摘除由调用方通过 `strip` 指定。
 * 2. **重复乘 4/3**：`dataUriBytesOf` 返回的是 data URI 的**实际字符数**（已经是 body 字节），
 *    第一版进 `bytesOf` 又乘了一次 4/3，高估 33%——方向是「多丢」，但它会让 24MB 只装得下
 *    3 张 4MB 图而不是 4 张，**和用户「全量携带」的拍板冲突**。
 *    `bytesAreFinal: true` 表示「收到的已经是最终字节，别再换算」。
 *
 * ## 断言的是**结果**，不是账面数
 *
 * 返回值 `droppedImages` 是「按预算该丢几张」的账面数；调用方（和测试）应当以
 * `kept` 里**实际还剩几个 image_url 块**为准。这两者曾经不一致过，见上面第 1 条。
 */
export interface PlanHistoryImagesOptions {
  /**
   * 丢掉一处图的时候怎么摘：
   *   - `"refs"`（默认）：把 `imageRefs` 摘掉（第一轮，图还没取回来）；
   *   - `"content"`：把 `content` 数组里的 `image_url` 块过滤掉、**保留 text 块**
   *     （第二轮，图已经在 content 里了）。
   */
  strip?: "refs" | "content";
  /** `imageRefsOf` 给的值是不是**已经是最终 body 字节**（data URI 长度）。默认 false = 按二进制大小乘 4/3 */
  bytesAreFinal?: boolean;
}

export function planHistoryImages<T extends { role: string }>(
  messages: T[],
  imageRefsOf: (m: T) => HistoryImageRef[] | undefined,
  budget: number = HISTORY_IMAGE_BYTES_BUDGET,
  options: PlanHistoryImagesOptions = {},
): HistoryImagePlan<T> {
  const limit = budget > 0 ? budget : HISTORY_IMAGE_BYTES_BUDGET;
  const strip = options.strip ?? "refs";
  const bytesAreFinal = options.bytesAreFinal === true;

  // 带图的 user 消息下标（从旧到新）；没有图就什么都不用算
  const refsAt = new Map<number, HistoryImageRef[]>();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== "user") continue;
    const refs = imageRefsOf(m);
    if (refs && refs.length > 0) refsAt.set(i, refs);
  }
  const withImages = [...refsAt.keys()];
  if (withImages.length === 0) return { kept: messages, droppedImages: 0, note: null, budgetBytes: limit };

  /** 一条消息的图要占多少 body 字节 */
  const bytesOf = (refs: HistoryImageRef[]): number =>
    refs.reduce((n, r) => {
      // 非数字 / 负数 / 缺字段：按 0 算（宁可低估也不因为一条脏数据把图全丢掉）。
      // 第二轮走的是真实 data URI 长度，脏数据在那里会被兜住。
      const b = typeof r.bytes === "number" && Number.isFinite(r.bytes) && r.bytes > 0 ? r.bytes : 0;
      // 第一轮拿到的是**二进制大小**，要换算成 base64 后的 body 字节；
      // 第二轮拿到的是 data URI 的**实际字符数**，已经是 body 字节，再乘就高估 33%
      return n + (bytesAreFinal ? Math.ceil(b) : Math.ceil(b * BASE64_OVERHEAD));
    }, 0);

  const total = withImages.reduce((n, i) => n + refsAt.get(i)!.length, 0);
  const newest = withImages[withImages.length - 1]!;

  /*
   * 从最新往最旧累加，凑不下才丢。
   *
   * 最新那条无条件计入（即使它自己就超预算）——它是这一轮的问题所在，
   * 丢了它这一轮就没有可问的图了。
   */
  let used = 0;
  let keptImages = 0;
  /** 保住的图片最多能到哪个下标（更旧的一律丢图） */
  let floor = newest;
  for (let k = withImages.length - 1; k >= 0; k--) {
    const i = withImages[k]!;
    const refs = refsAt.get(i)!;
    const cost = bytesOf(refs);
    const isNewest = k === withImages.length - 1;
    if (!isNewest && used + cost > limit) break;
    used += cost;
    keptImages += refs.length;
    floor = i;
  }
  const keptBytes = used;

  const droppedImages = total - keptImages;
  if (droppedImages === 0) {
    return { kept: messages, droppedImages: 0, note: null, budgetBytes: limit - keptBytes };
  }

  /*
   * 丢掉图：**按 `strip` 指定的位置摘**，消息本身留在原位。
   *
   * 用**新对象**而不是就地改：调用方拿到的原始 `checked.body.messages`
   * 还要用来落库 / 存快照，不能被我改脏。
   *
   * ⚠️ 这里必须真的把图删掉（`content` 模式下连块都过滤掉），
   * 不能只摘一个看不见的字段——账面数对、实际没删，是评审 B 抓到的那个 bug。
   */
  const kept = messages.map((m, i) => {
    if (i >= floor) return m;
    // 只动真正带图的那几条（`refsAt` 里有的）；其余消息一个字都不碰
    if (!refsAt.has(i)) return m;
    const msg = m as Record<string, unknown>;
    if (strip === "content") {
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      // 保留 text 等其它块，只去掉 image_url；`imageRefs` 一并摘掉（它不该进上游）
      const next: Record<string, unknown> = {
        ...msg,
        content: blocks.filter((b) => (b as { type?: unknown } | null)?.type !== "image_url"),
      };
      delete next.imageRefs;
      return next as unknown as T;
    }
    return { ...msg, imageRefs: undefined } as unknown as T;
  });

  return {
    kept,
    droppedImages,
    note:
      `更早的 ${droppedImages} 张图因上下文长度限制，没有随本次请求一起发送（用户当时确实发过）。` +
      `如果用户问的是这些更早的图，请如实说明你看不到，不要猜。`,
    budgetBytes: limit - keptBytes,
  };
}

/**
 * 第一轮用的取图方式：直接读 refs 里的 `bytes`（落库时记的真实字节数）。
 *
 * 这里的 `bytes` **不是** data URI 长度，是二进制大小；`planHistoryImages` 内部会乘 4/3。
 */
export function refBytesOf(m: HistoryImageMessage): HistoryImageRef[] | undefined {
  const refs = m.imageRefs;
  if (!Array.isArray(refs) || refs.length === 0) return undefined;
  return refs;
}

/**
 * 从一条**已经拼成 data URI** 的消息里取「每张图占多少字节」，给第二轮的实测用。
 *
 * 一个 data URI 的字符数 ≈ 它在请求体 JSON 里占的字节数（base64 全是 ASCII），
 * 所以直接用 `url.length`。**不要再乘 4/3**：这里已经不是二进制大小了。
 */
export function dataUriBytesOf(content: unknown): HistoryImageRef[] | undefined {
  if (!Array.isArray(content)) return undefined;
  const out: HistoryImageRef[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b.type !== "image_url") continue;
    const img = b.image_url;
    if (typeof img !== "object" || img === null) continue;
    const url = (img as Record<string, unknown>).url;
    if (typeof url !== "string") continue;
    out.push({ key: "", bytes: url.length });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * 把「有几张图暂时取不到」翻译成要追加进 system 的一句话；`missing === 0` 返回 `null`。
 *
 * 契约 3.4 第 2 点的口径：**取不到就说取不到，不要让模型装作看到了**。
 * 单独一个函数是为了让 route 里那处调用只有一行，也让这句文案能被测试钉住。
 */
export function historyImagesMissingNote(total: number, missing: number): string | null {
  if (missing <= 0 || total <= 0) return null;
  return (
    `用户此前发过 ${total} 张图片，其中 ${missing} 张暂时取不到（存储异常），本轮没有发送。` +
    `如果用户问的是这些图，请如实说明你看不到，不要根据文字猜测内容。`
  );
}

/**
 * 把几段「图没带上」的说明**并进 system**：已有 system 就追加到它的末尾，没有就新建一条。
 *
 * ## 为什么追加到已有 system、而不是新插一条
 *
 * `trimHistory()` 和 `injectDefaultSystemPrompt()` 都假设「system 在最前、且可以被裁掉时
 * 无条件保留」。往中间新插一条 system 会让 `sent_payload` 里出现两条 system，
 * 上游收到两条 system 的行为也不统一（有的取第一条、有的拼接）。
 * **只有一条 system** 是这个项目一直在维护的约定（见 `injectDefaultSystemPrompt`）。
 *
 * ## 顺序
 *
 * 调用方必须**先** `injectDefaultSystemPrompt()`（没有就用默认 prompt）再调这个，
 * 这样「默认 prompt」和「图片说明」不会互相覆盖。
 */
export function appendSystemNote(messages: unknown[], note: string | null): unknown[] {
  if (!note) return messages;
  const text = note.trim();
  if (!text) return messages;

  const idx = messages.findIndex((m) => (m as { role?: unknown } | null)?.role === "system");
  if (idx === -1) return [{ role: "system", content: text }, ...messages];

  /*
   * 只改**被找到的那一条**为新的对象，其余保持原引用。
   * system 的 content 正常情况下是字符串；万一上游给的是数组（多模态 system），
   * 不硬拼——`String()` 会把数组变成 `[object Object]`，直接把它当字符串追加更糟。
   * 那种情况退回「新插一条」，宁可两条 system 也不写坏原来的内容。
   */
  const sys = messages[idx] as { role: "system"; content: unknown };
  if (typeof sys.content !== "string") {
    return [...messages, { role: "system", content: text }];
  }
  const out = messages.slice();
  out[idx] = { ...sys, content: `${sys.content}\n\n${text}` };
  return out;
}

/* ------------------------------------------------------------------ */
/* 裁剪说明（2026-12-06 用户拍板：裁了要告诉模型，不只告诉用户）        */
/* ------------------------------------------------------------------ */

/**
 * 「前面的对话被裁掉了」写进 system 的那句话。
 *
 * ## 为什么需要它（用户 2026-12-06 拍板）
 *
 * `trimHistory()` 裁掉最老的消息后，`dropped` 原来**只用来给前端显示**
 * 「前面的对话被裁掉了 N 条」，模型自己是不知道的——它只会觉得「用户就说了这些」，
 * 于是可能对更早的内容胡编（「你刚才说的是……」）。
 *
 * 措辞**刻意通用**、不提图片：这条对**所有长对话**生效（纯文字也一样会被裁），
 * 写成「图片被裁」只会在非图片场景说假话。
 */
export function trimHistoryNote(dropped: number): string | null {
  if (!Number.isFinite(dropped) || dropped <= 0) return null;
  return (
    `由于对话长度限制，本次请求未包含更早的 ${dropped} 条对话（用户此前确实发过这些内容）。` +
    `如涉及更早的内容，请如实说明你看不到，不要猜测。`
  );
}

/**
 * 把一段说明**安全地并进「已有的那一条 system」**，并保证**系统消息仍然只有一条**。
 *
 * ## 和 `appendSystemNote()` 的区别（别混用）
 *
 * | | `appendSystemNote` | `appendSystemNoteInPlace` |
 * | --- | --- | --- |
 * | 用于 | `trimHistory` **之前**（还能改顺序 / 插新条） | `trimHistory` **之后**（顺序已定死） |
 * | 数组型 content | 新插一条（宁可两条） | **合并进数组**（绝不新增 system） |
 * | 没有 system | 新插一条在最前 | 新插一条在最前（同样不会吞内容） |
 *
 * 为什么 `trimHistory` 之后必须用这个：`trimHistory` 已经把 system 挑到最前面且
 * 无条件保留，之后**再追加一条**会让上游收到两条 system（有的模型只取第一条、
 * 有的拼接），而且联网分支的 `withWebSearchPrompt()` 还会再动 system 一次——
 * 这里有且只能有一条 system 是项目一直在维护的约定。
 *
 * ## 两种 content 形态（都必须处理）
 *
 *   - **string**：`原内容 + "\n\n" + 说明`；
 *   - **数组**（多模态 / 分块 system）：在数组里**追加一个 `{type:"text"}` 块**。
 *     🚨 绝不能 `String(content)` 或改成字符串——那会把原人格整段吞掉
 *     （项目有专门的回归钉：`[{type:"text",text:"原人格"}]` 不能变成只剩新说明）。
 *
 * 返回**新数组 + 新 system 对象**，入参不就地改：`trimHistory` 的返回值是原对象引用，
 * 就地改会污染调用方手里的 `withSystem`。
 */
export function appendSystemNoteInPlace(messages: unknown[], note: string | null): unknown[] {
  if (!note) return messages;
  const text = note.trim();
  if (!text) return messages;

  const idx = messages.findIndex((m) => (m as { role?: unknown } | null)?.role === "system");
  // 理论上不可能走到这里（调用方一定先 injectDefaultSystemPrompt 过），
  // 但万一走到，也是「新插一条在最前」，不会丢东西
  if (idx === -1) return [{ role: "system", content: text }, ...messages];

  const sys = messages[idx] as { role: string; content: unknown };
  let merged: Record<string, unknown>;
  if (Array.isArray(sys.content)) {
    // 数组形态：追加一个 text 块，原来的块一个不动
    merged = { ...sys, content: [...sys.content, { type: "text", text }] };
  } else if (typeof sys.content === "string") {
    merged = { ...sys, content: sys.content ? `${sys.content}\n\n${text}` : text };
  } else {
    // 认不出的形态（null / 数字 / 对象）：**不覆盖**，把原值原样留着、说明另起一条。
    // 这是唯一会产生第二条 system 的分支，代价是宁可两条也不毁掉原内容。
    merged = { ...sys, content: sys.content };
    return [...messages.slice(0, idx), merged, ...messages.slice(idx + 1), { role: "system", content: text }];
  }

  const out = messages.slice();
  out[idx] = merged;
  return out;
}

/* ------------------------------------------------------------------ */
/* 默认 system prompt                                                  */
/* ------------------------------------------------------------------ */

/**
 * 网页对话的**默认 system prompt**（2026-12-05 用户要求，2026-12-06 重写）。
 *
 * ## 只在「前端没给 system」时注入
 *
 * `/api/chat` 的判断是：`messages` 里**已经有一条 `role === "system"`** → 用前端的；
 * 否则把这条插到最前面。不静默覆盖别人明确给的东西，也不出现「前端塞一条、
 * 服务端再塞一条」的双份。
 *
 * ## 为什么不在前端拼
 *
 * 前端拼等于把「能被改写」暴露在页面上，而且换个客户端就没了。
 * 服务端注入是**唯一的来源**：所有走 `/api/chat` 的请求都同一份，
 * 改文案只改这一个常量，不用发版前端。
 *
 * ## 和裁剪的顺序（不能反）
 *
 * 注入必须发生在 `trimHistory()` **之前**：`trimHistory` 的规则是
 * 「system 无条件保留且排在最前」，先注入再裁剪，system 自然被保住；
 * 反过来（先裁后注）会让 `sent_payload` 里的快照和真正发出去的顺序对不上。
 *
 * ## 写文案的规矩
 *
 * - **纯文本**，不放 Markdown（它进的是上游的 system 位，不是页面）；
 * - **不承诺做不到的事**；
 * - **不写模型名**：换模型时这句话不能变成假话；
 * - 手机会员用的中文页面，默认中文；用户用英文输入时模型自己能跟上。
 *
 * ## 2026-12-06 重写的背景（用户明确要求）
 *
 * 站上可选模型很多（上游 660+，白名单只是其中一小撮），**上游本身不稳定**：
 * 有的模型不支持图片、有的不支持工具、有的已经下线。所以这段 prompt 的职责是
 * **让模型对能力边界诚实**，而不是假装全能：
 *  - 看不到图就说看不到，别根据文字猜；
 *  - 没联网就说没联网、不知道最新情况，别提「我查到了」；
 *  - 不编造来源、链接、日期。
 *
 * **联网的详细规则不在这里**：它在 `webSearch.ts` 的 `WEB_SEARCH_SYSTEM_PROMPT`，
 * 由 `/api/chat` 只在这一轮真的开了联网时追加。分开的理由——
 * 放这里的话，没开联网的请求也会被告知「你能搜」，模型就会空口编造搜索结果。
 */
export const DEFAULT_SYSTEM_PROMPT =
  "你是 olysad 提供的 AI 助手。请用简体中文回答，除非用户要求其他语言。" +
  "回答要准确、简洁，不知道就直说不知道。涉及代码时用 Markdown 代码块并标注语言。" +
  "注意：本站可选的模型很多，各模型支持的能力并不一致。" +
  "如果你看不到用户发送的图片，要如实说明你不能识别图片，不要根据文字描述猜测图片内容；" +
  "如果没有联网能力，要如实说明你无法获取实时信息，不要编造最新消息、来源或链接。";

/**
 * 给 `messages` 注入默认 system（**只在一条 system 都没有时**）。
 *
 * - 已有任意一条 `role === "system"` → **原样返回，不做任何改动**；
 * - 没有 → 返回 `[system, ...messages]`（新数组，不就地改入参）。
 *
 * 返回的新数组里 system 是**新建的对象**，其余元素是原引用。
 * 这样调用方拿去发上游、存快照，都不会影响原始 `body.messages`。
 */
export function injectDefaultSystemPrompt(messages: unknown[]): unknown[] {
  const hasSystem = messages.some((m) => (m as { role?: unknown } | null)?.role === "system");
  if (hasSystem) return messages;
  return [{ role: "system", content: DEFAULT_SYSTEM_PROMPT }, ...messages];
}
