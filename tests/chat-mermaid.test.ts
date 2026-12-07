/**
 * Mermaid 识别与安全判定的测试（`src/app/chat/mermaid.ts`）。
 *
 * ## 测什么
 *
 * 全是**纯字符串逻辑**：识别图类型、判断流式是否写完、危险指令粗筛。
 * 真实渲染要 DOM + 1.5MB 的 mermaid，纯 Node 跑不了，那部分靠真机验。
 *
 * ## 为什么这些必须钉住
 *
 * 1. **流式判定错了**，用户会看到一连串渲染错误或闪烁；
 * 2. **危险指令漏了**，模型输出里的 `click ... href="javascript:..."` 就能变成
 *    可点的钓鱼链接——`securityLevel: "strict"` 是第二道，这里是第一道。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { checkMermaidSource, looksComplete } from "../src/app/chat/mermaid";
import { langLabelFrom } from "../src/app/chat/codeLang";

describe("checkMermaidSource：白名单内的图都能认出来", () => {
  const accepted: Array<[string, string]> = [
    ["graph TD;\n  A-->B", "flowchart"],
    ["flowchart LR\n A-->B", "flowchart"],
    ["  graph TD\nA-->B", "flowchart"],
    ["sequenceDiagram\n  A->>B: hi", "sequence"],
    ["classDiagram\n  class A", "class"],
    ["stateDiagram-v2\n  [*] --> A", "state"],
    ["stateDiagram\n  [*] --> A", "state"],
    ["erDiagram\n  A ||--o{ B : has", "er"],
    ["pie\n  title 占比\n  \"A\" : 40", "pie"],
    ["gantt\n  title 计划\n  section A\n  任务 :a1, 2026-01-01, 3d", "gantt"],
    ["journey\n  title 我的一天\n  section 早上\n    起床: 5: 我", "journey"],
    ["mindmap\n  root((中心))\n    分支", "mindmap"],
    ["timeline\n  title 历史\n  2026 : 上线", "timeline"],
    ["quadrantChart\n  title 优先级\n  A: [0.3, 0.6]", "quadrant"],
    ["requirementDiagram\n  requirement r1 {\n   id: 1\n  }", "requirement"],
    ["gitGraph\n  commit\n  branch dev", "git"],
  ];

  for (const [src, kind] of accepted) {
    it(`✅ ${kind}：${src.split("\n")[0]}`, () => {
      const r = checkMermaidSource(src);
      assert.equal(r.ok, true, `${src} 应当识别为 ${kind}，实际 ${JSON.stringify(r)}`);
      if (r.ok) assert.equal(r.kind, kind);
    });
  }

  it("🚫 白名单外的图安静降级成代码块（不算错）", () => {
    for (const src of ["xychart-beta\n x-axis [a]", "sankey-beta\n A,B,1", "kanban\n todo[任务]", "block-beta\n a"]) {
      const r = checkMermaidSource(src);
      assert.equal(r.ok, false, `${src} 不该渲染`);
      if (!r.ok) assert.match(r.reason, /白名单/);
    }
  });

  it("⚠️ `gitGraph` 不会被 flowchart 的 `graph` 规则误吞", () => {
    const r = checkMermaidSource("gitGraph\n commit");
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.kind, "git");
  });

  it("🚫 空内容", () => {
    assert.equal(checkMermaidSource("").ok, false);
    assert.equal(checkMermaidSource("   \n  ").ok, false);
  });

  it("🚫 大小写不当关键字（graph 与 GRAPH 的区别：flowchart 前缀是大小写不敏感的，别误伤）", () => {
    // graph / flowchart 用 i 标志匹配是刻意的：模型常写 Graph TD
    assert.equal(checkMermaidSource("Graph TD\n A-->B").ok, true);
  });
});

describe("🚨 危险指令粗筛（第一道防线）", () => {
  const dangerous = [
    ["%%{init: {'securityLevel':'loose'}}%%\ngraph TD\n A-->B", "init 指令块"],
    ["graph TD\n A-->B\n click A href \"javascript:alert(1)\"", "click + javascript"],
    ["sequenceDiagram\n A->>B: javascript:alert(1)", "正文里的 javascript:"],
    ["graph TD\n A-->B\n click A call x()", "click call"],
  ] as const;

  for (const [src, why] of dangerous) {
    it(`🚫 ${why} → 拒绝渲染`, () => {
      const r = checkMermaidSource(src);
      assert.equal(r.ok, false, `${why} 应当被拒`);
    });
  }

  it("正常的流程图不会被误伤", () => {
    const ok = [
      "graph TD\n A[开始] --> B{判断}\n B -->|是| C[结束]",
      "sequenceDiagram\n participant A\n participant B\n A->>B: 你好\n B-->>A: 收到",
    ];
    for (const src of ok) assert.equal(checkMermaidSource(src).ok, true, `${src} 不该被拒`);
  });
});

describe("looksComplete：流式中判断写完了没有", () => {
  it("❌ 只有一行（什么都没画）", () => {
    assert.equal(looksComplete("graph TD"), false);
  });

  it("❌ 停在连接符上（目标节点还没写）", () => {
    assert.equal(looksComplete("graph TD\n  A-->"), false);
    assert.equal(looksComplete("sequenceDiagram\n  A->>"), false);
    assert.equal(looksComplete("graph TD\n  A ---"), false);
  });

  it("❌ 括号 / 引号没闭合", () => {
    assert.equal(looksComplete('graph TD\n  A["未闭合'), false);
    assert.equal(looksComplete("graph TD\n  A(未闭合"), false);
  });

  it("✅ 两行以上且结构闭合", () => {
    assert.equal(looksComplete("graph TD\n  A-->B"), true);
    assert.equal(looksComplete('graph TD\n  A["开始"] --> B["结束"]'), true);
    assert.equal(looksComplete("sequenceDiagram\n  A->>B: hello\n  B-->>A: ok"), true);
  });

  it("空内容不算写完", () => {
    assert.equal(looksComplete(""), false);
    assert.equal(looksComplete("   "), false);
  });
});

/* ------------------------------------------------------------------ */
/* 🔒 回归钉：mermaid 代码块为什么「从来没被识别过」（2026-12-06）      */
/* ------------------------------------------------------------------ */
/*
 * 真实故障：线上所有 mermaid 代码块都显示成**普通代码块**，连
 * 「这张图渲染不了」的提示都没有——因为压根没走到 `MermaidBlock`。
 *
 * 根因在 `langLabelFrom`：它只认**数组**形式的 `className`
 * （HAST 树上就是数组），而 `react-markdown` 交给 React 组件 props 的是
 * **空格拼接的字符串**（`"hljs language-mermaid"`）。
 *
 * `!Array.isArray("hljs language-mermaid")` → 返回 `""` →
 * `label.toLowerCase() === "mermaid"` 永远不成立。
 *
 * 旧测试只覆盖 HAST 形态（数组），所以一直是绿的。下面两条分别钉住两种形态。
 */
describe("🔒 langLabelFrom：className 有数组和字符串两种形态", () => {
  it("① 数组形态（HAST / react-markdown 内部）", () => {
    assert.equal(langLabelFrom(["hljs", "language-mermaid"]), "mermaid");
    assert.equal(langLabelFrom(["language-js"]), "JavaScript");
  });

  it("② **字符串形态（react-markdown 给 React props 的实际形态）**", () => {
    // 这一条就是线上真实发生的那条路径；改回去 → 红
    assert.equal(langLabelFrom("hljs language-mermaid"), "mermaid");
    assert.equal(langLabelFrom("hljs language-js"), "JavaScript");
    // 多个空格 / 首尾空格也要能切
    assert.equal(langLabelFrom("  hljs   language-mermaid  "), "mermaid");
    // 只有 hljs、没有 language-* → 读不出语言（不该瞎猜）
    assert.equal(langLabelFrom("hljs"), "");
  });

  it("③ 认不出的输入一律空串，不抛错", () => {
    for (const v of [undefined, null, 0, {}, [], "", "   "]) {
      assert.equal(langLabelFrom(v), "", `${JSON.stringify(v)} 应当返回空串`);
    }
  });

  it("④ mermaid 一定不会被映射成别的显示名（否则拦截条件失效）", () => {
    // preWithLang 判断的是 label.toLowerCase() === "mermaid"
    assert.equal(langLabelFrom("language-mermaid").toLowerCase(), "mermaid");
    assert.equal(langLabelFrom(["language-mermaid"]).toLowerCase(), "mermaid");
  });
});

describe("🔒 CDN 版本要和 package.json 一致", () => {
  it("MERMAID_VERSION 必须等于依赖版本，否则 CDN 拉到的 API 可能对不上", async () => {
    const { MERMAID_VERSION, MERMAID_CDN_URL } = await import("../src/app/chat/mermaid");
    assert.equal(MERMAID_VERSION, "12.4.1");
    assert.ok(MERMAID_CDN_URL.includes(`mermaid@${MERMAID_VERSION}`), "CDN URL 里要带版本");
  });

  it("🚨 首选源必须是 dist/，不能是 +esm（+esm 的 htmlLabels 不生效，标签会包进 foreignObject）", async () => {
    const { MERMAID_CDN_SOURCES } = await import("../src/app/chat/mermaid");
    const first = MERMAID_CDN_SOURCES[0];
    assert.ok(first.includes("/dist/mermaid.esm.min.mjs"), `首选源应当是 dist 入口，实际 ${first}`);
    assert.ok(!first.endsWith("+esm"), "首选源不能是 +esm");
    // dist 源必须排在所有 +esm 源前面
    const firstPlusEsm = MERMAID_CDN_SOURCES.findIndex((u) => u.endsWith("+esm"));
    const firstDist = MERMAID_CDN_SOURCES.findIndex((u) => u.includes("/dist/"));
    assert.ok(firstDist >= 0, "至少要有一个 dist 源");
    assert.ok(firstPlusEsm === -1 || firstDist < firstPlusEsm, "dist 源要排在 +esm 前");
  });
});
