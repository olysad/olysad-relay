"use client";

import { useEffect, useLayoutEffect, useState } from "react";
import { usePathname } from "next/navigation";
import SiteFooter from "./SiteFooter";



/**
 * 页脚的挂载判定：**全站只有这一处决定「这页挂不挂页脚」**。
 *
 * ## 问题是什么（2026-12-10）
 *
 * 页脚必须分页面处理：`/chat` 的整页高度是 `calc(100dvh - 56px)` 算死的
 * （`chat/styles.ts`），页脚插进去会把输入框挤出可视区、把消息区压小；
 * 其余页面是普通文档流，加页脚只会让页面变长，没有副作用。
 *
 * ## 为什么判定只能放在这里
 *
 * 查过 Next 15.5 的渲染路径（`client/components/app-router.js` 的
 * `RootLayoutBoundary`）：**根布局是一个整体缓存单元，导航时直接复用，
 * 里面读不到当前页面导出的任何值。** 想在根布局里按页面切换，只能靠客户端
 * `usePathname()`；而路径是**路由组不参与**的（`/terms` 来自 `(flow)/terms/`
 * 还是 `app/terms/`，pathname 都是 `/terms`），所以拿不到「这个页面在哪个目录」。
 *
 * 结论：**判定只能用路径**。那就把路径判定集中在这一个文件里，并且
 * 用 `tests/site-footer.test.ts` 把「哪些路径该有页脚」钉死——
 * 页面改名 / 新增页面时测试会红，不会静默漏页脚。
 *
 * ## 页脚本身的渲染
 *
 * 一律由服务端组件 `SiteFooter` 负责（静态内容，零客户端脚本）；
 * 这里只做「挂不挂」的那一个判断，不复制任何页脚内容。
 *
 * ## 已知代价（能接受，但要知道）
 *
 *  1. 首帧是服务端渲染的，服务端不知道当前路径，**默认先渲染页脚**（fail-open：
 *     宁可多一个，不能漏一个——漏页脚是审核缺口）。跳到 `/chat`、或直接打开
 *     `/chat` 时，由客户端**在刷新前**把它移除；
 *  2. 关掉 JS 的浏览器在 `/chat` 上会看到页脚，内容被压一点，但不至于不能用；
 *  3. 路径表要跟着页面改名走，测试兜底。
 *
 * ## 为什么用 useLayoutEffect 而不是 useEffect
 *
 * `useLayoutEffect` 在浏览器**绘制之前**同步执行，所以移除页脚时用户看不到闪动；
 * 用 `useEffect` 会先画一帧带页脚的 `/chat`，能看到跳一下。
 * 服务端渲染阶段没有 layout effect，所以用 `useIsomorphicLayoutEffect`
 * （服务端退回 `useEffect`）避免 SSR 警告。
 */
export default function PageFooter() {
  const pathname = usePathname();
  const [hide, setHide] = useState(false);

  useIsomorphicLayoutEffect(() => {
    setHide(pathname !== null && isLockedPage(pathname));
  }, [pathname]);

  if (hide) return null;
  return <SiteFooter />;
}

/** 服务端没有 layout effect，退回 useEffect（React 官方推荐的同构写法） */
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

/**
 * 视口锁定页面：整页高度按 `100dvh` 算死、**不留页脚位置**的页面。
 *
 * 现在只有 `/chat`。加新页面时先问一句：
 * 「这一页的高度是不是自己按视口算的？」是 → 加进来，并补进测试的路径表。
 */
function isLockedPage(pathname: string): boolean {
  return pathname === "/chat" || pathname.startsWith("/chat/");
}
