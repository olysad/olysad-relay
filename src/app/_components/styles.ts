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

/* ---- 全站页脚（SiteFooter.tsx 渲染，根布局统一挂） ----
 * 2026-12-10 加：Waffo KYB 要求条款 / 隐私政策等在**页脚**可达、免登录能开。
 * 只在这里写一次；页脚里那一排链接的清单在 SiteFooter 的 LINKS 常量里。 */
.sh-footer {
  max-width: 760px; margin: 0 auto;
  padding: 8px clamp(16px, 4vw, 24px) 48px;
  font-size: 13px; color: #8b949e; line-height: 1.8;
}
/* 页脚与上一段之间的间距靠这里的上内边距，别让页面各自再补 margin */
.sh-footer .links { display: flex; flex-wrap: wrap; gap: 4px 16px; margin: 0 0 6px; }
.sh-footer p { margin: 0; }
.sh-footer a { color: #57606a; text-decoration: none; }
.sh-footer a:hover { color: #1f2328; text-decoration: underline; }
.sh-footer a:focus-visible { outline: 2px solid #4a7dff; outline-offset: 2px; border-radius: 3px; }
`;

/**
 * 配置表单的唯一一套样式：`<页>` 里的每一行「标签 + 输入框 + 按钮」都用它。
 *
 * 为什么从 admin 的样式串里抽出来单独一份（2026-12）：
 *  - 同一种「一行表单」以前有**四套**写法：`.adjust`（基类）、`.tierrow input`、
 *    `.hdr-row input`、再加上 520px 媒体查询里给 `.adjust input` 打的
 *    `width:100% !important` 补丁。四套各写各的，手机上就互相挤压，文字被挤没。
 *  - 现在只此一套：宽度靠 `.frm-input` 的 flex 基数和 `.w-sm` / `.w-md` 控制，
 *    **不再有任何内联 width**，窄屏规则也**只在这里写一次**，各面板不许再各自补媒体查询。
 *
 * 为什么不并进 shellCss：shellCss 给全站每个页面都注入（含登录/聊天页），
 * 那边不想要表单规则；admin 按需 `import { formCss }` 注入，和 quotaCss 是同一个套路。
 *
 * 约定（改这里之前先看这段）：
 *  - 容器：`.frm`（一行）/ `.frm-actions`（按钮组）
 *  - 输入：`.frm-input` 必加；要窄加 `.w-sm`，中宽加 `.w-md`；要等宽加 `.frm-mono`
 *  - 一行里想占整行的长控件（textarea）：`.frm-input` + `.frm-full`
 *  - 错误态由脚本加 `.bad`（只涂边和底色，不另起一套输入框样式）
 */
export const formCss = `
/* ---- 配置表单：一行 = 标签 + 输入 + 按钮，靠 flex-wrap 各占各的，绝不互相挤压 ---- */
.frm { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin: 0 0 14px; }
/* 小标签不收缩：宁可它旁边整个换行，也不能把「取 IP 模式」这种字压成两行 */
.frm > label { font-size: 12px; color: #656d76; flex: none; }
/* 说明文字同理：不收缩，放不下就整句掉到下一行 */
.frm > .dim, .frm > .slbl { flex: none; }
/* 输入框：220px 是「能看清一个模型名 / 一个 URL 开头」的下限。
   flex-shrink 留 1 是为了在中等宽度下还能缩一点，真正缩不动时会整行换下去。 */
.frm-input {
  flex: 1 1 220px; min-width: 0; height: 36px; padding: 0 11px;
  border: 1px solid #d8dee4; border-radius: 6px; background: #fff;
  font-size: 13px; color: #1f2328; font-family: inherit;
}
.frm-input::placeholder { color: #a5adb6; }
.frm-input:focus { outline: 2px solid #4a7dff; outline-offset: -1px; border-color: transparent; }
.frm-input:disabled { background: #f6f8fa; color: #8b949e; }
/* 数字、编号、金额这类短值：定宽 120px，不跟着整行拉伸 */
.frm-input.w-sm { flex: 0 1 120px; }
/* 下拉、端口、模式选择：200px，比 w-sm 宽，还是定宽 */
.frm-input.w-md { flex: 0 1 200px; }
/* 多行文本框：高度交给 rows，这里只补纵向内边距和换行 */
textarea.frm-input { height: auto; min-height: 36px; padding: 8px 11px; line-height: 1.5; resize: vertical; }
/* 长文本（密钥、邮箱、地址）：等宽字 + 一点字距，逐位核对时不容易看串 */
.frm-input.frm-mono { font-family: ui-monospace, Menlo, monospace; letter-spacing: .3px; }
/* 没填：灰底 + 虚线边；已填：白底 + 深边。沿用单价表单原有的两态（见 dashboard/styles.ts） */
.frm-input.empty { background: #f6f8fa; border-style: dashed; border-color: #c4ccd4; color: #656d76; }
.frm-input.filled { background: #fff; border-style: solid; border-color: #1f2328; font-weight: 500; }
/* 非法值：脚本用 classList.toggle('bad') 加这一条，只涂边和底色 */
.frm-input.bad, .frm-input.invalid { background: #fff; border-color: #cf222e; border-style: solid; }
.frm-input.bad:focus, .frm-input.invalid:focus { outline-color: #cf222e; }
/* 要占满一整行的长控件（textarea）：flex-basis 拉到 100% */
.frm-input.frm-full { flex: 1 1 100%; }
/* 按钮组：不收缩，输入框先让位；按钮本身不再各自定宽 */
.frm-actions { flex: none; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }

/* ---- 窄屏（≤520px，大致就是竖屏手机）----
 * 挤，是这一页在手机上最主要的毛病：一行里「标签 + 输入框 + 两个按钮」
 * 谁都舍不得让，最后输入框被压成几十像素、按钮文字折成两行。
 * 小屏上干脆放弃「并排」，改成**每样东西各占一整行**：
 *   1) 标签自己一行（整行的标签也更好认）；
 *   2) 输入框整行（并排的两个短框 = 各占半行，还是一行两个，不浪费纵向）；
 *   3) 按钮组整行，按钮平分宽度（手指也好点）。
 * 这条规则只写在这里一次，各面板不许再自己补媒体查询——那正是以前四套样式打架的根源。
 */
@media (max-width: 520px) {
  .frm { gap: 8px; }
  .frm > label, .frm > .dim, .frm > .slbl { flex: 1 1 100%; }
  /* 连续两个短框（w-sm / w-md）平分一行；单独的短框也铺满，免得右边空一截显得歪 */
  .frm-input, .frm-input.w-sm, .frm-input.w-md { flex: 1 1 100%; height: 40px; }
  .frm-input.w-sm + .frm-input.w-sm,
  .frm-input.w-md + .frm-input.w-md,
  .frm-input.w-sm + .frm-input.w-md,
  .frm-input.w-md + .frm-input.w-sm { flex: 1 1 calc(50% - 4px); }
  .frm-actions { flex: 1 1 100%; }
  .frm-actions > .primary, .frm-actions > .ghost { flex: 1 1 0; min-height: 40px; }
}
`;
