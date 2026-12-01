/**
 * 控制台和记录页共用的内联样式。
 * 两个页面都要 <style dangerouslySetInnerHTML>，放这里免得抄两份、以后改一处。
 */
export const css = `
* { box-sizing: border-box; }
/* 2026-12-01：页面留白微调。以前 32/20，卡片 18/20，内容贴得太近。
   现在页面层 36/22、卡片层 22/24——主要是把「卡片内圈」拉开，
   页面外边距只加一点点，不然手机上内容区会太窄。 */
body { font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
       margin: 0; padding: 36px 22px; background: #fafbfc; color: #1f2328; }
main { max-width: 960px; margin: 0 auto; }
main.center { display: flex; align-items: center; justify-content: center; min-height: 60vh; }
h1 { font-size: 22px; margin: 0 0 4px; }
.sub { color: #656d76; font-size: 13px; margin: 0 0 20px; }
.head { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
.head .acts { display: flex; gap: 8px; align-items: center; flex: none; }
a.ghost { display: inline-block; text-decoration: none; line-height: 1.4; }
.ghost { border: 1px solid #d8dee4; background: #fff; border-radius: 6px;
         padding: 5px 12px; font-size: 13px; cursor: pointer; color: #57606a; }
.ghost:hover { background: #f3f4f6; }
#login { width: 300px; display: flex; flex-direction: column; }
#login h1 { margin-bottom: 2px; }
#login input { border: 1px solid #d8dee4; border-radius: 6px; padding: 9px 12px;
               font-size: 14px; margin-bottom: 10px; }
#login input:focus { outline: 2px solid #4a7dff; outline-offset: -1px; border-color: transparent; }
#login button { background: #1f2328; color: #fff; border: 0; border-radius: 6px;
                padding: 9px 12px; font-size: 14px; cursor: pointer; }
#login button:disabled { opacity: .5; cursor: default; }
.back { display: block; text-align: center; font-size: 12.5px; color: #656d76;
        text-decoration: none; margin-top: 14px; }
.back:hover { color: #1f2328; text-decoration: underline; }
.err { color: #cf222e; font-size: 12.5px; min-height: 18px; margin: 8px 0 0; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; margin-bottom: 24px; }
.card { background: #fff; border: 1px solid #d8dee4; border-radius: 8px; padding: 14px 16px; }
.card .lbl { font-size: 12px; color: #656d76; }
.card .val { font-size: 22px; font-weight: 600; margin-top: 4px; }
section { background: #fff; border: 1px solid #d8dee4; border-radius: 10px; padding: 22px 24px; margin-bottom: 20px; }
h2 { font-size: 15px; margin: 0 0 14px; }
.tabs { display: flex; gap: 6px; margin-bottom: 20px; }
.tabs button { border: 1px solid #d8dee4; background: #fff; border-radius: 6px; padding: 5px 14px; cursor: pointer; font-size: 13px; }
.tabs button.on { background: #1f2328; color: #fff; border-color: #1f2328; }

/* 图 / 表 切换 */
.viewtabs { display: flex; gap: 6px; margin: -6px 0 10px; }
.viewtabs button { border: 1px solid #d8dee4; background: #fff; border-radius: 6px;
                   padding: 3px 12px; font-size: 12px; cursor: pointer; color: #57606a; }
.viewtabs button.on { background: #1f2328; color: #fff; border-color: #1f2328; }
.recharts-wrapper text { font-family: inherit; }
table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
th { text-align: left; color: #656d76; font-weight: 500; border-bottom: 1px solid #d8dee4; padding: 6px 8px; }
td { padding: 6px 8px; border-bottom: 1px solid #f0f2f4; }
.mono { font-family: ui-monospace, Menlo, monospace; }
.ok { color: #1a7f37; } .bad { color: #cf222e; font-weight: 600; }
.dim { color: #8b949e; font-size: 13px; }

/* 账单 */
/* 标题 + 右侧控件的一行。标题永远不许被挤压换行：
   手机上宽度不够时让右边那块换到下一行，而不是把「已配置」压成两行。 */
.billhead { display: flex; justify-content: space-between; align-items: center;
            gap: 10px 12px; flex-wrap: wrap; margin-bottom: 14px; }
.billhead h2 { margin: 0; white-space: nowrap; flex: none; }
/* 右侧控件块：能排一排就排一排，放不下整体掉到下一行 */
.billhead > *:not(h2) { margin-left: auto; }
.bill .cards { margin-bottom: 12px; }
.val.neg { color: #cf222e; }
.note { background: #fff8e1; border: 1px solid #f0d58c; border-radius: 6px;
        padding: 8px 12px; font-size: 12.5px; color: #7a5b00; margin: 0 0 14px; }
.adjust { display: flex; gap: 8px; align-items: center; margin-bottom: 6px; flex-wrap: wrap; }
.adjust input { border: 1px solid #d8dee4; border-radius: 6px; padding: 7px 10px;
                font-size: 13px; width: 150px; }
.adjust input:focus { outline: 2px solid #4a7dff; outline-offset: -1px; border-color: transparent; }
.primary { background: #1f2328; color: #fff; border: 0; border-radius: 6px;
           padding: 7px 14px; font-size: 13px; cursor: pointer; }
.primary:hover { background: #30363d; }
.hint { color: #8b949e; font-size: 12px; margin: 0 0 14px; }
.del { border: 0; background: none; color: #cf222e; font-size: 12px; cursor: pointer; padding: 2px 4px; }
.del:hover { text-decoration: underline; }

/* ---- 最近调用 / 记录页：宽屏用表格，窄屏换成可展开的列表 ---- */
.recent-list { display: none; }
.rrow { border-bottom: 1px solid #f0f2f4; }
.rrow:last-child { border-bottom: 0; }
.rmain { display: flex; align-items: center; gap: 10px; padding: 8px 2px; }
.rtime { display: flex; flex-direction: column; line-height: 1.25; min-width: 46px; }
.rtime b { font-size: 12.5px; font-weight: 600; }
.rtime span { font-size: 10.5px; color: #8b949e; }
.rmodel { flex: 1; min-width: 0; font-size: 12.5px; overflow: hidden;
          text-overflow: ellipsis; white-space: nowrap; }
.rstat { font-size: 12px; font-weight: 600; min-width: 30px; text-align: right; }

/* 展开按钮：跟其他按钮同款样式 */
.rbtn { flex: none; width: 30px; height: 24px; line-height: 1; padding: 0;
        border: 1px solid #d8dee4; background: #fff; border-radius: 6px;
        color: #57606a; font-size: 14px; cursor: pointer; }
.rbtn:hover { background: #f3f4f6; }
.rbtn[aria-expanded="true"] { background: #f3f4f6; border-color: #b9c0c8; }

/* 高度过渡：0fr -> 1fr，内容撑开时自动渐变，不用写死高度 */
.rdetail { display: grid; grid-template-rows: 0fr; transition: grid-template-rows .25s ease; }
.rrow.open .rdetail { grid-template-rows: 1fr; }
.rinner { overflow: hidden; }
.rinner > div { display: flex; gap: 10px; padding: 2px 2px 4px; font-size: 12px; }
.rinner > div:last-child { padding-bottom: 10px; }
.rinner span { color: #8b949e; min-width: 46px; flex: none; }
.rinner code { font-family: ui-monospace, Menlo, monospace; word-break: break-all; }
/* ---- 单价表单：用样式区分「没填」和「填了」 ---- */
/* 没填：灰底 + 虚线边，一眼看出是待填的空位 */
.field.empty { background: #f6f8fa; border-style: dashed; border-color: #c4ccd4; color: #656d76; }
.field.empty::placeholder { color: #a5adb6; }
/* 填了：白底实线，跟空位明显不同 */
.field.filled { background: #fff; border-style: solid; border-color: #1f2328; font-weight: 500; }
/* 内容不合法：红框 */
.field.invalid { background: #fff; border-color: #cf222e; border-style: solid; }
.field.invalid:focus { outline-color: #cf222e; }
/* 修改模式下不可改的模型名 */
.field.ro { background: #eef1f4; border-style: solid; border-color: #c4ccd4; color: #57606a; cursor: not-allowed; }

/* 新增 / 修改 徽标：颜色区分，不靠文字猜 */
.badge { font-size: 11px; padding: 2px 9px; border-radius: 999px; font-weight: 600; flex: none; }
.badge-new { background: #ddf4ff; color: #0969da; border: 1px solid #b6e0fe; }
.badge-edit { background: #fff4e5; color: #9a6700; border: 1px solid #f5d9a8; }

/* 表格里的「修改」文字按钮，和红色的「删除」分开 */
.rowacts { white-space: nowrap; }
.link { border: 0; background: none; color: #0969da; font-size: 12px; cursor: pointer; padding: 2px 6px; }
.link:hover { text-decoration: underline; }

/* ---- 已配置列表的搜索框 ---- */
.searchwrap { display: flex; align-items: center; gap: 8px 10px; flex-wrap: wrap;
              min-width: 0; }
/* 输入框可以被压窄（150px 起），但不会再撑破标题那一行 */
.search { flex: 1 1 180px; width: auto; min-width: 150px; max-width: 260px; height: 32px; padding: 0 10px;
          border: 1px solid #d8dee4; border-radius: 6px; background: #fff;
          font-size: 13px; color: #1f2328; }
.search:focus { outline: 2px solid #4a7dff; outline-offset: -1px; border-color: transparent; }
.search::placeholder { color: #a5adb6; }
/* type=search 在 WebKit 里自带一个灰色叉，样式丑且和自定义冲突，藏掉 */
.search::-webkit-search-cancel-button { -webkit-appearance: none; }
.search::-webkit-search-decoration { -webkit-appearance: none; }
.searchcount { font-size: 12px; color: #8b949e; white-space: nowrap; }
/* 手机：视口不到 520 时（大致就是竖屏手机），标题和搜索框各占一整行，
   搜索框铺满。不要用 .searchwrap{width:100%} 那种写法——它在 640 以下也会生效，
   连 iPad 竖屏这种其实放得下的宽度都硬拆成两行。 */
@media (max-width: 520px) {
  body { padding: 24px 16px; }
  section { padding: 18px 16px; }
  .billhead { align-items: flex-start; }
  .billhead > *:not(h2) { margin-left: 0; flex: 1 1 100%; }
  .search { flex: 1 1 auto; width: 100%; max-width: none; min-width: 0; }
  .searchwrap { width: 100%; }
}

/* 未配单价的模型名标签：点一下填进表单 */
.mchip { margin: 0 6px 6px 0; padding: 4px 10px; border: 1px dashed #c4ccd4; background: #f6f8fa;
         border-radius: 6px; font-family: ui-monospace, Menlo, monospace; font-size: 12px;
         color: #1f2328; cursor: pointer; }
.mchip:hover { border-style: solid; border-color: #0969da; background: #f0f7ff; }
/* 只读版（普通用户看到的）：不可点，故意不做 hover 变化，免得看起来像能点 */
.mchip.ro { cursor: default; }
.mchip.ro:hover { border-style: dashed; border-color: #c4ccd4; background: #f6f8fa; }
.mchip-n { color: #8b949e; margin-left: 6px; font-size: 11px; }

/* 金额：等宽数字，一眼对齐 */
.rinner b.cost { font-family: ui-monospace, Menlo, monospace; }

/* ---- 查看更多 / 筛选 / 分页 ---- */
.more { display: flex; justify-content: center; margin-top: 14px; }

/* 筛选下拉：能并排就并排，放不下自动换行。
   现在两个筛选一行；以后加第三个/第四个，会自动排成 2+1 或 2+2，不会挤破。 */
.filters { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 14px; }
.filters select { flex: 1 1 110px; min-width: 0; max-width: 200px; height: 32px;
                  border: 1px solid #d8dee4; border-radius: 6px; background-color: #fff;
                  padding: 0 28px 0 10px; font-size: 13px; color: #1f2328; cursor: pointer;
                  appearance: none; -webkit-appearance: none;
                  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6'%3E%3Cpath d='M1 1l4 4 4-4' stroke='%2357606a' stroke-width='1.5' fill='none' stroke-linecap='round'/%3E%3C/svg%3E");
                  background-repeat: no-repeat; background-position: right 9px center; }
.filters select:focus { outline: 2px solid #4a7dff; outline-offset: -1px; border-color: transparent; }

/* 分页：‹ [n/总页数] ›。中间是输入框，上面浮一层显示「当前页/总页数」，
   显示层 pointer-events:none，点上去直接落到输入框。 */
.pager { display: flex; justify-content: center; align-items: center; gap: 8px; margin: 0 0 14px; }
.pager.bottom { margin: 14px 0 0; }
.pager .pnav { width: 34px; height: 30px; padding: 0; line-height: 1; cursor: pointer;
               border: 1px solid #d8dee4; background: #fff; border-radius: 6px;
               color: #57606a; font-size: 15px; }
.pager .pnav:hover:not(:disabled) { background: #f3f4f6; }
.pager .pnav:disabled { opacity: .45; cursor: default; }
.pjump { position: relative; width: 76px; height: 30px; }
.pjump .jump { width: 100%; height: 100%; padding: 0 6px; text-align: center;
               border: 1px solid #d8dee4; border-radius: 6px; background: #fff;
               font-size: 13px; color: #1f2328; font-variant-numeric: tabular-nums; }
.pjump .jump:focus { outline: 2px solid #4a7dff; outline-offset: -1px; border-color: transparent; }
.pjump .jump-label { position: absolute; inset: 0; display: flex; align-items: center;
                     justify-content: center; font-size: 13px; color: #1f2328;
                     pointer-events: none; font-variant-numeric: tabular-nums; }
.pjump .jump:focus + .jump-label { opacity: 0; }

@media (max-width: 640px) {
  .recent-list { display: block; }
  .wide-only { display: none; }
}
`;

/**
 * 用量信息页顶部「额度」区块专用的样式。
 *
 * 为什么不并进 css：css 是 dashboard / admin / records 三页共用的一份，
 * 管理页用不着进度条，塞进去只会让那份越滚越大。这里单独导出，只有 dashboard 引用。
 */
export const quotaCss = `
/* ---- 我的额度：进度条 ---- */
.qbar { position: relative; height: 8px; border-radius: 999px; background: #eef1f4;
        overflow: hidden; margin: 4px 0 12px; }
.qbar-fill { height: 100%; width: 0; border-radius: 999px; background: #1a7f37;
             transition: width .3s ease; }
/* 到顶 / 超了：变红，和「已用 >= 限额」的拦截状态对上 */
.qbar-full .qbar-fill { background: #cf222e; }
.quota .val { font-variant-numeric: tabular-nums; }
.quota .val.warn { color: #cf222e; }
`;
