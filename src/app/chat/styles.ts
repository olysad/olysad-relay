/**
 * `/chat` 页的样式。
 *
 * ## 为什么单独一份，而不是往 `_components/styles.ts` 里加
 *
 * 那份是**站点外壳 + 登录页**的样式（`sh-` / `auth-` 前缀），已经被布局层用着；
 * 往里加对话页的东西会把它变成大杂烩，那边同时有好几个人在动。
 * 这里只**复用它的配色和写法**（同样的墨黑 `#1f2328`、灰字 `#57606a`、
 * 边框 `#d8dee4` / `#e5e8ec`、浅底 `#f6f8fa`、焦点环 `#4a7dff`、
 * 以及 16px 输入框防 iOS 放大那条硬规则），不新建一套主题、也不重定义全局标签。
 *
 * 类名统一 `ch-` 前缀，和 `sh-` / `auth-` / dashboard 的 `.card` `.ghost` 互不干扰。
 *
 * ## 移动端优先
 *
 * 用户在手机上用，所以整页是 **flex 纵向铺满视口**：
 *   顶栏(56px，布局层给的) + 我的额度条 + 消息区(自适应) + 输入区(贴底)
 * 输入区不滚动、消息区自己滚，键盘弹出时不会把输入框顶出屏幕。
 */

export const chatCss = `
/* ---- 整页骨架：视口减去顶栏，改成纵向 flex ---- */
/* 布局层在 body 里留了一条 56px 的占位（SiteShell），所以这里用 100vh - 56px。
   用 dvh 让手机地址栏收起/展开时高度跟着变（不支持 dvh 的浏览器落到上面的 vh）。 */
.ch-page {
  height: calc(100vh - 56px);
  display: flex; flex-direction: column;
  max-width: 860px; margin: 0 auto;
  padding: 0 0 env(safe-area-inset-bottom, 0);
}
@supports (height: 100dvh) {
  .ch-page { height: calc(100dvh - 56px); }
}

/* ---- 顶部条：模型下拉 + 额度 ---- */
.ch-top {
  flex: none;
  display: flex; align-items: center; gap: 10px;
  flex-wrap: wrap;
  padding: 10px 14px;
  border-bottom: 1px solid #e5e8ec;
  background: #fff;
}
.ch-top .ch-model { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1 1 180px; }
.ch-top .ch-model label { font-size: 12.5px; color: #57606a; flex: none; }

/* 下拉框：16px 字号是硬要求（iOS 低于 16px 聚焦会放大整页） */
.ch-select {
  flex: 1 1 auto; min-width: 0; max-width: 320px;
  min-height: 38px; padding: 0 10px;
  border: 1px solid #d8dee4; border-radius: 8px;
  background: #fff; color: #1f2328;
  font: inherit; font-size: 16px;
  -webkit-appearance: none; appearance: none;
  text-overflow: ellipsis;
}
.ch-select:focus { outline: 2px solid #4a7dff; outline-offset: -1px; border-color: transparent; }
.ch-select:disabled { background: #f6f8fa; color: #8b949e; }

/* 额度：常驻显示「已用 $x.xx / 限额 $y.yy」+ 细进度条 */
.ch-quota { flex: none; min-width: 0; margin-left: auto; text-align: right; }
.ch-quota .ch-qtext {
  font-size: 12.5px; color: #656d76; font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.ch-quota .ch-qbar {
  height: 4px; border-radius: 2px; background: #eef1f4;
  margin-top: 5px; overflow: hidden;
}
.ch-quota .ch-qfill { height: 100%; background: #4a7dff; transition: width .3s ease; }
/* 到限额：进度条和文字一起转红，不用颜色之外的东西再解释一遍 */
.ch-quota.over .ch-qtext { color: #cf222e; font-weight: 600; }
.ch-quota.over .ch-qfill { background: #cf222e; }

/* ---- 消息区：唯一的滚动容器 ---- */
.ch-scroll {
  flex: 1 1 auto; min-height: 0;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior-y: contain;
  padding: 16px 14px 8px;
  display: flex; flex-direction: column; gap: 12px;
}

/* 一条消息：左右分开靠 align，不靠 float */
.ch-msg { display: flex; flex-direction: column; max-width: 100%; }
.ch-msg.user { align-items: flex-end; }
.ch-msg.assistant { align-items: flex-start; }

/* 气泡：宽度上限 86%，长英文 / URL 必须强制断行，否则手机上会横向滚 */
.ch-bubble {
  max-width: 86%;
  padding: 10px 13px;
  border-radius: 14px;
  font-size: 15px; line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere; word-break: break-word;
  /* 中文靠 anywhere 断行已经够，pre-wrap 让用户输入的换行原样保留 */
}
.ch-msg.user .ch-bubble {
  background: #1f2328; color: #fff;
  border-bottom-right-radius: 4px;
}
.ch-msg.assistant .ch-bubble {
  background: #fff; color: #1f2328;
  border: 1px solid #e5e8ec;
  border-bottom-left-radius: 4px;
}
.ch-msg.assistant.error .ch-bubble {
  background: #fff8f7; border-color: #f0b8b3; color: #7a271a;
}
/* 回答开头、生成中的光标：一个细竖条，不用「正在输入…」这种会挤进正文的字 */
.ch-caret {
  display: inline-block; width: 2px; height: 1em;
  margin-left: 2px; vertical-align: text-bottom;
  background: #8b949e;
  animation: ch-blink 1s steps(2, start) infinite;
}
@keyframes ch-blink { to { visibility: hidden; } }
@media (prefers-reduced-motion: reduce) { .ch-caret { animation: none; } }

/* 错误气泡里的「去充值 →」：做成整条能点，拇指好按 */
.ch-orderlink {
  display: inline-flex; align-items: center; min-height: 36px;
  margin-top: 8px; padding: 0 14px;
  border-radius: 8px; background: #cf222e; color: #fff;
  font-size: 13.5px; font-weight: 500; text-decoration: none;
}
.ch-orderlink:not(:last-child) { margin-right: 8px; }
.ch-orderlink:hover { background: #a40e26; }
.ch-act2 {
  display: inline-flex; align-items: center; min-height: 36px;
  margin-top: 8px; padding: 0 14px;
  border: 1px solid #d8dee4; border-radius: 8px; background: #fff;
  color: #1f2328; font-size: 13.5px; text-decoration: none;
}
.ch-act2:hover { background: #f3f4f6; }

/* ---- 空态 / 未开放：居中的说明块 ---- */
.ch-center {
  flex: 1 1 auto; min-height: 0;
  display: flex; flex-direction: column;
  align-items: center; justify-content: center;
  gap: 10px; padding: 32px 22px;
  text-align: center;
}
.ch-center h1 { font-size: 20px; margin: 0; }
.ch-center p { margin: 0; font-size: 14px; line-height: 1.7; color: #656d76; max-width: 420px; }
.ch-center .ch-hint { font-size: 12.5px; color: #8b949e; }
.ch-center .ch-spin { color: #8b949e; font-size: 14px; }

/* ---- 输入区：贴底、常驻 ---- */
.ch-composer {
  flex: none;
  border-top: 1px solid #e5e8ec;
  background: #fff;
  padding: 10px 12px calc(10px + env(safe-area-inset-bottom, 0));
}
.ch-row { display: flex; align-items: flex-end; gap: 8px; }

/* 输入框：自动长高到 6 行（由 JS 算高度），超过就自己滚。
   16px 字号同样是为了 iOS 不放大。 */
.ch-input {
  flex: 1 1 auto; min-width: 0;
  min-height: 46px; max-height: 168px;
  padding: 11px 13px;
  border: 1px solid #d8dee4; border-radius: 12px;
  background: #fff; color: #1f2328;
  font: inherit; font-size: 16px; line-height: 1.5;
  resize: none; overflow-y: auto;
  -webkit-appearance: none; appearance: none;
}
.ch-input:focus { outline: 2px solid #4a7dff; outline-offset: -1px; border-color: transparent; }
.ch-input::placeholder { color: #a5adb6; }
.ch-input:disabled { background: #f6f8fa; }

/* 发送 / 停止：44px 正方形，拇指够得着 */
.ch-send {
  flex: none; width: 46px; height: 46px;
  display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: 12px;
  background: #1f2328; color: #fff;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.ch-send:hover:not(:disabled) { background: #30363d; }
.ch-send:focus-visible { outline: 2px solid #4a7dff; outline-offset: 2px; }
.ch-send:disabled { background: #c4ccd4; cursor: default; }
.ch-send.stop { background: #cf222e; }
.ch-send.stop:hover { background: #a40e26; }

/* 输入框下面那行小字：提示语 + 清空按钮 */
.ch-foot {
  display: flex; align-items: center; gap: 8px;
  margin-top: 6px; min-height: 20px;
}
.ch-foot .ch-tip { flex: 1 1 auto; min-width: 0; font-size: 11.5px; color: #8b949e;
                   overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ch-clear {
  flex: none; border: 0; background: none; padding: 2px 4px;
  color: #656d76; font: inherit; font-size: 12.5px; cursor: pointer;
}
.ch-clear:hover:not(:disabled) { color: #cf222e; text-decoration: underline; }
.ch-clear:disabled { color: #c4ccd4; cursor: default; }

/* 顶部那条「已断开 / 出错了」的通告，正常时不占位 */
.ch-notice {
  flex: none; padding: 8px 14px;
  background: #fff8e1; border-bottom: 1px solid #f0d58c;
  color: #7a5b00; font-size: 12.5px; line-height: 1.5;
}

/* ---- 窄屏（手机）微调 ---- */
@media (max-width: 520px) {
  .ch-top { padding: 8px 12px; gap: 8px; }
  .ch-top .ch-model { flex: 1 1 auto; }
  .ch-select { max-width: none; }
  /* 额度那块在手机上换到第二行，不跟下拉框抢宽度 */
  .ch-quota { flex: 1 1 100%; margin-left: 0; text-align: left;
              display: flex; align-items: center; gap: 10px; }
  .ch-quota .ch-qbar { flex: 1 1 auto; margin-top: 0; }
  .ch-scroll { padding: 12px 10px 6px; }
  .ch-bubble { max-width: 92%; }
  .ch-composer { padding: 8px 10px calc(8px + env(safe-area-inset-bottom, 0)); }
}

/* 键盘弹起时（Android 会缩视口）整页跟着缩，输入区始终可见，
   因为骨架是 flex + 100dvh，不靠任何固定定位 */
`;
