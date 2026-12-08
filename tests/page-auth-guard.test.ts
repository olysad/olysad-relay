/**
 * 页面级鉴权契约：需要登录的页面，必须在**服务端**拦住未登录访问。
 *
 * ## 为什么需要这个测试（2026-12-08）
 *
 * 这些页面的数据都走浏览器 fetch 自己的接口，接口侧有 401（`api()` 收到 401 会
 * `toLogin()`）。所以「页面组件本身要不要鉴权」这件事，编译器和接口测试都管不着：
 * 少写一行，页面照跑、数据照 401，谁都不会发现——但**整页 HTML 已经发给陌生人了**。
 *
 * 这不是假设：2026-12-08 就漏了 `console/page.tsx` 一处。它没有 `requireUser()`，
 * 未登录 `curl` 直接 200 拿到 146KB 完整页面，连「新建密钥 / 退出所有设备 / 配额上限」
 * 这些功能文案都在里面（数据没漏，但内部结构等于公开）。其余四个页面当时都是对的。
 *
 * 接口有 401 不代表页面可以不设门：`docs/WEB.md` 那张「谁能进」的表是对外承诺，
 * 这个测试就是把那张表的「所有登录用户 / 仅管理员」钉在代码上。
 *
 * ## 判定方式
 *
 * 读源码做结构断言（和 `admin-dom-contract.test.ts` 同一套路）：这些页面是
 * 「壳 + 内联脚本」的服务端组件，没法在 node 里真渲染，只能验它有没有那道门。
 *
 * ⚠️ 变异自证：删掉 `console/page.tsx` 里的 `requireUser` 那行，本测试必须变红。
 * 如果它长绿得可疑，先这样验一次。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

const read = (rel: string) => readFileSync(join(root, rel), "utf-8");

/** 登录后才能进的页面 → 期望的 ?next= 回跳目标（编码后的路径） */
const PAGES: Array<{ file: string; path: string }> = [
  { file: "src/app/console/page.tsx", path: "/console" },
  { file: "src/app/chat/page.tsx", path: "/chat" },
  { file: "src/app/dashboard/page.tsx", path: "/dashboard" },
  { file: "src/app/dashboard/calls/page.tsx", path: "/dashboard/calls" },
  { file: "src/app/orders/page.tsx", path: "/orders" },
  { file: "src/app/admin/page.tsx", path: "/admin" },
];

describe("需登录页面：服务端必须有 requireUser + 跳登录", () => {
  for (const { file, path } of PAGES) {
    const src = read(file);
    const name = file.replace("src/app/", "").replace("/page.tsx", "");

    it(`${name} 引入了 requireUser`, () => {
      assert.match(src, /import\s*\{[^}]*\brequireUser\b[^}]*\}\s*from\s*"@\/lib\/session"/);
    });

    it(`${name} 真的 await 了 requireUser（不是 import 了没用）`, () => {
      assert.match(src, /await\s+requireUser\s*\(\s*\)/);
    });

    it(`${name} 未登录时 redirect 到登录页`, () => {
      // 必须是判空后跳转，不能只 import redirect 却没人调
      assert.match(src, /if\s*\(\s*!me\s*\)\s*redirect\s*\(\s*"\/login\?next=/);
    });

    it(`${name} 的 ?next= 指向自己，登录完能回原页`, () => {
      // 按**语义**比，不按字面：现有代码里 `%2Fdashboard/calls` 这种只编码首个
      // 斜杠的写法是有效的（解出来还是站内路径，safeNext 认），不该逼统一风格。
      const m = src.match(/redirect\(\s*"\/login\?next=([^"]+)"\s*\)/);
      assert.ok(m, "没找到 redirect(\"/login?next=…\")");
      assert.equal(decodeURIComponent(m[1]!), path);
    });

    it(`${name} 默认导出是 async（requireUser 是异步的，同步组件里 await 不了）`, () => {
      assert.match(src, /export default async function/);
    });
  }
});

describe("管理页额外一道：非管理员不许看 AdminView", () => {
  const src = read("src/app/admin/page.tsx");

  it("按 role 分叉渲染，不是只判登录", () => {
    assert.match(src, /me\.role\s*===\s*"admin"\s*\?\s*<AdminView/);
  });

  it("非管理员走 NoPermission，不假装 404 也不渲染后台壳", () => {
    assert.match(src, /:\s*<NoPermission\s*\/>/);
  });
});

describe("公开页反面确认：登录 / 注册不该被鉴权挡住", () => {
  for (const file of ["src/app/login/page.tsx", "src/app/register/page.tsx"]) {
    const src = read(file);
    it(`${file.replace("src/app/", "") } 不含 requireUser 拦截`, () => {
      assert.doesNotMatch(src, /await\s+requireUser\s*\(\s*\)/);
    });
  }
});
