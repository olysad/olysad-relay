/**
 * Mermaid 图的**识别与安全判定**（2026-12-06）。
 *
 * ## 范围：流程图、时序图 + 白名单内的常用图（2026-12-07 扩展）
 *
 * 原来只放开流程图和时序图。用户要求「支持更多图类型」后扩到下面这一组——
 * **白名单**，不是全放开：mermaid 支持几十种图，每一种的语法错误、渲染怪癖、
 * 标签实现方式都不一样，逐个「先把最常见的做扎实」比一把梭安全得多。
 * 白名单外的 `mermaid` 块**保持代码块显示**（不可渲染），不报错、不坏页面。
 *
 * | 类型 | 首行关键字 | 标签形态 | 备注 |
 * | --- | --- | --- | --- |
 * | 流程图 | `graph` / `flowchart` | `htmlLabels` 控制 | 默认 `true` 时文字在 `<foreignObject>` 里 |
 * | 时序图 | `sequenceDiagram` | `<text>` | 一直正常 |
 * | 类图 | `classDiagram` | `<text>` | |
 * | 状态图 | `stateDiagram-v2` / `stateDiagram` | `<text>` | 兼容旧写法 |
 * | 实体关系图 | `erDiagram` | `<text>` | |
 * | 饼图 | `pie` | `<text>` | |
 * | 甘特图 | `gantt` | `<text>` | |
 * | 用户旅程 | `journey` | `<text>` | |
 * | 思维导图 | `mindmap` | `<text>` | 缩进敏感，缩进错会降级成代码块 |
 * | 时间线 | `timeline` | `<text>` | |
 * | 四象限 | `quadrantChart` | `<text>` | |
 * | 需求图 | `requirementDiagram` | `<text>` | |
 * | Git 图 | `gitGraph` | `<text>` | |
 *
 * **不放进来的**（语法太新 / 方言多 / 容易半截渲染出怪东西，等有真实需求再加）：
 * `xychart-beta`、`sankey-beta`、`block-beta`、`packet-beta`、`radar-beta`、
 * `kanban`、`architecture-beta`、`C4*`、`zenuml`。
 * 这些块保持代码块显示，和「不支持」一样安全。
 *
 * 体积：完整包 1.59MB，但入口只有 10KB，**每种图按需动态加载**，
 * 用户只在真的出现图时才下载对应那几十 KB。所以加类型不增加首屏成本，
 * 只是把「哪天真遇到这种图」的下载延后到那一刻。
 *
 * ## 标签文字为什么可能「消失」
 *
 * 流程图默认 `htmlLabels: true`，节点文字是 `<foreignObject>` 里的 HTML `<span>`。
 * `sanitizeSvgElement()` 会把 `FOREIGNOBJECT` 整个删掉（安全需要），
 * 于是方框还在、文字没了。渲染侧因此显式关掉 HTML 标签（`MermaidBlock.tsx`
 * 的 `htmlLabels: false`），让所有图都走原生 `<text>`。改这里之前先看那段注释。
 *
 * ## 为什么单独一个纯 TS 文件
 *
 * 和 `markdownPipeline.ts` 同样的理由：`node --experimental-strip-types` 跑不了 `.tsx`，
 * 而「识别规则」和「安全判定」恰恰最该被测试钉住。真实渲染（要 DOM）在
 * `MermaidBlock.tsx` 里，这里只做**纯字符串判断**。
 *
 * ## 安全前提
 *
 * 模型输出是**不可信输入**。这里的 `isSafeMermaidSource` 是**第一道**粗筛
 * （挡明显危险的指令），真正的防线在渲染侧：`securityLevel: "strict"`。
 * 两道都要有——见 `MermaidBlock.tsx` 的注释。
 */

/** 支持渲染的图类型（白名单，见文件头的表） */
export type DiagramKind =
  | "flowchart"
  | "sequence"
  | "class"
  | "state"
  | "er"
  | "pie"
  | "gantt"
  | "journey"
  | "mindmap"
  | "timeline"
  | "quadrant"
  | "requirement"
  | "git";

/**
 * 首行关键字 → 图类型（**白名单**，顺序有意义）。
 *
 * 为什么用「关键字 + 词边界」而不是把整段代码交给 mermaid 的 `detectType()`：
 * 识别这一步必须在**加载 1.5MB mermaid 之前**完成——白名单外的东西压根不该
 * 触发动态加载。这里判错了只影响「渲不渲染」，不影响安全（安全是另一层）。
 *
 * 几个容易写错的：
 *   - `stateDiagram-v2` 是模型最常写的形态，但也要认旧写法 `stateDiagram`；
 *   - `gitGraph` 不带参数，别被 `graph` 的规则误吞（`\b` 保证 `gitGraph` 里
 *     的 `graph` 不算词首，因为前面是 `Git`）；
 *   - `pie` / `gantt` / `journey` 后面常有 `title`，所以只判首关键字。
 */
const DIAGRAM_LEADS: Array<{ re: RegExp; kind: DiagramKind }> = [
  { re: /^\s*sequenceDiagram\b/i, kind: "sequence" },
  { re: /^\s*(graph|flowchart)\b/i, kind: "flowchart" },
  { re: /^\s*classDiagram\b/i, kind: "class" },
  { re: /^\s*stateDiagram(-v2)?\b/i, kind: "state" },
  { re: /^\s*erDiagram\b/i, kind: "er" },
  { re: /^\s*pie\b/i, kind: "pie" },
  { re: /^\s*gantt\b/i, kind: "gantt" },
  { re: /^\s*journey\b/i, kind: "journey" },
  { re: /^\s*mindmap\b/i, kind: "mindmap" },
  { re: /^\s*timeline\b/i, kind: "timeline" },
  { re: /^\s*quadrantChart\b/i, kind: "quadrant" },
  { re: /^\s*requirementDiagram\b/i, kind: "requirement" },
  { re: /^\s*gitGraph\b/i, kind: "git" },
];

/**
 * mermaid 源码里出现这些指令就**不渲染**（保持代码块）。
 *
 * 这些是 mermaid 里能**加载外部资源或执行代码**的入口：
 *   - `%%{init: ...}%%` 指令块可以改配置（部分版本能改安全级别）；
 *   - `click ... href` 可以生成可点击链接（配合 `javascript:` 就是钓鱼入口）；
 *   - `linkStyle` / `classDef` 里能塞 URL。
 *
 * ⚠️ 这只是**纵深防御的第一层**，不是唯一防线：
 * 渲染时仍然开 `securityLevel: "strict"`，并对产物再 sanitize 一次。
 * 单靠字符串黑名单永远会漏——所以不能只靠它。
 */
const DANGEROUS_PATTERNS: Array<{ re: RegExp; why: string }> = [
  { re: /%%\{/, why: "init 指令块能改渲染配置" },
  { re: /\bclick\s+\S+\s+(href|call)/i, why: "click 能生成可点击链接" },
  { re: /\bjavascript:/i, why: "javascript: 协议" },
  { re: /\bdata:text\/html/i, why: "data:text/html 载荷" },
];

export type MermaidCheck =
  | { ok: true; kind: DiagramKind }
  | { ok: false; reason: string };

/**
 * 判断一段代码块内容能不能当作 mermaid 图渲染。
 *
 * @param source 代码块里的原始文本（Markdown 里的 ```mermaid ... ``` 之间的部分）
 */
export function checkMermaidSource(source: string): MermaidCheck {
  const text = source.trim();
  if (!text) return { ok: false, reason: "空内容" };

  const lead = DIAGRAM_LEADS.find((d) => d.re.test(text));
  const kind: DiagramKind | null = lead ? lead.kind : null;

  if (!kind) {
    // 白名单外的图：正常降级成代码块显示，这不叫错误。
    // reason 只给日志 / 调试看，界面上一律当普通代码块。
    return { ok: false, reason: "不是白名单内的图类型" };
  }

  for (const { re, why } of DANGEROUS_PATTERNS) {
    if (re.test(text)) return { ok: false, reason: `包含不支持的指令（${why}）` };
  }

  return { ok: true, kind };
}

/**
 * 流式场景的判断：这段源码**看起来写完了没有**。
 *
 * 为什么需要它：回答是逐字到达的，`graph TD;\n  A-->` 这种半截语法交给
 * `mermaid.render()` 会直接抛错。若每帧都尝试，用户会看到一连串报错 / 闪烁。
 *
 * 做法**故意保守**（宁可晚一帧渲染，也不要闪错）：
 *   1. 至少要有两行（只有一行 `graph TD` 什么都没画）；
 *   2. 括号 / 引号必须成对——半截的 `["节点` 一定还没写完；
 *   3. 最后一行不能以 `-->` / `---` / `->>` 这类**连接符**结尾
 *      （单独一个箭头说明目标节点还没写出来）。
 *
 * 这是启发式，不是完整语法分析：写完了但语法错的，交给 `mermaid.parse()` 兜底。
 */
export function looksComplete(source: string): boolean {
  const text = source.trim();
  if (!text) return false;

  const lines = text.split("\n").filter((l) => l.trim());
  if (lines.length < 2) return false;

  // 括号 / 引号必须成对（简单计数即可：mermaid 语法里不会出现需要转义的嵌套）
  const pairs: Array<[string, string]> = [
    ["(", ")"],
    ["[", "]"],
    ["{", "}"],
    ['"', '"'],
  ];
  for (const [open, close] of pairs) {
    const nOpen = text.split(open).length - 1;
    const nClose = text.split(close).length - 1;
    if (nOpen !== nClose) return false;
  }

  // 最后一行不能停在连接符上
  const last = lines[lines.length - 1]!.trim();
  return !/(-->|---|==>|->>|-->>|\.->|--x|--o)\s*$/.test(last);
}

/**
 * 把 mermaid 渲染出来的 SVG 再过一遍白名单清理。
 *
 * ## 为什么 `securityLevel: "strict"` 之外还要这一步
 *
 * `strict` 是 mermaid 自己的开关，它负责不执行脚本、不放 `javascript:` 链接。
 * 但它**不负责**把产物里的 `<foreignObject>`（可嵌任意 HTML）等元素去掉，
 * 也不保证以后版本行为不变。模型输出是不可信输入，这里按「反正要再过一次」处理。
 *
 * 做法很保守：**只删不认的元素和属性**，不改结构。删掉的东西：
 *   - `<script>` / `<iframe>` / `<object>` / `<embed>`；
 *   - 任何以 `on` 开头的事件属性（`onclick` / `onload` …）；
 *   - `href` / `xlink:href` 的值里带 `javascript:` 的。
 *
 * 在**浏览器 DOM** 里做（不是字符串正则）：解析成 DOM 后按节点删，
 * 比正则可靠得多，也不会误伤 SVG 里的文本内容。
 *
 * ## 🚨 `<foreignObject>` 必须「剥壳」，不能整个删（2026-12-07 线上故障）
 *
 * 这个元素**承载着节点文字**：mermaid 在 `htmlLabels` 生效时把标签包成
 * `<foreignObject><div><span class="nodeLabel"><p>开始</p></span></div></foreignObject>`。
 * 原来把它直接 `remove()`，**壳和字一起没了**——用户看到方框、箭头、布局全对，
 * 框里一个字都没有（线上真实反馈，流程图 / 类图 / 状态图 / ER 图全中，
 * 时序图和饼图因为用原生 `<text>` 才正常）。
 *
 * 现在改成：**删掉 foreignObject 这个容器，但把里面的文字提出来**，
 * 转成 SVG 原生 `<text>` 放回原位。这样：
 *   - 安全上等价于删掉 foreignObject（HTML 容器不在了，只剩纯文本）；
 *   - 文字不丢，而且不再依赖 mermaid 的 `htmlLabels` 配置是否生效
 *     （jsDelivr `+esm` 构建里这个配置**读得出来但不生效**，见
 *     `MERMAID_CDN_SOURCES` 的注释——所以这层剥壳是必需的兜底，不是可选项）。
 */
export function sanitizeSvgElement(svg: Element): Element {
  const BANNED = new Set(["SCRIPT", "IFRAME", "OBJECT", "EMBED"]);

  /**
   * 把一个 `<foreignObject>` 换成一个 `<text>`：取它内部的纯文本，按位置塞回去。
   *
   * 取文字用 `textContent` 而不是 `innerHTML`：**只要文字，不要任何标签**，
   * 这本身就完成了「去 HTML 化」。字体继承 SVG 根上的 `#id{font-family:...}`，
   * 所以不额外写 font-family（写了反而可能和主题的 `[data-look]` 规则打架）。
   */
  const unwrapForeignObject = (el: Element): void => {
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    const doc = el.ownerDocument;
    if (!doc) {
      el.remove();
      return;
    }
    const g = el.parentElement;
    // 位置：foreignObject 自己没坐标时，退到父 <g> 上的 transform（mermaid 把
    // translate 写在包着 label 的 <g> 上，foreignObject 是它的子节点）
    const transform = el.getAttribute("transform") ?? g?.getAttribute("transform") ?? "";
    const t = doc.createElementNS("http://www.w3.org/2000/svg", "text");
    t.setAttribute("dominant-baseline", "middle");
    t.setAttribute("text-anchor", "middle");
    // 居中对齐：mermaid 的 label 容器里，文字是水平居中的；不带 transform 时靠 x/y 居中
    if (transform) t.setAttribute("transform", transform);
    t.textContent = text;
    el.replaceWith(t);
  };

  const walk = (el: Element): void => {
    for (const child of Array.from(el.children)) {
      const tag = child.tagName.toUpperCase();
      if (tag === "FOREIGNOBJECT") {
        unwrapForeignObject(child);
        continue;
      }
      if (BANNED.has(tag)) {
        child.remove();
        continue;
      }
      walk(child);
    }
    // 属性清理放在遍历之后（先删元素能少走一遍属性）
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) el.removeAttribute(attr.name);
      if ((name === "href" || name === "xlink:href") && /javascript:/i.test(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
  };

  walk(svg);
  return svg;
}

/* ------------------------------------------------------------------ */
/* 6. CDN 加载参数（2026-12-06）                                        */
/* ------------------------------------------------------------------ */

/**
 * CDN 上的 mermaid 版本。**必须和 `package.json` 里的版本一致**
 * （`tests/chat-mermaid.test.ts` 有一条用例钉住这个值）。
 *
 * 为什么钉死版本：`mermaid@12` 之间的配置项有过改名，飘着 `@12` 迟早踩到不兼容。
 * jsDelivr 的 URL 带上精确版本就是不可变的，可以放心用它的长缓存。
 *
 * ## 为什么这些放这里而不是 `MermaidBlock.tsx`
 *
 * 和 `checkMermaidSource` 一样的理由：`.tsx` 不能被 `node --experimental-strip-types`
 * 直接 import，放那边就测不了「版本有没有和 package.json 走偏」。
 */
export const MERMAID_VERSION = "12.4.1";

/**
 * 加载源，**按顺序尝试**。
 *
 * ## 🚨 首选 `dist/` 而不是 `+esm`（2026-12-07 实测改）
 *
 * 同一个 mermaid 12.4.1、同一句 `initialize({ htmlLabels: false })`：
 *
 * | 加载方式 | `getConfig().htmlLabels` | render 出的标签 |
 * | --- | --- | --- |
 * | `dist/mermaid.esm.min.mjs` | `false` | **原生 `<text>`** ✅ |
 * | `+esm`（jsDelivr 转译构建） | `false` | **`<foreignObject>`** ❌ |
 *
 * 也就是说 `+esm` 这个构建**读得出配置、但渲染时不认它**。图表文字因此
 * 一直被包在 `foreignObject` 里，再被 sanitize 剥掉——**线上「方框里没文字」
 * 的根因就是这个源**。换成 `dist/` 的 ESM 入口后标签走原生 `<text>`。
 *
 * `+esm` 保留作最后兜底：它是自包含产物（依赖已转成绝对 URL），
 * 在 `dist/` 拉了但 chunk 解析失败的情况下至少还有东西可用。注意即使落到
 * `+esm`，`sanitizeSvgElement()` 的「剥壳保留文字」也能兜住文字，不会白框。
 *
 * ## 为什么要有「多个源」而不是只写 jsDelivr
 *
 * 实测（2026-12-06，手机 proot 环境）：
 *
 * | 域 | 结果 |
 * | --- | --- |
 * | `cdn.jsdelivr.net` | **连接被重置（curl code=000），连试 3 次全失败** |
 * | `fastly.jsdelivr.net` | 200，稳定 |
 *
 * 也就是说「只用 cdn.jsdelivr.net」在某些网络下**就是加载失败**。
 * 用户那边的「Edge 加载失败」很可能也有这一层原因。
 *
 * 顺序：fastly 的 `dist/` → cdn 的 `dist/` → fastly 的 `+esm` → cdn 的 `+esm`。
 * `dist/` 入口内部用相对路径引自己的 chunk，浏览器会以该 URL 为 base 解析，
 * 所以 chunk 请求也落在同一个 CDN 域上，不需要额外配置。
 */
export const MERMAID_CDN_SOURCES = [
  `https://fastly.jsdelivr.net/npm/mermaid@${MERMAID_VERSION}/dist/mermaid.esm.min.mjs`,
  `https://cdn.jsdelivr.net/npm/mermaid@${MERMAID_VERSION}/dist/mermaid.esm.min.mjs`,
  `https://fastly.jsdelivr.net/npm/mermaid@${MERMAID_VERSION}/+esm`,
  `https://cdn.jsdelivr.net/npm/mermaid@${MERMAID_VERSION}/+esm`,
] as const;

/** 主源（兼容旧引用；实际加载会走 `MERMAID_CDN_SOURCES` 逐个回退） */
export const MERMAID_CDN_URL = MERMAID_CDN_SOURCES[0];
