import { shellCss } from "./styles";

/*
 * 404 页面的 HTML，两种用法共用这一份：
 *   1. app/not-found.tsx —— Next 自己匹配不到的页面路径，渲染成 React 组件；
 *   2. app/[...path]/route.ts —— 网关认出「浏览器在找网页」时，直接拿字符串回 404。
 *
 * 为什么抽成字符串而不是只写 React 组件：
 * route handler 里不能引用 react-dom/server（Next 会直接报错拒绝构建），
 * 所以那边没法渲染组件。两处各写一份又迟早会走样成两个样子，
 * 于是让组件去渲染这同一个字符串，样式只有一份来源。
 *
 * 样式刻意复用登录页的 .auth-wrap / .auth-card 一套，让「找不到」看起来
 * 仍然是这个站点的一部分，而不是一张白底黑字。
 * 不用动画、不自动跳转：用户可能只是敲错地址，给他清楚的下一步更重要。
 */
const card = `
<div class="auth-card" style="text-align:center">
  <div aria-hidden="true" style="font-size:54px;font-weight:700;line-height:1.1;letter-spacing:-.02em;background:linear-gradient(180deg,#4a7dff,#2a9ab0);-webkit-background-clip:text;background-clip:text;color:transparent;margin-bottom:10px">404</div>
  <h1>这个页面不存在</h1>
  <p class="sub">地址可能敲错了，或者这个页面已经搬走了。<br/>
  如果你是在找调用接口，那要走 <code style="background:#f0f2f5;padding:1px 5px;border-radius:4px;font-size:.92em">/v1/...</code>，需要带上自己的密钥。</p>
  <div class="auth-actions">
    <a href="/" class="auth-submit" style="display:block;text-align:center;text-decoration:none;line-height:46px;box-sizing:border-box">回首页</a>
    <a href="/login" class="auth-back" style="margin:0;text-align:center">去登录控制台 →</a>
  </div>
</div>`;

/** 卡片本身（不含 css）。React 组件和纯字符串响应都用它。 */
export const notFoundCardHtml = `<div class="auth-wrap">${card}</div>`;

/** 网关用的完整 HTML 文档。 */
export function notFoundDocument(): string {
  return (
    '<!doctype html><html lang="zh-CN"><head>' +
    '<meta charset="utf-8"/>' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"/>' +
    '<meta name="robots" content="noindex"/>' +
    "<title>404 · olysad-relay</title>" +
    "<style>" +
    "html,body{margin:0}" +
    'body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei","Segoe UI",Roboto,sans-serif;' +
    "color:#1f2328;background:#fafbfc;-webkit-font-smoothing:antialiased}" +
    "</style>" +
    "<style>" +
    shellCss +
    "</style>" +
    '</head><body>' +
    notFoundCardHtml +
    "</body></html>"
  );
}
