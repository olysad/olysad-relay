
/* ------------------------------------------------------------------ */
/* 代码块的语言标记（2026-12-06 从 Markdown.tsx 移进来）                */
/* ------------------------------------------------------------------ */
/*
 * ## 为什么放在这个纯 .ts 文件里
 *
 * `langLabelFrom` 原来定义在 `Markdown.tsx`（`.tsx`），而
 * `node --experimental-strip-types` **跑不了 .tsx**，所以它一直没有单测。
 *
 * 结果就是 2026-12-06 那个 bug：它只认数组形态的 `className`，而
 * `react-markdown` 给 React props 的是**空格拼接的字符串**，于是
 * **mermaid 代码块从来没被识别出来过**，用户只看到一块普通代码块，
 * 连「渲染不了」的提示都没有。线上挂了一整天，测试全绿。
 *
 * 挪到能被 Node 直接 import 的地方，测试才钉得住。
 */
/** 人看的语言名：`js` → `JavaScript`，没有映射就用原样（小写） */
export const LANG_LABEL: Record<string, string> = {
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
 *
 * ## ⚠️ 2026-12-06 修的 bug：className 有**两种**形态
 *
 * 这个函数以前只认**数组**（`["hljs", "language-mermaid"]`），因为 HAST 树上
 * `properties.className` 确实是数组——单测跑的也是那条路径。
 *
 * 但 **`react-markdown` 渲染成 React props 时会把数组转成空格拼接的字符串**
 * （`"hljs language-mermaid"`）。于是：
 *
 *   - `!Array.isArray("hljs language-mermaid")` → 直接返回 `""`
 *   - `pre` 组件拿到空 label，**mermaid 代码块永远不会被交给 `MermaidBlock`**
 *   - 用户看到的就是一块普通代码块，**连「渲染不了」的提示都没有**——
 *     因为根本没走到那个组件，而是在这一步就被判成「没标语言」了。
 *
 * 这是「mermaid 渲染不出来」的真正原因（不是包体积、不是 CDN、不是安全策略）。
 * 单测只覆盖 HAST 形态，所以一直是绿的。
 *
 * 现在两种形态都认：数组按元素看，字符串按空白切开看。
 */
export function langLabelFrom(className: unknown): string {
  /*
   * 归一成字符串列表。注意三种输入：
   *   - 数组（HAST / react-markdown 的某些版本）：逐项看
   *   - 字符串（react-markdown 实际给 React props 的形态）：按空白切
   *   - undefined / 其它：没有类名
   */
  let tokens: string[];
  if (Array.isArray(className)) {
    tokens = className.map((v) => String(v));
  } else if (typeof className === "string") {
    tokens = className.split(/\s+/).filter(Boolean);
  } else {
    return "";
  }

  for (const raw of tokens) {
    if (raw.startsWith("language-")) {
      const name = raw.slice("language-".length).toLowerCase();
      if (!name) return "";
      return LANG_LABEL[name] ?? name.slice(0, 12);
    }
  }
  return "";
}
