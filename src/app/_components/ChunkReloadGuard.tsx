"use client";

import { useEffect } from "react";
// 纯判断拆到 .ts：Node 跑不了 .tsx，留在这里就测不了（项目里已有两处同样做法）
import { RELOAD_STORAGE_KEY, looksLikeChunkError, shouldSelfHeal } from "./chunkReload";

/**
 * **部署后旧标签页自愈**（2026-12-06）。
 *
 * ## 解决的是什么问题（真实发生过，两次）
 *
 * 线上部署后，用户手里还开着**上一次部署**的页面：
 *
 *   - 那个页面的 HTML 引用的是旧 chunk 名（`page-b2….js`）；
 *   - 而服务端已经换了新构建，旧文件**在线上不存在了**（实测 404）；
 *   - 于是浏览器拉 JS 失败 → 整页 JS 没跑起来 → **所有按钮失效**，
 *     或者停在「加载中…」永远不推进。
 *
 * 2026-12-06 用户两次撞上：一次表现为「Edge 什么按钮都点不了」，
 * 一次表现为「/chat 一直停在加载中…」。**清 Edge 缓存后立刻恢复**，
 * 说明代码没问题，是客户端拿着过期资源。
 *
 * ## 为什么自动修而不是让用户清缓存
 *
 * 「清浏览器缓存」对普通用户是**不可发现的操作**：他不会想到，也不会做。
 * 而且这**每次部署都会再发生一次**——不能指望用户每次手动清。
 *
 * ## 做法
 *
 * 监听两类「拿不到资源」的信号，确认是**资源加载失败**（不是业务报错）后，
 * **整页刷新一次**。刷新后拿到新 HTML，引用新 chunk，问题自愈。
 *
 * 三条安全线，防止把正常错误也刷成死循环：
 *   1. **只认资源加载失败**：`error` 事件的 target 是 `<script>` / `<link>`，
 *      或者消息里带 `ChunkLoadError` / `Loading chunk` / `Failed to fetch dynamically imported module`。
 *      业务逻辑抛的错（接口 500、渲染 bug）一概不碰；
 *   2. **用 sessionStorage 限频**：同一会话里最多刷一次。刷新后如果还是失败，
 *      说明不是版本问题，就**不再刷**（否则会变成无限刷新，比原问题更糟）；
 *   3. **计时器兜底**：记录刷新时间，10 分钟内不重复刷。
 *
 * ## 注意
 *
 * `reload(true)` 已被废弃，而且多数浏览器不再支持强制绕过缓存。
 * 这里用 `location.reload()`——服务器的 HTML 本来是 `no-cache`，
 * 正常刷新就能拿到新的（旧的只是**页面里引用的 chunk 名**过期了）。
 */

/** 读自愈记录。storage 不可用（隐私模式）时返回安全默认值 */
function readReloadState(): { count: number; at: number } {
  try {
    const raw = sessionStorage.getItem(RELOAD_STORAGE_KEY);
    if (!raw) return { count: 0, at: 0 };
    const o = JSON.parse(raw) as { count?: unknown; at?: unknown };
    return {
      count: typeof o.count === "number" ? o.count : 0,
      at: typeof o.at === "number" ? o.at : 0,
    };
  } catch {
    return { count: 0, at: 0 };
  }
}

function writeReloadState(state: { count: number; at: number }): void {
  try {
    sessionStorage.setItem(RELOAD_STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* 存不进去就算了，退化成「不防重复」总比不刷新好 */
  }
}

export function ChunkReloadGuard() {
  useEffect(() => {
    if (typeof window === "undefined") return;

    const heal = () => {
      const now = Date.now();
      const state = readReloadState();
      if (!shouldSelfHeal(now, state)) return;
      writeReloadState({ count: state.count + 1, at: now });
      // 给 console 留一行，排查时看得出「是自愈刷的，不是用户手刷的」
      console.warn("[relay] 检测到资源加载失败（多半是部署后旧页面），正在自动刷新一次");
      window.location.reload();
    };

    /*
     * ① 资源元素加载失败：`<script src>` / `<link rel=stylesheet>` 挂了。
     *    用捕获阶段（true）才能收到，否则事件不会冒泡到 window。
     */
    const onResourceError = (e: Event) => {
      const t = e.target;
      if (!t || t === (window as unknown as EventTarget)) return;
      const tag = (t as HTMLElement).tagName;
      if (tag === "SCRIPT" || tag === "LINK") heal();
    };

    /*
     * ② 未捕获的错误里带 chunk 标记。
     *    Webpack 在动态 import 拉不到文件时会抛 `ChunkLoadError`；
     *    ES module 会抛 "Failed to fetch dynamically imported module"。
     */
    const onError = (e: ErrorEvent) => {
      if (looksLikeChunkError(String(e.message ?? ""))) heal();
    };

    /*
     * ③ 未处理的 Promise 拒绝：动态 import 失败常常走这条（chunk 预加载）。
     *    只认字符串化的原因里带 chunk 标记的，别把业务拒绝也当成资源问题。
     */
    const onRejection = (e: PromiseRejectionEvent) => {
      const reason = e.reason as { name?: unknown; message?: unknown } | undefined;
      const text = `${String(reason?.name ?? "")} ${String(reason?.message ?? reasoning(reason))}`;
      if (looksLikeChunkError(text)) heal();
    };

    window.addEventListener("error", onResourceError, true);
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onResourceError, true);
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);

  return null;
}

/** 把任意 rejection reason 尽量转成字符串（别让 String(undefined) 丢失信息） */
function reasoning(reason: unknown): string {
  if (reason === null || reason === undefined) return "";
  if (typeof reason === "string") return reason;
  try {
    return JSON.stringify(reason);
  } catch {
    return "";
  }
}
