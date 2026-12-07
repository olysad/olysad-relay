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
 *   顶栏(56px，布局层给的) + 顶部条(会话标题) + 提示条 + 消息区 + 输入区
 *   + 底栏(模型下拉 / 额度 / 提示语)
 *
 * **模型选择器在输入框下面，不在顶部**（用户 2026-12-05 要求）：手机拇指落在屏幕下半截，
 * 顶部的下拉单手几乎点不到。顶部只留会话标题，一行，不占地方。
 * 输入区不滚动、消息区自己滚，键盘弹出时不会把输入框顶出屏幕。
 *
 * ## 会话列表**不在这一页**（2026-12-05 Lead 拍板）
 *
 * 多会话入口放在**站点抽屉**（`_components/SiteMenu.tsx`，「对话」下面的「最近的对话」）
 * ——抽屉本身就是「选去哪」的容器，页面里再塞一个侧边栏就是抽屉套抽屉。
 * 所以这里**没有任何侧边栏 / 抽屉 / 遮罩样式**，宽度也回到内容区该有的尺寸。
 *
 * ## 2026-12-05（V2）改了什么
 *
 * - 气泡的 `white-space: pre-wrap` **只留给用户消息和纯文本兜底**；
 *   assistant 的 Markdown 内容改成按块级标签分别排版（`.ch-md p/pre/code/ul/ol/table`），
 *   代码块在 `pre` 上横向滚动；
 * - 气泡宽度上限 `min(86%, 760px)`：宽屏上 Markdown 的表格 / 代码块
 *   在一条 900px 的气泡里读起来太长；
 * - 新增顶部会话标题（`.ch-head`）、提示条关闭键（`.ch-dismiss`）、
 *   输入区右侧的「新建」（`.ch-clear`）。
 */

export const chatCss = `
/* ---- 整页骨架：视口减去顶栏，改成纵向 flex ---- */
/* 布局层在 body 里留了一条 56px 的占位（SiteShell），所以这里用 100vh - 56px。
   用 dvh 让手机地址栏收起/展开时高度跟着变（不支持 dvh 的浏览器落到上面的 vh）。 */
.ch-page {
  height: calc(100vh - 56px);
  display: flex; flex-direction: column;
  width: 100%; max-width: 900px; margin: 0 auto;
  padding: 0 0 env(safe-area-inset-bottom, 0);
}
@supports (height: 100dvh) {
  .ch-page { height: calc(100dvh - 56px); }
}

/* ---- 顶部条：只放会话标题（模型已挪到输入区下面） ---- */
.ch-top {
  flex: none;
  display: flex; align-items: center; gap: 10px;
  padding: 9px 14px;
  border-bottom: 1px solid #e5e8ec;
  background: #fff;
  /* 标题一行到底，超出省略——它不该换行把消息区挤没 */
  min-height: 44px;
}
.ch-head-title {
  flex: 1 1 auto; min-width: 0;
  margin: 0;
  font-size: 14.5px; font-weight: 600; line-height: 1.4;
  color: #1f2328;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
/* 「对话列表在左上角菜单」：给找不到会话列表的人一句指引。
   手机窄屏上放不下就跟标题抢宽度，所以窄屏隐藏（那时菜单键就在左上角，看得到） */
.ch-head-hint { flex: none; font-size: 11.5px; color: #8b949e; white-space: nowrap; }

/* ---- 底栏第一行：圆形「+」+ 模型胶囊（用户 2026-12-06 给了样式参考） ----
   原来是「模型」二字 + 整行铺满的下拉框，太高太占地方。
   现在两个控件都只有 32px 高，横向紧凑，剩下的宽度让给提示语。
   注意：**这里不再有原生 <select>**——手机上它强制系统外观，做不出圆角胶囊。 */
.ch-bar {
  display: flex; align-items: center; gap: 8px;
  margin-top: 8px;
}

/* 圆形「+」：32px，浅底无边框，展开时变成「×」（图标自己转 45°） */
.ch-plus {
  flex: none;
  width: 32px; height: 32px;
  display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: 50%;
  background: #eef1f4; color: #1f2328;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.ch-plus:hover:not(:disabled) { background: #e3e8ed; }
.ch-plus.on { background: #dfe6ee; }
.ch-plus:focus-visible { outline: 2px solid #4a7dff; outline-offset: 2px; }
.ch-plus:disabled { color: #c4ccd4; cursor: default; }

/* 模型胶囊：浅底、无边框、大圆角。宽度跟着文字走，不铺满整行。
   14px 字号（不是输入框那种 16px）：它不是输入控件，不触发 iOS 聚焦放大。 */
.ch-chip {
  flex: 0 1 auto; min-width: 0; max-width: 100%;
  height: 32px; padding: 0 12px 0 14px;
  display: inline-flex; align-items: center; gap: 6px;
  border: 0; border-radius: 999px;
  background: #eef1f4; color: #1f2328;
  font: inherit; font-size: 14px; font-weight: 500;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.ch-chip:hover:not(:disabled) { background: #e3e8ed; }
.ch-chip:focus-visible { outline: 2px solid #4a7dff; outline-offset: 2px; }
.ch-chip:disabled { color: #8b949e; cursor: default; }
.ch-chip-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ch-chip svg { flex: none; color: #656d76; }
/* 思考档标签：比主文案小一档、稍微淡一点，别抢模型的注意力 */
.ch-chip-tag {
  flex: none; font-size: 12px; font-weight: 400; color: #656d76;
}

/* ---- Mermaid 图（2026-12-06）----
   渲染成功时是一段 SVG（已过白名单清理），失败 / 流式中显示源码。 */
.ch-mermaid {
  /* 气泡里的缩略图：**整张缩进容器、完整可见，不滚动不裁切**（2026-12-08 定）。
     以前这里是 overflow-x:auto，把超宽的图从左切一刀——用户第一眼只看到左半截，
     分不清是「图很宽」还是「渲染坏了」。现在完整缩进去，要看大图点开全屏。 */
  margin: 8px 0;
  /* 白色底 + 细边框，和 .ch-md pre 的观感一致 */
  background: #fff;
  border: 1px solid #e5e8ec;
  border-radius: 8px;
  padding: 10px;
  /* 点了打开全屏：整块可点，光标提示 */
  cursor: zoom-in;
  /* 让右下角的「放大」角标能绝对定位 */
  position: relative;
  -webkit-tap-highlight-color: transparent;
}
.ch-mermaid:focus-visible { outline: 2px solid #4a7dff; outline-offset: 2px; }

/* 缩略图本体：等比缩到容器宽度以内，**完整显示**。
   mermaid 写的是 width="100%" + max-width:<自然宽度>，本身就会等比缩；
   这里显式写成 100% 是为了不依赖库的具体写法。 */
.ch-mermaid svg {
  width: 100%;
  max-width: 100%;
  height: auto;
  display: block;
  margin: 0 auto;
}

/* 右下角「放大」角标：不写字，只画个图标——缩略图上字本来就小，再叠字更花。
   纯装饰，点击靠外层 .ch-mermaid 兜住，所以 pointer-events:none 不挡事件。 */
.ch-mermaid::after {
  content: "";
  position: absolute;
  right: 6px;
  bottom: 6px;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.92) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23656d76' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7'/%3E%3C/svg%3E") center / 14px 14px no-repeat;
  border: 1px solid #e5e8ec;
  opacity: 0.85;
  pointer-events: none;
}

/* ---- 全屏看图（原生 dialog，2026-12-08）----
   气泡里缩得太小的图，点开就是这里：按屏幕可用空间显示，还放不下就滚动。
   用原生 dialog 而不是自己搭层：焦点陷阱、Esc 关闭、背景 inert 都由浏览器管。 */
.ch-mermaid-dialog {
  /* 铺满可视区，去掉浏览器默认的边框和留白 */
  width: 100vw;
  height: 100dvh;
  max-width: none;
  max-height: none;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  /* 让外层自绘，不要浏览器默认的居中框 */
  overflow: hidden;
}
.ch-mermaid-dialog::backdrop {
  background: rgba(15, 18, 22, 0.72);
}
.ch-mermaid-dialog-body {
  /* 图铺满整个屏幕，白底，四周留一点边距 */
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  padding: 48px 12px 12px;
  background: #fff;
  /* 图比屏幕还宽/高时在**这里**滚动 */
  overflow: auto;
  -webkit-overflow-scrolling: touch;
  /*
   * 🚨 用 margin:auto 居中，**不要**用 justify-content:center（2026-12-08 实测）。
   * flex 的 center 在内容超宽时会把内容顶到中间，**两端都被切掉**：实测 journey 图
   * 打开后左边「浏览阶段」、右边「支付」都看不见，只剩中间一节。
   * margin:auto 的居中只在不溢出时生效，溢出时内容从左/上边缘开始，滚动才顺手。
   */
  display: flex;
  align-items: flex-start;
}
/* 图自然尺寸小于屏幕时居中；大于屏幕时从左上角开始，配合上面的滚动 */
.ch-mermaid-dialog-inner {
  /* 让 SVG 自己决定大小，别被 flex 容器压缩 */
  flex: none;
  /* 不溢出时水平居中；溢出时这个 auto 变成 0，从左边开始 */
  margin: auto;
}
/* 🚨 不能只写 width:auto（2026-12-08 实测）。
   SVG 没有固有尺寸时，width:auto 取的是**默认 300px**，不是 viewBox 的宽度——
   实测 gantt / timeline 都量到 0 宽。
   真正的做法在 MermaidBlock.tsx：打开 dialog 时把根上的 width/height 改成 viewBox 的
   自然宽高（那才是 mermaid 渲染时的「1:1 尺寸」），并去掉它写的 style="max-width"。
   这里只负责「别被容器压回去」和「超屏交给 body 滚动」。 */
.ch-mermaid-dialog-inner svg {
  max-width: none;
  max-height: none;
  display: block;
}
.ch-mermaid-dialog-close {
  position: absolute;
  top: 10px;
  right: 10px;
  z-index: 1;
  width: 36px;
  height: 36px;
  padding: 0;
  border: 1px solid #d8dee4;
  border-radius: 50%;
  background: #fff;
  color: #1f2328;
  font: inherit;
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.ch-mermaid-dialog-close:hover { background: #f3f4f6; }
.ch-mermaid-dialog-close:focus-visible { outline: 2px solid #4a7dff; outline-offset: 2px; }

/* ---- 旅程图 section 标题看不见（2026-12-08）----
    mermaid 12.4.1 把 .section-type-N 的 fill 同时挂在 rect 和 text 上：rect 上色
    是对的，但 text 也上了和它自己底色完全一样的颜色（实测都是 rgb(236,236,255)），
    于是标题等于隐形。任务框文字走 .task 类，命不中这条规则，所以只有 section 隐形。
    这里只把文字改回正文色，rect 的底色保持主题不变。
    ⚠️ 两处讲究，都实测过，别改回去：
      1) **必须 !important**。mermaid 的规则是 #<svgid> .section-type-0 —— ID 选择器
         特异性 (1,1,0)，比任何类组合都高。实测「提高特异性（双 class）」「:is() 提权」
         全都压不过它，只有 !important 和写内联 style 有效。
      2) **必须用 text[class*=] 限定**，别写成 .section-type-N —— 那会把 rect 的底色也改掉。 */
.ch-mermaid svg text[class*="section-type-"],
.ch-mermaid-dialog svg text[class*="section-type-"] {
  fill: #1f2328 !important;
}

/* 渲染不了 / 还在写：按代码块显示 */
.ch-mermaid-src {
  /* 复用代码块的样子，但不套 ch-code-lang 角标 */
  margin: 8px 0;
  padding: 10px 12px;
  background: #f6f8fa;
  border: 1px solid #e5e8ec;
  border-radius: 8px;
  overflow-x: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12.5px;
  line-height: 1.5;
  white-space: pre;
}
.ch-mermaid-bad {
  display: block;
  margin-top: 6px;
  font-family: system-ui, sans-serif;
  font-size: 11.5px;
  color: #8b949e;
}
/* 加载失败时的重试按钮（2026-12-06）。和说明文字同一行，别太抢眼 */
.ch-mermaid-retry {
  margin: 8px 0 6px;
  padding: 5px 12px;
  min-height: 32px;
  border: 1px solid #d8dee4;
  border-radius: 8px;
  background: #fff;
  color: #1f2328;
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.ch-mermaid-retry:hover { background: #f3f4f6; }
.ch-mermaid-retry:focus-visible { outline: 2px solid #4a7dff; outline-offset: 2px; }
/* 加载失败时源码块在 div 里，去掉 pre 自带的外边距 */
.ch-mermaid-src pre { margin: 0; padding: 0; background: none; border: 0; }

/* ---- 待发图片预览条（输入框上方，2026-12-06）----
   用户在发送前要能看清选了哪几张；放在输入框上方而不是下方，
   是因为手机键盘弹出时下方的元素会被挡住。 */
.ch-attach {
  display: flex; align-items: center; gap: 8px;
  margin-bottom: 8px;
  overflow-x: auto;
  /* 横向滚动不显示滚动条，免得在输入框上方多一条灰线 */
  scrollbar-width: none;
}
.ch-attach::-webkit-scrollbar { display: none; }

.ch-thumb {
  position: relative; flex: none;
  width: 56px; height: 56px;
  border-radius: 10px; overflow: hidden;
  background: #f6f8fa; border: 1px solid #e5e8ec;
}
.ch-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }

/* 缩略图右上角的移除键：44px 热区做不到（图才 56px），给 24px + 足够对比度 */
.ch-thumb-x {
  position: absolute; top: 2px; right: 2px;
  width: 22px; height: 22px;
  display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: 50%;
  background: rgba(31, 35, 40, .72); color: #fff;
  font-size: 15px; line-height: 1;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.ch-thumb-x:hover { background: rgba(31, 35, 40, .9); }

/* 选图失败的原因：不弹窗打断，挂在预览条同一行 */
.ch-attach-err {
  flex: 0 0 auto; font-size: 12px; color: #cf222e;
  max-width: 60%; line-height: 1.4;
}

/* ---- 气泡里的图片（用户消息）---- */
.ch-bubble-imgs {
  display: flex; flex-wrap: wrap; gap: 6px;
  justify-content: flex-end;
  margin-bottom: 6px;
}
.ch-bubble-img {
  max-width: 180px; max-height: 180px;
  border-radius: 10px; object-fit: cover;
  display: block;
  /* 图片压在气泡外侧，和气泡同样的边距感 */
  border: 1px solid #e5e8ec;
}

/* ---- 「+」展开的吸底面板 ----
   在 .ch-composer 内部、底栏上方；不用 fixed 遮罩，键盘弹出时自然跟着输入区走。 */
.ch-sheet {
  margin-top: 8px;
  border: 1px solid #e5e8ec; border-radius: 14px;
  background: #fff;
  box-shadow: 0 8px 24px rgba(31, 35, 40, .10);
  padding: 10px 10px 8px;
  max-height: min(52vh, 380px);
  overflow-y: auto;
  /* 面板从下往上长出来，不跳动 */
  animation: ch-sheet-in .14s ease-out;
}
@keyframes ch-sheet-in {
  from { opacity: 0; transform: translateY(6px); }
  to   { opacity: 1; transform: none; }
}
@media (prefers-reduced-motion: reduce) {
  .ch-sheet { animation: none; }
  .ch-plus svg { transition: none !important; }
}
.ch-sheet-sec + .ch-sheet-sec { margin-top: 10px; }
.ch-sheet-title {
  display: block; padding: 0 4px 6px;
  font-size: 11.5px; font-weight: 600; color: #8b949e;
  letter-spacing: .02em;
}

/* 两个新功能：并排小卡。后端没开时 disabled，右侧挂「暂未开放」 */
.ch-sheet-acts { display: flex; gap: 8px; }
.ch-feat {
  flex: 1 1 0; min-width: 0;
  display: inline-flex; align-items: center; gap: 7px;
  padding: 9px 10px;
  border: 1px solid #e5e8ec; border-radius: 10px;
  background: #fafbfc; color: #1f2328;
  font: inherit; font-size: 13px;
  cursor: pointer; text-align: left;
}
.ch-feat svg { flex: none; width: 17px; height: 17px; color: #57606a; }
.ch-feat span { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ch-feat em {
  flex: none; margin-left: auto;
  font-style: normal; font-size: 11px; color: #8b949e;
}
.ch-feat:disabled { color: #8b949e; cursor: default; background: #f6f8fa; }
.ch-feat:disabled svg { color: #b6bec6; }
/* 已打开的功能（联网）：蓝底 + 蓝字，和「关」有明显的视觉差 */
.ch-feat.on {
  background: #eef4ff; border-color: #c8dcff; color: #1a4fb4;
}
.ch-feat.on svg { color: #2f6feb; }
.ch-feat.on em { color: #2f6feb; font-weight: 600; }

/* 模型清单：一行一个，选中项底色 + 勾 */
.ch-sheet-models { display: flex; flex-direction: column; gap: 2px; }
.ch-mitem {
  display: flex; align-items: center; gap: 8px;
  width: 100%; padding: 9px 10px;
  border: 0; border-radius: 9px; background: none;
  color: #1f2328; font: inherit; font-size: 14px;
  cursor: pointer; text-align: left;
  -webkit-tap-highlight-color: transparent;
}
.ch-mitem:hover:not(:disabled) { background: #f4f6f8; }
.ch-mitem.on { background: #eef4ff; }
.ch-mitem.on .ch-mitem-name { font-weight: 600; }
.ch-mitem:disabled { color: #8b949e; cursor: default; }
.ch-mitem-name { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ch-mitem-tag { flex: none; font-size: 12px; color: #656d76; }
.ch-mitem svg { flex: none; margin-left: auto; color: #2f6feb; }

/* 额度：常驻显示「已用 $x.xx / 限额 $y.yy」+ 细进度条。
   在底栏第二行，**和模型 / 提示语各占一行**，不挤。 */
.ch-quota { flex: 1 1 auto; min-width: 0; text-align: left; }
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
  padding: 16px 14px 12px;
  display: flex; flex-direction: column;
}
/* 消息条：撑满滚动容器的高度（min-height: 100%），否则「内容不满一屏」时
   空态说明会贴在顶部而不是居中。间距放在这里而不是滚动容器上，
   是因为 gap 不参与 padding 计算，居中会偏。 */
.ch-scroll-inner {
  flex: 1 1 auto; min-height: 100%;
  display: flex; flex-direction: column; gap: 12px;
}
.ch-loading { margin: 4px 0; font-size: 12.5px; color: #8b949e; text-align: center; }

/* 一条消息：左右分开靠 align，不靠 float */
.ch-msg { display: flex; flex-direction: column; max-width: 100%; }
/* 最后一条消息下面留出呼吸空间（2026-12-05 用户反馈：输入框贴着最后一个气泡太挤）。
   用 padding 而不是 margin：margin 在 flex 容器里会和滚动到底部的高度计算打架，
   表现成「滚到底还差一截没露出来」。滚到底时这一块正好把气泡从输入框上推开。 */
.ch-scroll-inner > :last-child { padding-bottom: 20px; }
.ch-msg.user { align-items: flex-end; }
.ch-msg.assistant { align-items: flex-start; }

/* 气泡：宽度上限取两者较小值——手机上 86%，宽屏 760px。
   长英文 / URL 必须强制断行，否则手机上会横向滚。 */
.ch-bubble {
  max-width: min(86%, 760px);
  padding: 10px 13px;
  border-radius: 14px;
  font-size: 15px; line-height: 1.65;
  overflow-wrap: anywhere; word-break: break-word;
}
.ch-msg.user .ch-bubble {
  background: #1f2328; color: #fff;
  border-bottom-right-radius: 4px;
  /* 用户输入是纯文本：换行、连续空格原样保留，不解析 Markdown */
  white-space: pre-wrap;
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

/* 纯文本兜底（用户消息 / 超长回答退回纯文本时）：保换行、保空白 */
.ch-plaintext { white-space: pre-wrap; }

/* ---- 进度提示（2026-12-06）：联网搜索中 / 整理中 ----
   显示在空气泡里，替换原来那个光标。要点：
   - 一眼看出「它在干活」，不是卡住了；
   - 不能太花哨，搜索可能要十几秒，动效太强会烦。 */
.ch-progress {
  display: inline-flex; align-items: center; gap: 8px;
  color: #57606a; font-size: 14px;
}
/* 三个点轮流呼吸：比转圈轻，比静态文字有生命感 */
.ch-progress-dot {
  width: 6px; height: 6px; border-radius: 50%;
  background: #2f6feb; flex: none;
  animation: ch-progress-pulse 1.2s ease-in-out infinite;
}
@keyframes ch-progress-pulse {
  0%, 100% { opacity: .25; transform: scale(.85); }
  50%      { opacity: 1;   transform: scale(1); }
}
/* 动效减弱偏好：不要呼吸，静态圆点 + 文案就够表达「在跑」 */
@media (prefers-reduced-motion: reduce) {
  .ch-progress-dot { animation: none; opacity: .8; }
}

/* ---- Markdown（E1）：块级标签分别排版，不用 pre-wrap 一把梭 ---- */
.ch-md { overflow-wrap: anywhere; word-break: break-word; }
.ch-md > :first-child { margin-top: 0; }
.ch-md > :last-child { margin-bottom: 0; }
.ch-md p { margin: 0 0 .6em; }
.ch-md h1, .ch-md h2, .ch-md h3, .ch-md h4, .ch-md h5, .ch-md h6 {
  margin: 1em 0 .45em; line-height: 1.35; font-weight: 600;
}
.ch-md h1 { font-size: 1.3em; }
.ch-md h2 { font-size: 1.18em; }
.ch-md h3 { font-size: 1.08em; }
.ch-md h4, .ch-md h5, .ch-md h6 { font-size: 1em; }

/* 列表：保留项目符号，缩进两格；嵌套列表少缩一点 */
.ch-md ul, .ch-md ol { margin: 0 0 .6em; padding-left: 1.4em; }
.ch-md li { margin: .18em 0; }
.ch-md li > ul, .ch-md li > ol { margin: .18em 0 .1em; }

/* 引用块：左边一条竖线 */
.ch-md blockquote {
  margin: 0 0 .6em; padding: .1em 0 .1em .8em;
  border-left: 3px solid #d8dee4; color: #57606a;
}

/* 行内代码：浅底、等宽，注意**不能**影响 pre 里的 code */
.ch-md :not(pre) > code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  font-size: .88em;
  padding: .12em .34em;
  border-radius: 5px;
  background: #f3f4f6;
  color: #24292f;
  white-space: break-spaces;
}

/* 代码块：横向滚动（不改行、不折行——折行的代码最难读），
   max-width 靠父级气泡的 min() 收住，不会把页面撑宽 */
.ch-md pre {
  margin: 0 0 .6em;
  padding: 10px 12px;
  border-radius: 9px;
  background: #f6f8fa;
  border: 1px solid #e5e8ec;
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  font-size: 13px; line-height: 1.55;
  /* 手机横滚时让滑块细一点，不抢视觉 */
  scrollbar-width: thin;
}
.ch-md pre > code {
  display: block;
  background: none; padding: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  white-space: pre;
  color: #24292f;
}

/* 表格：允许横向滚动（宽表在手机上必然超宽），行间浅线 */
.ch-md table {
  display: block; width: max-content; max-width: 100%;
  overflow-x: auto;
  border-collapse: collapse;
  margin: 0 0 .6em;
  font-size: 13.5px;
}
.ch-md th, .ch-md td {
  border: 1px solid #e5e8ec; padding: 5px 9px;
  text-align: left; vertical-align: top;
}
.ch-md th { background: #f6f8fa; font-weight: 600; white-space: nowrap; }

.ch-md hr { border: 0; border-top: 1px solid #e5e8ec; margin: .9em 0; }
.ch-md img { max-width: 100%; height: auto; border-radius: 8px; }
.ch-md a { color: #0969da; text-decoration: underline; text-underline-offset: 2px; }
.ch-md a:hover { color: #0550ae; }
.ch-md strong { font-weight: 600; }

/* ---------- 代码高亮主题（rehype-highlight / highlight.js 的 token 类） ---------- */
/* 配色照抄 GitHub 浅色主题（highlight.js 的 github.css）的 token 颜色，
   底色仍是站内的 #f6f8fa，不另引一份主题文件。
   类名前缀是 hljs-（rehype-highlight 默认），和 markdownPipeline 的白名单
   hljs-* 放行一一对应：CSS 里写了但白名单没放行的类名永远不会生效，
   改一边必须看另一边。 */
.ch-md .hljs { background: transparent; color: #24292f; }
.ch-md .hljs-doctag,
.ch-md .hljs-keyword,
.ch-md .hljs-meta .hljs-keyword,
.ch-md .hljs-template-tag,
.ch-md .hljs-template-variable,
.ch-md .hljs-type,
.ch-md .hljs-variable.language_ { color: #cf222e; }
.ch-md .hljs-title,
.ch-md .hljs-title.class_,
.ch-md .hljs-title.class_.inherited__,
.ch-md .hljs-title.function_ { color: #8250df; }
.ch-md .hljs-attr,
.ch-md .hljs-attribute,
.ch-md .hljs-literal,
.ch-md .hljs-meta,
.ch-md .hljs-number,
.ch-md .hljs-operator,
.ch-md .hljs-variable,
.ch-md .hljs-selector-attr,
.ch-md .hljs-selector-class,
.ch-md .hljs-selector-id { color: #0550ae; }
.ch-md .hljs-regexp,
.ch-md .hljs-string,
.ch-md .hljs-meta .hljs-string { color: #0a3069; }
.ch-md .hljs-built_in,
.ch-md .hljs-symbol { color: #953800; }
.ch-md .hljs-comment,
.ch-md .hljs-code,
.ch-md .hljs-formula { color: #6e7781; font-style: italic; }
.ch-md .hljs-name,
.ch-md .hljs-quote,
.ch-md .hljs-selector-tag,
.ch-md .hljs-selector-pseudo { color: #116329; }
.ch-md .hljs-subst { color: #24292f; }
.ch-md .hljs-section { color: #0550ae; font-weight: 600; }
.ch-md .hljs-bullet { color: #953800; }
.ch-md .hljs-emphasis { color: #24292f; font-style: italic; }
.ch-md .hljs-strong { color: #24292f; font-weight: 600; }
/* 删除的行（diff）用浅红底，和站点错误色一致 */
.ch-md .hljs-addition { color: #116329; background: #dafbe1; }
.ch-md .hljs-deletion { color: #82071e; background: #ffebe9; }

/* 代码块右上角标语言名（可选）：绝对定位在 pre 的右上角，不参与滚动内容 */
.ch-md pre { position: relative; padding-top: 22px; }
.ch-md .ch-code-lang {
  position: absolute; top: 0; right: 0;
  padding: 3px 9px;
  border-radius: 0 8px 0 8px;
  background: #eef1f4; color: #57606a;
  font-size: 10.5px; line-height: 1.4; font-weight: 600;
  letter-spacing: .02em;
  pointer-events: none;
  user-select: none;
}
/* 没标语言的代码块不加顶部留白（不留一条空气）——没有角标时 padding-top 收回 */
.ch-md pre:not([data-lang]) { padding-top: 10px; }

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
  font: inherit; cursor: pointer;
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

/* 底栏第二行：额度 / 提示语 / 新建。**额度单独占宽度**，提示语可以省略号 */
.ch-foot {
  display: flex; align-items: center; gap: 10px;
  margin-top: 6px; min-height: 20px;
}
.ch-foot .ch-tip { flex: 0 1 auto; min-width: 0; font-size: 11.5px; color: #8b949e;
                   overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ch-foot .ch-dotsep { margin-left: auto; }
.ch-clear {
  flex: none; border: 0; background: none; padding: 2px 4px;
  color: #656d76; font: inherit; font-size: 12.5px; cursor: pointer;
}
.ch-clear:hover:not(:disabled) { color: #1f2328; text-decoration: underline; }
.ch-clear:disabled { color: #c4ccd4; cursor: default; }

/* 顶部那条「额度用完 / 被裁了 / 没存上 / 删除结果」的通告，正常时不占位 */
.ch-notice {
  flex: none; padding: 8px 14px;
  background: #fff8e1; border-bottom: 1px solid #f0d58c;
  color: #7a5b00; font-size: 12.5px; line-height: 1.5;
  display: flex; align-items: center; gap: 8px;
}
/* 删除成功这类「说明一下就好」的，用中性色，不要和警告抢注意力 */
.ch-notice.info {
  background: #f6f8fa; border-bottom-color: #e5e8ec; color: #57606a;
}
.ch-notice .ch-dismiss {
  flex: none; margin-left: auto;
  min-width: 28px; min-height: 28px;
  border: 0; border-radius: 6px; background: none;
  color: inherit; font-size: 16px; line-height: 1; opacity: .65;
  cursor: pointer;
}
.ch-notice .ch-dismiss:hover { opacity: 1; background: rgba(0,0,0,.05); }

@media (prefers-reduced-motion: reduce) {
  /* 本页没有滑出动画了，这条留给以后加动效时提醒「要关掉」 */
}

/* ---- 窄屏（手机）微调 ---- */
@media (max-width: 520px) {
  .ch-top { padding: 8px 12px; gap: 8px; }
  /* 窄屏上「对话列表在左上角菜单」那句会跟标题抢空间，藏掉（菜单键就在左上角，看得见） */
  .ch-head-hint { display: none; }
  /* 底栏两行在手机上也会挤：提示语让位给额度和「新建」 */
  .ch-foot .ch-dotsep { display: none; }
  .ch-scroll { padding: 12px 10px 6px; }
  .ch-bubble { max-width: 92%; }
  .ch-composer { padding: 8px 10px calc(8px + env(safe-area-inset-bottom, 0)); }
  .ch-md pre { font-size: 12.5px; padding: 9px 10px; }
}

/* ================================================================== */
/* 站点抽屉里的「最近的对话」分组（SiteMenu 渲染，样式跟着这份走）      */
/* ================================================================== */
/* 为什么放在这里：见 SiteMenu.tsx 里注入处的注释。类名统一 sh-chat-*，
   和抽屉自己的 sh-nav / sh-foot 互不重叠。 */

/* 分组容器：贴在「对话」那一条下面，左右留白和 sh-nav 对齐（14px） */
.chat-panel { padding: 0 14px 4px; }
/* 分组里的列表项也用 sh-nav 的左右留白，保证两个列表左边缘对齐 */

/* 分组标题：整行按钮，三角 + 文字，点一下折叠 */
.chat-head {
  display: flex; align-items: center; gap: 6px;
  width: 100%; min-height: 32px; padding: 0 6px;
  border: 0; border-radius: 8px; background: none;
  color: #57606a; font: inherit; font-size: 12px; font-weight: 600;
  cursor: pointer; text-align: left;
  -webkit-tap-highlight-color: transparent;
}
.chat-head:hover { background: #f3f4f6; }
.chat-head:focus-visible { outline: 2px solid #4a7dff; outline-offset: 1px; }
.chat-head svg { flex: none; transition: transform .15s ease; }
.chat-head[aria-expanded="true"] svg { transform: rotate(90deg); }
.chat-head .txt { flex: 1 1 auto; min-width: 0; overflow: hidden;
                  text-overflow: ellipsis; white-space: nowrap; }
@media (prefers-reduced-motion: reduce) { .chat-head svg { transition: none; } }

/* 列表：最多 20 条，后面跟着「新建对话」 */
.chat-list {
  display: flex; flex-direction: column; gap: 4px;
  /* 每一条都撑满分组宽度（默认 stretch 也行，写出来免得以后有人改掉） */
  align-items: stretch;
  max-height: 46vh; overflow-y: auto; overscroll-behavior-y: contain;
  -webkit-overflow-scrolling: touch;
  padding: 2px 0;
}

/* 一条会话：标题 + 删除键。⚠️ 不要把它做成整行 button：
   里面还有一个删除按钮，button 套 button 是无效 HTML，键盘顺序也会乱。
   整行是容器，点击目标是里面的 a 链接。 */
/* 一条会话。
   （2026-12-05 用户两次反馈「列表 item 样式不好看」。第一次我把时间从左下居中改成
   左对齐，还是不对——真正的问题是**尺寸和上面的主导航完全不是一套**：
   主导航项 48px 高 / 圆角 10 / 字号 15，会话项 40px / 圆角 8 / 字号 13。
   两个列表紧挨着却各长各的，眼睛看到的就是「一坨东西堆在那里」。
   现在统一成和 sh-nav 同一套：48px 高、圆角 10、字号 15、gap 4。） */
.chat-item {
  display: flex; align-items: center; gap: 2px;
  min-height: 48px;
  border-radius: 10px;
  -webkit-user-select: none; user-select: none;
  -webkit-touch-callout: none;
}
.chat-item:hover { background: #f3f4f6; }
/* 当前会话：浅底 + 左边一条黑边（和 sh-nav 的 aria-current 同一种记号） */
.chat-item.active { background: #eef1f4; }
.chat-item.confirming { background: #fff1f0; }

/* 会话项是一行 a，但它渲染在 sh-nav 那个 nav 容器里面，
   要压住 _components/styles.ts 里 .sh-nav a 那一套（选择器优先级 0,1,1），
   所以这里**所有关键属性都用 .chat-item .chat-link（0,2,0）**：
   - .sh-nav a 的 align-items: center 会让标题被 stretch、时间被居中，
     看着「标题左、时间中」对不齐（2026-12-05 用户两次反馈的怪样子）；
   - 同理 min-height / 字号 / 圆角都要显式覆盖。 */
.chat-item .chat-link {
  flex: 1 1 auto; min-width: 0;
  /* 只有一行内容了：横向布局、垂直居中，和主导航项完全一致 */
  display: flex; align-items: center;
  min-height: 48px; padding: 0 12px;
  border-radius: 10px;
  color: #1f2328; font-size: 15px; font-weight: 400; line-height: 1.3;
  text-decoration: none;
  /* ⚠️ 必须有：下面的 .chat-item.active .chat-link::before 是 position:absolute，
     需要一个定位祖先。没有它时它会相对更外层的容器定位，那条竖线就跑到
     标题文字中间去了（2026-12-05 用户截图报告的「难看的竖线」）。 */
  position: relative;
}
/* .sh-nav a 还有 hover 背景和 min-height，这里压掉它的 hover 背景，
   保留 .chat-item 自己那层（否则 hover 会叠出两层色） */
.chat-item .chat-link:hover { background: none; }
.chat-link:hover { text-decoration: none; }
.chat-link:focus-visible { outline: 2px solid #4a7dff; outline-offset: -2px; }
/* 当前会话：左边一条黑边（和 sh-nav 的 aria-current 同一种记号）。
   用 top/left 明确锚在 .chat-link 的左内边缘，不再靠负 margin 猜——
   负 margin 在字号 / 行高变化时会漂到文字中间去。 */
.chat-item.active .chat-link::before {
  content: ""; position: absolute; top: 50%; left: 2px;
  transform: translateY(-50%);
  width: 3px; height: 16px; border-radius: 2px; background: #1f2328;
}
/* 当前会话的正文往右让 4px，避免文字压在那条竖线上 */
.chat-item.active .chat-link { padding-left: 12px; }

.chat-title {
  display: block; width: 100%;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  /* 和主导航项一样的字重，整个抽屉只有一种主文字风格 */
  font-weight: 500;
}

/* 删除键：34px，鼠标悬停 / 键盘 focus / 当前会话 / 长按露出才显示。
   手机上没有悬停（那 34px 太容易误触），所以窄屏默认常显——见下面的媒体查询。 */
.chat-del {
  flex: none;
  display: none; align-items: center; justify-content: center;
  width: 34px; height: 34px; margin-right: 4px;
  border: 0; border-radius: 8px; background: none;
  color: #8b949e; cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.chat-item:hover .chat-del,
.chat-item:focus-within .chat-del,
.chat-item.active .chat-del { display: inline-flex; }
.chat-del:hover { background: #fde8e6; color: #cf222e; }
.chat-del:focus-visible { outline: 2px solid #4a7dff; outline-offset: 1px; }

/* 确认态：**必须写清后果**。第一次点的按钮写的是「删除」，第二次只写「确定」，
   很多人会以为是普通确认而直接点下去——而硬删没有后悔药。 */
.chat-del.sure {
  display: inline-flex; flex: 1 1 auto;
  width: auto; min-height: 32px; margin: 3px 4px 3px 0; padding: 0 8px;
  border: 1px solid #f0b8b3; border-radius: 8px;
  background: #cf222e; color: #fff;
  font: inherit; font-size: 11.5px; font-weight: 600; white-space: nowrap;
}
.chat-item.confirming .chat-link { display: none; }
.chat-del.sure:hover { background: #a40e26; }

/* 新建：分组最下面一条，和列表其它行区分开（虚线边） */
.chat-new {
  display: flex; align-items: center; justify-content: center; gap: 6px;
  width: 100%; min-height: 36px; margin-top: 2px;
  border: 1px dashed #d8dee4; border-radius: 8px; background: #fff;
  color: #57606a; font: inherit; font-size: 12.5px; font-weight: 500;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.chat-new:hover { background: #f6f8fa; color: #1f2328; }
.chat-new:focus-visible { outline: 2px solid #4a7dff; outline-offset: 1px; }

/* 提示 / 错误 / 重试 */
.chat-hint { margin: 4px 6px; font-size: 11.5px; line-height: 1.5; color: #8b949e; }
.chat-err { margin: 4px 6px; }
.chat-err p { margin: 0 0 4px; font-size: 11.5px; line-height: 1.5; color: #cf222e; }
.chat-err button {
  border: 1px solid #d8dee4; border-radius: 6px; background: #fff;
  padding: 3px 8px; font: inherit; font-size: 11.5px; color: #57606a;
  cursor: pointer;
}
.chat-err button:hover { background: #f3f4f6; }

/* 手机：没有悬停，删除键常显（34px 也够小，不会盖住标题） */
@media (max-width: 899px) {
  .chat-del { display: inline-flex; }
}

/* 键盘弹起时（Android 会缩视口）整页跟着缩，输入区始终可见，
   因为骨架是 flex + 100dvh，不靠任何固定定位 */
`;
