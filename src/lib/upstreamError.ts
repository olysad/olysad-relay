import type { AuditActor } from "./audit";
import { logAudit } from "./audit";
import { trimSentPayload } from "./chatLimits";

/**
 * 上游错误正文的观测层（`TECH-DEBT.md` A5 第 1 项）。
 *
 * ## 为什么要有它
 *
 * 2026-12-05 上线当天 `/api/chat` 有 7 条 `status = 400`，当时的结论是
 * 「上游不认 `deepseek-v4-flash` 这个名字」，这个错误结论**写进了 5 份文档**。
 * 后来 34 次实测全部 200，但**真实原因至今查不出来**——
 * 因为 `relay_usage` 从来不存上游响应正文，没有任何证据能把
 * 「名字问题」和「上游瞬时故障」区分开。
 *
 * 这个文件补的就是这个观测能力：**下一次再出 400，能直接看到上游说了什么。**
 *
 * ## 三条规矩（改这个文件前先看）
 *
 * 1. **只存错误**：`status >= 400` 才存。200 的响应正文存下来只会撑表，
 *    而且正常回答已经在对话表里了（`relay_chat_messages`）。
 * 2. **截断到 2048 字节**：上游报错正文偶尔很长（带整段 HTML 或堆栈），
 *    只留开头就够定位。截断纯函数是 `truncateErrorBody()`，**不要在调用点各写一份**。
 * 3. **绝不外发**：这一列只给管理员排查用。`forward.ts` 早就规定
 *    「上游地址只进日志不进响应」，这条同一条规矩——
 *    **响应体、前端页面、普通用户的调用记录里都不能出现它**。
 *    原因：里面可能带上游内部信息（请求 id、内网地址、限流细节）。
 *
 * ## 失败怎么办
 *
 * 写库失败**只打日志，绝不影响转发的返回值**。这条观测能力是「锦上添花」，
 * 不能让它的故障变成用户那边的一次失败调用。风格照 `forward.ts` 里
 * 现有的 `errLog` 写法。
 */

/**
 * 错误正文最多存多少**字节**。
 *
 * 2048 是一个折中：够放一条 OpenAI 风格的错误 JSON（含 `message` + `type` + `code`）
 * 甚至一条带请求 id 的完整报错，又不至于把 30MB 的 HTML 错误页存下来。
 * 注意是**字节**不是字符——按字节才能卡住真正的存储占用。
 */
export const UPSTREAM_ERROR_BODY_MAX = 2048;

/** 上游错误正文在 `relay_usage.error_body` 里被截断时的标记后缀 */
const TRUNC_MARK = "…[已截断]";

/**
 * 把上游错误正文截断到 `UPSTREAM_ERROR_BODY_MAX` 字节以内。
 *
 * 规则：
 *   - `null` / `undefined` / 空串 → 返回 `null`（不写这一列，省得存一堆空串）；
 *   - 不超限 → 原样返回；
 *   - 超限 → 按**字节**截断（`TextEncoder` 编码后切，再用 `TextDecoder` 解码），
 *     末尾加 `…[已截断]`。
 *
 * ⚠️ **按字节切会切到半个 UTF-8 字符**（中文是 3 字节）。所以解码用
 * `{ stream: true }` 的等价做法：`TextDecoder("utf-8")` 默认对残缺尾字节
 * 输出替换符 U+FFFD——**可以接受**，因为这只影响日志可读性的最后几个字，
 * 不影响任何逻辑。但不要在这里做「先解码再按字符切」，那会绕过字节上限。
 */
export function truncateErrorBody(input: string | null | undefined): string | null {
  if (input == null) return null;
  if (input === "") return null;

  const bytes = new TextEncoder().encode(input);
  if (bytes.byteLength <= UPSTREAM_ERROR_BODY_MAX) return input;

  const cut = new TextDecoder("utf-8").decode(bytes.slice(0, UPSTREAM_ERROR_BODY_MAX));
  return cut + TRUNC_MARK;
}

/**
 * 管理员在调用记录里看错误正文时**必须先脱敏**。
 *
 * 上游报错正文偶尔会把**请求里的密钥**回显出来（例如
 * `Incorrect API key provided: sk-abc...`）。`relay_usage.error_body`
 * 存的是原文（排障要原文才查得动），但**任何展示、导出、外发之前**
 * 都要先过这个函数。
 *
 * 只处理最常见的几种形态，**不追求完备**：
 *   - `sk-` 开头的 key；
 *   - `Bearer <token>`；
 *   - 看起来像 URL 的查询串里的 `key=` / `token=` / `api_key=` 参数值。
 */
export function maskSecretsInErrorBody(text: string): string {
  return text
    .replace(/\b(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+/g, "$1***")
    .replace(/(Bearer\s+[A-Za-z0-9._-]{6})[A-Za-z0-9._-]+/gi, "$1***")
    .replace(/([?&](?:key|token|api_key|apikey)=)[^&\s"']+/gi, "$1***");
}

/**
 * 记录一次「用户删掉了自己的对话」。
 *
 * 为什么删个对话还要记审计：**硬删没有转储**，用户以后要是问
 * 「我那条对话是不是你们删的 / 能不能恢复」，服务端拿不出证据也说不了话。
 * 审计表只记**元信息**（谁、什么时候、哪个会话 id），**绝不记对话内容**——
 * 否则「硬删」就成了自欺欺人：内容还在审计表里躺着。
 *
 * ⚠️ 这个函数**不吞异常之外的处理**：`logAudit` 内部已经吞掉写库失败
 * （见 audit.ts），所以调用方拿到的一定是「记了或静默失败」，不会中断删除。
 *
 * @param actor  删除者（从会话里取，**不能来自请求体**）
 * @param chatId 被删的会话 id
 */
export async function logChatDelete(actor: AuditActor, chatId: number): Promise<void> {
  await logAudit({
    action: "chat.delete",
    actor,
    targetType: "chat",
    targetId: String(chatId),
    // 只记「硬删」这个事实，不记标题不记内容
    detail: { mode: "hard", note: "无转储" },
  });
}

/** 写排障用的一条日志：上游错误正文的快照。调用点在 forward.ts */
export function warnUpstreamError(status: number, path: string, body: string | null): void {
  const shown = body == null ? "（无正文）" : maskSecretsInErrorBody(truncateErrorBody(body) ?? "");
  console.warn(`[relay] 上游 ${status} ${path}: ${shown}`);
}

/**
 * 给 `sent_payload` 用的再导出：让调 `forward` 前后想存快照的人
 * 不用同时引两个文件。真正的实现在 `chatLimits.ts`。
 */
export { trimSentPayload };
