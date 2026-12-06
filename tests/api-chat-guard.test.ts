/**
 * `/api/chat` 适配层的闸门测试：CSRF（同源校验）+ 纯文本请求体校验。
 *
 * ## 为什么测这两个
 *
 * 网页对话入口的鉴权是 **Cookie 会话**，不是密钥。这意味着两条以前不存在的新风险：
 *
 *   1. **CSRF**：别的站可以诱导浏览器带着 Cookie 发 POST。会话 Cookie 是
 *      `SameSite=Lax`（auth.ts:201），挡得住跨站 POST，但**挡不住同站子域和插件**，
 *      所以 Origin 校验必做。
 *   2. **用户可控 JSON 直通上游**：这个口子不收密钥，谁登录了谁就能把任意 body
 *      送进 `forward()`。本阶段只做纯文本聊天，多模态 / 联网必须在**入口**拒掉
 *      （透传给上游会先记一笔调用，而且文案对用户不友好）。
 *
 * ## 怎么测的
 *
 * 被测的是 `src/app/api/chat/guard.ts` 里的**纯函数**——它零依赖（没有 import
 * next / db / fetch），所以两个测试文件想要的路径都能纯 Node 直接 import：
 *
 *   - 同源校验：`checkOrigin(headers)` / `requestHost(headers)`
 *   - 请求体校验：`validateChatBody(body)`
 *   - 路径写死：`chatSegs()`
 *
 * **`route.ts` 本身没有在这里直接调用**（它顶层 import 了 `next/server` 和整条
 * forward 链）。所以下面还有一组「源码契约」测试：直接读 `route.ts` 的文本，
 * 钉住「调用顺序必须是 CSRF → 鉴权 → 白名单 → 校验 → forward」
 * 和「segs 必须来自 chatSegs()、keyId 必须写死 null」这几件事——
 * 这些是**顺序 / 接线**层面的约束，纯函数测不出来，但改错了就是安全漏洞。
 *
 * 最后一组测 `admin/settings` 的 `web_models` 语义坑：
 * `setWebModelWhitelist([])` 等于「删配置 → 回退默认名单 → 全开」，
 * 所以管理端 API 必须 400 拒掉空数组。这条用真的 `setWebModelWhitelist`
 * 配一个假 settings 后端来验，不连库。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  ALLOWED_ROLES,
  CHAT_SEGS,
  FORBIDDEN_TOP_LEVEL_FIELDS,
  chatSegs,
  checkOrigin,
  requestHost,
  validateChatBody,
} from "../src/app/api/chat/guard";
// chatLimits 是 V2 契约里的共享限额与纯函数（Lead 落盘，见 docs/CHAT-V2-CONTRACT.md）。
// 这些函数被 guard / route / chatStore / 前端四处共用，数字只在这里定义一次，
// 所以测试直接对着真实现打，不 mock。
import {
  CHAT_TITLE_MAX_CHARS,
  DEFAULT_SYSTEM_PROMPT,
  injectDefaultSystemPrompt,
  MAX_HISTORY_CHARS,
  MAX_HISTORY_MESSAGES,
  SENT_PAYLOAD_MAX_BYTES,
  chatTitleFrom,
  trimHistory,
  trimSentPayload,
} from "../src/lib/chatLimits";

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

/**
 * 造一个只实现 `get` 的 header 源。
 *
 * guard.ts 的入参是 `{ get(name): string | null }` 而不是 `Headers`：
 * 一是解除依赖，二是测试能精确控制「这个头到底在不在」——
 * `new Headers({ origin: "" })` 会把它塞成空串而不是缺失，两者语义不同。
 */
function hdrs(obj: Record<string, string>): { get(n: string): string | null } {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) lower[k.toLowerCase()] = v;
  return { get: (n: string) => lower[n.toLowerCase()] ?? null };
}

const SELF = "relay.local";

/** 一条能通过校验的最小纯文本 body */
function textBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "deepseek-v4.1-flash",
    messages: [{ role: "user", content: "你好" }],
    ...over,
  };
}

/* ================================================================== */
/* 一、CSRF：同源校验                                                  */
/* ================================================================== */

describe("checkOrigin：Origin 必须等于本站 host", () => {
  it("Origin 同 host → 放行（via=origin）", () => {
    const r = checkOrigin(hdrs({ host: SELF, origin: `https://${SELF}` }));
    assert.deepEqual(r, { ok: true, via: "origin" });
  });

  it("Origin 是别的域 → 拒绝", () => {
    const r = checkOrigin(hdrs({ host: SELF, origin: "https://evil.example" }));
    assert.equal(r.ok, false);
  });

  it("Origin 是本站的子域 → 拒绝（SameSite=Lax 挡不住子域，这道必须拦）", () => {
    const r = checkOrigin(hdrs({ host: SELF, origin: `https://evil.${SELF}` }));
    assert.equal(r.ok, false);
  });

  it("Origin 换了端口 → 拒绝（host 含端口，端口不同就是不同源）", () => {
    const r = checkOrigin(hdrs({ host: SELF, origin: `https://${SELF}:8443` }));
    assert.equal(r.ok, false);
  });

  it("Origin 协议不同但 host 相同 → 放行（只比 host，不比协议）", () => {
    // 理由：前置代理 / 本地调试经常改写协议，"协议对不对"对 CSRF 没有意义，
    // 攻击者控不了 Host。见 guard.ts 的 checkOrigin 注释。
    const r = checkOrigin(hdrs({ host: SELF, origin: `http://${SELF}` }));
    assert.deepEqual(r, { ok: true, via: "origin" });
  });

  it("Origin: null（沙箱 iframe / file: 页面）→ 不算同源，继续往下判", () => {
    const r = checkOrigin(hdrs({ host: SELF, origin: "null" }));
    assert.equal(r.ok, false, "只有 null 没有别的信号时必须拒绝");
  });

  it("Origin 不是合法 URL → 拒绝，不抛错", () => {
    const r = checkOrigin(hdrs({ host: SELF, origin: "not a url" }));
    assert.equal(r.ok, false);
  });
});

describe("checkOrigin：退到 Referer", () => {
  it("没有 Origin、Referer 同 host → 放行（via=referer）", () => {
    const r = checkOrigin(hdrs({ host: SELF, referer: `https://${SELF}/chat` }));
    assert.deepEqual(r, { ok: true, via: "referer" });
  });

  it("没有 Origin、Referer 跨站 → 拒绝", () => {
    const r = checkOrigin(hdrs({ host: SELF, referer: "https://evil.example/x" }));
    assert.equal(r.ok, false);
  });

  it("有 Origin 时以 Origin 为准，Referer 说得再好也没用", () => {
    // 浏览器同时发两个头时，Origin 是更权威的那个（Referer 可能被策略裁掉路径）
    const r = checkOrigin(
      hdrs({ host: SELF, origin: "https://evil.example", referer: `https://${SELF}/chat` }),
    );
    assert.equal(r.ok, false);
  });
});

describe("checkOrigin：退到 Sec-Fetch-Site", () => {
  it("same-origin → 放行", () => {
    const r = checkOrigin(hdrs({ host: SELF, "sec-fetch-site": "same-origin" }));
    assert.deepEqual(r, { ok: true, via: "sec-fetch-site" });
  });

  it("none（地址栏 / 书签直接打开）→ 放行", () => {
    const r = checkOrigin(hdrs({ host: SELF, "sec-fetch-site": "none" }));
    assert.deepEqual(r, { ok: true, via: "sec-fetch-site" });
  });

  it("cross-site → 拒绝", () => {
    const r = checkOrigin(hdrs({ host: SELF, "sec-fetch-site": "cross-site" }));
    assert.equal(r.ok, false);
  });

  it("same-site → 拒绝（正是 Lax 挡不住的那类子域攻击）", () => {
    const r = checkOrigin(hdrs({ host: SELF, "sec-fetch-site": "same-site" }));
    assert.equal(r.ok, false);
  });

  it("大小写 / 空白不敏感", () => {
    const r = checkOrigin(hdrs({ host: SELF, "sec-fetch-site": "  Same-Origin " }));
    assert.deepEqual(r, { ok: true, via: "sec-fetch-site" });
  });
});

describe("checkOrigin：三者全无 → 403（fail-closed）", () => {
  it("只有 Host、没有任何来源信号 → 拒绝", () => {
    // 正常浏览器不可能这样。三者全无 = 非浏览器客户端，
    // 它应该走 /v1/* + sk-oly 密钥，不该从这个免密钥的口子进。
    const r = checkOrigin(hdrs({ host: SELF }));
    assert.equal(r.ok, false);
  });

  it("连 Host 都没有 → 拒绝（没法确定本站是谁）", () => {
    const r = checkOrigin(hdrs({ origin: `https://${SELF}` }));
    assert.equal(r.ok, false);
  });
});

describe("requestHost：本站 host 怎么取", () => {
  it("**只认 host，不认 x-forwarded-host**（2026-12-05 对抗复核后收紧）", () => {
    // 以前是 x-forwarded-host 优先。但让 `self` 变得可控就等于让 Origin 校验失效，
    // 所以改成只认受保护的 Host 头。设了 x-forwarded-host 也不影响判定。
    const self = requestHost(hdrs({ host: SELF, "x-forwarded-host": "evil.example" }));
    assert.equal(self, SELF, "x-forwarded-host 不该参与判定");
  });

  it("伪造的 x-forwarded-host 改变不了 self —— 攻击链断在这里", () => {
    // 这正是修掉的那条隐患：如果还认 x-forwarded-host，
    // 攻击者只要让 x-forwarded-host 等于自己站的域名，Origin 校验就被骗过去了。
    const realm = "victim.example";
    assert.equal(
      requestHost(hdrs({ host: realm, "x-forwarded-host": "evil.example" })),
      realm,
    );
    // 断言整条 checkOrigin 也不会被伪造头带偏
    const r = checkOrigin(
      hdrs({ host: realm, "x-forwarded-host": "evil.example", origin: "https://evil.example" }),
    );
    assert.equal(r.ok, false, "跨站 Origin 必须被拒，哪怕 x-forwarded-host 被伪造");
  });

  it("只有 x-forwarded-host、没有 host → 取不到（checkOrigin 会因此拒绝）", () => {
    assert.equal(requestHost(hdrs({ "x-forwarded-host": SELF })), "");
  });

  it("host 是多级拼串时取第一个（防御性，正常不会出现）", () => {
    assert.equal(requestHost(hdrs({ host: `${SELF}, proxy2, proxy3` })), SELF);
  });

  it("只有 host 时用 host", () => {
    assert.equal(requestHost(hdrs({ host: "relay.example" })), "relay.example");
  });

  it("统一转小写（host 大小写不敏感）", () => {
    assert.equal(requestHost(hdrs({ host: "Relay.LOCAL" })), "relay.local");
  });

  it("两者都没有 → 空串（checkOrigin 会因此拒绝）", () => {
    assert.equal(requestHost(hdrs({})), "");
  });

  it("host 与 Origin 一致 → 判同源", () => {
    const r = checkOrigin(hdrs({ host: SELF, origin: `https://${SELF}` }));
    assert.deepEqual(r, { ok: true, via: "origin" });
  });
});

/* ================================================================== */
/* 二、请求体校验：纯文本专用                                          */
/* ================================================================== */

describe("validateChatBody：合法的纯文本请求通过", () => {
  it("最小 body → 通过，model 原样返回", () => {
    const r = validateChatBody(textBody());
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.model, "deepseek-v4.1-flash");
  });

  it("多轮对话（user / assistant / system 混合）→ 通过", () => {
    const r = validateChatBody({
      model: "glm-5.3",
      messages: [
        { role: "system", content: "你是助手" },
        { role: "user", content: "你好" },
        { role: "assistant", content: "你好，有什么可以帮你" },
        { role: "user", content: "讲个笑话" },
      ],
    });
    assert.equal(r.ok, true);
  });

  it("其它字段（temperature / stream / max_tokens / top_p）原样放行，不拦也不删", () => {
    const body = textBody({ temperature: 0.7, stream: true, max_tokens: 1024, top_p: 0.9 });
    const r = validateChatBody(body);
    assert.equal(r.ok, true);
    if (r.ok) {
      // 只读不写：返回的就是传进来那个对象，字段一个不少
      assert.deepEqual(r.body.temperature, 0.7);
      assert.deepEqual(r.body.stream, true);
      assert.deepEqual(r.body.max_tokens, 1024);
      assert.deepEqual(r.body.top_p, 0.9);
    }
  });

  it("content 是空串 → 通过（拦形状不拦内容）", () => {
    const r = validateChatBody(textBody({ messages: [{ role: "user", content: "" }] }));
    assert.equal(r.ok, true);
  });

  it("model 两侧有空白 → 校验时 trim 后判非空，原值仍在 body 里不动", () => {
    const body = textBody({ model: "  deepseek-v4.1-flash  " });
    const r = validateChatBody(body);
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.model, "deepseek-v4.1-flash", "返回的 model 已 trim（给白名单判）");
      assert.equal(body.model, "  deepseek-v4.1-flash  ", "body 里的原值不动（forward 原样转发）");
    }
  });
});

describe("validateChatBody：body 必须是 JSON 对象", () => {
  for (const [name, input] of [
    ["数组", [1, 2, 3]],
    ["null", null],
    ["字符串", "hello"],
    ["数字", 42],
    ["布尔", true],
    ["undefined（req.json 失败时）", undefined],
  ] as const) {
    it(`${name} → 400`, () => {
      const r = validateChatBody(input);
      assert.equal(r.ok, false);
      if (!r.ok) {
        assert.equal(r.status, 400);
        assert.equal(r.error, "invalid body");
      }
    });
  }
});

/* ------------------------------------------------------------------ */
/* 🚨 反多模态：content 必须是 string                                  */
/* ------------------------------------------------------------------ */

describe("validateChatBody：content —— 纯文本放行，图片按严格白名单（2026-12-06 放开）", () => {
  /** 合法的最小 PNG data URI（base64 头），足够过形状校验 */
  const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";

  function assertOk(body: unknown): void {
    const r = validateChatBody(body);
    assert.equal(r.ok, true, `应当通过：${JSON.stringify(body).slice(0, 200)}`);
  }
  function assertContentRejected(body: unknown, detailHint?: RegExp): void {
    const r = validateChatBody(body);
    assert.equal(r.ok, false, `应当被拒绝：${JSON.stringify(body).slice(0, 200)}`);
    if (!r.ok) {
      assert.equal(r.status, 400);
      assert.equal(r.error, "unsupported content");
      if (detailHint) assert.match(r.detail, detailHint);
    }
  }
  const msg = (content: unknown) => textBody({ messages: [{ role: "user", content }] });

  it("纯字符串 content 照常通过", () => {
    assertOk(msg("你好"));
    assertOk(msg(""));
  });

  it("✅ 文本 + base64 图片块通过", () => {
    assertOk(
      msg([
        { type: "text", text: "这是什么" },
        { type: "image_url", image_url: { url: PNG } },
      ]),
    );
  });

  it("✅ 只有图片没有文字也通过（空文本数组边界）", () => {
    assertOk(msg([{ type: "image_url", image_url: { url: PNG } }]));
  });

  it("✅ 四种允许的图片格式都通过", () => {
    for (const mime of ["image/png", "image/jpeg", "image/webp", "image/gif"]) {
      assertOk(msg([{ type: "image_url", image_url: { url: `data:${mime};base64,AAAA` } }]));
    }
  });

  it("🚫 input_image / image（别的协议形状）→ 400", () => {
    assertContentRejected(msg([{ type: "input_image", image_url: "https://x/y.png" }]));
    assertContentRejected(msg([{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA" } }]));
  });

  it("🚫 远程 http 图片 URL → 400（不收，防 SSRF）", () => {
    assertContentRejected(msg([{ type: "image_url", image_url: { url: "https://evil.example/x.png" } }]), /data:/);
  });

  it("🚫 非图片 data: 类型 → 400（svg 可带脚本）", () => {
    assertContentRejected(msg([{ type: "image_url", image_url: { url: "data:image/svg+xml;base64,AAAA" } }]));
    assertContentRejected(msg([{ type: "image_url", image_url: { url: "data:text/html;base64,AAAA" } }]));
  });

  it("🚫 非 base64（比如明文 data）→ 400", () => {
    assertContentRejected(msg([{ type: "image_url", image_url: { url: "data:image/png,AAAA" } }]), /base64/);
  });

  it("🚫 单张超过 4MB → 400", () => {
    // 4MB 的 base64 ≈ 5.6M 字符
    const huge = "data:image/png;base64," + "A".repeat(6 * 1024 * 1024);
    assertContentRejected(msg([{ type: "image_url", image_url: { url: huge } }]), /MB/);
  });

  it("🚫 一条消息超过 4 张图 → 400", () => {
    const five = Array.from({ length: 5 }, () => ({ type: "image_url", image_url: { url: PNG } }));
    assertContentRejected(msg(five), /最多 4 张/);
  });

  it("🚫 content 是对象 / 数字 / null / 缺失 → 400", () => {
    assertContentRejected(msg({ type: "text", text: "hi" }));
    assertContentRejected(msg(123));
    assertContentRejected(msg(null));
    assertContentRejected(textBody({ messages: [{ role: "user" }] }));
  });

  it("🚫 空数组 content → 400", () => {
    assertContentRejected(msg([]));
  });

  it("🚫 数组里夹一个不认识的块类型 → 整条 400", () => {
    assertContentRejected(
      msg([
        { type: "text", text: "正常" },
        { type: "file", file: {} },
      ]),
    );
  });
});

/* ------------------------------------------------------------------ */
/* 🚨 反自带工具：顶层字段出现即拒                                     */
/* ------------------------------------------------------------------ */

describe("validateChatBody：🚫 调用方自带 tools / search 出现即 400（联网只能由服务端开）", () => {
  it("受管字段清单就是契约里那六个（2026-12-06 加了 tool_choice）", () => {
    assert.deepEqual([...FORBIDDEN_TOP_LEVEL_FIELDS], [
      "tools",
      "tool_choice",
      "search",
      "web_search",
      "enable_search",
      "extra_body",
    ]);
  });

  for (const field of FORBIDDEN_TOP_LEVEL_FIELDS) {
    it(`顶层 ${field}（真值）→ 400 unsupported feature`, () => {
      const body = textBody({ [field]: [{ type: "web_search" }] });
      const r = validateChatBody(body);
      assert.equal(r.ok, false);
      if (!r.ok) {
        assert.equal(r.status, 400);
        assert.equal(r.error, "unsupported feature");
        assert.match(r.detail, new RegExp(field));
      }
    });

    it(`顶层 ${field}: null → 仍然 400（"在场即拒"，null 也是在场）`, () => {
      const r = validateChatBody(textBody({ [field]: null }));
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.error, "unsupported feature");
    });

    it(`顶层 ${field}: false → 仍然 400（不给"关着所以无害"留口子）`, () => {
      const r = validateChatBody(textBody({ [field]: false }));
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.error, "unsupported feature");
    });

    it(`顶层 ${field}: [] / {} 空值 → 仍然 400（以后有人把它当真就是绕过口子）`, () => {
      for (const empty of [[], {}]) {
        const r = validateChatBody(textBody({ [field]: empty }));
        assert.equal(r.ok, false, `${field}=${JSON.stringify(empty)} 应当被拒`);
      }
    });
  }

  it("联网字段的判定**先于** model / messages 的形状校验", () => {
    // 前端同时给了坏 model 和 tools 时，用户该先听到「不支持联网」，
    // 而不是被引去修一个根本不是主因的字段。顺序见 guard.ts 的注释。
    const r = validateChatBody({ tools: [{ type: "web_search" }] });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error, "unsupported feature");
  });

  it("stream:true 不被误判成联网字段", () => {
    const r = validateChatBody(textBody({ stream: true }));
    assert.equal(r.ok, true);
  });
});

/* ------------------------------------------------------------------ */
/* role 白名单                                                         */
/* ------------------------------------------------------------------ */

describe("validateChatBody：🚫 role 只允许 user / assistant / system", () => {
  it("允许清单就是这三个", () => {
    assert.deepEqual([...ALLOWED_ROLES], ["user", "assistant", "system"]);
  });

  for (const role of ALLOWED_ROLES) {
    it(`role=${role} → 通过`, () => {
      assert.equal(validateChatBody(textBody({ messages: [{ role, content: "x" }] })).ok, true);
    });
  }

  for (const role of ["tool", "function", "developer", "USER", "", "system "]) {
    it(`role=${JSON.stringify(role)} → 400 unsupported role`, () => {
      const r = validateChatBody(textBody({ messages: [{ role, content: "x" }] }));
      assert.equal(r.ok, false);
      if (!r.ok) {
        assert.equal(r.status, 400);
        assert.equal(r.error, "unsupported role");
        assert.match(r.detail, /messages\[0\]\.role/);
      }
    });
  }

  it("role 缺失 → 400", () => {
    const r = validateChatBody(textBody({ messages: [{ content: "x" }] }));
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error, "unsupported role");
  });

  it("role 不在第一条时报错文案指向正确下标", () => {
    const r = validateChatBody(
      textBody({
        messages: [
          { role: "user", content: "a" },
          { role: "tool", content: "b" },
        ],
      }),
    );
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.detail, /messages\[1\]\.role/);
  });
});

/* ------------------------------------------------------------------ */
/* 其它结构                                                           */
/* ------------------------------------------------------------------ */

describe("validateChatBody：model / messages 的形状", () => {
  for (const [name, model] of [
    ["缺失", undefined],
    ["空串", ""],
    ["全空白", "   "],
    ["数字", 123],
    ["null", null],
    ["数组", ["a"]],
  ] as const) {
    it(`model ${name} → 400 invalid model`, () => {
      const r = validateChatBody(textBody({ model }));
      assert.equal(r.ok, false);
      if (!r.ok) {
        assert.equal(r.status, 400);
        assert.equal(r.error, "invalid model");
      }
    });
  }

  for (const [name, messages] of [
    ["缺失", undefined],
    ["空数组", []],
    ["字符串", "hi"],
    ["对象", { a: 1 }],
    ["null", null],
  ] as const) {
    it(`messages ${name} → 400 invalid messages`, () => {
      const r = validateChatBody(textBody({ messages }));
      assert.equal(r.ok, false);
      if (!r.ok) {
        assert.equal(r.status, 400);
        assert.equal(r.error, "invalid messages");
      }
    });
  }

  it("messages 里不是对象（字符串 / 数组 / null）→ 400 invalid messages", () => {
    for (const item of ["hi", [["user"]], null, 42]) {
      const r = validateChatBody(textBody({ messages: [item] }));
      assert.equal(r.ok, false, `messages 元素 ${JSON.stringify(item)} 应当被拒`);
      if (!r.ok) assert.equal(r.error, "invalid messages");
    }
  });
});

/* ================================================================== */
/* 三、路径写死（安全边界）                                            */
/* ================================================================== */

describe("chatSegs：上游路径写死，不接受前端决定", () => {
  it("就是 v1/chat/completions", () => {
    assert.deepEqual(chatSegs(), ["v1", "chat", "completions"]);
    assert.deepEqual([...CHAT_SEGS], ["v1", "chat", "completions"]);
  });

  it("每次返回新数组：调用方改不坏常量", () => {
    const a = chatSegs();
    a.push("evil");
    assert.deepEqual(chatSegs(), ["v1", "chat", "completions"]);
  });

  it("body 里带 path / segs / url 也影响不了 upstream 路径", () => {
    // guard 里根本没有「从 body 取路径」的代码路径；这里同时钉住
    // 「这些字段不会被校验拦掉」（原样转发），和「不会改变 chatSegs()」。
    const r = validateChatBody(textBody({ path: "/v1/messages", segs: ["evil"], url: "https://evil" }));
    assert.equal(r.ok, true);
    assert.deepEqual(chatSegs(), ["v1", "chat", "completions"]);
  });
});

/* ================================================================== */
/* 四、接线契约：直接读 route.ts 源码                                  */
/* ================================================================== */

describe("src/app/api/chat/route.ts：接线与顺序", () => {
  const routeSrc = readFileSync(
    fileURLToPath(new URL("../src/app/api/chat/route.ts", import.meta.url)),
    "utf8",
  );

  /** 某段代码在源码里的位置；找不到就断言失败（比 indexOf 返 -1 更能说明问题） */
  function pos(needle: string): number {
    const i = routeSrc.indexOf(needle);
    assert.ok(i >= 0, `route.ts 里找不到：${needle}`);
    return i;
  }

  it("声明了 maxDuration = 300（Vercel Hobby 上限，不声明长回答会断流）", () => {
    assert.match(routeSrc, /export const maxDuration = 300;/);
  });

  it("调用顺序：CSRF → 鉴权 → 白名单 → body 校验 → forward", () => {
    const iOrigin = pos("checkOrigin(req.headers)");
    const iUser = pos("await requireUser()");
    const iWhite = pos("await getWebModelWhitelist()");
    const iBody = pos("validateChatBody(raw)");
    // 2026-12-05 V2：forward 的结果还要用来加响应头 + 落库，所以不再是 `return forward(`
    // 而是 `const res = await forward(`。位置守卫照样成立。
    const iForward = pos("await forward(");
    assert.ok(iOrigin < iUser, "CSRF 必须在鉴权之前");
    assert.ok(iUser < iWhite, "鉴权必须在读白名单之前");
    assert.ok(iWhite < iBody, "白名单（总开关）必须在 body 校验之前：空名单时连 body 都不读");
    assert.ok(iBody < iForward, "body 校验必须在 forward 之前：被拒的多模态不应产生记账");
    // 裁剪也必须在 forward 之前：否则超预算的上下文会先打给上游再被拒（吃 400 + 记账）
    const iTrim = pos("trimHistory(withSystem)");
    assert.ok(iBody < iTrim, "裁剪必须在 body 校验之后（要用校验过的 messages）");
    assert.ok(iTrim < iForward, "裁剪必须在 forward 之前（不能让上游先吃到超长请求）");
  });

  it("body 校验必须读 req.clone()，不能直接读 req（否则 forward 读不到 body）", () => {
    // 实测踩过：Request 的 body 流只能读一次。`await req.json()` 读空之后，
    // forward() 里的 `await req.arrayBuffer()`（forward.ts:341）会抛
    // `TypeError: Body is unusable: Body has already been read`。
    // 这里把「校验用 clone、转发用原 req」这个接线钉死。
    assert.match(routeSrc, /await req\.clone\(\)\.json\(\)/);
    // 只看代码行：注释里说明「直接 req.json() 会读空」是正常的，
    // 真正不许出现的是**可执行的** `await req.json()`。
    const codeLines = routeSrc
      .split("\n")
      .filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*"));
    assert.ok(
      !codeLines.some((l) => /await req\.json\(\)/.test(l)),
      "不许直接读 req 自己的 body",
    );
    // 转发用的仍是原 req（不是 clone），身份 / 头 / 流都由 forward 自己处理
    //
    // 2026-12-05 V2 起：转发用的是**裁剪过 messages 的新 Request**（forwardReq），
    // 因为上下文预算要在这里生效。但它必须是**基于 req 重新构造的**
    // （url / method / headers 原样沿用），而**不是 req.clone()**——
    // clone 会让 body 被 tee 成两份，forward 里 `arrayBuffer()` 与浏览器端各自持有
    // 一半流，上游一旦慢就会互相卡住。这条钉住的是「不许把 clone 当转发源」。
    // 2026-12-06：工具循环之后，转发请求改由 `buildForwardReq()` 统一构造
    // （每一轮 tool 都造一份新的，不能共用一个 Request——body 流只能读一次）。
    assert.match(routeSrc, /const buildForwardReq = \(/, "必须有一个统一的转发请求构造器");
    assert.match(routeSrc, /new Request\(req\.url,\s*\{/);
    assert.match(routeSrc, /buildForwardReq\(/, "forward 调用必须走 buildForwardReq");
    // 头是**复制后再改**的：`new Headers(req.headers)` 然后删掉 `content-length`。
    //
    // 为什么不能直接 `headers: req.headers`（2026-12-05 自查抓到的真实 bug）：
    // 裁剪改变了 body 的真实长度，而原请求的 `content-length` 是裁剪前的。
    // 原样带过去有两条后果：
    //   1. forward 里那道体积闸门读 `content-length` —— **裁剪后本该能过的大请求
    //      仍然被判 413**，等于白裁；
    //   2. Node 的 fetch 看到长度与 body 不一致，可能直接抛错或让上游读超时。
    // 删掉之后由 fetch 按实际 body 重算（变分块传输，对上游完全合法）。
    assert.match(routeSrc, /new Headers\(req\.headers\)/);
    assert.match(routeSrc, /forwardHeaders\.delete\("content-length"\)/);
    assert.match(routeSrc, /headers:\s*forwardHeaders/);
    // 原样沿用 method / url，别把请求改造成别的
    assert.match(routeSrc, /method:\s*req\.method/);
    assert.ok(
      !/forward\(\s*\{[^}]*\},\s*req\.clone\(\)/.test(routeSrc),
      "绝不拿 req.clone() 当转发源（body 会被 tee 两份）",
    );
  });

  it("forward 的 identity 写死：segs 来自 chatSegs()、keyId 为 null、userId 来自会话", () => {
    assert.match(routeSrc, /segs:\s*chatSegs\(\)/);
    assert.match(routeSrc, /keyId:\s*null/);
    assert.match(routeSrc, /userId:\s*user\.id/);
  });

  it("限流键按账号（不传的话所有网页用户挤进 relay:global 互相限流）", () => {
    assert.match(routeSrc, /rateKey:\s*`relay:user:\$\{user\.id\}`/);
  });

  it("白名单交给 forward 再判一次（allowedModels）", () => {
    assert.match(routeSrc, /allowedModels:\s*whitelist/);
  });

  it("空名单 → 503，文案是「网页对话暂未开放」（不写「联系管理员」）", () => {
    assert.match(routeSrc, /jsonError\(503, "网页对话暂未开放"\)/);
    assert.doesNotMatch(routeSrc, /503,\s*"网页对话暂未开放",\s*"[^"]*管理员/);
  });

  it("CSRF 失败 → 403", () => {
    assert.match(routeSrc, /jsonError\(403,/);
  });

  it("未登录 → 401", () => {
    assert.match(routeSrc, /jsonError\(401,/);
  });

  it("只导出 POST 做正事，其它方法全是 405", () => {
    for (const m of ["GET", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      assert.match(routeSrc, new RegExp(`export const ${m} = methodNotAllowed;`), `${m} 应当回 405`);
    }
    assert.match(routeSrc, /export async function POST/);
  });
});

describe("src/app/api/me/models/route.ts：前端拿名单的接口", () => {
  const src = readFileSync(
    fileURLToPath(new URL("../src/app/api/me/models/route.ts", import.meta.url)),
    "utf8",
  );

  it("需要登录（requireApiUser，未登录 401）", () => {
    assert.match(src, /requireApiUser\(req\)/);
    assert.match(src, /if \(error\) return error;/);
  });

  it("返回 { models, open }，open = models 非空", () => {
    // 名单为空时**仍然 200**（读配置的语义），前端据此显示「对话未开放」
    assert.match(src, /Response\.json\(\{ models: list, open: list\.length > 0 \}\)/);
    // 只在代码行里找 503：注释里说明「真正的 503 在 /api/chat 上」是正常的
    const code = src
      .split("\n")
      .filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*"))
      .join("\n");
    assert.doesNotMatch(code, /503/, "这个接口不该回 503（那是 /api/chat 的事）");
  });

  it("名单顺序原样返回（第一个就是前端默认选中），不排序", () => {
    assert.doesNotMatch(src, /\.sort\(/, "排序会打乱管理员设定的默认模型");
    assert.match(src, /await getWebModelWhitelist\(\)/);
  });

  it("写方法一律 405", () => {
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) {
      assert.match(src, new RegExp(`export const ${m} = methodNotAllowed;`));
    }
  });
});

describe("vercel.json：/api/chat 也声明了 5 分钟", () => {
  const json = JSON.parse(
    readFileSync(fileURLToPath(new URL("../vercel.json", import.meta.url)), "utf8"),
  ) as { functions?: Record<string, { maxDuration?: number }> };

  it("functions 里有 src/app/api/chat/route.ts: 300", () => {
    assert.equal(json.functions?.["src/app/api/chat/route.ts"]?.maxDuration, 300);
  });

  it("原有的 [...path] 配置没被改掉", () => {
    assert.equal(json.functions?.["src/app/[...path]/route.ts"]?.maxDuration, 300);
  });
});

/* ================================================================== */
/* 五、管理端 web_models 的语义坑（不连库）                            */
/* ================================================================== */

describe("setWebModelWhitelist([]) 的真实语义 = 回退默认名单（所以 API 必须 400）", () => {
  it("空数组会落成「删配置」（null），读回来fallback 到非空默认名单", async () => {
    // 用 modelWhitelist 的**纯函数**验这条语义链：清洗空数组 → 空 → 调用方会写 null。
    // 真正的落库 / 回退由 getWebModelWhitelistState 负责（它读 settings）。
    //
    // 这里只钉住 cause：parseWebModelWhitelist(JSON.stringify([])) === []，
    // 也就是「传空数组」在清洗层就已经是空，setWebModelWhitelist 必然写 null。
    const { parseWebModelWhitelist, WEB_MODEL_WHITELIST_DEFAULT } = await import(
      "../src/lib/modelWhitelist"
    );
    assert.deepEqual(parseWebModelWhitelist(JSON.stringify([])), []);
    // 而默认名单**非空** —— 这就是「删配置 = 全开」的原因
    assert.ok(WEB_MODEL_WHITELIST_DEFAULT.length > 0);

    // 全是垃圾值的数组清洗后也是空 → 同样会写 null
    assert.deepEqual(parseWebModelWhitelist(JSON.stringify(["", "  ", 1, null])), []);
  });

  it("管理端源码里：web_models 为空数组时 400（不是静默写 null）", () => {
    const src = readFileSync(
      fileURLToPath(new URL("../src/app/api/admin/settings/route.ts", import.meta.url)),
      "utf8",
    );
    assert.match(src, /body\.web_models\.length === 0/);
    assert.match(src, /不能清空成空数组/);
    assert.match(src, /__disabled__/);
    // 必须用 setWebModelWhitelist，不许绕过它直接 setSetting
    assert.match(src, /setWebModelWhitelist\(body\.web_models\)/);
    // GET / POST 都要回 web_models
    const views = src.match(/web_models: await webModelsView\(\),/g) ?? [];
    assert.equal(views.length, 2, "GET 和 POST 的成功响应都要带 web_models");
    // configured 语义要在注释里写清楚（configured=false 时 models 非空是正常的）
    assert.match(src, /configured: false` 时 `models` 非空是正常的/);
  });
});

/* ================================================================== */
/* 五、chatId 形状校验（2026-12-05 新增，V2 服务端存储）                */
/* ================================================================== */

describe("validateChatBody：chatId 只校验形状", () => {
  it("省略 chatId → null（= 新建会话，第一轮就是这种）", () => {
    const r = validateChatBody(textBody());
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.chatId, null);
  });

  it("chatId 为 null → null（前端显式传 null 与省略等价）", () => {
    const r = validateChatBody(textBody({ chatId: null }));
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.chatId, null);
  });

  it("chatId 为正整数 → 原样返回", () => {
    const r = validateChatBody(textBody({ chatId: 12 }));
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.chatId, 12);
  });

  for (const bad of [0, -1, 1.5, "12", true, {}, [], NaN, Infinity]) {
    it(`chatId 是 ${JSON.stringify(bad)} → 400 invalid chatId（不静默当 null）`, () => {
      const r = validateChatBody(textBody({ chatId: bad }));
      assert.equal(r.ok, false);
      if (!r.ok) {
        assert.equal(r.status, 400);
        assert.equal(r.error, "invalid chatId");
      }
    });
  }

  it("chatId 不属于「联网字段」那一组：它原样留在 body 里（不删字段）", () => {
    const body = textBody({ chatId: 7 });
    const r = validateChatBody(body);
    assert.equal(r.ok, true);
    if (r.ok) assert.equal((r.body as Record<string, unknown>).chatId, 7);
  });

  it("其他校验（不认识的 content 块）先于 chatId 判——先粗后细", () => {
    // 2026-12-06 起 `[{type:"text"}]` 是合法形状了，所以这里用一个**真的非法**的块
    // 来验证「先粗后细」：content 那条必须比 chatId 那条先命中。
    const r = validateChatBody({
      model: "deepseek-v4.1-flash",
      messages: [{ role: "user", content: [{ type: "video", src: "x" }] }],
      chatId: "bad",
    });
    assert.equal(r.ok, false);
    // content 那条在前，所以先报 unsupported content
    if (!r.ok) assert.equal(r.error, "unsupported content");
  });
});

describe("chatLimits：上下文裁剪与快照截断（V2 契约）", () => {
  it("trimHistory：system 永远保留，且排在最前", () => {
    const msgs = [
      { role: "user", content: "u1" },
      { role: "system", content: "你是助手" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "u2" },
    ];
    const r = trimHistory(msgs);
    assert.equal(r.dropped, 0);
    assert.equal((r.messages[0] as { role: string }).role, "system");
    assert.equal(r.messages.length, 4);
  });

  it("trimHistory：超过条数上限时从最老的裁，system 不动", () => {
    const many = [];
    many.push({ role: "system", content: "sys" });
    for (let i = 0; i < MAX_HISTORY_MESSAGES + 10; i++) {
      many.push({ role: i % 2 === 0 ? "user" : "assistant", content: `m${i}` });
    }
    const r = trimHistory(many);
    assert.equal(r.dropped, 10);
    assert.equal((r.messages[0] as { role: string }).role, "system");
    // 最后一条（最新的）必须在
    const last = many[many.length - 1] as { content: string };
    assert.equal((r.messages[r.messages.length - 1] as { content: string }).content, last.content);
  });

  it("trimHistory：最新一条哪怕是超长单条也保留（否则这一轮无内容可问）", () => {
    const r = trimHistory([{ role: "user", content: "x".repeat(MAX_HISTORY_CHARS + 100) }]);
    assert.equal(r.messages.length, 1);
    assert.equal(r.dropped, 0);
  });

  it("chatTitleFrom：压平空白、截断加省略号、空串兜底", () => {
    assert.equal(chatTitleFrom("  你好\n世界  "), "你好 世界");
    assert.equal(chatTitleFrom("   "), "新对话");
    const long = chatTitleFrom("字".repeat(100));
    assert.equal(Array.from(long).length, CHAT_TITLE_MAX_CHARS + 1);
    assert.ok(long.endsWith("…"));
  });

  it("trimSentPayload：不超限原样返回，超限换成带标记的截断对象", () => {
    const small = [{ role: "user", content: "hi" }];
    assert.deepEqual(trimSentPayload(small), small);

    const huge = [{ role: "user", content: "x".repeat(SENT_PAYLOAD_MAX_BYTES) }];
    const t = trimSentPayload(huge) as { truncated: boolean; preview: string };
    assert.equal(t.truncated, true);
    assert.ok(t.preview.length > 0);
  });
});

describe("默认 system prompt 注入（2026-12-05 用户要求）", () => {
  it("没有任何 system → 插到最前面，其余原样保序", () => {
    const msgs = [
      { role: "user", content: "你好" },
      { role: "assistant", content: "在" },
      { role: "user", content: "继续" },
    ];
    const out = injectDefaultSystemPrompt(msgs);
    assert.equal(out.length, 4);
    assert.equal((out[0] as { role: string }).role, "system");
    assert.equal((out[0] as { content: string }).content, DEFAULT_SYSTEM_PROMPT);
    // 原顺序不变
    assert.deepEqual(out.slice(1), msgs);
    // 不就地改入参（返回新数组）
    assert.equal(msgs.length, 3);
  });

  it("前端已经给了 system → 原样返回，不覆盖", () => {
    const msgs = [
      { role: "system", content: "我是自定义的" },
      { role: "user", content: "你好" },
    ];
    const out = injectDefaultSystemPrompt(msgs);
    assert.equal(out, msgs, "有 system 时应当是把入参原样返回（同一个引用）");
    assert.equal((out[0] as { content: string }).content, "我是自定义的");
  });

  it("只有一条 system 且不在第一位的，也算「已有 system」", () => {
    const msgs = [
      { role: "user", content: "你好" },
      { role: "system", content: "系统" },
    ];
    const out = injectDefaultSystemPrompt(msgs);
    assert.equal(out.length, 2, "不许因为位置不对就再插一条");
  });

  it("注入后再裁剪：system 一定活着且在最前（顺序不能反）", () => {
    const many: unknown[] = [];
    for (let i = 0; i < MAX_HISTORY_MESSAGES + 20; i++) {
      many.push({ role: i % 2 === 0 ? "user" : "assistant", content: `m${i}` });
    }
    const r = trimHistory(injectDefaultSystemPrompt(many));
    assert.ok(r.dropped > 0);
    assert.equal((r.messages[0] as { role: string }).role, "system");
    assert.equal((r.messages[0] as { content: string }).content, DEFAULT_SYSTEM_PROMPT);
  });

  it("默认文案对能力边界诚实（2026-12-06 重写：提图片 / 联网但只许说「做不到就直说」）", () => {
    // 2026-12-05 的原断言是「不提联网 / 图片 / 工具」，因为那阶段完全不支持。
    // 2026-12-06 开了图片和联网后，提示词改成**明确交代能力边界**：
    // 看不到图要说看不到、没联网要说没联网，禁止编造。所以旧断言反向作废。
    for (const word of ["图片", "联网"]) {
      assert.ok(DEFAULT_SYSTEM_PROMPT.includes(word), `默认 system 应当交代「${word}」的边界`);
    }
    // 关键：不许出现「我能做」的承诺，只许出现「做不到就说做不到」的交代
    assert.ok(DEFAULT_SYSTEM_PROMPT.includes("如实"), "必须要求模型如实说明能力限制");
    assert.ok(DEFAULT_SYSTEM_PROMPT.includes("不要编造"), "必须禁止编造来源 / 最新消息");
    // 仍然不许写死上游名字、模型名（换上游 / 换模型这句话不能变成假话）
    assert.ok(!/aihubmix/i.test(DEFAULT_SYSTEM_PROMPT), "默认 system 不许写上游真名");
  });

  it("联网规则不在默认提示词里，只在真的开了联网时才追加", () => {
    // 放默认里的话，没开联网的请求也会被告知「你能搜」，模型就会空口编造搜索结果。
    assert.ok(
      !DEFAULT_SYSTEM_PROMPT.includes("web_search"),
      "默认 system 不该提到 web_search 工具名",
    );
    // 用结构断言而不是「间距多少字符」：中间插了额度检查之类的代码就会误报。
    // 真正的约束是「withWebSearchPrompt 只出现在 webSearch 分支里」。
    const src = readFileSync(fileURLToPath(new URL("../src/app/api/chat/route.ts", import.meta.url)), "utf8");
    const calls = src.split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*"));
    const callLines = calls.filter((l) => /withWebSearchPrompt\(/.test(l));
    assert.equal(callLines.length, 1, "只能有一处调用（且必须带赋值，不是 import 那行）");
    assert.match(callLines[0]!, /^\s*loopMessages = withWebSearchPrompt\(/, "必须在 webSearch 分支里给 loopMessages 赋值");
    // 这一行必须落在 `if (checked.webSearch)` 之后
    const iBranch = src.indexOf("if (checked.webSearch) {");
    const iCall = src.indexOf("loopMessages = withWebSearchPrompt(");
    assert.ok(iBranch > 0 && iCall > iBranch, "联网规则必须在 webSearch 分支内追加");
  });

  it("/api/chat 源码里：注入必须在 trimHistory 之前", () => {
    const src = readFileSync(fileURLToPath(new URL("../src/app/api/chat/route.ts", import.meta.url)), "utf8");
    const iInject = src.indexOf("injectDefaultSystemPrompt(");
    const iTrim = src.indexOf("trimHistory(");
    assert.ok(iInject > 0 && iTrim > 0);
    assert.ok(iInject < iTrim, "注入 system 必须在裁剪之前，否则快照顺序会对不上");
  });
});
