/**
 * src/lib/notify.ts 与 src/lib/smtp.ts 的纯函数测试。
 *
 * ## 测什么、不测什么
 *
 * 测的是**拼装逻辑**：邮件头怎么编码、正文怎么折行、拒付告警正文里该有的信息有没有。
 * **不测真实发信**（那是集成测试，要有 SMTP 账号、要联网，还会真的发信出去）。
 *
 * ## 为什么这些值得测
 *
 * 发信是旁路，坏了没人立刻发现——它是那种「三个月后拒付真的来了，才发现告警信
 * 标题是乱码 / 正文被截断」的功能。所以拼装这一层必须有断言钉住。
 *
 * 尤其 `buildMessage` 有两个真实会踩的坑：
 *   1. **中文主题不编码** → 收件端乱码或直接判垃圾；
 *   2. **正文行首的 `.`** → SMTP 里一行单独的 `.` 表示「正文结束」，不处理就是静默截断。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { buildMessage } from "../src/lib/smtp";
import { buildChargebackAlert } from "../src/lib/notify";

/* ================================================================== */
/* 1. buildMessage：邮件头编码                                          */
/* ================================================================== */

describe("buildMessage：邮件头", () => {
  const base = {
    from: "note@olysad-relay.site",
    to: ["a@example.com"],
    subject: "hi",
    text: "hello",
  };

  it("中文主题按 RFC 2047 编码，不能直接塞原文", () => {
    const raw = buildMessage({ ...base, subject: "拒付告警" });
    const subjectLine = raw.split("\r\n").find((l) => l.startsWith("Subject:"))!;
    assert.match(subjectLine, /=\?UTF-8\?B\?/, "中文主题必须编码");
    // 原文不能出现在头里——出现了就说明没编码，收件端会乱码
    assert.doesNotMatch(subjectLine, /拒付告警/, "编码后头里不该还有裸中文");
  });

  it("纯 ASCII 主题不做多余编码（编码了也不会坏，但没必要）", () => {
    const raw = buildMessage({ ...base, subject: "alert: chargeback" });
    const subjectLine = raw.split("\r\n").find((l) => l.startsWith("Subject:"))!;
    assert.equal(subjectLine, "Subject: alert: chargeback");
  });

  it("中文发件人名也编码，地址部分保持原样", () => {
    const raw = buildMessage({ ...base, fromName: "运维" });
    const fromLine = raw.split("\r\n").find((l) => l.startsWith("From:"))!;
    assert.match(fromLine, /=\?UTF-8\?B\?/, "中文名要编码");
    assert.match(fromLine, /<note@olysad-relay\.site>/);
  });

  it("带 Message-ID（缺它更容易被判垃圾）", () => {
    const raw = buildMessage(base);
    assert.match(raw, /^Message-ID: <[^>]+@olysad-relay\.site>$/m);
  });

  it("正文用 base64，且每行不超过 76 字符", () => {
    const raw = buildMessage({ ...base, text: "中".repeat(200) });
    assert.match(raw, /Content-Transfer-Encoding: base64/);
    const body = raw.split("\r\n\r\n")[1];
    const lines = body.split("\r\n").filter(Boolean);
    assert.ok(lines.length > 1, "长正文要折行");
    for (const line of lines) {
      assert.ok(line.length <= 76, `base64 行超长：${line.length}`);
    }
  });
});

/* ================================================================== */
/* 2. buildMessage：正文里的句点（dot-stuffing）                        */
/* ================================================================== */

describe("buildMessage：正文行首的句点", () => {
  it("正文以 . 开头的行不会把邮件截断", () => {
    /*
     * SMTP 里「一行单独的 .」表示正文结束。正文用 base64 编码之后，
     * 传输层不可能出现裸的 `.` 行——这是选 base64 的一个附带好处。
     * 这里断言的是**解码后内容完整**：解 base64 应该得到原文。
     */
    const text = "第一行\n.\n第三行 .看起来像句点\n";
    const raw = buildMessage({
      from: "a@b.com",
      to: ["c@d.com"],
      subject: "t",
      text,
    });
    const bodyB64 = raw.split("\r\n\r\n")[1].replace(/\r\n/g, "");
    const decoded = Buffer.from(bodyB64, "base64").toString("utf8");
    assert.equal(decoded, "第一行\r\n.\r\n第三行 .看起来像句点\r\n",
      "正文必须逐字还原，包括那个单独的句点");
  });

  it("裸 \\n 会被统一成 \\r\\n（SMTP 只认 CRLF）", () => {
    const raw = buildMessage({
      from: "a@b.com",
      to: ["c@d.com"],
      subject: "t",
      text: "a\nb",
    });
    const bodyB64 = raw.split("\r\n\r\n")[1].replace(/\r\n/g, "");
    const decoded = Buffer.from(bodyB64, "base64").toString("utf8");
    assert.equal(decoded, "a\r\nb");
    assert.doesNotMatch(decoded, /[^\r]\n/, "不能出现裸 \\n");
  });
});

/* ================================================================== */
/* 3. buildChargebackAlert：告警正文                                    */
/* ================================================================== */

describe("buildChargebackAlert：拒付告警", () => {
  it("标题带单号与金额，能一眼从收件箱里认出来", () => {
    const { subject } = buildChargebackAlert({
      eventType: "chargeback.filed",
      eventId: "evt_1",
      orderNo: "WAF-ABC123",
      amountCny: 7.34,
      deadline: "2026-12-15T00:00:00Z",
      respondBy: null,
      environment: "prod",
    });
    assert.match(subject, /拒付/);
    assert.match(subject, /WAF-ABC123/);
    assert.match(subject, /7\.34/);
  });

  it("拒付正文必须写清 deadline 和「逾期判输 + 拒付费」", () => {
    const { text } = buildChargebackAlert({
      eventType: "chargeback.filed",
      eventId: "evt_1",
      orderNo: "WAF-ABC123",
      amountCny: 7.34,
      deadline: "2026-12-15T00:00:00Z",
      respondBy: null,
      environment: "prod",
    });
    assert.match(text, /2026-12-15T00:00:00Z/, "时限必须原样出现");
    assert.match(text, /判输/);
    assert.match(text, /拒付费/);
  });

  it("争议走另一套措辞：合规、respondBy", () => {
    const { subject, text } = buildChargebackAlert({
      eventType: "dispute.created",
      eventId: "evt_2",
      orderNo: "WAF-XYZ",
      amountCny: null,
      deadline: null,
      respondBy: "2026-12-18T00:00:00Z",
      environment: "test",
    });
    assert.match(subject, /争议/);
    assert.match(subject, /WAF-XYZ/);
    assert.match(text, /2026-12-18T00:00:00Z/);
    assert.match(text, /合规/);
  });

  it("两个时限都没有时明确说「去后台确认」，不能静默省略", () => {
    const { text } = buildChargebackAlert({
      eventType: "chargeback.filed",
      eventId: "evt_3",
      orderNo: "WAF-Q",
      amountCny: 1,
      deadline: null,
      respondBy: null,
      environment: "prod",
    });
    assert.match(text, /没有时限字段/, "缺时限要显式提示，否则会以为没时限就不用管");
  });

  it("金额缺失时不显示 null，改为说明", () => {
    const { subject, text } = buildChargebackAlert({
      eventType: "chargeback.filed",
      eventId: "evt_4",
      orderNo: "WAF-N",
      amountCny: null,
      deadline: "2026-12-15T00:00:00Z",
      respondBy: null,
      environment: "prod",
    });
    assert.doesNotMatch(subject, /null/);
    assert.doesNotMatch(text, /¥null/);
    assert.match(text, /没有金额字段/);
  });

  it("正文里写明「通知不能代替申诉」——避免误以为收到信就处理完了", () => {
    const { text } = buildChargebackAlert({
      eventType: "chargeback.filed",
      eventId: "e",
      orderNo: "WAF-1",
      amountCny: 1,
      deadline: null,
      respondBy: null,
      environment: "prod",
    });
    assert.match(text, /申诉/);
    assert.match(text, /后台/);
  });
});
