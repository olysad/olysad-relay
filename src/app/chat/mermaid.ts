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
 *   - `<script>` / `<foreignObject>` / `<iframe>` / `<object>` / `<embed>`；
 *   - 任何以 `on` 开头的事件属性（`onclick` / `onload` …）；
 *   - `href` / `xlink:href` 的值里带 `javascript:` 的。
 *
 * 在**浏览器 DOM** 里做（不是字符串正则）：解析成 DOM 后按节点删，
 * 比正则可靠得多，也不会误伤 SVG 里的文本内容。
 */
export function sanitizeSvgElement(svg: Element): Element {
  const BANNED = new Set(["SCRIPT", "FOREIGNOBJECT", "IFRAME", "OBJECT", "EMBED"]);

  const walk = (el: Element): void => {
    for (const child of Array.from(el.children)) {
      if (BANNED.has(child.tagName.toUpperCase())) {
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
 * 加载源，**按顺序尝试**（2026-12-06 实测后改）。
 *
 * ## 为什么要有「多个源」而不是只写 jsDelivr
 *
 * 实测（2026-12-06，手机 proot 环境）：
 *
 * | 源 | 结果 |
 * | --- | --- |
 * | `cdn.jsdelivr.net` | **连接被重置（curl code=000），连试 3 次全失败** |
 * | `fastly.jsdelivr.net` | 200，440KB，稳定 |
 * | `unpkg.com` | 200（但它的 `.mjs` 是十几个相对 chunk，自己解析不了，要交给浏览器） |
 *
 * 也就是说「只用 cdn.jsdelivr.net」在某些网络下**就是加载失败**。
 * 用户那边的「Edge 加载失败」很可能也有这一层原因。
 *
 * 按 fastly 优先：它是 jsDelivr 的备用域名，同样是 `+esm` 自包含产物
 * （依赖已被转成绝对 URL），但实测可达性明显更好。
 */
export const MERMAID_CDN_SOURCES = [
  `https://fastly.jsdelivr.net/npm/mermaid@${MERMAID_VERSION}/+esm`,
  `https://cdn.jsdelivr.net/npm/mermaid@${MERMAID_VERSION}/+esm`,
] as const;

/** 主源（兼容旧引用；实际加载会走 `MERMAID_CDN_SOURCES` 逐个回退） */
export const MERMAID_CDN_URL = MERMAID_CDN_SOURCES[0];
