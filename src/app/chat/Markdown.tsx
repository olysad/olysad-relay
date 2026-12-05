"use client";

import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import rehypeSanitize from "rehype-sanitize";
import type { PluggableList } from "unified";
import {
  HIGHLIGHT_OPTIONS,
  MAX_MARKDOWN_CHARS,
  buildSanitizeSchema,
  rehypeSkipLargeCode,
} from "./markdownPipeline";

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
 *   ② 即使顺序被以后的人改坏，白名单（`markdownConfig.buildSanitizeSchema`）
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
 * 代价可控。再加上 `MAX_MARKDOWN_CHARS` / `MAX_HIGHLIGHT_CODE_CHARS` 两道上限兜底。
 */

/** sanitize 白名单只构造一次（每次渲染重建 schema 是纯浪费） */
const sanitizeSchema = buildSanitizeSchema();

/**
 * 组件与测试管线**共用**的 rehype 插件列表。
 *
 * 顺序是有意义的（见文件头）：先 sanitize 白名单 → 再跳过超大代码块 → 最后上色。
 * 单独抽成常量，是因为 `renderHast()` 无法复用组件的 JSX，只能复用这份配置；
 * 两处各写一份迟早会走偏。
 */
const SANITIZE_HIGHLIGHT_PLUGINS: PluggableList = [
  // 顺序：白名单 → 跳过超大块 → 上色。理由见 markdownPipeline.ts 的 markdownPipeline()
  [rehypeSanitize, sanitizeSchema],
  rehypeSkipLargeCode,
  [rehypeHighlight, HIGHLIGHT_OPTIONS],
];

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
function preWithLang(props: React.HTMLAttributes<HTMLPreElement>) {
  const { children, ...rest } = props;
  const label = readLangLabel(children);
  return (
    <pre {...rest} data-lang={label || undefined}>
      {label && <span className="ch-code-lang">{label}</span>}
      {children}
    </pre>
  );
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

const componentsWithCode: Components = { ...components, pre: preWithLang };

/**
 * Markdown 气泡内容。
 *
 * `memo`：流式时只有最后一条在变，前面的气泡由 `MessageBubble` 的 memo 挡住；
 * 这一层再 memo 一次，挡住「同一条内容因为父组件别的状态变化而被重新解析」的情况
 * ——Markdown 解析 + 高亮都不便宜，没必要为一次滚动重跑。
 */
function MarkdownImpl({ source }: { source: string }) {
  // 超长：退回纯文本。用 `pre-wrap` 的 div，保住换行和空白
  if (source.length > MAX_MARKDOWN_CHARS) {
    return <div className="ch-plaintext">{source}</div>;
  }
  return (
    <div className="ch-md">
      <ReactMarkdown
        // 顺序：先 sanitize（白名单），再跳过超大块，最后 highlight（上色）。
        // 见文件头「管线顺序」；`buildHastPipeline()` 用的是同一组插件。
        rehypePlugins={SANITIZE_HIGHLIGHT_PLUGINS}
        // 和测试管线一致：GFM 表格 / 删除线 / 自动链接
        remarkPlugins={[remarkGfm]}
        components={componentsWithCode}
        // 源文里的原始 HTML 直接丢弃，不解析、不显示
        skipHtml
      >
        {source}
      </ReactMarkdown>
    </div>
  );
}

export const Markdown = memo(MarkdownImpl);
