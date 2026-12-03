/**
 * 注入到各页内联脚本里的 toast 助手源码（`${TOAST_HELPER_JS}` 插值使用）。
 *
 * **本文件绝对不能加 "use client"**：它是要在服务端被 import、拼进内联脚本的普通常量。
 * 一旦带上 "use client"，Next 会把服务端拿到的值替换成 client 代理函数，拼进 <script>
 * 就是一段语法错误的 JS，整页交互直接挂（2026-12 在 dashboard 上实证过）。
 * 推论：任何被服务端页面 import 的字符串常量都不要放在 "use client" 文件里。
 *
 * 页面脚本是「服务端字符串 + 浏览器原生 JS」，不能 import，所以把 toast/兜底函数
 * 以字符串形式共享，避免每个页面各写一份、行为不一致。
 */
export const TOAST_HELPER_JS = String.raw`
/**
 * 统一提示入口：整页反馈都走顶部 toast（window.__relayToast，由 ToastBridge 挂载）。
 * kind：ok = 成功（绿）、err = 错误（红）、info = 中性说明（蓝）。
 * allowHtml 只给「带了链接、必须点」的提示用；传进来的 HTML 必须由调用方 esc 过。
 * 兜底：客户端 bundle 还没执行（或 JS 加载失败）时，用临时 fixed div 顶上，
 * 保证提示始终浮在最上层（含模态遮罩之上），不退回文档流。
 */
function toast(msg, kind, allowHtml) {
  const text = String(msg == null ? '' : msg);
  if (!text) return;
  if (window.__relayToast) {
    window.__relayToast(text, kind || 'ok', !!allowHtml);
    return;
  }
  fallbackToast(text, kind === 'err');
}

/** 桥接未就绪时的临时提示：fixed + 最高层级，和水合后的 toast 一样浮在遮罩之上 */
function fallbackToast(text, isErr) {
  const el = document.createElement('div');
  el.textContent = text;
  el.style.cssText = 'position:fixed;top:16px;left:50%;transform:translateX(-50%);' +
    'z-index:2147483647;max-width:min(92vw,560px);padding:10px 14px;border-radius:6px;' +
    'font-size:13px;line-height:1.6;text-align:left;box-shadow:0 8px 24px rgba(15,20,30,.18);' +
    'background:' + (isErr ? '#fff5f4' : '#f0fbf0') + ';color:' + (isErr ? '#cf222e' : '#1a7f37') +
    ';border:1px solid ' + (isErr ? '#f0b8b3' : '#b7e4b9') + ';';
  document.body.appendChild(el);
  window.setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, isErr ? 5000 : 4000);
}

function toastErr(msg) {
  toast(msg, 'err');
}
`;
