"use client";

import { useEffect, useRef } from "react";

/**
 * 管理页脚本的启动器。
 *
 * 背景（2026-12-01，这是「搜索点了没反应」「新建用户点了没反应」的根因）：
 *
 * 管理页的交互逻辑（搜索过滤、新建账号、限额弹窗……）是一大段用 String.raw
 * 写成的原生 JS，由服务端注入页面。注入方式试过两种，都不行：
 *
 *   1) `<script dangerouslySetInnerHTML={{ __html: script }} />` 直接写在 JSX 里
 *      → React 水合时对不上 `<script>` 节点，抛 `Minified React error #418`，
 *        整页重新渲染，**原生 addEventListener 绑的全被冲掉**
 *        （症状：列表能显示——那是 innerHTML 重画的；但按钮和输入框全没反应）
 *
 *   2) `next/script` 的 `<Script id=... strategy="afterInteractive">{script}</Script>`
 *      → 压根没有内联执行。next/script 期望的是 `src` 外链脚本，
 *        children 只当兜底提示，dev 里会警告「内联脚本要配一个 id」，
 *        最终那段代码根本不会跑（症状和 1 一样，但连报错都没有）
 *
 * 现在这个做法：
 *   - 服务端把代码塞进 `<script type="text/plain" id="admin-page-src">`。
 *     浏览器不会执行 text/plain 的 script，React 也有一个真实节点可以对上，
 *     所以水合不报 #418；
 *   - 客户端组件水合完成后（useEffect 里），把那段文本取出来，
 *     新建一个真正的 `<script>` 插进 head——这时 DOM 已经全部就绪，
 *     脚本里的 addEventListener 一次绑对；
 *   - 用 `data-admin-boot` 打标记防重复：React 严格模式会跑两次 effect，
 *     脚本里的 `let` / `const` 在同一全局作用域重复声明会直接报错，
 *     所以必须保证只执行一次。
 */
export function AdminBoot() {
  // 保存插入的脚本节点，改动时不重复插
  const injected = useRef(false);

  useEffect(() => {
    if (injected.current) return;
    const src = document.getElementById("admin-page-src");
    if (!src) {
      console.error("[admin] 找不到 admin-page-src，页面脚本无法启动");
      return;
    }
    // 已经插过（热重载 / 二次挂载）就不再插，否则重复执行会因重复声明报错
    if (document.querySelector('script[data-admin-boot="1"]')) {
      injected.current = true;
      return;
    }

    const code = src.textContent ?? "";
    if (!code.trim()) {
      console.error("[admin] 页面脚本是空的，检查 pageScript.ts 的导出");
      return;
    }

    const el = document.createElement("script");
    el.dataset.adminBoot = "1";
    el.textContent = code;
    // 插到 body 末尾：此时 <main> 及里面所有元素都已存在，
    // 脚本里的 init() 立刻执行也不会拿到 null
    document.body.appendChild(el);
    injected.current = true;
  }, []);

  // 不渲染任何可见内容
  return null;
}
