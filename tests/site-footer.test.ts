/**
 * 站脚（SiteFooter）的挂载契约测试。
 *
 * ## 为什么需要它
 *
 * 页脚是 Waffo KYB 的硬性要求：条款 / 隐私 / AUP 在**站点页脚**可达、免登录能打开。
 * 但页脚不能挂在所有页面上——`/chat` 的高度是 `calc(100dvh - 56px)` 算死的，
 * 多一段页脚会把输入框挤出视口。所以判定只能是「按路径」的。
 *
 * 一旦有人改了 `isLockedPage` 的路径表、或者把页脚直接从根布局删掉，
 * **不会有任何编译错误**，只会静默少一个入口——审核时才被发现。这个测试就是那道闸。
 *
 * ## 断言的是「结果」，不是「账面」
 *
 * 不只断言「文件里有 SiteFooter 这个词」，而是**真的调 `isLockedPage`**，
 * 把「哪些路径该挂、哪些不该挂」逐条跑一遍。改坏路径表会红，删掉页脚也会红。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf-8");

/**
 * 从 `PageFooter.tsx` 里把 `isLockedPage` 抠出来在本地求值。
 *
 * 为什么不 `import` 那个文件：它是 `"use client"` 的组件，顶层 import 了
 * `next/navigation` 和 React，在纯 Node 环境里跑不起来（和 `apiAuth.ts` 同一个限制）。
 * 这里只取那一个**纯函数**的定义，用 `new Function` 求值——它本身没有任何依赖。
 * 如果哪天那个函数签名或函数名变了，下面的正则匹配不上会直接报错，不会静默跳过。
 */
function loadIsLockedPage(): (pathname: string) => boolean {
  const src = read("src/app/_components/PageFooter.tsx");
  const m = src.match(/function isLockedPage\(pathname: string\): boolean \{[\s\S]*?\n\}/);
  assert.ok(m, "PageFooter.tsx 里找不到 isLockedPage 函数（改名了？测试要同步改）");
  // new Function 只认 JS：把 TS 的参数标注和返回类型剥掉，其余原样求值
  const js = m[0]
    .replace(/\(pathname:\s*string\)/, "(pathname)")
    .replace(/\):\s*boolean\s*\{/, ") {");
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function(`${js}\nreturn isLockedPage;`)() as (p: string) => boolean;
}

describe("站脚：挂载判定", () => {
  const isLockedPage = loadIsLockedPage();

  it("根布局挂的是 PageFooter（不是逐页手写）", () => {
    const layout = read("src/app/layout.tsx");
    assert.match(layout, /import PageFooter from "\.\/_components\/PageFooter"/);
    assert.match(layout, /<PageFooter\s*\/>/);
  });

  it("/chat 不挂页脚：它是视口锁定页面，页脚会挤掉输入框", () => {
    assert.equal(isLockedPage("/chat"), true);
    assert.equal(isLockedPage("/chat/"), true);
  });

  it("文档流页面都挂页脚（审核要从这里进法律页）", () => {
    for (const p of [
      "/",
      "/terms",
      "/privacy",
      "/aup",
      "/login",
      "/console",
      "/dashboard",
      "/dashboard/calls",
      "/orders",
      "/admin",
    ]) {
      assert.equal(isLockedPage(p), false, `${p} 应该挂页脚`);
    }
  });

  it("只按整段路径匹配，不会误伤名字相近的路由", () => {
    // `/chatter` 不是 `/chat` 的子路径，不该被排除
    assert.equal(isLockedPage("/chatter"), false);
    assert.equal(isLockedPage("/chatty"), false);
  });
});

describe("站脚：内容必须齐全", () => {
  const footer = read("src/app/_components/SiteFooter.tsx");

  it("三份法律页的入口都在", () => {
    for (const href of ["/terms", "/privacy", "/aup", "/pricing"]) {
      assert.match(footer, new RegExp(`href:\\s*"${href}"`), `页脚缺 ${href} 入口`);
    }
  });

  it("邮箱从 site.ts 取，不写死字面量（要和 KYB 提交的逐字一致）", () => {
    assert.match(footer, /import \{[^}]*SUPPORT_EMAIL[^}]*\} from "\.\/site"/);
    assert.doesNotMatch(footer, /support@/, "页脚里不许出现写死的邮箱");
  });

  it("site.ts 的邮箱与站点同域（域名验证走邮箱自动匹配的前提）", () => {
    const site = read("src/app/_components/site.ts");
    assert.match(site, /export const SUPPORT_EMAIL = `support@\$\{SITE_HOST\}`/);
  });
});
