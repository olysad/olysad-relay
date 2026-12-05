/**
 * Markdown 渲染的**管线与安全配置**（纯 `.ts`，不依赖 React / JSX / DOM）。
 *
 * ## 为什么单独一个 `.ts` 文件而不是留在 `Markdown.tsx` 里
 *
 * `tests/chat-sse.test.ts` 用 `node --experimental-strip-types` 直接跑，这个模式**不支持
 * `.tsx`**（会报 `ERR_UNKNOWN_FILE_EXTENSION`）。而安全接线（sanitize 白名单有没有把
 * `hljs-*` 洗掉、插件顺序对不对、大代码块有没有跳过高亮）恰恰是最该被测试钉住的，
 * 所以把它们放在这个纯 TS 模块里，`Markdown.tsx` 只做「把管线接到 React 上」。
 *
 * 测试和组件共用同一份 `markdownPipeline()`——不存在两份配置走偏的可能。
 */
import { unified } from "unified";
import rehypeHighlight from "rehype-highlight";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import type { Options as SanitizeSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";

/**
 * 超过这么多字符就不走 Markdown，退回纯文本。
 *
 * 单条消息上限是 `chatLimits.MESSAGE_MAX_CHARS`（20 万），真要解析也不是不行，
 * 但一帧内的解析 + diff 会明显卡顿；到这个量级排版价值远低于「能立刻读到」。
 */
export const MAX_MARKDOWN_CHARS = 20_000;

/**
 * **单个代码块**超过这么多字符就跳过语法高亮，直接按纯文本显示。
 *
 * 为什么单独一道阈值（不复用 `MAX_MARKDOWN_CHARS`）：
 *   - 流式时回答的**尾部**每帧都会重解析，而尾部常常是一个正在长大的代码块；
 *     highlight.js 对几 KB 代码解析一次是毫秒级，但一帧一次叠加 Markdown 解析，
 *     长代码块仍会掉帧；
 *   - 4KB ≈ 一屏半，超过它的块作者也不会逐行盯着看；
 *   - 这是有意的取舍：宁可超长代码没有颜色，也不要整页卡。
 *
 * 跳过方式是套上 `no-highlight` 类——`rehype-highlight` 见到它会原样跳过
 * （内部 `language()` 返回 false）。
 */
export const MAX_HIGHLIGHT_CODE_CHARS = 4096;

/**
 * 允许保留下来的类名模式：高亮的 `hljs` / `hljs-*`、代码块语言标记 `language-*`、跳过标记。
 *
 * 用**正则**而不是判断函数：`hast-util-sanitize` 的类型只允许
 * `[属性名, ...(字符串 | 数字 | RegExp | ...)]`，函数虽然运行时可用但要 `as` 掉整个
 * schema 的类型——不划算。正则同样能表达「只放行这几个前缀」，一眼看得出放宽了多少。
 *
 * `language-*` 放行是因为 `rehype-highlight` 靠它识别语言，`react-markdown`
 * 也会把围栏的 `lang` 转成 `language-xxx`；不放行的话连语言标记都没了。
 */
export const ALLOWED_CLASS_PATTERN = /^(hljs|hljs-[\w-]+|language-[\w+#.-]+|no-highlight|nohighlight)$/;

/** 判某个类名是否允许（和上面正则同一套规则，测试与调试用） */
export function isAllowedClassName(value: unknown): boolean {
  return typeof value === "string" && ALLOWED_CLASS_PATTERN.test(value);
}

/**
 * 构造给 `rehype-sanitize` 用的 schema。
 *
 * 在默认 schema 上只做三件事：
 *   1. 去掉 `input`（任务列表的 checkbox 会渲染成真复选框，聊天里既不能点又误导人）；
 *   2. **给 `code` / `span` / `pre` 放行 `hljs*` / `language-*` 类名**——见下面的大坑；
 *   3. 其余照默认（危险标签、`on*` 事件属性、`javascript:` 链接仍然被剥掉）。
 *
 * ## ⚠️ 最容易静默失败的接线点
 *
 * `hast-util-sanitize` 的默认 schema 里 `className` 只允许少数固定模式。
 * `rehype-highlight` 给 `<code>` 加的 `hljs`、给 `<span>` 加的 `hljs-keyword` 等类
 * **会被默认 schema 全部删掉**：插件跑了、`<span>` 也生成了，但没有任何类名 →
 * 主题 CSS 一条都匹配不上 → 表现为「装了但没效果」，**不报任何错**。
 *
 * 所以这里对这三个标签放行 `hljs*` / `language-*`，而不是放开成「任意 className」
 * ——那等于给样式注入开口子。
 *
 * ⚠️ **绝对不要**为了「支持内嵌 HTML」放宽 `tagNames` 或打开 `rehype-raw`——那正是 XSS 入口。
 */
export function buildSanitizeSchema(): SanitizeSchema {
  const tagNames = (defaultSchema.tagNames ?? []).filter((t) => t !== "input");
  // `[属性名, ...允许的值]`；值是正则时按「逐个类名匹配」处理
  const classNameRule: [string, RegExp] = ["className", ALLOWED_CLASS_PATTERN];

  return {
    ...defaultSchema,
    tagNames,
    attributes: {
      ...defaultSchema.attributes,
      // 只对这些标签放行类名
      code: [...(defaultSchema.attributes?.code ?? []), classNameRule],
      span: [...(defaultSchema.attributes?.span ?? []), classNameRule],
      pre: [...(defaultSchema.attributes?.pre ?? []), classNameRule],
    },
  };
}

/**
 * 高亮插件选项（**只**用这两个开关，其余保持默认）：
 *
 * - `detect: false` —— **没标语言的代码块不猜**。`highlightAuto` 在中文注释 / 短片段上
 *   经常认成别的语言，出来的颜色是乱的；要求里明确写了「不要高亮成乱码」。
 *   只认 ```js 这种 `language-xxx` 类名。
 * - `languages` 用默认的 `common`（约 40 种常见语言，含 js/ts/py/go/rust/java/
 *   bash/json/yaml/html/css/sql 等对话里真会出现的），不注册全部 190 种。
 *
 * 类名前缀保持默认 `hljs-`（主题 CSS 就是按它写的）。
 */
export const HIGHLIGHT_OPTIONS = { detect: false } as const;

/**
 * 这个代码块要不要跳过语法高亮（超过 `MAX_HIGHLIGHT_CODE_CHARS` 就跳过）。
 *
 * 单独一个函数：测试能直接钉住阈值行为，遍历逻辑也一眼可读。
 */
export function shouldSkipHighlight(code: string): boolean {
  return code.length > MAX_HIGHLIGHT_CODE_CHARS;
}

/**
 * 给超长代码块套上 `no-highlight` 的 rehype 插件：`rehype-highlight` 见到这个类原样跳过。
 *
 * 直接改共享的 HAST 节点（插件之间共享同一棵树），不生成任何 HTML 字符串。
 * 自己手写遍历而不是引 `unist-util-visit`：逻辑只有一个双层循环，
 * 少一个依赖就少一份要同步维护的东西。
 */
export function rehypeSkipLargeCode() {
  return (tree: unknown) => {
    const walk = (node: unknown) => {
      if (typeof node !== "object" || node === null) return;
      const n = node as {
        type?: string;
        tagName?: string;
        properties?: { className?: unknown };
        children?: unknown[];
      };
      if (n.type === "element" && n.tagName === "code" && n.properties) {
        // 代码块文本 = 子节点里所有 text 节点拼起来
        const text = (n.children ?? [])
          .map((c) => {
            const ch = c as { type?: string; value?: string };
            return ch.type === "text" && typeof ch.value === "string" ? ch.value : "";
          })
          .join("");
        if (shouldSkipHighlight(text)) {
          const classes = Array.isArray(n.properties.className) ? n.properties.className : [];
          n.properties.className = ["no-highlight", ...classes];
        }
      }
      for (const c of n.children ?? []) walk(c);
    };
    walk(tree);
  };
}

/**
 * 三条插件**按这个顺序**跑（顺序有意义，改之前先读这里）：
 *
 * ```
 * markdown → remark-parse → (rehype) → sanitize（白名单）→ 跳过超大块 → highlight（上色）
 * ```
 *
 * 为什么 sanitize 在前、highlight 在后：
 *   - highlight 生成的 `hljs-*` 类名是**最后一步**加的，不用再过一遍白名单；
 *   - 反过来（highlight 先、sanitize 后）就必须靠白名单放行 hljs-*，**而且必须真的配**，
 *     否则类名被静默洗掉。
 *
 * 我们**两条都做**：顺序是 sanitize → highlight，同时白名单也放行 `hljs-*`。
 * 这样即使以后有人把顺序改坏，高亮也**不会静默失效**，最多是多过一遍白名单。
 * `tests/chat-sse.test.ts` 两条用例分别钉住这两个方向。
 */
export function markdownPipeline() {
  return unified()
    // 和 react-markdown 内部一致：mdast → hast；原始 HTML 不解析（等同 skipHtml）
    .use(remarkParse)
    // GFM：表格、删除线、自动链接。对话里最常见的就是表格——没有它，
    // 模型给的 Markdown 表格会变成一行 `| a | b |` 的纯文本，排得乱七八糟。
    // 任务列表的 checkbox 由 sanitize 白名单去掉 `input`（见 buildSanitizeSchema）。
    .use(remarkGfm)
    .use(remarkRehype, { allowDangerousHtml: false })
    .use(rehypeSanitize, buildSanitizeSchema())
    .use(rehypeSkipLargeCode)
    .use(rehypeHighlight, HIGHLIGHT_OPTIONS);
}

/** 一段 Markdown → 清洗 + 高亮之后的 HAST 根节点（测试入口） */
export function renderHast(markdown: string): unknown {
  return markdownPipeline().runSync(markdownPipeline().parse(markdown));
}

/**
 * 收集 HAST 里所有 `className`（测试与调试用）。
 *
 * 返回扁平的字符串数组，便于断言「hljs class 还在不在」。
 */
export function collectClassNames(tree: unknown): string[] {
  const out: string[] = [];
  const walk = (node: unknown) => {
    if (typeof node !== "object" || node === null) return;
    const n = node as { properties?: { className?: unknown }; children?: unknown[] };
    const cls = n.properties?.className;
    if (Array.isArray(cls)) for (const c of cls) out.push(String(c));
    for (const c of n.children ?? []) walk(c);
  };
  walk(tree);
  return out;
}
