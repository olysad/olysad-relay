/**
 * src/lib/clientIp.ts → 可信客户端 IP 解析的测试。
 *
 * 为什么有这个文件（2026-12-04 真实事故）：
 *   生产前面加了 Cloudflare 之后，旧实现一律取 `x-forwarded-for` 首段，那段变成了
 *   **CF 节点 IP**。同一台机器连着两次请求被记成 162.158.14.22 / 162.158.19.23，
 *   登录 IP 限流的两条请求落进两个不同的桶，**IP 桶整个失效**。
 *   改法见契约 /tmp/task-ip-trust/CONTRACT.md 第 3 节：按配置声明决定信哪个头。
 *
 * ## 这份测试测什么、不测什么
 *
 * 主函数 `resolveClientIp` 要读数据库（getIpTrustMode / getOriginVerifyKey），
 * 而测试**不能连库**。所以判定逻辑全抽进了纯函数 `resolveFromHeaders(mode, key, headers)`，
 * 这里直接喂假值，覆盖契约第 3 节的全部 5 个分支。
 *
 * `resolveClientIp` 在测试环境（没有 SUPABASE_URL）下 `getIpTrustMode()` 读到的就是
 * "none"，所以只能测到「配置不可用 → fail-closed 且不抛」这一条。真正的 I/O 路径
 * 由 T4 在调用点集成时验证。
 *
 * 谁要是把判定顺序改反（比如 cloudflare 模式不看密钥就信 CF 头，或者
 * 密钥不匹配时还信 CF 头），下面立刻红。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { resolveFromHeaders, resolveClientIp, clientIp } from "../src/lib/clientIp";

/** 造一个只实现 headers.get 的假请求头，键名按 `Headers` 的规矩一律小写存放 */
function headers(init: Record<string, string>): { get(name: string): string | null } {
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(init)) lower.set(k.toLowerCase(), v);
  return { get: (name: string) => lower.get(name.toLowerCase()) ?? null };
}

const CF_IP = "203.0.113.7"; // 经 CF 时 CF-Connecting-IP 里的真实客户端 IP
const XFF_IP = "198.51.100.9"; // Vercel 覆盖写入的 XFF 真实 IP
const CF_NODE_IP = "162.158.14.22"; // 经 CF 时 XFF 首段那个「假」IP（CF 节点）
const ORIGIN_KEY = "k3y-shared-with-cf";

/* ------------------------------------------------------------------ */
/* 分支 2：none / direct —— 一律不可信                                */
/* ------------------------------------------------------------------ */

describe("resolveFromHeaders：mode=none / direct（契约第 3 节第 2 步）", () => {
  it("none：即使密钥正确、CF 头齐全，也返回 null（fail-closed）", () => {
    const r = resolveFromHeaders(
      "none",
      ORIGIN_KEY,
      headers({ "cf-connecting-ip": CF_IP, "x-relay-origin-key": ORIGIN_KEY, "x-forwarded-for": XFF_IP }),
    );
    assert.deepEqual(r, { ip: null, source: "none" });
  });

  it("direct：直连部署没人写可信头，XFF 谁都能伪造 → 返回 null", () => {
    const r = resolveFromHeaders("direct", ORIGIN_KEY, headers({ "x-forwarded-for": XFF_IP }));
    assert.deepEqual(r, { ip: null, source: "none" });
  });

  it("未配置模式被 settings 解析成 none 时，任何头都不采信", () => {
    // parseIpTrustMode 的职责在 T1；这里只断言「传进来 none 就一定是 null」
    const variants: Record<string, string>[] = [{}, { "x-forwarded-for": XFF_IP }, { "cf-connecting-ip": CF_IP }];
    for (const h of variants) {
      assert.deepEqual(resolveFromHeaders("none", null, headers(h)), { ip: null, source: "none" });
    }
  });
});

/* ------------------------------------------------------------------ */
/* 分支 4：cloudflare                                                */
/* ------------------------------------------------------------------ */

describe("resolveFromHeaders：mode=cloudflare 且密钥校验通过", () => {
  it("★信任 CF-Connecting-IP，而不是 XFF 首段的 CF 节点 IP（本次事故的修复点）", () => {
    const r = resolveFromHeaders(
      "cloudflare",
      ORIGIN_KEY,
      headers({ "cf-connecting-ip": CF_IP, "x-relay-origin-key": ORIGIN_KEY, "x-forwarded-for": CF_NODE_IP }),
    );
    assert.deepEqual(r, { ip: CF_IP, source: "cf" });
  });

  it("同一台机器两次请求即使 XFF 首段不同，取到的 IP 也相同（IP 桶才能正确聚合）", () => {
    const key = ORIGIN_KEY;
    const a = resolveFromHeaders(
      "cloudflare",
      key,
      headers({ "cf-connecting-ip": CF_IP, "x-relay-origin-key": key, "x-forwarded-for": "162.158.14.22" }),
    );
    const b = resolveFromHeaders(
      "cloudflare",
      key,
      headers({ "cf-connecting-ip": CF_IP, "x-relay-origin-key": key, "x-forwarded-for": "162.158.19.23" }),
    );
    assert.equal(a.ip, b.ip, "两次请求必须落到同一个 IP 桶");
    assert.equal(a.source, "cf");
  });

  it("CF 头是 IPv6 也照收（不因格式拒绝）", () => {
    const v6 = "2001:db8::1";
    const r = resolveFromHeaders(
      "cloudflare",
      ORIGIN_KEY,
      headers({ "cf-connecting-ip": v6, "x-relay-origin-key": ORIGIN_KEY }),
    );
    assert.deepEqual(r, { ip: v6, source: "cf" });
  });

  it("密钥匹配但 CF 头缺失 → 退回 XFF（不把整条 IP 限流关掉）", () => {
    const r = resolveFromHeaders(
      "cloudflare",
      ORIGIN_KEY,
      headers({ "x-relay-origin-key": ORIGIN_KEY, "x-forwarded-for": XFF_IP }),
    );
    assert.deepEqual(r, { ip: XFF_IP, source: "vercel" });
  });
});

describe("resolveFromHeaders：mode=cloudflare 但密钥校验不通过（= 绕过了 CF）", () => {
  it("★密钥不匹配时无视伪造的 CF-Connecting-IP，退回 XFF（防绕 CF 伪造）", () => {
    const r = resolveFromHeaders(
      "cloudflare",
      ORIGIN_KEY,
      headers({ "cf-connecting-ip": "99.88.77.66", "x-relay-origin-key": "wrong-key", "x-forwarded-for": XFF_IP }),
    );
    assert.deepEqual(r, { ip: XFF_IP, source: "vercel" }, "伪造的 CF 头必须被忽略");
  });

  it("完全没有 X-Relay-Origin-Key 头（攻击者盲猜 / 直连）→ 退回 XFF", () => {
    const r = resolveFromHeaders(
      "cloudflare",
      ORIGIN_KEY,
      headers({ "cf-connecting-ip": "99.88.77.66", "x-forwarded-for": XFF_IP }),
    );
    assert.deepEqual(r, { ip: XFF_IP, source: "vercel" });
  });

  it("密钥没配（null）→ 有意降级走 XFF，不把 IP 限流关掉", () => {
    // 契约里明说：这是有意的降级，不是 bug
    const r = resolveFromHeaders(
      "cloudflare",
      null,
      headers({ "cf-connecting-ip": CF_IP, "x-forwarded-for": XFF_IP }),
    );
    assert.deepEqual(r, { ip: XFF_IP, source: "vercel" });
  });

  it("密钥配成空串 → 等同没配，走 XFF", () => {
    const r = resolveFromHeaders(
      "cloudflare",
      "",
      headers({ "cf-connecting-ip": CF_IP, "x-relay-origin-key": "", "x-forwarded-for": XFF_IP }),
    );
    assert.deepEqual(r, { ip: XFF_IP, source: "vercel" });
  });

  it("两种头都没有 → null，IP 桶关闭（不因拿不到就报错）", () => {
    assert.deepEqual(resolveFromHeaders("cloudflare", ORIGIN_KEY, headers({})), { ip: null, source: "none" });
  });

  it("密钥对但 CF 头和 XFF 都没有 → null", () => {
    const r = resolveFromHeaders("cloudflare", ORIGIN_KEY, headers({ "x-relay-origin-key": ORIGIN_KEY }));
    assert.deepEqual(r, { ip: null, source: "none" });
  });
});

/* ------------------------------------------------------------------ */
/* 密钥比较本身（2026-12-04 差点写错的回归点）                          */
/* ------------------------------------------------------------------ */

describe("resolveFromHeaders：共享密钥的取值与比较", () => {
  it("★长密钥（> 64 字符）必须校验通过，不能被 IP 的截断逻辑误伤", () => {
    // 这条是回归用例：曾把密钥也走 normalizeIp(trim + slice(0,64))，
    // 结果 96 字符的密钥被截成 64，永远不等于完整密钥，CF 头永远不被信任。
    const longKey = "k".repeat(64) + "0123456789abcdefghij"; // 84 字符
    assert.ok(longKey.length > 64);
    const r = resolveFromHeaders(
      "cloudflare",
      longKey,
      headers({ "cf-connecting-ip": CF_IP, "x-relay-origin-key": longKey, "x-forwarded-for": CF_NODE_IP }),
    );
    assert.deepEqual(r, { ip: CF_IP, source: "cf" });
  });

  it("密钥首尾带空白 → trim 后仍然匹配（CF 注入时可能带空白）", () => {
    const r = resolveFromHeaders(
      "cloudflare",
      ORIGIN_KEY,
      headers({ "cf-connecting-ip": CF_IP, "x-relay-origin-key": `  ${ORIGIN_KEY}  ` }),
    );
    assert.deepEqual(r, { ip: CF_IP, source: "cf" });
  });

  it("只差最后一个字符 → 不匹配（恒定时间比较没有退化成前缀匹配）", () => {
    const tampered = ORIGIN_KEY.slice(0, -1) + (ORIGIN_KEY.endsWith("X") ? "Y" : "X");
    assert.notEqual(tampered, ORIGIN_KEY, "用例自身要保证确实改动了末字符");
    const r = resolveFromHeaders(
      "cloudflare",
      ORIGIN_KEY,
      headers({ "cf-connecting-ip": CF_IP, "x-relay-origin-key": tampered, "x-forwarded-for": XFF_IP }),
    );
    assert.deepEqual(r, { ip: XFF_IP, source: "vercel" }, "密钥不对 → 伪造的 CF 头被忽略，退回 XFF");
  });

  it("★超长密钥（> 512）视为不合法 → 一定不匹配，绝不因截断而「前缀相同就相等」", () => {
    const huge = "z".repeat(600);
    const r = resolveFromHeaders(
      "cloudflare",
      huge,
      // 库里的密钥和请求头都是同一个超长串：若按截断比较，两边截到 512 后相等，
      // 就会被误判成校验通过。改成「超长直接视为不合法」之后必须退回 XFF。
      headers({ "cf-connecting-ip": CF_IP, "x-relay-origin-key": huge, "x-forwarded-for": XFF_IP }),
    );
    assert.deepEqual(r, { ip: XFF_IP, source: "vercel" }, "超长密钥不得通过校验");
  });

  it("超长密钥且没有 XFF → null（不抛，也不会冒出一个 CF 头里的 IP）", () => {
    const huge = "z".repeat(600);
    const r = resolveFromHeaders("cloudflare", huge, headers({ "cf-connecting-ip": CF_IP, "x-relay-origin-key": huge }));
    assert.deepEqual(r, { ip: null, source: "none" });
  });

  it("刚好 512 字符的密钥仍然有效（上限是闭区间，不误伤正常长度）", () => {
    const maxKey = "m".repeat(512);
    const r = resolveFromHeaders(
      "cloudflare",
      maxKey,
      headers({ "cf-connecting-ip": CF_IP, "x-relay-origin-key": maxKey }),
    );
    assert.deepEqual(r, { ip: CF_IP, source: "cf" });
  });

  it("密钥为空串 / 只有空白 → 视为没配，走 XFF", () => {
    const r = resolveFromHeaders(
      "cloudflare",
      ORIGIN_KEY,
      headers({ "cf-connecting-ip": CF_IP, "x-relay-origin-key": "   ", "x-forwarded-for": XFF_IP }),
    );
    assert.deepEqual(r, { ip: XFF_IP, source: "vercel" });
  });

  it("密钥没配且没有 XFF → null（不因为没密钥就跑出个 IP）", () => {
    const r = resolveFromHeaders("cloudflare", null, headers({ "cf-connecting-ip": CF_IP }));
    assert.deepEqual(r, { ip: null, source: "none" });
  });
});

/* ------------------------------------------------------------------ */
/* 分支 5：vercel                                                    */
/* ------------------------------------------------------------------ */

describe("resolveFromHeaders：mode=vercel（契约第 3 节第 5 步）", () => {
  it("只认 XFF 首段，source=vercel", () => {
    const r = resolveFromHeaders("vercel", null, headers({ "x-forwarded-for": `${XFF_IP}, 10.0.0.1` }));
    assert.deepEqual(r, { ip: XFF_IP, source: "vercel" });
  });

  it("vercel 模式不读 CF 头（否则绕过 CF 时伪造的 CF 头又生效了）", () => {
    const r = resolveFromHeaders(
      "vercel",
      null,
      headers({ "cf-connecting-ip": "99.88.77.66", "x-forwarded-for": XFF_IP }),
    );
    assert.deepEqual(r, { ip: XFF_IP, source: "vercel" });
  });

  it("vercel 模式有密钥也不影响结果（密钥只在 cloudflare 模式用）", () => {
    const r = resolveFromHeaders(
      "vercel",
      ORIGIN_KEY,
      headers({ "cf-connecting-ip": CF_IP, "x-relay-origin-key": ORIGIN_KEY, "x-forwarded-for": XFF_IP }),
    );
    assert.deepEqual(r, { ip: XFF_IP, source: "vercel" });
  });

  it("没有 XFF → null", () => {
    assert.deepEqual(resolveFromHeaders("vercel", null, headers({})), { ip: null, source: "none" });
  });

  it("XFF 是空串 / 只有逗号 → null（不把空串当成合法 IP）", () => {
    assert.deepEqual(resolveFromHeaders("vercel", null, headers({ "x-forwarded-for": "   " })), {
      ip: null,
      source: "none",
    });
    assert.deepEqual(resolveFromHeaders("vercel", null, headers({ "x-forwarded-for": " , 10.0.0.1" })), {
      ip: null,
      source: "none",
    });
  });
});

/* ------------------------------------------------------------------ */
/* 通用约束：规范化                                                    */
/* ------------------------------------------------------------------ */

describe("resolveFromHeaders：IP 规范化（契约要求 trim + 截 64）", () => {
  it("首尾空白被去掉", () => {
    const r = resolveFromHeaders(
      "cloudflare",
      ORIGIN_KEY,
      headers({ "cf-connecting-ip": `  ${CF_IP}  `, "x-relay-origin-key": ORIGIN_KEY }),
    );
    assert.equal(r.ip, CF_IP);
  });

  it("超长值截到 64 字符（防止超长头把库撑爆）", () => {
    const long = "6".repeat(200);
    const r = resolveFromHeaders("vercel", null, headers({ "x-forwarded-for": long }));
    assert.equal(r.ip?.length, 64);
  });

  it("纯函数不抛异常：任何 mode / key / 头组合都返回对象", () => {
    const modes = ["cloudflare", "vercel", "direct", "none"] as const;
    const keys = [null, "", ORIGIN_KEY];
    const headerSets: Record<string, string>[] = [
      {},
      { "x-forwarded-for": XFF_IP },
      { "cf-connecting-ip": CF_IP },
      { "cf-connecting-ip": CF_IP, "x-relay-origin-key": ORIGIN_KEY, "x-forwarded-for": XFF_IP },
    ];
    for (const mode of modes) {
      for (const key of keys) {
        for (const h of headerSets) {
          const r = resolveFromHeaders(mode, key, headers(h));
          assert.equal(typeof r, "object");
          assert.ok(r.source === "cf" || r.source === "vercel" || r.source === "none");
          assert.ok(r.ip === null || typeof r.ip === "string");
        }
      }
    }
  });
});

/* ------------------------------------------------------------------ */
/* I/O 边界：resolveClientIp 读配置失败要 fail-closed 且不抛             */
/* ------------------------------------------------------------------ */

describe("resolveClientIp：配置不可用时 fail-closed 且绝不抛", () => {
  it("测试环境没有 SUPABASE_URL，getIpTrustMode 返回 none → null，不抛", async () => {
    // 真实链路走一遍：settings → config → 无库 → "none"
    const r = await resolveClientIp({
      headers: headers({ "cf-connecting-ip": CF_IP, "x-forwarded-for": XFF_IP }),
    });
    assert.deepEqual(r, { ip: null, source: "none" });
  });

  it("兼容层 clientIp 返回同一个结果（string | null）", async () => {
    const ip = await clientIp({ headers: headers({ "x-forwarded-for": XFF_IP }) });
    assert.equal(ip, null);
  });

  it("headers.get 本身抛异常也不向外冒（安全边界兜底）", async () => {
    const broken = {
      get(): string | null {
        throw new Error("boom");
      },
    };
    // 配置读不到时走不到 headers，所以先确认「配置不可用 + 坏 headers」不抛
    const r = await resolveClientIp({ headers: broken });
    assert.deepEqual(r, { ip: null, source: "none" });
  });
});
