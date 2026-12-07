"use client";

/**
 * Mermaid 图渲染组件（2026-12-06）。
 *
 * ## 为什么这么写
 *
 * 1. **不在解析期渲染**。KaTeX 能在 rehype 阶段转成 HTML，mermaid **不行**：
 *    它依赖 DOM、要自己算布局，只能在浏览器里跑。所以识别放在 Markdown 管线里，
 *    渲染是这里的事。
 *
 * 2. **从 CDN 加载，不进打包产物**（2026-12-06 改，原因见下）。
 *
 *    ⚠️ **原来是 `import("mermaid")` 动态 import，被打进了站点 bundle。**
 *    实测（`next build` 产物统计）：mermaid 被 webpack **拆成 46 个 chunk、
 *    合计 86MB**，最大单个 8.3MB。`TECH-DEBT.md` 的 J0 里写的「312KB / 90KB gzip」
 *    只数了入口 chunk，漏掉了这些碎片。
 *
 *    后果在手机上很实际：点开一张图要先下几十 MB，任何一个 chunk 失败，
 *    整个 `import()` 就 reject，于是走 catch → 降级成代码块——
 *    用户看到的就是「mermaid 渲染不了」。**这才是「渲染不出来」的真正原因**，
 *    不是语法判断、也不是 sanitize 的问题。
 *
 *    现在改成运行时从 jsDelivr 拉 ESM 模块：
 *      - 站点 bundle **零字节**，`next build` 不会再产出那 46 个碎片；
 *      - CDN 自己做了代码分割和长缓存，按图类型只拉需要的那部分；
 *      - 加载失败时有明确的错误文案 + 重试按钮，不再伪装成「不支持」。
 *
 *    代价：多一个外部依赖点（`MERMAID_VERSION` 改版本要同步 `package.json`，
 *    虽然有测试钉住）。图和 sha 校验的成本相比，这点依赖可以接受。
 *
 * 3. **流式安全**。回答逐字到达，半截语法直接 `render()` 会抛错。
 *    `looksComplete()` 先把「没写完」的挡住，持续显示代码块——
 *    用户看到的顺序是「代码 → 写完 → 图」，不会闪一串错误。
 *
 * 4. **两两层安全**。`securityLevel: "strict"` + 产物过 `sanitizeSvgElement()`。
 *    模型输出是不可信输入，`Markdown.tsx` 文件头那条禁令同样适用于这里。
 *
 * 5. **渲染配置在 `mermaid.ts` 的 `MERMAID_CONFIG`**，不在这里。`.tsx` 测不了，
 *    配置放这边就没人能钉住它（旅程图糊在左上角就是这么漏的）。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { MermaidConfig } from "./mermaid";
import {
  MERMAID_CDN_SOURCES,
  MERMAID_CONFIG,
  checkMermaidSource,
  looksComplete,
  sanitizeSvgElement,
} from "./mermaid";

/** 加载超时：手机上拉一个几百 KB 的模块，20 秒够宽裕了 */
const LOAD_TIMEOUT_MS = 20_000;

/** mermaid 模块的形状（只声明我们真正用到的那几个成员） */
interface MermaidApi {
  initialize: (config: MermaidConfig) => void;
  parse: (text: string) => Promise<unknown>;
  render: (id: string, text: string) => Promise<{ svg: string }>;
}

/**
 * 模块级单例：mermaid 只能 `initialize` 一次，多次初始化会打警告且配置可能被覆盖。
 * 用一个 Promise 缓存住，多个图块并发请求也只会初始化一次。
 *
 * ⚠️ **失败要清掉缓存**：否则一次网络抖动会把整个页面后续的图永久判死
 * （Promise 拒绝后也会被缓存住）。见 `loadMermaid` 的 catch。
 */
let mermaidReady: Promise<MermaidApi> | null = null;

/** 同时只允许一个渲染（mermaid 内部用全局 id 计数器，并发渲染会互相踩） */
let renderChain: Promise<unknown> = Promise.resolve();

/**
 * 每个源一个缓存的 Promise（同一源不要重复 import）。
 *
 * ## 为什么用 `import(url)` 而不是插 `<script>`
 *
 * 实测过三种加载方式（2026-12-06）：
 *
 *   1. **`import(blobUrl)`** ❌ —— 先把源码 fetch 下来做 blob，
 *      但 jsDelivr `+esm` 产物里的依赖是**同源绝对路径**（`/npm/...`），
 *      挂在 blob URL 下会被解析成 `blob:/npm/...`，直接崩；
 *   2. **`<script type="module" src>`** ❌ —— `+esm` 只做 `export default`，
 *      **不会往 `window` 上挂任何东西**（实测 `grep window.mermaid` 命中 0），
 *      script 跑完拿不到对象；
 *   3. **`import(url)` 直接传绝对 URL** ✅ —— 浏览器的模块解析器以该 URL 为 base，
 *      `dist/mermaid.esm.min.mjs` 里的相对 chunk 被解析成同 CDN 域下的绝对 URL，正确。
 *      这是我们采用的方案。
 *
 * ⚠️ 2026-12-07 起首选源是 `dist/` 而不是 `+esm`（`+esm` 的 `htmlLabels` 不生效，
 * 见 `mermaid.ts` 的 `MERMAID_CDN_SOURCES` 注释）；上面 1 / 2 两条说的 `+esm`
 * 特性只在兜底源上还成立。
 *
 * 超时：`import()` 不接受 AbortSignal，所以用 `Promise.race` 兜一个计时器。
 * 超时之后**不能取消**那次 import（模块图里已经登记了），但至少让 UI 能走降级。
 */
const sourceLoads = new Map<string, Promise<MermaidApi>>();

function loadFromSource(url: string): Promise<MermaidApi> {
  const cached = sourceLoads.get(url);
  if (cached) return cached;

  const timeout = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error("加载超时")), LOAD_TIMEOUT_MS);
  });

  const p = Promise.race([
    import(/* webpackIgnore: true */ /* turbopackIgnore: true */ url).then(
      (mod: { default?: MermaidApi } & Partial<MermaidApi>) => {
        const mermaid = (mod.default ?? mod) as MermaidApi;
        if (typeof mermaid.render !== "function") {
          throw new Error("模块里没有 render()，可能是版本不匹配");
        }
        return mermaid;
      },
    ),
    timeout,
  ]);

  sourceLoads.set(url, p);
  // 失败要清缓存，否则一次抖动会把这张页面上后续所有图永久判死
  p.catch(() => {
    if (sourceLoads.get(url) === p) sourceLoads.delete(url);
  });
  return p;
}

/**
 * 动态加载 mermaid（多源回退）。
 *
 * 顺序见 `MERMAID_CDN_SOURCES`，全部失败才抛错——错误里带每个源的失败原因，
 * 直接进 `title` 给排查用，不出现在正文里。
 */
export function loadMermaid(): Promise<MermaidApi> {
  if (mermaidReady) return mermaidReady;

  const p = (async (): Promise<MermaidApi> => {
    const reasons: string[] = [];
    for (const url of MERMAID_CDN_SOURCES) {
      try {
        const mermaid = await loadFromSource(url);
        mermaid.initialize(MERMAID_CONFIG);
        return mermaid;
      } catch (e) {
        reasons.push(`${url}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    throw new Error(`所有 CDN 源都失败了 —— ${reasons.join(" | ")}`);
  })();

  mermaidReady = p;
  /*
   * 失败要清缓存：否则一次网络抖动会把整个页面后续的图永久判死
   * （Promise 拒绝后也会被缓存住）。清掉之后重试会重新走网络。
   */
  p.catch(() => {
    if (mermaidReady === p) mermaidReady = null;
  });
  return p;
}

interface Props {
  /** mermaid 源码（代码块里的原文） */
  source: string;
  /** 是不是流式中还没定型的那一条 */
  streaming: boolean;
}

/** 渲染结果：成功放 SVG，失败就退回显示源码 */
type State =
  | { kind: "waiting" } // 还在加载 mermaid
  | { kind: "rendered"; svg: string }
  | { kind: "fallback"; why: string } // 语法不支持 / 渲染失败：其实就是这张图有问题
  | { kind: "loadFailed"; why: string }; // **加载 mermaid 本身失败**：和上面是两回事

/** 渲染 id 计数器：mermaid 要求每次渲染给唯一 id，否则会覆盖前面那张图 */
let seq = 0;

export function MermaidBlock({ source, streaming }: Props) {
  const [state, setState] = useState<State>({ kind: "waiting" });
  /** 点「重试」时 +1，用来重跑下面的 effect */
  const [attempt, setAttempt] = useState(0);
  const idRef = useRef<string>("");
  /*
   * 全屏看图的 <dialog>。常驻挂载，用 showModal()/close() 控制显隐——
   * 条件渲染的话 showModal() 会拿到 null（元素还没进 DOM）。
   */
  const dialogRef = useRef<HTMLDialogElement>(null);
  /*
   * dialog 内容是否已挂载。**平时不渲染**：一张图两份 SVG 白白多一倍 DOM，
   * 聊天里常有十几张图。只在第一次打开时挂上，之后留在 DOM 里（重复打开更快）。
   */
  const [dialogOpened, setDialogOpened] = useState(false);

  /**
   * 打开全屏时把 SVG 还原成**自然尺寸**。
   *
   * 为什么要手动改：mermaid 给根 SVG 写的是 `width="100%"` + `style="max-width:<自然宽>"`，
   * 这是「缩略图」语义。直接拿到全屏里，CSS 的 width:auto 会退回 SVG 默认的 300px
   * （实测量到 0 或 300），根本放不大。
   * 真正的自然尺寸就在 viewBox 的第 3、4 个数上（mermaid 渲染时按 1:1 用的就是它），
   * 改成 width/height 属性 + 去掉那条 max-width，图就按原尺寸铺开，超屏由外层滚动。
   *
   * 只动 dialog 里那一份 DOM（缩略图有自己的副本），不影响气泡里的显示。
   */
  const expandDialogSvg = (d: HTMLDialogElement) => {
    const svg = d.querySelector(".ch-mermaid-dialog-inner svg");
    if (!svg) return;
    const vb = (svg.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
    const w = vb[2];
    const h = vb[3];
    // viewBox 缺项 / 非数字就别乱改，保持原样（至少还能看到图）
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return;
    svg.removeAttribute("style");
    svg.setAttribute("width", String(w));
    svg.setAttribute("height", String(h));
  };

  const openDialog = useCallback(() => {
    const d = dialogRef.current;
    if (!d || d.open) return;
    try {
      d.showModal();
      /*
       * 内容可能是**这一次**才挂上去的（见下面的 dialogOpened），此时还量不到 SVG，
       * 所以这里先试一次，真正的尺寸修正交给 contentMounted 那个 effect。
       */
      expandDialogSvg(d);
      setDialogOpened(true);
    } catch {
      /* 打不开就算了，缩略图仍然可见 */
    }
  }, []);

  /*
   * dialog 内容挂上后（DOM 已就绪）再按 viewBox 还原自然尺寸。
   * 只在真的打开过时才跑，平时不碰 DOM。
   */
  useEffect(() => {
    const d = dialogRef.current;
    if (!dialogOpened || !d || !d.open) return;
    expandDialogSvg(d);
  }, [dialogOpened]);

  const closeDialog = useCallback(() => dialogRef.current?.close(), []);

  /*
   * 用户按 Esc 关闭时，浏览器直接关 dialog，**不会**经过我们的 closeDialog。
   * 这里只是留个钩子：React 侧没有额外状态要同步（显隐完全由 dialog 自己管），
   * 所以现在是空实现——但留着，免得以后加状态时忘了同步。
   */
  const syncClosed = useCallback(() => {}, []);

  useEffect(() => {
    const check = checkMermaidSource(source);
    if (!check.ok) {
      // 不支持的图 / 危险指令：安静地当代码块显示（Caller 已判断，这里兜底）
      setState({ kind: "fallback", why: check.reason });
      return;
    }
    /*
     * 流式时只渲染「看起来写完了」的块。没写完就保持 waiting ——
     * Caller 在 waiting 状态下显示源码，用户看到的是一段持续增长的代码，
     * 写完那一刻才变成图。**绝不在这里尝试渲染半截语法**。
     */
    if (streaming && !looksComplete(source)) {
      setState({ kind: "waiting" });
      return;
    }

    let cancelled = false;
    // 排队渲染：mermaid 内部用全局状态，并发 render 会互相干扰
    const run = async () => {
      /*
       * **加载失败和语法错误必须分开报。**
       *
       * 以前两者都落到 "fallback"，界面上统一显示「这张图渲染不了」——
       * 于是「CDN 拉不下来」被伪装成了「这张图有问题」，用户以为是模型生成坏了。
       * 这是 2026-12-06「mermaid 渲染不了」排查时最误导人的一点。
       */
      let mermaid: MermaidApi;
      try {
        mermaid = await loadMermaid();
      } catch (e) {
        if (cancelled) return;
        setState({
          kind: "loadFailed",
          why: e instanceof Error ? e.message : "加载 mermaid 失败",
        });
        return;
      }
      if (cancelled) return;

      try {
        // parse 先校验语法：错的话 render 会抛，提前判能给出更干净的降级
        await mermaid.parse(source);
        if (cancelled) return;

        idRef.current ||= `mmd-${++seq}`;
        const { svg } = await mermaid.render(idRef.current, source);
        if (cancelled) return;

        // 安全第二道：把产物解析成 DOM 再过白名单
        const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
        const root = doc.documentElement;
        if (!root || root.tagName.toLowerCase() !== "svg") {
          throw new Error("产物不是 SVG");
        }
        sanitizeSvgElement(root);
        setState({ kind: "rendered", svg: new XMLSerializer().serializeToString(root) });
      } catch (e) {
        if (cancelled) return;
        // 语法错 / 渲染失败：退回代码块。**不向用户展示原始异常**
        // （里面常有内部路径和堆栈，对用户没有意义，反而像页面坏了）
        setState({ kind: "fallback", why: e instanceof Error ? e.message : "渲染失败" });
      }
    };
    renderChain = renderChain.then(run, run);
  }, [source, streaming, attempt]);

  if (state.kind === "rendered") {
    return (
      <>
        <div
          className="ch-mermaid"
          // 缩略图：整张缩进容器、完整可见。点开看全屏大图（见下面的 dialog）。
          // role/tabIndex/键盘：鼠标和键盘都能打开，不只有触屏。
          role="button"
          tabIndex={0}
          aria-label="查看大图"
          onClick={openDialog}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              openDialog();
            }
          }}
          // 上面已过 sanitizeSvgElement（删脚本 / 事件属性 / javascript: 链接）。
          // 这是全项目唯一一处 dangerouslySetInnerHTML —— 理由是 mermaid 只输出 SVG 字符串，
          // 没有 React 组件形态可用。**改动这里必须同时改 mermaid.ts 的白名单。**
          dangerouslySetInnerHTML={{ __html: state.svg }}
        />
        {/*
         * 全屏看图：**原生 <dialog>**（2026-12-08）。
         * 用它而不是自己搭遮罩层，省掉一整堆容易写错的东西：焦点陷阱、Esc 关闭、
         * 背景 inert、顶层渲染（z-index 打架）。我们只管内容和样式。
         * 常驻挂载 + ref 控制显隐，不走条件渲染：showModal() 要求元素已在 DOM 里。
         */}
        <dialog ref={dialogRef} className="ch-mermaid-dialog" onClose={syncClosed}>
          <div className="ch-mermaid-dialog-body">
            {/*
             * 这里再放一份 SVG：缩略图那份被 CSS 缩成容器宽，不能复用尺寸。
             * 内容同源、同一份已 sanitize 的字符串，安全性和上面一致。
             * **首次打开前不渲染**，避免每张图都常驻两份 DOM。
             */}
            {dialogOpened && (
              <div
                className="ch-mermaid-dialog-inner"
                dangerouslySetInnerHTML={{ __html: state.svg }}
              />
            )}
          </div>
          <button type="button" className="ch-mermaid-dialog-close" onClick={closeDialog} aria-label="关闭">
            ✕
          </button>
        </dialog>
      </>
    );
  }

  /*
   * 加载失败：给一句**说人话**的说明 + 重试按钮。
   * 不显示 `source` 之外的东西，也不把网络错误原文糊给用户（`why` 只放 title）。
   */
  if (state.kind === "loadFailed") {
    return (
      <div className="ch-mermaid-src">
        <span className="ch-mermaid-bad" title={state.why}>
          图渲染组件没加载下来（可能是网络或 CDN 问题），下面按代码显示。
        </span>
        <button type="button" className="ch-mermaid-retry" onClick={() => setAttempt((n) => n + 1)}>
          重试
        </button>
        <pre>
          <code>{source}</code>
        </pre>
      </div>
    );
  }

  // waiting / fallback：都显示源码。waiting 时用户至少能看到正在长出来的图定义。
  return (
    <pre className="ch-mermaid-src">
      <code>{source}</code>
      {state.kind === "fallback" && !streaming && (
        <span className="ch-mermaid-bad" title={state.why}>
          这张图渲染不了，已按代码显示
        </span>
      )}
    </pre>
  );
}
