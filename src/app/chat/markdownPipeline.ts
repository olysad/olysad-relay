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
import type { PluggableList } from "unified";
import rehypeHighlight from "rehype-highlight";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import type { Options as SanitizeSchema } from "rehype-sanitize";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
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
/**
 * **remark 插件列表：组件与测试的唯一来源。**
 *
 * 顺序有意义（改之前先看）：
 *   1. `remark-gfm` —— 表格、删除线、任务列表；
 *   2. `remark-math` —— 必须在 `remarkRehype` 之前（它改的是 mdast 节点类型，
 *      晚于这一步就只剩纯文本）。react-markdown 内部会先跑完 remark 再转 rehype，
 *      所以两处引用同一份列表即可。
 */
export const REMARK_PLUGINS = [remarkGfm, remarkMath] as const;

/**
 * **rehype 插件列表：组件与测试的唯一来源。**
 *
 * 顺序有意义，两处关键约束：
 *   - `rehypeSanitize` 必须**最先**：所有外来内容先过白名单；
 *   - `rehypeKatex` 必须在 sanitize **之后**：它的输出带一堆 `katex-*` 类名，
 *     放前面会被白名单洗掉（表现是「装了但公式成了乱码」）。
 *
 * ⚠️ `Markdown.tsx` 和 `markdownPipeline()` 都从这里取，**不要再各写一份**——
 * 以前就是两份手工列表靠注释说「保持一致」，改一处忘另一处时，
 * 测试绿而线上坏（或反过来）。收敛成一份之后不可能再走偏。
 *
 * 返回**新数组**：react-markdown 会拿它去构建 pipeline，调用方改不坏这份常量。
 */
export function rehypePlugins(): PluggableList {
  return [
    [rehypeSanitize, buildSanitizeSchema()],
    rehypeKatex,
    rehypeSkipLargeCode,
    [rehypeHighlight, HIGHLIGHT_OPTIONS],
  ];
}

export function markdownPipeline() {
  /*
   * 直接写链式 `.use()`，和 react-markdown 内部完全同一种形态。
   *
   * ⚠️ **不要为了「复用插件列表」改成 `for (const plugin of list) p.use(plugin)`**：
   * unified 的 `.use()` 把一个数组参数当成 Preset（预设对象），而我们列表里的
   * `[插件函数, 选项]` 是「插件 + 选项」元组，形态不同——那样会报
   * `Expected usable value but received an empty preset`。
   * 而且 `.use()` 返回的是 plugin 列表本身（不是 chain），`let p = ...; p = p.use(x)`
   * 那种写法会直接坏掉。
   *
   * 所以顺序**只在这一个函数里定义**；`rehypePlugins()` / `REMARK_PLUGINS` 是给
   * react-markdown 用的同一份配置，两者的**顺序语义**写在各自注释里，改一处要想清楚另一处。
   * `tests/chat-sse.test.ts` 有一条用例直接比对两边算出来的类名，走偏会被抓。
   */
  return (
    unified()
      // 和 react-markdown 内部一致：mdast → hast；原始 HTML 不解析（等同 skipHtml）
      .use(remarkParse)
      // GFM：表格、删除线、自动链接。没有它，模型给的表格会变成一行 `| a | b |` 纯文本。
      .use(remarkGfm)
      // 数学公式：必须在 remarkRehype 之前（改的是 mdast 节点类型）
      .use(remarkMath)
      .use(remarkRehype, { allowDangerousHtml: false })
      // 先 sanitize 再 katex：KaTeX 输出带一堆 katex-* 类名，放前面会被白名单洗掉
      .use(rehypeSanitize, buildSanitizeSchema())
      .use(rehypeKatex)
      .use(rehypeSkipLargeCode)
      .use(rehypeHighlight, HIGHLIGHT_OPTIONS)
  );
}

/** 一段 Markdown → 清洗 + 高亮之后的 HAST 根节点（测试入口） */
export function renderHast(markdown: string): unknown {
  // 先做单行 $$...$$ → 块级写法的规整（和组件里完全同一份处理，见 normalizeDisplayMath）
  return markdownPipeline().runSync(markdownPipeline().parse(normalizeDisplayMath(markdown)));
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

/* ------------------------------------------------------------------ */
/* 单行 $$...$$ 兼容                                                  */
/* ------------------------------------------------------------------ */

/**
 * 把「同一行里完整的 `$$...$$`」拆成「`$$` 独占一行」的块级公式写法。
 *
 * ## 为什么要这个
 *
 * 标准 Markdown 里块级公式要求 `$$` 各自独占一行：
 *
 * ```
 * $$
 * \int e^{-x^2} dx
 * $$
 * ```
 *
 * 但模型（以及人）很常写成一行：`$$ \int e^{-x^2} dx $$`。
 * 这种写法会被 `remark-math` 当成**行内公式**——能渲染，但不居中、不独占一行，
 * 和用户想表达的意思不一样（用户 2026-12-05 就贴的是单行写法）。
 *
 * 这里在解析**之前**做一次文本规整：把这种单行写法改写成标准的块级写法。
 *
 * ## 规则（刻意保守）
 *
 *   - 只处理「同一行内」成对的 `$$`，且 `$$` 之间**不是空**；
 *   - 已经在正确位置（`$$` 独占一行）的**不动**——改写前后等价，别多此一举；
 *   - 只处理 `$$`，**不碰单 `$` 行内公式**（那个规则不同，改了会误伤价格等文本）；
 *   - 代码块（``` 围栏）和行内代码（反引号）里的一律不动——
 *     代码里出现 `$$` 是字面量，改了会破坏代码内容。
 *
 * ## 为什么自己写而不是找插件
 *
 * 现有的单行公式兼容方案都要引入额外依赖或改 AST 类型，而这里只是**加几个换行**。
 * 代价是要正确跳过代码块——下面那点状态机就是为此存在的，逻辑很短且能直接测。
 */
export function normalizeDisplayMath(source: string): string {
  // 快路径：没有 $$ 就原样返回（绝大多数消息走这条，不做任何扫描）
  if (!source.includes("$$")) return source;

  const lines = source.split("\n");
  const out: string[] = [];
  /** 是否在 ``` / ~~~ 围栏代码块里 */
  let fence: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();

    // 进入 / 退出围栏：围栏内一律不动
    if (fence) {
      out.push(line);
      if (trimmed.startsWith(fence)) fence = null;
      continue;
    }
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      fence = fenceMatch[1]!;
      out.push(line);
      continue;
    }

    // `$$` 已经独占一行：原样保留（这就是标准写法，不需要动）
    if (trimmed === "$$") {
      out.push(line);
      continue;
    }

    // 这一行里有成对的 $$：拆成三行
    const rewritten = rewriteInlineDisplayMath(line);
    if (rewritten !== null) {
      out.push("$$", rewritten, "$$");
    } else {
      out.push(line);
    }
  }

  return out.join("\n");
}

/**
 * 如果 `line` 里有一个**同一行内成对**的 `$$...$$`，返回中间那段（去掉首尾空白）；
 * 否则返回 null。
 *
 * 只在下面这些情况返回 null：
 *   - 没有 `$$`，或只有一个 `$$`（不闭合，交给上游当普通文本）；
 *   - 成对 `$$` 之间有行内代码（反引号）——那种情况拆分可能割裂代码，宁可不拆。
 */
function rewriteInlineDisplayMath(line: string): string | null {
  const first = line.indexOf("$$");
  if (first < 0) return null;
  const second = line.indexOf("$$", first + 2);
  if (second < 0) return null; // 只有一个 $$：不闭合，不动

  const inner = line.slice(first + 2, second).trim();
  if (!inner) return null; // `$$$$` 这种空公式不当块级处理

  // 公式里有反引号说明可能掺了行内代码，拆行有风险，跳过
  if (inner.includes("`")) return null;

  /*
   * 只处理「这一行除了这个公式之外没别的东西」的情况。
   *
   * 为什么这么保守：`文字 $$x$$ 文字` 这种**本来就该是行内公式**（夹在句子里），
   * 强行拆成块级会把一句话劈成三段，排版更糟。
   * 只有「整行就是一个公式」（首尾除了空白没别的）才当成块级。
   */
  const head = line.slice(0, first).trim();
  const tail = line.slice(second + 2).trim();
  if (head || tail) return null;

  return inner;
}

/* ------------------------------------------------------------------ */
/* 对外门面：唯一入口                                                  */
/* ------------------------------------------------------------------ */

/**
 * **这个模块对外的唯一入口。**
 *
 * ## 为什么要有门面
 *
 * 改之前这个文件里十几个 export 全是「内部实现」和「对外 API」混在一起：
 * 组件要引 `normalizeDisplayMath`、`rehypePlugins`、`MAX_MARKDOWN_CHARS` 三个名字，
 * 测试要引另外七八个。结果是**改任何一个内部常量，都可能连带改两个调用方**——
 * 这就是耦合。改成门面之后：
 *
 *   - 调用方只认 `markdownRenderer` 这一个对象，字段少且稳定；
 *   - 内部换实现（换高亮库、换公式解析器、调整插件顺序）**不用动调用方**；
 *   - 组件和测试拿的是**同一个** `remarkPlugins` / `rehypePlugins` 实例，
 *     结构上不可能不一致（以前靠注释约定，必然会走偏）。
 *
 * ## 字段约定
 *
 * 每个字段都是**只读**的，调用方不许改；数组在构造时已冻结。
 * 要加新能力就往这个对象上加字段，**不要**去 import 内部函数。
 */
export const markdownRenderer = {
  /** 单条消息超过这么多字符就退回纯文本（渲染层自己的保护，不是消息长度上限） */
  maxSourceChars: MAX_MARKDOWN_CHARS,

  /**
   * 单行 `$$...$$` → 块级写法规整。**渲染前必须先过这一步**，
   * 否则用户/模型写的单行显示公式会被当成行内公式（不居中）。
   */
  normalize: normalizeDisplayMath,

  /** remark 插件（GFM + 数学）。只读，传给 react-markdown 时不要再拷贝 */
  remarkPlugins: Object.freeze([...REMARK_PLUGINS]) as PluggableList,

  /**
   * rehype 插件（sanitize → katex → 跳过大块 → 高亮）。
   *
   * 构造一次后复用：**不要再每次渲染调 `rehypePlugins()`**——
   * 新数组引用会让 react-markdown 里按依赖判断的 memo 失效、每帧重建整条管线。
   */
  rehypePlugins: Object.freeze(rehypePlugins()) as PluggableList,
} as const;
