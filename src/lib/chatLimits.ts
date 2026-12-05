/**
 * 网页对话的**共享限额与纯函数**：三个地方都要用同一份数字，所以单独放一个文件。
 *
 * ## 谁会引它
 *
 *   - `src/lib/chatStore.ts` —— 写库时截断 `sent_payload`、生成标题；
 *   - `src/app/api/chat/guard.ts` —— 校验请求体时判断「这一轮能带多少历史」；
 *   - `src/app/api/chat/route.ts` —— 发上游前按预算裁掉过老的上下文；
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
    const content = (m as { content?: unknown }).content;
    const len = typeof content === "string" ? content.length : 0;
    // 至少保留一条：最新那条哪怕是超长单条也要发（否则这一轮就没有内容可问了）
    const first = kept.length === 0;
    if (!first && (kept.length >= MAX_HISTORY_MESSAGES || chars + len > MAX_HISTORY_CHARS)) break;
    kept.unshift(m);
    chars += len;
  }

  const out = [...systems, ...kept];
  return { messages: out, dropped: total - out.length };
}

/* ------------------------------------------------------------------ */
/* 默认 system prompt                                                  */
/* ------------------------------------------------------------------ */

/**
 * 网页对话的**默认 system prompt**（2026-12-05 用户要求）。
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
 * - **不承诺做不到的事**（比如「我会联网搜索」——第一阶段就不支持）；
 * - **不写模型名**：换模型时这句话不能变成假话；
 * - 手机会员用的中文页面，默认中文；用户用英文输入时模型自己能跟上。
 */
export const DEFAULT_SYSTEM_PROMPT =
  "你是 olysad 提供的 AI 助手，帮助用户解决问题。请用简体中文回答，除非用户要求其他语言。" +
  "回答要准确、简洁，不知道就直说不知道。涉及代码时用 Markdown 代码块并标注语言。";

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
