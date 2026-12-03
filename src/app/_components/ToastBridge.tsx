"use client";

import { useEffect } from "react";
import Toastify from "toastify-js";
import "toastify-js/src/toastify.css";

/**
 * 提示（toast）桥接层：把 toastify-js 挂到 window.__relayToast。全站共用这一份。

TOAST_HELPER_JS（注入内联脚本的 toast 函数源码）单独放在不带 "use client" 的
toastHelper.ts：服务端从 "use client" 模块 import 常量拿到的是代理函数，
拼进内联脚本会变成语法错误，整页脚本直接挂（2026-12 实测）。
 *
 * 为什么需要它：/orders 的交互是一大段原生脚本（见 page.tsx 的 script 常量，用
 * innerHTML 注入），不能 import 模块，调不到 React 生态的 toast 组件。所以这里在
 * **客户端 bundle 执行时**（早于水合、也早于 DOMContentLoaded）把实例方法挂到 window，
 * 原生脚本统一通过 window.__relayToast(msg, kind) 弹提示。
 *
 * 为什么不用 useEffect 挂：内联脚本在 DOMContentLoaded 里就会发请求、报错，useEffect
 * 要等水合完成，可能晚于第一次失败提示。模块顶层执行早于水合，最稳；SSR 时
 * typeof window === "undefined" 自动跳过。
 *
 * 视觉：贴视口顶部居中，z-index 由 toastify 自带 CSS 给到 2147483647，
 * 一定盖在付款遮罩（z-index: 1000）之上——这正是这次改动的目的：以前提示写在
 * 页面文档流里，弹窗一开就被遮罩挡住，用户看不到「没查到支付记录」这类关键反馈。
 */

type ToastKind = "ok" | "err" | "info";

declare global {
  interface Window {
    __relayToast?: (msg: string, kind?: ToastKind, allowHtml?: boolean) => void;
  }
}

/** 三种语义色，与原页面提示条配色一致（成功 / 错误 / 中性提示） */
const PALETTE: Record<ToastKind, { background: string; color: string; border: string }> = {
  ok: { background: "#f0fbf0", color: "#1a7f37", border: "#b7e4b9" },
  err: { background: "#fff5f4", color: "#cf222e", border: "#f0b8b3" },
  info: { background: "#f0f6ff", color: "#0969da", border: "#b6d4fe" },
};

function show(msg: string, kind: ToastKind = "ok", allowHtml = false) {
  const text = String(msg ?? "").trim();
  if (!text) return;
  const palette = PALETTE[kind] ?? PALETTE.ok;
  Toastify({
    text,
    // 错误多留 1 秒：用户要读原因、想下一步怎么处理
    duration: kind === "err" ? 5000 : 4000,
    gravity: "top",
    position: "center",
    offset: { x: 0, y: 16 },
    escapeMarkup: !allowHtml,
    // 不加库自带的关闭按钮：它的 .toast-close 是白字，在浅色底上看不见；
    // 已经会按时自动消失，不需要这个按钮。
    close: false,
    stopOnFocus: true,
    style: {
      ...palette,
      border: "1px solid " + palette.border,
      borderRadius: "6px",
      fontSize: "13px",
      lineHeight: "1.6",
      padding: "10px 14px",
      boxShadow: "0 8px 24px rgba(15, 20, 30, .18)",
      maxWidth: "min(92vw, 560px)",
      whiteSpace: "normal",
      textAlign: "left",
    },
  }).showToast();
}

if (typeof window !== "undefined") {
  window.__relayToast = show;
}

/** 纯挂载组件：真正干活的是模块顶层的 window 桥接，这里只负责挂载 + 卸载清理 */
export default function ToastBridge() {
  useEffect(() => {
    window.__relayToast = show;
    return () => {
      if (window.__relayToast === show) delete window.__relayToast;
    };
  }, []);
  return null;
}
