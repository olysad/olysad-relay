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

import { checkMermaidSource, looksComplete, sanitizeSvgElement } from "../src/app/chat/mermaid";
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

/* ------------------------------------------------------------------ */
/* 🔒 回归钉：旅程图文字糊在左上角（2026-12-08）                        */
/* ------------------------------------------------------------------ */
/*
 * 线上真实反馈：输出旅程图时文字全糊在左上角，刷成一团。
 *
 * 根因：`journey.textPlacement` 默认 `"fo"`，**不吃顶层 `htmlLabels: false`**。
 * 旅程图的标签是 `<foreignObject x y w h><div style="display:table">`，
 * 垂直居中靠 div 的 table-cell 做，**SVG 里没有坐标能表达文字位置**。
 * `sanitizeSvgElement()` 把它剥成 `<text>` 后没有任何定位属性 → 落在原点。
 *
 * 两层修复各钉一条：
 *   ① 渲染配置必须让旅程图走原生 `<text>`（`journey.textPlacement: "old"`，不用 `"tspan"`：它会硬编码白字）；
 *   ② sanitize 的兜底：foreignObject 换不出坐标就删掉，绝不能留个原点 `<text>`。
 */
describe("🔒 旅程图文字不能糊在左上角", () => {
  it("① 渲染配置：journey.textPlacement 必须是 old（改回 fo / tspan / 删掉 → 红）", async () => {
    const { MERMAID_CONFIG } = await import("../src/app/chat/mermaid");
    assert.ok(MERMAID_CONFIG.journey, "MERMAID_CONFIG 必须带 journey 配置，否则旅程图又走 foreignObject");
    assert.equal(MERMAID_CONFIG.journey.textPlacement, "old");
    // 顶层 htmlLabels: false 也要留着（流程图等靠它）
    assert.equal(MERMAID_CONFIG.htmlLabels, false);
    // securityLevel 不能被顺手改掉
    assert.equal(MERMAID_CONFIG.securityLevel, "strict");
  });

  it("② sanitize 兜底：foreignObject 自己没坐标、父 g 也没 transform → 删掉，不留原点文字", () => {
    const doc = miniDom(
      `<svg><g><foreignObject x="150" y="50" width="350" height="50"></foreignObject></g>` +
        `<g><foreignObject></foreignObject></g></svg>`,
    );
    const before = doc.documentElement.children[0]!.children[0] as MiniEl;
    before.textContent = "早上";
    const before2 = doc.documentElement.children[1]!.children[0] as MiniEl;
    before2.textContent = "中午";

    sanitizeSvgElement(doc.documentElement as unknown as Element);

    const svg = doc.documentElement;
    assert.equal(countTags(svg, "foreignObject"), 0, "foreignObject 必须清干净");
    // 有 x/y 的那个可以转成 <text>（虽然位置是近似，但至少不在原点）
    const texts = collect(svg, "text");
    for (const t of texts) {
      const hasPos =
        t.getAttribute("x") != null ||
        t.getAttribute("y") != null ||
        !!t.getAttribute("transform");
      assert.ok(hasPos, `<text>「${t.textContent}」没有任何定位属性，会糊在左上角`);
    }
    // 完全没坐标的那个必须被删掉，而不是变成不留定位属性的 <text>
    assert.equal(texts.length, 1, `只该留下有坐标的那一个，实际 ${texts.length} 个`);
    assert.equal(texts[0]!.textContent, "早上");
    // 🔒 坐标要真的算出盒子中心，不是「有属性就算过」：
    //    foreignObject x=150 y=50 w=350 h=50 → 中心 (325, 75)
    //    漏加半宽半高 / 把 /2 写成 *2 都必须红
    assert.equal(texts[0]!.getAttribute("x"), "325");
    assert.equal(texts[0]!.getAttribute("y"), "75");
  });

  it("③ transform 路径照旧工作：父 g 有 translate 时文字按 transform 放回去", () => {
    const doc = miniDom(
      `<svg><g transform="translate(10,20)"><foreignObject><div>节点</div></foreignObject></g></svg>`,
    );
    sanitizeSvgElement(doc.documentElement as unknown as Element);
    const texts = collect(doc.documentElement, "text");
    assert.equal(texts.length, 1);
    assert.equal(texts[0]!.textContent, "节点", "文字要保留");
    assert.equal(texts[0]!.getAttribute("transform"), "translate(10,20)");
  });

  it("⑤ 父级是 <switch> 时也要顺着往上找到 <g> 的 transform（journey / timeline 的真实结构）", () => {
    // mermaid 的 fo 标签层级是 g > switch > foreignObject：父节点是 switch 且自己
    // 没有 transform，用 parentElement 会取不到 g 上的定位。改回 parentElement → 红。
    const doc = miniDom(
      `<svg><g transform="translate(8,9)"><switch><foreignObject><div>任务</div></foreignObject></switch></g></svg>`,
    );
    sanitizeSvgElement(doc.documentElement as unknown as Element);
    const texts = collect(doc.documentElement, "text");
    assert.equal(texts.length, 1);
    assert.equal(texts[0]!.textContent, "任务");
    assert.equal(texts[0]!.getAttribute("transform"), "translate(8,9)");
    // 有 transform 时不该再画蛇添足写 x/y
    assert.equal(texts[0]!.getAttribute("x"), null);
  });

  it("⑥ 坐标属性非数字时不写 NaN（NaN 会让文字落回原点）", () => {
    const doc = miniDom(`<svg><g><foreignObject x="10" y="20" width="auto" height="bad"></foreignObject></g></svg>`);
    (doc.documentElement.children[0]!.children[0] as MiniEl).textContent = "坏值";
    sanitizeSvgElement(doc.documentElement as unknown as Element);
    const texts = collect(doc.documentElement, "text");
    assert.equal(texts.length, 1, "有 x/y 就该保留文字");
    assert.equal(texts[0]!.getAttribute("x"), "10", "宽度读不出来时按 0 算，不能是 NaN");
    assert.equal(texts[0]!.getAttribute("y"), "20", "高度读不出来时按 0 算，不能是 NaN");
  });

  it("④ 安全清理照旧：script / 事件属性 / javascript: 链接", () => {
    const doc = miniDom(
      `<svg onclick="x()"><script>alert(1)</script>` +
        `<a href="javascript:alert(1)"><text>看这里</text></a></svg>`,
    );
    sanitizeSvgElement(doc.documentElement as unknown as Element);
    const svg = doc.documentElement;
    assert.equal(countTags(svg, "script"), 0);
    assert.equal(svg.getAttribute("onclick"), null);
    const a = collect(svg, "a")[0]!;
    assert.equal(a.getAttribute("href"), null);
  });
});

describe("🔒 Mermaid 图：缩略图完整可见 + 点击全屏（2026-12-08 定）", () => {
  /** 去注释：注释里会提到「曾经写错」的例子，不该被当成违规 */
  const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
  /** 取某条选择器的规则体（去注释后） */
  const ruleOf = (css: string, selectorRe: RegExp): string => {
    const m = new RegExp(`\\n${selectorRe.source}\\s*\\{([^}]*)\\}`).exec(stripComments(css));
    return m ? m[1]! : "";
  };

  it("① 缩略图必须缩进容器、完整显示（不能裁切、不能横向滚动）", async () => {
    /*
     * 用户明确要求：气泡里的图统一缩到容器宽完整显示。
     * 以前是 overflow-x:auto 把超宽的图从左切一刀——用户第一眼只看到左半截，
     * 分不清「图很宽」还是「渲染坏了」。改回去 → 红。
     */
    const { chatCss } = await import("../src/app/chat/styles");
    const box = ruleOf(chatCss, /\.ch-mermaid/);
    assert.ok(box, "找不到 .ch-mermaid 规则");
    assert.doesNotMatch(box, /overflow-x:\s*auto/, "缩略图不能横向滚动，要完整缩进容器");
    const svg = ruleOf(chatCss, /\.ch-mermaid svg/);
    assert.ok(svg, "找不到 .ch-mermaid svg 规则");
    // ⚠️ 不能只断言「存在 width:100%」：规则里同时还有 max-width:100%，
    //    把 width 改成 auto 也会绿。所以单独钉住 width 这一行必须是 100%。
    assert.match(svg, /(^|[;{\s])width:\s*100%;/, "缩略图的 width 必须是 100%，按容器宽等比缩");
    assert.doesNotMatch(svg, /(^|[;{\s])width:\s*auto/, "缩略图不能用 width:auto（SVG 会退回 300px 默认宽）");
    assert.match(svg, /max-width:\s*100%/, "缩略图最大不超过容器");
  });

  it("② 全屏 dialog 里图要按自然尺寸铺开，超屏滚动", async () => {
    /*
     * 全屏的意义就是「放大到看得清」：图不能被再次缩进屏幕宽度。
     * 实测 `width:auto` 对 SVG 会退回默认 300px（量到 0 宽），所以尺寸由
     * MermaidBlock.tsx 的 expandDialogSvg() 按 viewBox 写死，CSS 只负责别压回去。
     */
    const { chatCss } = await import("../src/app/chat/styles");
    const inner = ruleOf(chatCss, /\.ch-mermaid-dialog-inner svg/);
    assert.ok(inner, "找不到 .ch-mermaid-dialog-inner svg 规则");
    assert.match(inner, /max-width:\s*none/, "全屏里不能把图压回屏幕宽");
    assert.match(inner, /max-height:\s*none/, "全屏里不能把图压回屏幕高");
    const body = ruleOf(chatCss, /\.ch-mermaid-dialog-body/);
    assert.ok(body, "找不到 .ch-mermaid-dialog-body 规则");
    assert.match(body, /overflow:\s*auto/, "超屏要靠 body 滚动");
    /*
     * 🚨 不能 justify-content:center：flex 居中在内容超宽时会把两端都切掉，
     * 实测 journey 打开后左右两边都看不见。改回去 → 红。
     */
    assert.doesNotMatch(body, /justify-content:\s*center/, "超宽时居中会把两端切掉");
  });

  it("③ 全屏 dialog 用原生 <dialog>：Esc / 焦点陷阱由浏览器负责", async () => {
    // 组件源码里的实现断言（这是 .tsx，跑不了运行时，只能读文件）
    const fs = await import("node:fs");
    const src = fs.readFileSync(new URL("../src/app/chat/MermaidBlock.tsx", import.meta.url), "utf8");
    assert.match(src, /<dialog\b/, "必须用原生 <dialog>");
    assert.match(src, /\.showModal\(\)/, "用 showModal() 打开，才有焦点陷阱与背景 inert");
    assert.match(src, /className="ch-mermaid-dialog"/, "dialog 类名要和 CSS 对上");
  });

  it("④ 旅程图 section 标题不能隐形：字色规则仍在且带 !important", async () => {
    const { chatCss } = await import("../src/app/chat/styles");
    const m = /text\[class\*=["']section-type-["']\][^{}]*\{([^}]*)\}/.exec(stripComments(chatCss));
    assert.ok(m, "缺少 section 文字配色规则");
    assert.match(m![1]!, /fill:\s*#1f2328\s*!important/, "必须带 !important，否则被 mermaid 的 ID 规则覆盖");
  });

  it("⑤ section 配色选择器必须限定 text：写宽了会把 rect 底色也改掉", async () => {
    const { chatCss } = await import("../src/app/chat/styles");
    const rules = [...stripComments(chatCss).matchAll(/([^{}]*section-type[^{}]*)\{([^}]*)\}/g)];
    const wide = rules.filter(([, sel]) => !/\btext\[/.test(sel!));
    assert.deepEqual(
      wide.map(([, sel]) => sel!.trim()),
      [],
      "所有 section-type 规则都必须用 text[...] 限定",
    );
  });
});

/* ------------------------------------------------------------------ */
/* 迷你 DOM：只为 sanitizeSvgElement 的测试服务                        */
/* ------------------------------------------------------------------ */
/*
 * 项目没有 jsdom，也不想为一个纯函数测试拉一个依赖。
 * `sanitizeSvgElement` 只用到 Element 的：children / tagName / attributes /
 * getAttribute / setAttribute / removeAttribute / textContent /
 * closest / parentElement / replaceWith / remove / ownerDocument.createElementNS。
 * 这里实现这十几样就够，用的是「能跑就行」的极简解析（标签 + 属性 + 文本）。
 */
class MiniEl {
  tagName: string;
  children: MiniEl[] = [];
  parentElement: MiniEl | null = null;
  private attrs = new Map<string, string>();
  text = "";
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  get ownerDocument() {
    return miniDoc;
  }
  get attributes(): Array<{ name: string; value: string }> {
    return [...this.attrs].map(([name, value]) => ({ name, value }));
  }
  getAttribute(n: string) {
    return this.attrs.has(n) ? this.attrs.get(n)! : null;
  }
  setAttribute(n: string, v: string) {
    this.attrs.set(n, String(v));
  }
  removeAttribute(n: string) {
    this.attrs.delete(n);
  }
  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this.text = v;
    this.children = [];
  }
  appendChild(c: MiniEl) {
    c.parentElement = this;
    this.children.push(c);
    return c;
  }
  closest(tag: string): MiniEl | null {
    let cur: MiniEl | null = this.parentElement;
    const want = tag.toUpperCase();
    while (cur) {
      if (cur.tagName === want) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  replaceWith(next: MiniEl) {
    const p = this.parentElement;
    if (!p) return;
    const i = p.children.indexOf(this);
    if (i < 0) return;
    p.children[i] = next;
    next.parentElement = p;
    this.parentElement = null;
  }
  remove() {
    const p = this.parentElement;
    if (!p) return;
    p.children = p.children.filter((c) => c !== this);
    this.parentElement = null;
  }
}

const miniDoc = {
  documentElement: null as MiniEl | null,
  createElementNS(_ns: string, tag: string) {
    return new MiniEl(tag);
  },
};

/** 极简 SVG 解析：只认 `<tag attr="v">` / `</tag>` / `<!-- -->` 和纯文本 */
function miniDom(src: string): { documentElement: MiniEl } {
  const rootTag = /<(svg)\b/.exec(src)?.[1] ?? "svg";
  const root = new MiniEl(rootTag);
  miniDoc.documentElement = root;
  const stack: MiniEl[] = [root];
  const re = /<\/?([a-zA-Z][\w:-]*)((?:\s+[\w:-]+="[^"]*")*)\s*\/?>|<!--[\s\S]*?-->|([^<]+)/g;
  // 第一个 <svg ...> 已经当根建好了，跳过它自己
  re.exec(src);
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const [raw, tag, attrSrc, text] = m;
    if (text != null) {
      const cur = stack[stack.length - 1]!;
      cur.text += text;
      continue;
    }
    if (!tag) continue;
    if (raw.startsWith("</")) {
      stack.pop();
      continue;
    }
    const el = new MiniEl(tag);
    for (const a of attrSrc.matchAll(/([\w:-]+)="([^"]*)"/g)) el.setAttribute(a[1]!, a[2]!);
    stack[stack.length - 1]!.appendChild(el);
    stack.push(el);
  }
  return { documentElement: root };
}

function collect(el: MiniEl, tag: string): MiniEl[] {
  const out: MiniEl[] = [];
  const walk = (n: MiniEl) => {
    for (const c of n.children) {
      if (c.tagName === tag.toUpperCase()) out.push(c);
      walk(c);
    }
  };
  walk(el);
  return out;
}

function countTags(el: MiniEl, tag: string): number {
  return collect(el, tag).length;
}
