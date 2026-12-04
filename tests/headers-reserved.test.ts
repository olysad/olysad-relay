/**
 * src/lib/headers.ts 的保留头名单测试（2026-12-04 加）。
 *
 * 为什么要有这个文件（对抗复核抓出来的真问题）：
 *   引入 Cloudflare 来源校验之后，服务端靠 `X-Relay-Origin-Key` 这个头
 *   判断「请求确实经过了 CF」（见 lib/clientIp.ts）。它是**全站共用的静态密钥**，
 *   一旦能被配置成「自定义上游请求头」，管理员误配一次就会把它发给第三方；
 *   拿到它的第三方可以在 Vercel 域名上伪造这个头 + 伪造 CF-Connecting-IP，
 *   让登录 IP 桶按攻击者指定的 IP 计数——等于绕过限流。
 *
 * 所以它必须待在 RESERVED 里。这个文件把这条钉住：以后谁把这一行删了，
 * 编译/测试会立刻红，而不是等到线上被绕过才发现。
 *
 * 只测纯函数，不连库、不发请求。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { normalizeHeaders } from "../src/lib/headers";

describe("normalizeHeaders：本站自己的头不许配成上游请求头", () => {
  // 这几个头一旦能被配置，等于把「谁说了算」交给管理员的一次误操作：
  //   - authorization / x-relay-key：鉴权头，服务端管
  //   - x-relay-origin-key：CF 来源校验凭据（2026-12-04 加）
  for (const name of ["authorization", "x-relay-key", "x-relay-origin-key"]) {
    it(`${name} 必须被拒绝`, () => {
      const r = normalizeHeaders([{ name, value: "随便什么值" }]);
      assert.equal(r.ok, false, `${name} 不该被允许配置`);
      if (!r.ok) assert.match(r.error, /由本站自己管理/);
    });

    it(`${name} 换大小写也必须被拒绝`, () => {
      // 头名大小写不敏感：X-Relay-Origin-Key 和 x-relay-origin-key 是同一个头
      const upper = name.toUpperCase();
      const r = normalizeHeaders([{ name: upper, value: "x" }]);
      assert.equal(r.ok, false, `${upper} 不该被允许配置`);
    });
  }

  it("普通的上游鉴权头仍然放行（别把口子收得太死）", () => {
    const r = normalizeHeaders([{ name: "X-Custom-Auth", value: "abc" }]);
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.headers[0]?.name, "X-Custom-Auth");
  });
});
