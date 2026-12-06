"use client";

import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
// KaTeX 的样式（公式排版 + 数学字体）。**必须引**：只跑 rehype-katex 不引样式，
// 得到的是结构正确但完全没字体、上下标错位的「公式骨架」。
// 走 npm 包自带的 CSS 而不是 CDN：站内部署、离线可用、也不给外部多一个依赖点。
import "katex/dist/katex.min.css";
// 只从门面取，不碰 markdownPipeline 的内部实现（见那边的 markdownRenderer 注释）
import { markdownRenderer } from "./markdownPipeline";
import { MermaidBlock } from "./MermaidBlock";

/**
 * 对话气泡里的 **Markdown 渲染 + 代码高亮**（TECH-DEBT E1）。
 *
 * ## 只渲染 assistant 的消息
 *
 * 用户自己的输入**一律按纯文本**渲染（`ChatClient` 里直接 `{text}`）。
 * 理由不是性能，是正确性：用户发 `*星号*`、`# 井号`、`2*3*4` 时，
 * 被当 Markdown 解析会莫名其妙变成斜体 / 标题 / 乱排——
 * 「我打的是什么，显示的就是什么」是输入框的底线。
 *
 * ## 安全：AST 渲染 + sanitize，**没有** `dangerouslySetInnerHTML`
 *
 * 模型输出是**不可信输入**（可能被提示词注入，也可能上游被投毒）。
 * 最常见的错法是「markdown 库转 HTML 字符串 → `dangerouslySetInnerHTML`」，
 * 那样 `<img onerror=...>`、`<script>`、`<iframe>` 全部能执行。
 *
 * 这里三道防线：
 *   1. `react-markdown` **不生成 HTML 字符串**，它把 Markdown 解析成 HAST 后直接产出
 *      React 元素——标签名只能来自下面这张映射表；源文里的原始 HTML 默认就被忽略
 *      （没开 `rehype-raw`），这里再显式 `skipHtml` 一次；
 *   2. `rehype-sanitize` 按白名单过一遍 HAST：危险标签、`on*` 事件属性、
 *      `javascript:` 协议的链接全部剥掉；
 *   3. `rehype-highlight` **在 sanitize 之后**跑（见下面的顺序说明）。
 *
 * 本文件**不允许**出现 `dangerouslySetInnerHTML`。以后要加数学公式之类的扩展，
 * 也只能加 rehype 插件（仍在 AST 层），不能改成「拼 HTML 字符串」。
 *
 * ## 管线顺序：sanitize **先**、highlight **后**
 *
 * ```
 * markdown → remark-parse → (rehype) → sanitize（白名单）→ highlight（上色）→ React
 * ```
 *
 * 为什么不是反过来：
 *   - highlight 在 sanitize 之后跑，它生成的 `hljs-*` 类名**已经过白名单审查**，
 *     不会被删，高亮一定生效；
 *   - 反过来（highlight 先、sanitize 后）就得让 sanitize 同时放行 `hljs-*`，
 *     而**必须真的配**，否则类名被静默洗掉——「装了但没效果」。
 *
 * 这两种顺序都有各自的坑，所以我们**两条都做**：
 *   ① 顺序是 sanitize → highlight；
 *   ② 即使顺序被以后的人改坏，白名单（`markdownRenderer.rehypePlugins` 里的 sanitize 那一步）
 *      也已经放行 `hljs` / `hljs-*` / `language-*`，不会静默吃掉。
 * `tests/chat-sse.test.ts` 里有两条用例分别钉住「sanitize 后 highlight 生效」
 * 和「highlight 后 sanitize 也不洗掉」。
 *
 * ## 代码高亮的具体做法
 *
 * - `rehype-highlight@7`（底层 `lowlight` / `highlight.js@11`，约 40 种 common 语言）；
 * - **没标语言的代码块不猜**（`detect: false`）：`highlightAuto` 在中文注释 / 短片段上
 *   经常认成别的语言，颜色是乱的。宁可纯等宽，也不要「高亮成乱码」；
 * - **单块 > 4KB 跳过高亮**（`shouldSkipHighlight`）：流式时尾部代码块每帧重解析，
 *   长块会掉帧。跳过的块套 `no-highlight`，`rehype-highlight` 原样跳过；
 * - 主题 CSS 是 `highlightCss`（`styles.ts`），token 颜色照抄 GitHub 浅色主题，
 *   和站内 `#1f2328` / `#f6f8fa` 一套配色。
 *
 * ## 流式时的代价（A4 之后才准上）
 *
 * 每来一段增量都要**全量重解析**一次 Markdown + 重新高亮。A4 之前每个 token 解析一次
 * = 卡死；A4 之后每帧最多一次、而且只有最后一条气泡在变（外面 `MessageBubble` 是 `memo`），
 * 代价可控。再加上 `markdownRenderer.maxSourceChars` / 内部的大代码块阈值两道上限兜底。
 */

/**
 * 插件列表**直接引用门面上的冻结实例**，不在这里再算一遍。
 *
 * 以前这里是一份手工维护的列表，靠注释约定「和测试管线保持一致」——
 * 那种约定一定会走偏：改了组件忘改测试，测试绿而线上坏（反过来更糟）。
 * 现在两边引用同一个对象，结构上不可能不一致。
 */
const REHYDE_PLUGINS = markdownRenderer.rehypePlugins;

/** 细调标签：只给需要附加属性的标签做映射，其余用默认渲染 */
const components: Components = {
  /**
   * 链接：外链一律新标签页 + 断开 opener。
   *
   * `href` 已经过 sanitize（`javascript:` / `data:` 会被剥成空）；
   * 这里只决定「在哪打开」。`nofollow` 是因为链接内容是模型生成的，不该给它投票权。
   */
  a({ href, children }) {
    const external = typeof href === "string" && /^(https?:)?\/\//i.test(href);
    return (
      <a href={href} {...(external ? { target: "_blank", rel: "noopener noreferrer nofollow" } : {})}>
        {children}
      </a>
    );
  },
};

/** 人看的语言名：`js` → `JavaScript`，没有映射就用原样（小写） */
const LANG_LABEL: Record<string, string> = {
  js: "JavaScript",
  javascript: "JavaScript",
  ts: "TypeScript",
  typescript: "TypeScript",
  py: "Python",
  python: "Python",
  sh: "Shell",
  bash: "Bash",
  zsh: "Zsh",
  json: "JSON",
  jsonc: "JSON",
  html: "HTML",
  xml: "XML",
  css: "CSS",
  scss: "SCSS",
  sql: "SQL",
  go: "Go",
  golang: "Go",
  rust: "Rust",
  rs: "Rust",
  java: "Java",
  kt: "Kotlin",
  kotlin: "Kotlin",
  c: "C",
  cpp: "C++",
  "c++": "C++",
  cs: "C#",
  csharp: "C#",
  rb: "Ruby",
  ruby: "Ruby",
  yml: "YAML",
  yaml: "YAML",
  md: "Markdown",
  markdown: "Markdown",
  diff: "Diff",
  ini: "INI",
  toml: "TOML",
  dockerfile: "Dockerfile",
  vue: "Vue",
};

/**
 * 从 `<pre>` 下的 `<code>` 里读出语言标记，给人看的标签。
 *
 * 返回空串表示「没标语言 / 标了不认识的语言」——**那时不显示右上角的角标**，
 * 因为标一个错的语言名比不标更误导。
 */
export function langLabelFrom(className: unknown): string {
  if (!Array.isArray(className)) return "";
  for (const raw of className) {
    const v = String(raw);
    if (v.startsWith("language-")) {
      const name = v.slice("language-".length).toLowerCase();
      if (!name) return "";
      return LANG_LABEL[name] ?? name.slice(0, 12);
    }
  }
  return "";
}

/**
 * 代码块的一层包装：右上角标语言名，`pre` 本身可横向滚动（样式在 `styles.ts`）。
 *
 * `react-markdown` 会把 ``` 围栏渲染成 `<pre><code class="language-xxx">`，
 * 这里拿到的是**已经过 sanitize + highlight 之后**的 children，
 * 所以可以直接从 `code` 的 className 里读到语言（highlight 不会删 `language-*`）。
 *
 * 如果读不出语言就不渲染角标——宁可简单一点，也不要标错。
 */
function makePre(streaming: boolean) {
  return function preWithLang(props: React.HTMLAttributes<HTMLPreElement>) {
  const { children, ...rest } = props;
  const label = readLangLabel(children);

  /*
   * mermaid 块拦截（2026-12-06）。
   *
   * 只拦「语言标记是 mermaid」的代码块，且**只拦我们支持的两种图**——
   * `MermaidBlock` 内部会再判一次，判断不出来就安静地当普通代码块显示。
   * 这里先取源码：`react-markdown` 把围栏内容放进 `<code>` 的 children。
   */
  if (label.toLowerCase() === "mermaid") {
    const src = readCodeText(children);
    if (src) return <MermaidBlock source={src} streaming={streaming} />;
  }

  return (
    <pre {...rest} data-lang={label || undefined}>
      {label && <span className="ch-code-lang">{label}</span>}
      {children}
    </pre>
  );
  };
}

/** 把 `<pre><code>` 里的纯文本取出来（高亮之后是元素树，需要递归拼） */
function readCodeText(node: React.ReactNode): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(readCodeText).join("");
  if (node && typeof node === "object" && "props" in node) {
    const props = (node as { props?: { children?: React.ReactNode } }).props;
    return readCodeText(props?.children);
  }
  return "";
}

/** 从 `<pre>` 的 children 里找出那个 `<code>` 的语言标签 */
function readLangLabel(children: React.ReactNode): string {
  const list = Array.isArray(children) ? children : [children];
  for (const c of list) {
    if (c && typeof c === "object" && "props" in c) {
      const p = (c as { props?: { className?: unknown } }).props;
      const label = langLabelFrom(p?.className);
      if (label) return label;
    }
  }
  return "";
}

/*
 * 带代码块包装的组件表。**按 streaming 缓存两份**：
 * 每帧新建对象会让 react-markdown 认为组件变了、整棵树重渲染。
 */
const preFinal = makePre(false);
const preStreaming = makePre(true);
const componentsFinal: Components = { ...components, pre: preFinal };
const componentsStreaming: Components = { ...components, pre: preStreaming };

/**
 * ⚠️ `remarkPlugins` / `rehypePlugins` **必须是模块级常量**，不能写成内联数组字面量。
 *
 * 这一条直接决定流式是否流畅（2026-12-05 用户反馈「一下子全爆出来」时查出来的）：
 * `react-markdown` 每次 render 都会拿这份 props 去构建 pipeline。写成
 * `remarkPlugins={[remarkGfm]}` 的话**每次 render 都是新数组引用**，
 * react-markdown 里按依赖判断的 memo 全部失效，于是每帧都重建整条 unified 管线、
 * 重新解析整段 Markdown、重新跑一遍 highlight。实测每帧 5–7ms，
 * 带代码块时 32ms（`/tmp` 下的 benchmark，见 HISTORY.md）——一帧 16ms 的预算被吃光，
 * 浏览器只能隔几帧才画一次，看起来就是「憋一大段一起蹦出来」。
 *
 * 常量之后引用稳定，前面的历史气泡和未变化的片段不会被反复重建。
 */
// 也来自门面（单一来源），见上面 REHYDE_PLUGINS 的注释。
const REMARK_PLUGIN_LIST = markdownRenderer.remarkPlugins;

/**
 * Markdown 气泡内容。
 *
 * `memo`：流式时只有最后一条在变，前面的气泡由 `MessageBubble` 的 memo 挡住；
 * 这一层再 memo 一次，挡住「同一条内容因为父组件别的状态变化而被重新解析」的情况
 * ——Markdown 解析 + 高亮都不便宜，没必要为一次滚动重跑。
 */
function MarkdownImpl({ source, streaming = false }: { source: string; streaming?: boolean }) {
  // 超长：退回纯文本。用 `pre-wrap` 的 div，保住换行和空白
  if (source.length > markdownRenderer.maxSourceChars) {
    return <div className="ch-plaintext">{source}</div>;
  }

  /*
   * 流式时把「已经写完的部分」和「正在长的那一块」拆开（2026-12-05 加）。
   *
   * 为什么：流式每帧都要重渲染，如果每次把**整段**交给 react-markdown，
   * 解析成本随字数线性增长——4000 字实测 6ms/帧、带代码块 32ms/帧，
   * 一帧只有 16ms，于是浏览器隔好几帧才画一次，肉眼看就是「憋一大段突然蹦出来」。
   *
   * 拆法：找到**最后一个空行**（Markdown 的块级分隔符），它之前的全部内容
   * 已经定型，交给 Markdown 正常解析；之后的残块（可能是个没写完的代码块、
   * 半张表格）先按纯文本显示。等它被空行收尾后自然并入前面，重新排版一次。
   *
   * 这样每帧真正重新解析的只有「最后那一块」，长度有界，帧耗时基本恒定。
   *
   * 代价：最后那一块在写完前是**不带样式**的纯文本。这比整页卡顿好得多，
   * 而且用户看到的字一个不少、顺序也对。
   */
  let settled = source;
  let tail = "";
  if (streaming) {
    const cut = source.lastIndexOf("\n\n");
    if (cut > 0) {
      settled = source.slice(0, cut + 2);
      tail = source.slice(cut + 2);
    }
  }

  return (
    <div className="ch-md">
      <Settled final={!streaming} source={settled} />
      {tail && <div className="ch-plaintext ch-stream-tail">{tail}</div>}
    </div>
  );
}

/**
 * 已定型的那段 Markdown。**单独一个 memo 组件**是关键：
 * 父组件每帧变的是 `tail`（和一直变长的 `settled`），但这个 memo 只有在
 * `source` 真的变了才重渲染——而 `source` 只在遇到空行时才变一次，
 * 不是每帧都变。这就是「帧耗时保持恒定」的落地点。
 */
const Settled = memo(function SettledImpl({ source, final }: { source: string; final: boolean }) {
  void final;
  return (
    <ReactMarkdown
      // 顺序：先 sanitize（白名单），再跳过超大块，最后 highlight（上色）。
      // 见文件头「管线顺序」；`buildHastPipeline()` 用的是同一组插件。
      rehypePlugins={REHYDE_PLUGINS}
      // 和测试管线一致：GFM 表格 / 删除线 / 自动链接
      remarkPlugins={REMARK_PLUGIN_LIST}
      components={final ? componentsFinal : componentsStreaming}
      // 源文里的原始 HTML 直接丢弃，不解析、不显示
      skipHtml
    >
      {/*
        单行 `$$...$$` 先规整成块级写法（`$$` 各自独占一行），
        否则会被当成行内公式、不居中。见 `markdownRenderer.normalize`。
        这层处理是纯字符串操作，不涉及 HTML，不增加任何 XSS 面。
      */}
      {markdownRenderer.normalize(source)}
    </ReactMarkdown>
  );
});

export const Markdown = memo(MarkdownImpl);
