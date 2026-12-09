/**
 * src/lib/waffo.ts 纯函数测试：验签 / 时间窗 / 事件解析 / 去重键。
 *
 * 为什么值得钉住：这是**匿名可达**的收款入口唯一的一道门。验签判错一处，
 * 表现为「谁都能伪造一条已付款事件」或者「真通知全被拒、钱到不了账」，
 * 两种都不会报错、只在真收钱那天才暴露。
 *
 * 导入链：waffo.ts 只 import node:crypto，无副作用，不发请求、不连库。
 *
 * 每条用例都对着官方文档的口径写（<https://docs.waffo.ai/api-reference/webhooks>）：
 *   签名原文 `${t}.${原始 body}`、RSA-SHA256、时间窗 45 分钟、去重键 (eventType, eventId)。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";

import {
  SIGNATURE_TOLERANCE_MS,
  eventKey,
  isWithinTolerance,
  parseEvent,
  parseSignatureHeader,
  verifyWebhookSignature,
} from "../src/lib/waffo";

/** 测试用密钥对：只在内存里，绝不对应任何真实环境 */
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = publicKey.export({ type: "spki", format: "pem" }) as string;

/** 按官方口径签一份：`${t}.${rawBody}` → RSA-SHA256 → base64 */
function signBody(rawBody: string, t: number, encoding: "base64" | "base64url" = "base64"): string {
  const sig = sign("sha256", Buffer.from(`${t}.${rawBody}`, "utf8"), privateKey);
  return encoding === "base64" ? sig.toString("base64") : sig.toString("base64url");
}

const BODY = JSON.stringify({
  id: "PAY_6eYCunG3IMmIgcQOnaXdoA",
  timestamp: "2026-03-10T08:30:00.000Z",
  eventType: "order.completed",
  eventId: "PAY_6eYCunG3IMmIgcQOnaXdoA",
  storeId: "STO_3bVzrkD0FJjFdZNLk8Ualx",
  storeName: "My Store",
  mode: "test",
  data: {
    orderId: "ORD_5dXBtmF2HLlHfbPNm0Wcnz",
    orderStatus: "completed",
    currency: "CNY",
    chargedAmount: "0",
    orderMerchantExternalId: "REL-TEST0001",
  },
});

const T = 1_767_000_000_000; // 固定时间戳，避免用例和系统时钟耦合

describe("parseSignatureHeader：t=<ms>,v1=<base64>", () => {
  it("正常解析出 t 和 v1", () => {
    const r = parseSignatureHeader(`t=${T},v1=abcDEF123==`);
    assert.equal(r.ok, true);
    assert.ok(r.ok);
    assert.equal(r.t, T);
    // v1 里的 `=` padding 必须原样保留：用 split("=") 简单切会截断签名
    assert.equal(r.v1, "abcDEF123==");
  });

  it("键名两边的空格 / 大小写不影响解析", () => {
    const r = parseSignatureHeader(` T = ${T} , V1 = sig `);
    assert.ok(r.ok);
    assert.equal(r.t, T);
    assert.equal(r.v1, "sig");
  });

  it("缺头 / 缺 t / 缺 v1 / t 不是数字 → 全部判不合法", () => {
    for (const h of [null, undefined, "", "t=123", "v1=abc", `t=abc,v1=x`, "garbage"]) {
      assert.equal(parseSignatureHeader(h).ok, false, `应判不合法：${String(h)}`);
    }
  });
});

describe("isWithinTolerance：45 分钟窗口（重试会重放原签名头）", () => {
  it("窗口是 45 分钟，不是 5 分钟", () => {
    assert.equal(SIGNATURE_TOLERANCE_MS, 45 * 60 * 1000);
    assert.equal(isWithinTolerance(T, T + 44 * 60 * 1000), true);
    // 官方：最后一次重试在首发 31 分钟后到达 —— 5 分钟窗口会把它错杀
    assert.equal(isWithinTolerance(T, T + 31 * 60 * 1000), true);
    assert.equal(isWithinTolerance(T, T + 45 * 60 * 1000 + 1), false);
  });

  it("t 略超前也算合法（对端时钟快几秒是常态），但超过窗口不行", () => {
    assert.equal(isWithinTolerance(T + 30_000, T), true);
    assert.equal(isWithinTolerance(T + SIGNATURE_TOLERANCE_MS + 1, T), false);
  });
});

describe("verifyWebhookSignature：真签名必须过", () => {
  it("标准 base64 签名 + 原文 = `${t}.${body}` → ok", () => {
    const r = verifyWebhookSignature(BODY, `t=${T},v1=${signBody(BODY, T)}`, pem, T + 1000);
    assert.equal(r.ok, true, r.ok ? "" : r.reason);
  });

  it("v1 用 url-safe base64 / 省 padding 也必须能验过", () => {
    const raw = signBody(BODY, T, "base64url");
    // base64url 去掉 padding 是最容易被上游实现采用的一种写法
    const noPad = raw.replace(/=+$/, "");
    const r = verifyWebhookSignature(BODY, `t=${T},v1=${noPad}`, pem, T + 1000);
    assert.equal(r.ok, true, r.ok ? "" : r.reason);
  });

  it("重试到达（45 分钟内的旧签名）仍验证通过", () => {
    const r = verifyWebhookSignature(
      BODY,
      `t=${T},v1=${signBody(BODY, T)}`,
      pem,
      T + 31 * 60 * 1000,
    );
    assert.equal(r.ok, true);
  });
});

describe("verifyWebhookSignature：改任何一处都必须红", () => {
  const good = `t=${T},v1=${signBody(BODY, T)}`;
  const now = T + 1000;

  it("body 被改一个字符 → 失败（这条防的是「验签形同虚设」）", () => {
    const tampered = BODY.replace('"chargedAmount":"0"', '"chargedAmount":"0.01"');
    assert.notEqual(tampered, BODY);
    assert.equal(verifyWebhookSignature(tampered, good, pem, now).ok, false);
  });

  it("重新序列化 body（键序 / 空白变了）→ 失败（必须用原始字节，不是 parse 后再 stringify）", () => {
    // 语义完全相同的 JSON，但字节不同 —— 这就是「用 req.json() 再 JSON.stringify」的坑
    const reserialized = JSON.stringify(JSON.parse(BODY), null, 2);
    assert.notEqual(reserialized, BODY);
    assert.equal(verifyWebhookSignature(reserialized, good, pem, now).ok, false);
  });

  it("t 被改 → 失败（签名原文里含 t，改 t 等于改原文）", () => {
    const sig = signBody(BODY, T);
    assert.equal(verifyWebhookSignature(BODY, `t=${T + 1},v1=${sig}`, pem, now).ok, false);
  });

  it("v1 被改 → 失败", () => {
    const sig = signBody(BODY, T);
    const flipped = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
    assert.equal(verifyWebhookSignature(BODY, `t=${T},v1=${flipped}`, pem, now).ok, false);
  });

  it("换成另一把公钥（配错了 Test / Prod 那把）→ 失败", () => {
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const otherPem = other.publicKey.export({ type: "spki", format: "pem" }) as string;
    const r = verifyWebhookSignature(BODY, good, otherPem, now);
    assert.equal(r.ok, false);
  });

  it("超出 45 分钟窗口 → 失败", () => {
    const r = verifyWebhookSignature(BODY, good, pem, T + SIGNATURE_TOLERANCE_MS + 1);
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.reason, /45 分钟/);
  });

  it("缺签名头 → 失败", () => {
    assert.equal(verifyWebhookSignature(BODY, null, pem, now).ok, false);
  });

  it("公钥不是合法 PEM → 失败且理由点明是公钥问题（不是签名问题）", () => {
    const r = verifyWebhookSignature(BODY, good, "not-a-key", now);
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.reason, /公钥无法解析/);
  });
});

describe("parseEvent：验签之后解析信封", () => {
  it("正常事件：字段原样取出，data 透传", () => {
    const r = parseEvent(BODY);
    assert.ok(r.ok, r.ok ? "" : r.reason);
    assert.equal(r.event.eventType, "order.completed");
    assert.equal(r.event.eventId, "PAY_6eYCunG3IMmIgcQOnaXdoA");
    assert.equal(r.event.storeId, "STO_3bVzrkD0FJjFdZNLk8Ualx");
    assert.equal(r.event.mode, "test");
    assert.equal(r.event.data?.orderMerchantExternalId, "REL-TEST0001");
  });

  it("缺 eventType / eventId / storeId 一律判不合法（没有 eventId 就没法去重）", () => {
    const base = {
      eventType: "order.completed",
      eventId: "PAY_1",
      storeId: "STO_1",
    };
    for (const broken of [
      { ...base, eventType: "" },
      { ...base, eventType: undefined },
      { ...base, eventId: undefined },
      { ...base, storeId: undefined },
    ]) {
      assert.equal(parseEvent(JSON.stringify(broken)).ok, false, JSON.stringify(broken));
    }
  });

  it("不是 JSON / 是数组 / 是标量 → 不合法（不能抛异常）", () => {
    for (const s of ["", "{", "[]", "null", "42", '"x"']) {
      assert.equal(parseEvent(s).ok, false, `应判不合法：${s}`);
    }
  });

  it("data 缺失或不是对象 → 给空对象，不抛", () => {
    const r = parseEvent(JSON.stringify({ eventType: "order.completed", eventId: "e", storeId: "s" }));
    assert.ok(r.ok);
    assert.deepEqual(r.event.data, {});
  });
});

describe("eventKey：去重键", () => {
  it("同类型同 id 稳定，不同类型或不同 id 必须不同", () => {
    assert.equal(eventKey("order.completed", "PAY_1"), "order.completed|PAY_1");
    assert.notEqual(eventKey("order.completed", "PAY_1"), eventKey("refund.succeeded", "PAY_1"));
    assert.notEqual(eventKey("order.completed", "PAY_1"), eventKey("order.completed", "PAY_2"));
  });
});
