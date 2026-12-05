/**
 * 管理页「DOM 契约」测试：pageScript.ts 里 `$('x')` 用到的每个 id，
 * 必须是 page.tsx 里真实存在的，或者是脚本自己动态渲染出来的。
 *
 * ## 为什么需要这个测试（2026-12-05）
 *
 * `src/app/admin/pageScript.ts` 是一段 2500+ 行的原生 JS 字符串，塞在
 * `String.raw` 里由 AdminBoot 注入。**TypeScript 完全检查不到它内部**：
 * `$` 就是 `document.getElementById`，返回 `HTMLElement | null`，
 * 找不到元素时返回 null，然后 `$('x').addEventListener(...)` 就抛
 * `Cannot read properties of null`，整个 init 静默中断 ——
 * **症状是「页面能显示，但所有按钮都没反应」**。
 *
 * 这个坑真实发生过：2026-12-01「搜索点了没反应」「新建用户点了没反应」。
 * 当时修的是注入方式，但**根因之一（id 拼错/漏写没有编译期保护）还在**——
 * 99 个 id 全靠人眼对齐，改一个名字漏改另一处，线上就是静默失效。
 *
 * 这个测试把「脚本要的 id」和「页面给的 id」做差集，缺一个就挂 CI。
 * 成本几行，收益是堵住最大一块前端技术债的回归口。
 *
 * ## 怎么判定「动态 id」
 *
 * 有些 id 是脚本**自己拼 HTML 时打上去的**，再由脚本 `$()` 取用
 * （典型：`sync-apply-auto` / `sync-apply-big`，由 renderSyncResult 生成）。
 * 这类不该报错，所以扫描时把「在脚本正文里以 id="..." 形式出现过」的也算作存在。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

const pageSrc = readFileSync(join(root, "src/app/admin/page.tsx"), "utf-8");
const scriptSrc = readFileSync(join(root, "src/app/admin/pageScript.ts"), "utf-8");

/** 从页面 JSX 里取 `id="xxx"` */
function idsInPageMarkup(src: string): Set<string> {
  const out = new Set<string>();
  // JSX 里写法是 id="xxx" 或 id='xxx'，也可能 id={`xxx`}（扫到就算）
  for (const m of src.matchAll(/\bid=["']([^"'{}]+)["']/g)) out.add(m[1]!);
  return out;
}

/**
 * 从脚本里取 `id="xxx"` —— 这些是脚本自己拼 HTML 时生成的，
 * 作为「动态 id」加入已知集合。
 */
function dynamicIdsInScript(src: string): Set<string> {
  const out = new Set<string>();
  // 脚本里拼字符串，写法是 ' id="xxx"' 或 \"id='xxx'\"
  for (const m of src.matchAll(/\bid=[\\"']+([A-Za-z0-9_-]+)[\\"']+/g)) out.add(m[1]!);
  return out;
}

/** 从脚本里取所有 `$('xxx')` 的调用目标 */
function idsUsedByScript(src: string): Set<string> {
  const out = new Set<string>();
  for (const m of src.matchAll(/\$\("([^"]+)"\)/g)) out.add(m[1]!);
  for (const m of src.matchAll(/\$\('([^']+)'\)/g)) out.add(m[1]!);
  return out;
}

const pageIds = idsInPageMarkup(pageSrc);
const dynamicIds = dynamicIdsInScript(scriptSrc);
const usedIds = idsUsedByScript(scriptSrc);

describe("管理页 DOM 契约：pageScript 用的每个 $('id') 都必须有来源", () => {
  it("能扫出合理数量的 id 与调用（防止正则本身失灵导致测试假通过）", () => {
    // 页面 99 个、脚本 98 个（2026-12-05 实测）。给个宽松下限，
    // 只防「正则写错了扫出 0 个 → 差集永远为空 → 测试永远绿」这种假通过。
    assert.ok(pageIds.size >= 50, `页面 id 只扫到 ${pageIds.size} 个，正则可能坏了`);
    assert.ok(usedIds.size >= 50, `脚本 $() 只扫到 ${usedIds.size} 个，正则可能坏了`);
  });

  it("每个脚本要的 id，要么在 page.tsx 里，要么是脚本自己动态生成的", () => {
    const missing = [...usedIds]
      .filter((id) => !pageIds.has(id) && !dynamicIds.has(id))
      .sort();

    assert.deepEqual(
      missing,
      [],
      missing.length
        ? `pageScript.ts 用了这些 id，但 page.tsx 里没有、脚本也没自己生成：\n` +
          missing.map((id) => `  - ${id}`).join("\n") +
          `\n\n这会导致 \$('${missing[0]}') 返回 null，init() 中途抛错，` +
          `页面按钮全部无反应（2026-12-01 事故同款）。`
        : undefined,
    );
  });

  it("页面上的 id 不重复（重复 id 会让 $() 拿到错的那个）", () => {
    const seen = new Map<string, number>();
    for (const m of pageSrc.matchAll(/\bid=["']([^"'{}]+)["']/g)) {
      seen.set(m[1]!, (seen.get(m[1]!) ?? 0) + 1);
    }
    const dup = [...seen].filter(([, n]) => n > 1);
    assert.deepEqual(dup, [], dup.length ? `重复的 id：${dup.map(([k]) => k).join(", ")}` : undefined);
  });
});
