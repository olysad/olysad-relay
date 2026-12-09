import { createPublicKey, verify } from "node:crypto";

/**
 * Waffo Pancake 收款：Webhook 事件的验签与解析（纯函数，无 IO）。
 *
 * 现状（2026-12-10）：**只有「收 Webhook」这一层**。不入账、不建会话、不写库，
 * 事件落库由 `waffoEventStore.ts` 负责。方案全文见 `docs/future/WAFFO.md`。
 *
 * 依赖方向：waffo → node:crypto，单向；不 import 路由 / supabase / settings，
 * 验收签的那些规则全是纯函数，单测里自签自验就能覆盖（见 tests/waffo.test.ts）。
 *
 * ## 验签口径（对着官方文档核过，2026-12-10）
 *
 * 官方文档：<https://docs.waffo.ai/api-reference/webhooks> 的 Signature Verification 一节。
 *
 *   X-Waffo-Signature: t=<毫秒时间戳>,v1=<RSA-SHA256 签名 base64>
 *   签名原文 = `${t}.${原始请求体字符串}`
 *
 * 三条容易踩的坑，每一条都写在下面的实现里：
 *
 * 1. **必须用原始 body**，不能 `res.json()` 之后再 `JSON.stringify`。
 *    `JSON.stringify(obj)` 是**不稳定**的：键序、空白、数字写法、`∅` 与 `null` 的差别
 *   都会让重建出来的字符串和收到的字节不同，验签恒失败。路由里一律 `req.text()`。
 * 2. **时间窗 45 分钟，不是 5 分钟**。重试会原样重放**最初的签名头**（`t` 不会重新盖章），
 *    最后一次重试在首发 31 分钟后才到；按 5 分钟判会把合法重试全部 401 掉。
 *    45 分钟这条我们接受，但**它是安全边界**：窗口内的重放到不了账，因为
 *    `(eventType, eventId)` 去重（见 waffoEventStore.ts）。
 * 3. **`v1` 的 base64 变体**。官方示例只有标准 base64；真实投递若用了 url-safe 或
 *    省略了 padding，`Buffer.from(v1, "base64")` 会静默解出**错字节**，
 *    症状是「签名看着对、验证恒 false」。所以这里把三种变体都试一遍。
 */

/** 事件信封：只有这两个键，其余一切从 `result` / `data` 里取 */
export interface WaffoEventEnvelope {
  /** 事件号，与 `eventId` 多数情况相同 */
  id?: string;
  /** 事件发生时间（ISO 8601 UTC） */
  timestamp?: string;
  /** 事件类型，如 `order.completed` */
  eventType: string;
  /** 业务事件 id；与 eventType 一起做去重键 */
  eventId: string;
  /** 哪个店铺推的（`STO_…`） */
  storeId: string;
  storeName?: string;
  /** `test` 或 `prod` —— 测试与正式的分界线，**验签通过后才可信** */
  mode?: string;
  /** 事件正文；形状由 eventType 决定 */
  data?: Record<string, unknown>;
}

/** 签名头解析结果。`ok:false` 时 `reason` 是一句能直接写进响应的中文 */
export type ParsedSignature =
  | { ok: true; t: number; v1: string }
  | { ok: false; reason: string };

/** 签名时间窗：45 分钟（理由见文件头第 2 条）。改小会拒掉合法的重试，改大只是多留重放窗口 */
export const SIGNATURE_TOLERANCE_MS = 45 * 60 * 1000;

/**
 * 解析 `t=…,v1=…` 形式的签名头。
 *
 * 只切**第一个** `=`：v1 的 base64 本身可能带 `=`（padding），
 * 用 `split("=")` 简单切会把签名截断，然后恒验不过。
 * 键名去空白、大小写不敏感（不同实现的行文习惯不一样，但文档只写了一种，宽松一点没有风险）。
 */
export function parseSignatureHeader(header: string | null | undefined): ParsedSignature {
  const raw = (header ?? "").trim();
  if (!raw) return { ok: false, reason: "缺少 X-Waffo-Signature 头" };

  const parts: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const key = pair.slice(0, eq).trim().toLowerCase();
    const value = pair.slice(eq + 1).trim();
    if (key) parts[key] = value;
  }

  const tRaw = parts.t;
  const v1 = parts.v1;
  if (!tRaw) return { ok: false, reason: "签名头里缺少 t" };
  if (!v1) return { ok: false, reason: "签名头里缺少 v1" };

  const t = Number(tRaw);
  if (!Number.isFinite(t) || t <= 0) return { ok: false, reason: `签名头里的 t 不是合法时间戳：${tRaw}` };

  return { ok: true, t, v1 };
}

/**
 * 纯函数版的时间窗判断。`now` 显式传入，测试里不用改系统时钟。
 *
 * 按绝对值判：`t` 稍微超前一点也能过（对端时钟快几秒是常态），
 * 只要偏差在 45 分钟内。**超前的 t 不比超后的危险**——签名一样要真。
 */
export function isWithinTolerance(t: number, now: number = Date.now()): boolean {
  return Math.abs(now - t) <= SIGNATURE_TOLERANCE_MS;
}

/** 把 base64 字符串按各种变体还原成字节；都解不出来的那种直接返回空 */
function decodeBase64Variants(v1: string): Buffer[] {
  const out: Buffer[] = [];
  const normalized = v1.replace(/\s+/g, "");
  // ① 标准 base64（带 padding，官方示例的写法）
  const std = Buffer.from(normalized, "base64");
  if (std.length > 0) out.push(std);
  // ② url-safe 且可能省略 padding
  const urlsafe = normalized.replace(/-/g, "+").replace(/_/g, "/");
  const padded = urlsafe + "=".repeat((4 - (urlsafe.length % 4)) % 4);
  if (padded !== normalized) {
    const alt = Buffer.from(padded, "base64");
    if (alt.length > 0) out.push(alt);
  } else if (urlsafe !== normalized) {
    const alt = Buffer.from(urlsafe, "base64");
    if (alt.length > 0) out.push(alt);
  }
  return out;
}

/** 验签结果：`ok:false` 时 `reason` 只进日志，**不回给调用方**（不回显细节给外部） */
export type VerifyResult =
  | { ok: true; t: number }
  | { ok: false; reason: string };

/**
 * 验签。调用方负责**只**把原始 body 传进来（`req.text()` 的结果，字符串或字节都行）。
 *
 * 公钥用 `node:crypto` 的 `createPublicKey` 解析；解析失败（配错了 / 截断了）
 * 单独返回「公钥不可用」而不是「签名不对」——后台排查时这两件事的修法完全不同。
 */
export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  publicKeyPem: string,
  now: number = Date.now(),
): VerifyResult {
  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  if (!isWithinTolerance(parsed.t, now)) {
    return { ok: false, reason: `签名时间戳超出 ${SIGNATURE_TOLERANCE_MS / 60000} 分钟窗口（t=${parsed.t}）` };
  }

  let key: ReturnType<typeof createPublicKey>;
  try {
    key = createPublicKey(publicKeyPem);
  } catch (e) {
    return { ok: false, reason: `Webhook 公钥无法解析：${(e as Error).message}` };
  }

  const candidates = decodeBase64Variants(parsed.v1);
  if (!candidates.length) return { ok: false, reason: "v1 不是合法的 base64" };

  const input = Buffer.from(`${parsed.t}.${rawBody}`, "utf8");
  for (const sig of candidates) {
    try {
      if (verify("sha256", input, key, sig)) return { ok: true, t: parsed.t };
    } catch {
      /* 某种变体验签抛错（长度不对等）不影响继续试下一种 */
    }
  }
  return { ok: false, reason: "签名验证失败（签名不匹配）" };
}

/**
 * 把已验签的 body 解析成事件信封。
 *
 * 只在验签通过之后调用：验签前解析出来的内容一个字段都不可信。
 * `data` 不是对象时给 `{}`，不给 undefined —— 下游读 `event.data.xxx` 不会炸。
 */
export type ParseResult =
  | { ok: true; event: WaffoEventEnvelope }
  | { ok: false; reason: string };

export function parseEvent(rawBody: string): ParseResult {
  let obj: unknown;
  try {
    obj = JSON.parse(rawBody);
  } catch {
    return { ok: false, reason: "body 不是合法 JSON" };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, reason: "body 不是一个 JSON 对象" };
  }
  const rec = obj as Record<string, unknown>;

  const eventType = typeof rec.eventType === "string" ? rec.eventType.trim() : "";
  const eventId = typeof rec.eventId === "string" ? rec.eventId.trim() : "";
  if (!eventType) return { ok: false, reason: "事件缺少 eventType" };
  if (!eventId) return { ok: false, reason: "事件缺少 eventId（没有它就无法去重）" };

  const storeId = typeof rec.storeId === "string" ? rec.storeId.trim() : "";
  // storeId 是「这个事件属于哪个店铺」的凭据；没有它就只能靠验签，而验签证明的是「来自 Waffo」，
  // 证明不了「来自我们的店铺」。缺了它就是 400，不当成可处理事件。
  if (!storeId) return { ok: false, reason: "事件缺少 storeId" };

  return {
    ok: true,
    event: {
      id: typeof rec.id === "string" ? rec.id : undefined,
      timestamp: typeof rec.timestamp === "string" ? rec.timestamp : undefined,
      eventType,
      eventId,
      storeId,
      storeName: typeof rec.storeName === "string" ? rec.storeName : undefined,
      mode: typeof rec.mode === "string" ? rec.mode : undefined,
      data: rec.data && typeof rec.data === "object" && !Array.isArray(rec.data)
        ? (rec.data as Record<string, unknown>)
        : {},
    },
  };
}

/** 去重键：`(eventType, eventId)`。两者拼一起是为了让唯一约束能落在单列上（见迁移） */
export function eventKey(eventType: string, eventId: string): string {
  return `${eventType}|${eventId}`;
}
