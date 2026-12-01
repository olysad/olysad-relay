/**
 * 站点外壳（顶栏 + 侧边栏）和登录 / 注册页共用的样式。
 *
 * 为什么单独一份 css 字符串，而不是全内联 style：
 *  - 侧边栏要滑出动画、遮罩要淡入、手机和桌面要两套宽度，全内联写不了
 *    @keyframes 和 @media，也没法写 :focus-visible、::placeholder 这些伪类；
 *  - 和 dashboard/styles.ts 一样用 `<style dangerouslySetInnerHTML>` 注入，
 *    跟仓库现有做法一致。那边是控制台自己的样式，这边是全局外壳的，互不干扰。
 *
 * 类名统一 `sh-` / `auth-` 前缀，不会和 dashboard/styles.ts 的类名打架
 * （那边有 .card / .ghost / .head，这边一个都不用）。
 */
export const shellCss = `
/* ---- 顶栏：所有页面左上角都有，靠 document.body 的 padding-top 让出位置 ---- */
/* 白底半透明 + 细底边：跟下面的页面分得开，又不抢内容。滚动时靠层级压住内容 */
.sh-topbar {
  position: fixed; top: 0; left: 0; right: 0; z-index: 50;
  display: flex; align-items: center; gap: 10px;
  height: 56px; padding: 0 14px;
  background: rgba(255,255,255,.92);
  -webkit-backdrop-filter: saturate(180%) blur(8px);
  backdrop-filter: saturate(180%) blur(8px);
  border-bottom: 1px solid #e5e8ec;
}
/* 顶栏左边是菜单按钮，右边是登录状态 —— 中间留空，不挡页面内容 */
.sh-topspacer { flex: 1 1 auto; }

/* 菜单按钮：手机上拇指要够得着，最小 44px 高 */
.sh-menubtn {
  display: inline-flex; align-items: center; gap: 7px;
  min-height: 44px; padding: 0 14px 0 12px;
  border: 1px solid #d8dee4; border-radius: 10px;
  background: #fff; color: #1f2328;
  font: inherit; font-size: 14px; font-weight: 500;
  cursor: pointer; flex: none;
  -webkit-tap-highlight-color: transparent;
  transition: background .15s, border-color .15s;
}
.sh-menubtn:hover { background: #f3f4f6; }
.sh-menubtn:active { background: #e8ebef; }
.sh-menubtn:focus-visible { outline: 2px solid #4a7dff; outline-offset: 2px; }
.sh-menubtn svg { flex: none; }

/* 顶栏右侧的账号小标：点开也是打开侧边栏，这样手机上不用回左上角 */
.sh-userchip {
  display: inline-flex; align-items: center; gap: 8px;
  min-height: 40px; padding: 0 12px; max-width: 46vw;
  border: 1px solid #e5e8ec; border-radius: 999px;
  background: #f6f8fa; color: #57606a;
  font: inherit; font-size: 13px; cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  overflow: hidden;
}
.sh-userchip:hover { background: #eef1f4; }
.sh-userchip:focus-visible { outline: 2px solid #4a7dff; outline-offset: 2px; }
.sh-userchip .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sh-dot { width: 7px; height: 7px; border-radius: 50%; background: #8b949e; flex: none; }
.sh-dot.on { background: #1a7f37; }

/* ---- 遮罩 ---- */
.sh-scrim {
  position: fixed; inset: 0; z-index: 60;
  background: rgba(15, 23, 42, .42);
  opacity: 0; pointer-events: none;
  transition: opacity .22s ease;
  -webkit-tap-highlight-color: transparent;
}
.sh-scrim.open { opacity: 1; pointer-events: auto; }

/* ---- 侧边栏：左侧滑出，宽 280px（手机 18~24 号字也放得下），最宽不到屏宽 88% ---- */
.sh-drawer {
  position: fixed; top: 0; left: 0; bottom: 0; z-index: 70;
  width: min(280px, 88vw);
  display: flex; flex-direction: column;
  background: #fff;
  box-shadow: 2px 0 24px rgba(15, 23, 42, .16);
  transform: translateX(-102%);
  transition: transform .26s cubic-bezier(.32, .72, 0, 1);
  visibility: hidden;
}
.sh-drawer.open { transform: translateX(0); visibility: visible; }
/* 抽屉本身也禁止横向溢出，避免长用户名把宽度撑出去 */
.sh-drawer * { min-width: 0; }

/* 2026-12-01：整条抽屉加了外圈留白，内容不再贴着边框。
   以前标题贴着顶边、导航项贴着左右边，手机上看着像被切掉一块。
   做法：标题 / 导航 / 底部共用一条左内边距（见下面那条组合规则），
   这里只负责上方和右方 —— 关闭按钮 44px 本身自带内边距，右方不用再补。 */
.sh-dhead {
  display: flex; align-items: center; justify-content: space-between;
  gap: 10px; padding-top: 16px; padding-bottom: 10px; padding-right: 8px;
}
.sh-dtitle { font-size: 15px; font-weight: 600; letter-spacing: .2px; }
.sh-close {
  width: 44px; height: 44px; flex: none;
  display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: 10px; background: transparent;
  color: #57606a; cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.sh-close:hover { background: #f3f4f6; }
.sh-close:focus-visible { outline: 2px solid #4a7dff; outline-offset: 2px; }

.sh-nav { display: flex; flex-direction: column; gap: 4px; padding: 6px 0; }
/* 抽屉内容区：左右统一留白 14px（标题、导航、分隔线、底部对齐同一条线） */
.sh-dhead, .sh-nav, .sh-foot { padding-left: 14px; padding-right: 14px; }
.sh-nav a {
  display: flex; align-items: center; gap: 12px;
  min-height: 48px; padding: 0 12px;
  border-radius: 10px; color: #1f2328; text-decoration: none;
  font-size: 15px; font-weight: 500;
  -webkit-tap-highlight-color: transparent;
}
.sh-nav a:hover { background: #f3f4f6; }
.sh-nav a:focus-visible { outline: 2px solid #4a7dff; outline-offset: 2px; }
/* 当前页：左边一条黑边 + 浅底，不靠颜色单一维度区分 */
.sh-nav a[aria-current="page"] { background: #eef1f4; }
.sh-nav a[aria-current="page"]::before {
  content: ""; width: 3px; height: 20px; margin-left: -12px; border-radius: 2px; background: #1f2328;
}
.sh-nav svg { flex: none; color: #57606a; }
.sh-nav .txt { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sh-nav .meta { font-size: 11.5px; color: #8b949e; font-weight: 400; flex: none; }

.sh-sep { height: 1px; background: #eef1f4; margin: 8px 14px; }

/* 抽屉底部：当前用户 + 退出登录。贴底，滚动区在中间 */
.sh-foot { margin-top: auto; padding-top: 10px; padding-bottom: 18px; }
.sh-account {
  display: flex; align-items: center; gap: 10px;
  padding: 10px 8px; margin-bottom: 8px;
}
.sh-avatar {
  width: 34px; height: 34px; flex: none;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 50%; background: #eef1f4; color: #1f2328;
  font-size: 14px; font-weight: 600; text-transform: uppercase;
}
.sh-acct-txt { min-width: 0; line-height: 1.35; }
.sh-acct-name { font-size: 14px; font-weight: 600; overflow: hidden;
                text-overflow: ellipsis; white-space: nowrap; }
.sh-acct-role { font-size: 12px; color: #8b949e; }
.sh-sbtn {
  display: flex; align-items: center; justify-content: center; gap: 8px;
  width: 100%; min-height: 44px; padding: 0 12px;
  border: 1px solid #d8dee4; border-radius: 10px; background: #fff;
  color: #1f2328; font: inherit; font-size: 14px; text-decoration: none;
  cursor: pointer; box-sizing: border-box;
  -webkit-tap-highlight-color: transparent;
}
.sh-sbtn:hover { background: #f3f4f6; }
.sh-sbtn:focus-visible { outline: 2px solid #4a7dff; outline-offset: 2px; }
.sh-sbtn.primary { background: #1f2328; border-color: #1f2328; color: #fff; }
.sh-sbtn.primary:hover { background: #30363d; }
.sh-sbtn.danger { color: #cf222e; border-color: #f0c9c9; }
.sh-sbtn.danger:hover { background: #fff5f5; }
.sh-sbtn:disabled { opacity: .55; cursor: default; }
.sh-sbtn + .sh-sbtn { margin-top: 8px; }

/* 「还没有账号？请联系管理员开通」——纯文字，不能点，也不要长得像按钮 */
.sh-noreg {
  margin: 10px 2px 0; padding: 0; text-align: center;
  font-size: 12.5px; line-height: 1.5; color: #8b949e;
}

@media (min-width: 900px) {
  /* 桌面端：顶栏宽一点，抽屉稍微宽一点，阴影收一点 */
  .sh-topbar { padding: 0 22px; }
  .sh-drawer { width: 300px; box-shadow: 1px 0 10px rgba(15, 23, 42, .10); }
}

/* 动效减弱偏好：不要滑出 / 淡入的过程，直接出现 */
@media (prefers-reduced-motion: reduce) {
  .sh-drawer, .sh-scrim { transition: none; }
}

/* ---- 登录 / 注册页 ---- */
.auth-wrap {
  display: flex; justify-content: center;
  padding: 28px 16px 48px;
}
.auth-card {
  width: 100%; max-width: 380px;
  background: #fff; border: 1px solid #e5e8ec; border-radius: 14px;
  padding: 24px 20px; box-sizing: border-box;
  box-shadow: 0 1px 3px rgba(15, 23, 42, .04);
}
.auth-card h1 { font-size: 21px; margin: 0 0 6px; }
.auth-card .sub { color: #656d76; font-size: 13.5px; margin: 0 0 20px; }
.auth-field { display: block; margin-bottom: 14px; }
.auth-field .lbl { display: block; font-size: 13px; color: #57606a; margin-bottom: 6px; }
.auth-input {
  width: 100%; box-sizing: border-box;
  min-height: 46px; padding: 0 13px;
  border: 1px solid #d8dee4; border-radius: 10px;
  font: inherit; font-size: 16px; /* 16px 是硬要求：iOS 低于 16px 聚焦时会自动放大页面 */
  color: #1f2328; background: #fff;
  -webkit-appearance: none; appearance: none;
}
.auth-input:focus { outline: 2px solid #4a7dff; outline-offset: -1px; border-color: transparent; }
.auth-input::placeholder { color: #a5adb6; }
.auth-input:disabled { background: #f6f8fa; }
.auth-hint { font-size: 12px; color: #8b949e; margin: 6px 0 0; }
.auth-err {
  color: #cf222e; font-size: 13px; line-height: 1.5;
  margin: 0 0 14px; min-height: 19.5px;
}
.auth-err.warn { color: #9a6700; }
.auth-submit {
  width: 100%; min-height: 46px; margin-top: 2px;
  border: 0; border-radius: 10px; background: #1f2328; color: #fff;
  font: inherit; font-size: 15px; font-weight: 500; cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.auth-submit:hover:not(:disabled) { background: #30363d; }
.auth-submit:focus-visible { outline: 2px solid #4a7dff; outline-offset: 2px; }
.auth-submit:disabled { opacity: .5; cursor: default; }
.auth-alt { text-align: center; font-size: 13.5px; color: #656d76; margin: 18px 0 0; }
.auth-alt a { color: #0969da; text-decoration: none; }
.auth-alt a:hover { text-decoration: underline; }
.auth-back { display: inline-block; font-size: 13px; color: #656d76;
             text-decoration: none; margin-bottom: 14px; }
.auth-back:hover { color: #1f2328; text-decoration: underline; }

/* 注册已关闭页里的说明块：浅底卡片，和表单区分开 */
.auth-note {
  background: #f6f8fa; border: 1px solid #e5e8ec; border-radius: 10px;
  padding: 14px; font-size: 14px; line-height: 1.6; margin: 0;
}
/* 已经登录时在登录 / 注册页看到的状态卡 */
.auth-signed {
  background: #f6f8fa; border: 1px solid #e5e8ec; border-radius: 10px;
  padding: 14px; font-size: 14px; line-height: 1.6; margin: 0 0 16px;
}
.auth-actions { display: flex; flex-direction: column; gap: 8px; }

@media (max-width: 380px) {
  .sh-menubtn .label { display: none; } /* 超窄屏只留图标，给右侧账号让位 */
  .sh-menubtn { padding: 0 12px; }
}
`;
