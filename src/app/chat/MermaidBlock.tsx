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
 * 2. **按需加载**。`mermaid` 完整包 1.59MB（gzip），但入口只有 ~10KB，
 *    每种图再按需拉自己的 chunk（实测流程图 / 时序图各 30~40KB）。
 *    所以这里用**动态 import**，且只在真的出现图时才触发；
 *    首包一个字节都不进。
 *
 * 3. **流式安全**。回答逐字到达，半截语法直接 `render()` 会抛错。
 *    `looksComplete()` 先把「没写完」的挡住，持续显示代码块——
 *    用户看到的顺序是「代码 → 写完 → 图」，不会闪一串错误。
 *
 * 4. **两两层安全**。`securityLevel: "strict"` + 产物过 `sanitizeSvgElement()`。
 *    模型输出是不可信输入，`Markdown.tsx` 文件头那条禁令同样适用于这里。
 */

import { useEffect, useRef, useState } from "react";
import { checkMermaidSource, looksComplete, sanitizeSvgElement } from "./mermaid";

/**
 * 模块级单例：mermaid 只能 `initialize` 一次，多次初始化会打警告且配置可能被覆盖。
 * 用一个 Promise 缓存住，多个图块并发请求也只会初始化一次。
 */
let mermaidReady: Promise<typeof import("mermaid").default> | null = null;

/** 同时只允许一个渲染（mermaid 内部用全局 id 计数器，并发渲染会互相踩） */
let renderChain: Promise<unknown> = Promise.resolve();

function loadMermaid(): Promise<typeof import("mermaid").default> {
  if (mermaidReady) return mermaidReady;
  mermaidReady = import("mermaid").then((mod) => {
    const mermaid = mod.default;
    mermaid.initialize({
      /*
       * `strict`：禁 HTML 标签、禁点击回调、不放 javascript: 链接。
       * 这是 mermaid 官方的安全档位，**必须**是 strict（默认是 strict，
       * 但这里显式写出来，防止以后版本改默认值）。
       */
      securityLevel: "strict",
      // 不要动画：图在聊天里是静态内容，动画只会让人分心，也更容易掉帧
      startOnLoad: false,
      theme: "default",
      // 字体跟随页面，别让 SVG 里出现另一种字体
      fontFamily: "inherit",
    });
    return mermaid;
  });
  return mermaidReady;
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
  | { kind: "fallback"; why: string }; // 降级：显示代码块

/** 渲染 id 计数器：mermaid 要求每次渲染给唯一 id，否则会覆盖前面那张图 */
let seq = 0;

export function MermaidBlock({ source, streaming }: Props) {
  const [state, setState] = useState<State>({ kind: "waiting" });
  const idRef = useRef<string>("");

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
      try {
        const mermaid = await loadMermaid();
        if (cancelled) return;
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
  }, [source, streaming]);

  if (state.kind === "rendered") {
    return (
      <div
        className="ch-mermaid"
        // 上面已过 sanitizeSvgElement（删脚本 / 事件属性 / javascript: 链接）。
        // 这是全项目唯一一处 dangerouslySetInnerHTML —— 理由是 mermaid 只输出 SVG 字符串，
        // 没有 React 组件形态可用。**改动这里必须同时改 mermaid.ts 的白名单。**
        dangerouslySetInnerHTML={{ __html: state.svg }}
      />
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
