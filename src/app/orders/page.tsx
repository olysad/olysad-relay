import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/session";
import { getWaffoChannelMode, type WaffoChannelMode } from "@/lib/settings";
import ToastBridge from "../_components/ToastBridge";
import { TOAST_HELPER_JS } from "../_components/toastHelper";

/**
 * 我的订单：充值下单（走爱发电还是 Waffo 由服务端开关决定）+ 订单列表 + 查单/取消。
 *
 * ## 用户永远只看到一个「去付款」按钮
 *
 * 渠道开关 `waffo_channel_mode` 由**管理员**在后台配，用户不需要（也不该）知道这笔钱
 * 最终进哪家收款渠道——页面只有一个按钮、一个文案。2026-12-10 用户明确否掉过
 * 「两个按钮并排让用户自己选」（`both`）的方案：那会把「钱付给谁」变成用户的选择题，
 * 退款和客服都说不清，容易出乱子。所以这个开关**只在服务端影响这一单走哪条**，
 * 不留任何客户端可见的分流痕迹。
 *
 * **服务端读开关、fail-closed**：读不到 / 值非法时 `getWaffoChannelMode()` 内部已落到
 * `afdian`，这里不另写一份解析器，也不在服务端建单（建单全在浏览器点按钮之后）。
 * 判定结果以 `CHANNEL` 常量内联进页面脚本——客户端**不再读一次开关**
 * （多一次请求，而且 settings 只能在服务端读）。
 *
 * 沿用 console / dashboard/calls 的写法：服务端组件只做「壳 + 内联脚本」，
 * 数据全部由浏览器 fetch 自己的接口拿，避免服务端组件再回头调自己的 API
 * （多一跳，还得把 Cookie 传来传去）。
 *
 * 样式内联写在文件里，不往 dashboard/styles.ts 追加——那个文件好几个人在改，
 * 追加段容易互相覆盖。
 */
export const metadata: Metadata = { title: "我的订单 · olysad-relay" };
export const dynamic = "force-dynamic";

/** 每页 20 笔（和后端 listOrders 一致）；下面脚本里用同一个数 */
const PAGE_SIZE = 20;
/** 充值额度输入框的默认值（美元本金） */
const AMOUNT_DEFAULT = 10;
/** 最低充值额度 $1：再低服务费分段累进算不出有意义的金额，也覆盖不了查单对账成本 */
const AMOUNT_MIN = 1;
/** 额度输入上限（美元），与 lib/serviceFee.ts 的 MAX_AMOUNT 对齐，超过基本是输错 */
const AMOUNT_MAX = 1_000_000;
/** 爱发电付款页单笔上限 ¥30000（docs/AFDIAN.md 实测记录） */
const CNY_LIMIT = 30000;
/** 「我已支付」点完后的冷却：给到账延迟留时间，也防连点 */
const COOLDOWN_MS = 30_000;

/**
 * 充值按钮的唯一文案。用户不需要知道走哪条渠道，所以无论开关是 `afdian` 还是 `waffo`
 * 都是这三个字；页脚说明、脚本里恢复按钮文案都用这一份，别写两遍。
 */
const PAY_BTN_LABEL = "去付款";

/**
 * 渠道开关 → 这一单走哪条（**唯一一处**判定）。
 *
 * 独立成纯函数是为了能在单测里直接求值（`tests/orders-waffo-entry.test.ts` 会把这段
 * 抠出来跑）：**只认 `waffo`，其余一律 `afdian`**。少了这一条，库里残留的旧值
 * （比如已经删掉的 `both`）或者将来新增的取值就会把用户带到一条我们没打算开的路上去；
 * 反过来落到 `afdian` 只是「退回本来就能用的那条」。
 *
 * 返回值就是内联进页面脚本的 `CHANNEL` 常量，客户端据此决定点按钮时调哪个接口。
 */
function channelOf(mode: WaffoChannelMode): "afdian" | "waffo" {
  return mode === "waffo" ? "waffo" : "afdian";
}

const css = `
/* ---- 基础（与 console 同款，只取本页用得到的部分） ---- */
* { box-sizing: border-box; }
body { font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
       margin: 0; padding: 32px 20px; background: #fafbfc; color: #1f2328; }
main { max-width: 960px; margin: 0 auto; }
h1 { font-size: 22px; margin: 0 0 4px; }
h2 { font-size: 15px; margin: 0; }
.sub { color: #656d76; font-size: 13px; margin: 0 0 20px; }
.head { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
.head .acts { display: flex; gap: 8px; align-items: center; flex: none; }
.ghost { border: 1px solid #d8dee4; background: #fff; border-radius: 6px;
         padding: 5px 12px; font-size: 13px; cursor: pointer; color: #57606a; }
.ghost:hover:not(:disabled) { background: #f3f4f6; }
a.ghost { display: inline-block; text-decoration: none; line-height: 1.4; }
.primary { background: #1f2328; color: #fff; border: 0; border-radius: 6px;
           padding: 7px 14px; font-size: 13px; cursor: pointer; }
.primary:hover:not(:disabled) { background: #30363d; }
button:disabled { opacity: .5; cursor: default; }
.ghost.danger { color: #cf222e; border-color: #f0b8b3; }
.ghost.danger:hover:not(:disabled) { background: #fff5f4; }
.dim { color: #8b949e; font-size: 12px; }

section { background: #fff; border: 1px solid #d8dee4; border-radius: 8px;
          padding: 18px 20px; margin-bottom: 20px; }

/* ---- 提示统一走顶部 toast（toastify-js，见 ToastBridge.tsx） ----
 * 以前这里有两块内联提示条（.toast / #err）插在文档流里，付款遮罩（z-index:1000）
 * 一开就被盖住，「没查到支付记录」这类关键反馈用户根本看不见。现在全部
 * 归一化到顶部浮层提示，不再往页面里插提示 DOM。 */

/* ---- 新建充值：美元额度输入 + 支付按钮 ---- */
.newpay { display: flex; gap: 10px; align-items: flex-end; flex-wrap: wrap; }
.field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.field label { font-size: 12px; color: #656d76; }
.field input { width: 160px; border: 1px solid #d8dee4; border-radius: 6px;
               padding: 8px 12px; font-size: 14px; font-variant-numeric: tabular-nums;
               font-family: inherit; }
.field input:focus { outline: 2px solid #4a7dff; outline-offset: -1px; border-color: transparent; }
.newpay .primary { padding: 9px 16px; }
.hint { color: #8b949e; font-size: 12px; line-height: 1.6; margin: 10px 0 0; }

/* ---- 实时报价：服务费 / 应付 / 汇率 ---- */
.quote { font-size: 12.5px; color: #57606a; min-height: 18px; margin: 8px 0 0;
         font-variant-numeric: tabular-nums; }
.quote b { color: #1f2328; }
.quote.bad { color: #cf222e; }
.quote.bad b { color: #cf222e; }

/* ---- 列表头 / 卡片网格 ---- */
.listhead { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; margin-bottom: 14px; }
/* ---- 订单表格：一行一笔，展开才看详情（2026-12-10 从卡片改成表格） ----
 * 为什么不用卡片：每张卡片 100+ px，20 笔就占满好几屏，用户翻订单要一直滑。
 * 现在一行 40px 左右，一屏能看到十几笔；详情收进可展开区域，需要才点开。
 * 手机上不横向滚动 —— 列信息用「主行 + 次要信息」两段，不用宽表格。 */
.grid { display: flex; flex-direction: column; border: 1px solid #d8dee4; border-radius: 8px; overflow: hidden; }
.order { display: flex; flex-direction: column; border-bottom: 1px solid #eaeef2; background: #fff; min-width: 0; }
.order:last-child { border-bottom: 0; }
.order.open { background: #fafbfc; }
/* 主行：单号 + 金额 + 状态，一行看完 */
.orow { display: flex; align-items: center; gap: 10px; padding: 10px 14px; cursor: pointer; }
.orow:hover { background: #f6f8fa; }
/* 次要信息行：渠道 / 时间 / 退款角标，字号更小 */
.osub { display: flex; align-items: center; gap: 8px; padding: 0 14px 9px; flex-wrap: wrap;
        font-size: 11.5px; color: #8b949e; }
.osub .sep { color: #d0d7de; }
.otop { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
.ono { font-family: ui-monospace, Menlo, monospace; font-size: 13.5px; font-weight: 600; }
/* 状态徽章：黄=待支付，绿=已到账，灰=再也不能操作的终态 */
.badge { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; font-weight: 600;
         border-radius: 999px; padding: 2px 9px; border: 1px solid transparent; flex: none; }
.badge::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.badge.pending { color: #7a5b00; background: #fff8e1; border-color: #f0d58c; }
.badge.credited { color: #1a7f37; background: #f0fbf0; border-color: #b7e4b9; }
.badge.done { color: #8b949e; background: #f6f8fa; border-color: #e1e4e8; }
/* 资金状态角标：橙=已退款（额度暂未收回），红=拒付/争议（要人处理） */
.badge.warn { color: #9a6700; background: #fff8e1; border-color: #f0d58c; }
.badge.bad { color: #cf222e; background: #ffebe9; border-color: #f0b8b3; }
/* 渠道标签：中性小标，不抢状态徽章的视觉 */
.ctag { display: inline-flex; align-items: center; font-size: 11px; font-weight: 500;
        color: #57606a; background: #f6f8fa; border: 1px solid #e1e4e8;
        border-radius: 4px; padding: 1px 6px; flex: none; }
/* Waffo 的「去付款」是 <a>，要长得像按钮 */
.oacts a.primary { display: inline-block; text-decoration: none; }
.kv { display: flex; justify-content: space-between; gap: 10px; font-size: 12.5px; }
.kv .k { color: #8b949e; flex: none; }
.kv .v { color: #1f2328; text-align: right; word-break: break-all; font-variant-numeric: tabular-nums; }
.kv .v.mono { font-family: ui-monospace, Menlo, monospace; font-size: 12px; }
.oacts { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 4px; }
/* 展开的详情区：默认收起，点了主行才出现 */
.odetail { display: none; padding: 4px 14px 12px; gap: 5px; flex-direction: column; }
.order.open .odetail { display: flex; }
/* 主行里的金额：右对齐、等宽数字，扫一眼能对齐 */
.oamt { margin-left: auto; font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; flex: none; }
.oarrow { color: #8b949e; font-size: 11px; flex: none; width: 12px; text-align: center; }
/* 未付款时金额前的小字「应」：区分「要付」和「已付」，避免误读 */
.oamt-prefix { font-size: 10.5px; color: #8b949e; font-weight: 400; margin-right: 1px; }
.oacts .ghost, .oacts .primary { padding: 6px 12px; font-size: 12.5px; }
.empty { color: #8b949e; text-align: center; padding: 30px 0; font-size: 13px; margin: 0; }

/* ---- 付款引导弹窗：建单 / 打开付款页后留在当前页，用户从爱发电切回来一眼看到 ---- */
.modal-mask {
  position: fixed; inset: 0; z-index: 1000; display: none;
  align-items: center; justify-content: center; padding: 20px;
  background: rgba(15, 20, 30, .45);
}
.modal-mask.open { display: flex; }
.modal {
  width: 100%; max-width: 420px; background: #fff; border-radius: 12px;
  padding: 22px 24px 20px; box-shadow: 0 16px 48px rgba(0, 0, 0, .28);
  animation: modalin .18s ease-out;
}
@keyframes modalin { from { opacity: 0; transform: translateY(8px) scale(.98); } }
.modalhead { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.modalhead h2 { font-size: 18px; margin: 0; }
.modal-x { border: 0; background: transparent; color: #8b949e; font-size: 22px;
           line-height: 1; padding: 0 2px; cursor: pointer; }
.modal-x:hover { color: #1f2328; }
.modallead { color: #57606a; font-size: 13px; line-height: 1.6; margin: 8px 0 14px; }
.modalkv { border-top: 1px solid #eef0f2; border-bottom: 1px solid #eef0f2;
           padding: 10px 0; margin-bottom: 16px; font-variant-numeric: tabular-nums; }
.modalkv .kv { font-size: 13px; padding: 3px 0; }
.modalacts { display: flex; flex-wrap: wrap; gap: 8px; }
/* 退款弹窗：金额是唯一主角，字号放大、居中 */
.refundbody { text-align: center; padding: 8px 0 4px; }
.refundamount { font-size: 34px; font-weight: 700; margin: 6px 0 10px;
                font-variant-numeric: tabular-nums; letter-spacing: -0.5px; }
.refundamount.zero { color: #8b949e; }
.modalacts .primary, .modalacts .ghost { flex: 1; min-width: 0; padding: 11px 8px; font-size: 13.5px; white-space: nowrap; }
/* 「去这里付款」是主操作：独占一行、字大一点；「我已付款」在第二行。
 * 取消不是按钮，是右上角的 ×（点它会先核对付款再关窗）。 */
.modalacts #paymodal-open { flex: 1 1 100%; padding: 12px; font-size: 14.5px; }
/* 订单号很长（WAF- 十六位），手机上单列放不下：单独一行，全宽 */
.modalkv .kv.wrap { flex-direction: column; gap: 2px; }
.modalkv .kv.wrap .v { text-align: left; font-size: 13px; }
/* 兜底的「打开收银台」直链：Safari 弹窗被拦时，用户点这里照样能进（新标签打开）。 */
.modalacts a.channellink {
  flex: 1 1 100%; padding: 12px; font-size: 14.5px; text-align: center;
  text-decoration: none; border-radius: 6px;
}
.modalacts a.channellink[hidden] { display: none; }
/* 主按钮与「兜底直链」不同时出现，同一屏只有一个主操作 */
.modalacts a.primary.channellink { background: #1f2328; color: #fff; }
.modalacts a.ghost.channellink { color: #57606a; border: 1px solid #d8dee4; background: #fff; }
.modalacts a.primary.channellink:hover { background: #30363d; }
.modalacts a.ghost.channellink:hover { background: #f3f4f6; }
.modaltip { color: #8b949e; font-size: 12px; line-height: 1.6; margin: 12px 0 0; }
/* 加载态：转圈 + 一句等待文案，别让用户对着空白卡片等 */
.modalloading { display: none; flex-direction: column; align-items: center; padding: 34px 0 24px; }
.modal.loading .modalloading { display: flex; }
.modal.loading .modalhead,
.modal.loading .modallead,
.modal.loading .modalkv,
.modal.loading .modalacts,
.modal.loading .modaltip { display: none; }
/* 点 × 核对付款时的中间态：内容照常显示（用户要看得到单号），只把按钮置灰、
 * 标题和说明换成「正在核对付款状态…」，避免用户以为已经关掉了又去点 */
.modal.closing .modalacts { opacity: .45; pointer-events: none; }
.modal.closing .modal-x { pointer-events: none; color: #d0d7de; }
.modalspin {
  width: 34px; height: 34px; border-radius: 50%;
  border: 3px solid #e5e7eb; border-top-color: #1f2328;
  animation: modalspin .8s linear infinite;
}
@keyframes modalspin { to { transform: rotate(360deg); } }
.modalloadtext { margin: 16px 0 0; font-size: 14px; font-weight: 500; color: #1f2328; letter-spacing: .01em; }
.modalloadsub { margin: 6px 0 0; font-size: 12px; color: #8b949e; }
body.modalopen { overflow: hidden; }

/* ---- 分页 ---- */
.pager { display: flex; justify-content: center; align-items: center; gap: 14px; margin-top: 18px; }
.pager .ghost { padding: 6px 14px; }

@media (max-width: 520px) {
  body { padding: 20px 12px; }
  section { padding: 14px 14px; }
  .head { flex-wrap: wrap; }
  .grid { grid-template-columns: 1fr; }
  .newpay { flex-direction: column; align-items: stretch; }
  .field input { width: 100%; }
  .newpay .primary { width: 100%; }
}
`;

/**
 * 页面脚本。**是一个函数**（入参就是这一单走哪条），不是模块级常量：
 * 渠道开关是每个请求现读的，脚本里那行 `const CHANNEL = ...` 必须跟着请求走；
 * 写成常量的话，第一次请求的值会被模块缓存下来，切了开关也不生效
 * （`force-dynamic` 只管不缓存渲染结果，不管模块级常量）。
 *
 * 注意整段是**普通模板字符串**：里面出现反引号会把字符串提前截断，
 * 所以脚本和注释里一律用「」或 < > 讲代码名，不写反引号（这个坑踩过两次）。
 */
function pageScript(channel: "afdian" | "waffo") {
  return `
${TOAST_HELPER_JS}
const $ = (id) => document.getElementById(id);
const PAGE_SIZE = ${PAGE_SIZE};
const AMOUNT_MIN = ${AMOUNT_MIN};
const AMOUNT_MAX = ${AMOUNT_MAX};
const CNY_LIMIT = ${CNY_LIMIT};
const COOLDOWN_MS = ${COOLDOWN_MS};
const PAY_BTN_LABEL = '${PAY_BTN_LABEL}';
/* 这一单走哪条（服务端 channelOf 的结果）。客户端**不再读一次开关**：
 * settings 只能服务端读，多读一次既是多余请求，也可能和渲染时的判断不一致。 */
const CHANNEL = '${channel}';
/** 点击 → 订单信息模态展示：至少留这么久给用户看「正在创建订单」，再展示订单并跳转 */
const CREATE_MIN_SHOW_MS = 2500;
/** 输入变化到报价请求的 debounce：400ms 既够快，又不会每敲一个键就打一次接口 */
const QUOTE_DEBOUNCE_MS = 400;

/** 所有来自服务端 / 数据库的字符串拼进 innerHTML 前一律转义，防 XSS（订单号、单号都是外部输入） */
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

/** 状态 → 徽章文案 / 配色。未知状态按灰色终态显示，不让页面因为后端多一个值就白屏 */
const STATUS = {
  pending: { label: '待支付', cls: 'pending' },
  credited: { label: '已到账', cls: 'credited' },
  cancelled: { label: '已取消', cls: 'done' },
  // 异常 = 订单走到了系统没预期的状态，要人工看。文案和 /pay/success 那一页**必须一致**，
  // 同一个状态在两张页面上有两个叫法，客服和用户会说岔。
  // 配色用红：异常是唯一一个要用户「去找人」的状态，不能和已取消混成一个灰。
  unexpected: { label: '异常', cls: 'bad' },
};

/** 当前页订单（原样保留后端返回的字段） */
let orders = [];
/** 后端给的订单总数（分页按它算） */
let total = 0;
/** 当前页码 */
let page = 1;
/** 「我已支付」30 秒冷却：订单 id → 解禁时间戳。重新渲染列表后按钮状态靠它恢复 */
const cooldownUntil = {};

/* ---------------- 工具 ---------------- */

/** 时间：今天只显示时分，今年显示 M/D HH:MM，更早带年份。无效值显示 — */
function when(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const now = new Date();
  const hhmm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) return '今天 ' + hhmm;
  const md = (d.getMonth() + 1) + '/' + d.getDate();
  if (d.getFullYear() === now.getFullYear()) return md + ' ' + hhmm;
  return d.getFullYear() + '/' + md + ' ' + hhmm;
}

/** 人民币两位小数；到账美元额度四位小数（后端 proRateUsd / cnyToUsd 也是四位） */
function cny(v) {
  const n = Number(v);
  return Number.isFinite(n) ? '¥' + n.toFixed(2) : '—';
}
function usd(v) {
  const n = Number(v);
  return Number.isFinite(n) ? '$' + n.toFixed(4) : '—';
}
/** 美元本金 / 服务费保留两位小数（报价四舍五入到分即可，四位反而晃眼） */
function usd2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? '$' + n.toFixed(2) : '—';
}
/** 汇率四位小数（1 美元 = ? 人民币） */
function rate4(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(4) : '—';
}

/**
 * 401 一律当「没登录」处理，跳登录页并带上返回地址。
 * 登录页支持 ?next= 时登完回本页；不支持时也会落到默认页，不会把人送错。
 */
function toLogin() {
  location.href = '/login?next=' + encodeURIComponent('/orders');
}


/**
 * 统一请求包装：返 {res, data}；401 直接跳登录，网络错误抛出去由调用方兜底。
 * 会话是 httpOnly Cookie（relay_session），同源 fetch 默认就带上，这里显式写一遍
 * 免得以后被改成跨域 / 换配置时丢 Cookie。
 */
async function api(url, init) {
  let res;
  try {
    res = await fetch(url, Object.assign({ credentials: 'same-origin',
      headers: { accept: 'application/json' } }, init || {}));
  } catch (e) {
    throw new Error('网络错误，检查一下连接再试');
  }
  if (res.status === 401) { toLogin(); throw new Error('需要登录'); }
  let data = {};
  try { data = await res.json(); } catch (e) { data = {}; }
  return { res, data };
}

function findOrder(id) {
  return orders.find((o) => String(o.id) === String(id)) || null;
}

/* ---------------- 打开付款页 ---------------- */

/**
 * 打开付款页：**当前页不跳走**，用新窗口打开（等价 a[target=_blank]）。
 *
 * 这条必须在**用户点击的同步调用栈**里执行：异步回调里调 window.open 会被浏览器
 * 当弹窗拦掉（Safari / Chrome 都会）。所以建单完成后**不自动开窗**，由用户在模态里
 * 点「去这里付款」按钮触发（那一次是同步点击，一定放行）。
 * 断开 opener：付款页是外部站点，不给它通过 window.opener 回到本站上下文的机会。
 * 返回 false = 被拦截，调用方负责提示。
 */
function openPay(url) {
  let win = null;
  try { win = window.open(url, '_blank'); } catch (e) { win = null; }
  if (win) {
    try { win.opener = null; } catch (e) { /* 部分浏览器只读，忽略 */ }
    return true;
  }
  toast('浏览器拦截了新窗口，请 <a href="' + esc(url) +
    '" target="_blank" rel="noopener noreferrer">点这里打开付款页</a>', 'err', true);
  return false;
}

/* ---------------- 付款引导弹窗 ---------------- */

/**
 * 建单 / 打开付款页后弹的引导弹窗。
 *
 * 为什么要有：用户在新窗口付完款、切回本页时经常不知道下一步干什么，
 * 也找不到「我已付款」在哪。这里用遮罩 + 居中卡片把订单信息和按钮怼到眼前：
 * 从爱发电切回来一眼就能看到。弹窗**不自动消失**，直到用户点「我已付款」
 * （成功后自动关）或点右上角 ×。
 *
 * **× 不是「只是关掉窗口」**（2026-12-10 用户定为语义变更）：点 × 时会先核对付款，
 * 已付的入账、没付的作废，然后才关。见 closePayModalByCancel。
 */
let payModalOrderId = null;
/** 弹窗对应订单的付款页地址（「去这里付款」按钮用） */
let payModalPayUrl = null;

/**
 * 「正在创建订单」那一刻用户点了 ×。
 *
 * 建单请求已经发出去了，但我们手上还没有订单 id：没法等它回来再作废，
 * 那个请求的响应回来时用户可能早就离开这一页了。**这里的取舍**：
 *   - 立刻关窗（用户点了就得有反应），订单可能被建成一张 pending 单；
 *   - 那张单不会悬空：用户在列表里能看到它，点「去付款」继续付，或者再关一次弹窗把它作废。
 * 所以它不是「漏了一步取消」，而是**没有 id 可传**的必然结果。
 * 建单失败 / 成功之后都会重新打开或关掉弹窗，见 create() / createWaffo() 的收尾。
 */
let cancelWhileCreating = false;

/**
 * 弹窗按钮整体可用性（建单期间禁用，避免用户点到一个还没建好的单）。
 *
 * 弹窗里**没有单独的「取消」按钮**：右上角的 × 就是取消（见 closePayModalByCancel）。
 * 所以这里管的是「去付款」「已付款」和那个 ×。
 * Waffo 的「已付款」点了只会得到一句「付款完成会自动到账，不用点这里」（见事件绑定处）——
 * 那个按钮的 id 是 Waffo 订单的 id，渠道是 Waffo 时页面不会真去查单。
 * 直链按钮单独算可用性（见 setPayModalLink）：建单期间没有地址，隐藏。
 */
function setPayModalButtons(disabled) {
  $('paymodal-open').disabled = disabled;
  $('paymodal-check').disabled = disabled;
  $('paymodal-close').disabled = disabled;
}

/**
 * 把「打开收银台」的兜底直链设成 url（传 null = 隐藏）。
 *
 * 爱发电这边只有在 window.open 被拦时才亮它（openPay 负责）；
 * Waffo 这边是**唯一能进收银台的路**（Safari / 手机内核对 window.open 的拦截见 openPay 注释）。
 * 用 a[href] 的原因：脚本给不了的「用户手势」，只有链接能免费得到。
 */
function setPayModalLink(url, primary) {
  const a = $('paymodal-link');
  if (!a) return;
  if (!url) {
    a.removeAttribute('href');
    a.hidden = true;
    return;
  }
  a.href = url;
  a.hidden = false;
  a.className = (primary ? 'primary' : 'ghost') + ' channellink';
}

/** 建单请求发出到返回之间：先占住屏幕，告诉用户「正在创建、别关页面」 */
function showPayModalLoading() {
  payModalOrderId = null;
  payModalPayUrl = null;
  // 新一轮建单：上一次「建单中途点过 ×」的标记作废，否则这张新单的弹窗会被它挡住
  cancelWhileCreating = false;
  $('paymodal').classList.add('loading');
  $('paymodal-title').textContent = '正在创建订单…';
  $('paymodal-lead').textContent = '';
  $('paymodal-kv').innerHTML = '';
  $('paymodal-tip').style.display = 'none';
  setPayModalLink(null);
  setPayModalButtons(true);
  $('paymask').classList.add('open');
  document.body.classList.add('modalopen');
}

/**
 * 弹窗展示订单信息 + 两个按钮：去这里付款 / 我已付款。
 * **「取消」不是一个按钮，而是右上角的 ×**（见 closePayModalByCancel）。
 */
function showPayModal(o, payUrl) {
  if (!o || o.id == null) return;
  payModalOrderId = o.id;
  payModalPayUrl = payUrl || o.pay_url || null;
  $('paymodal').classList.remove('loading');
  $('paymodal-title').textContent = '订单已创建';
  $('paymodal-lead').textContent = '请点下方「去这里付款」打开爱发电付款页，付完回到本页点「我已付款」。';
  $('paymodal-kv').innerHTML =
    kvHtml('订单号', o.orderNo) +
    (o.usdAmount != null ? kvHtml('目标额度', usd2(o.usdAmount)) : '') +
    (o.feeUsd != null ? kvHtml('服务费', usd2(o.feeUsd)) : '') +
    kvHtml('应付', cny(o.amountCny)) +
    (o.remark ? kvHtml('留言码', o.remark, true) : '');
  $('paymodal-tip').style.display = '';
  /* 必须写清 × 的后果：用户以为它只是「关掉窗口」，实际上会把这笔单作废。
   * 同时给出放心的话：作废之后仍能补查入账，钱不会丢。 */
  $('paymodal-tip').textContent = '付款页在新窗口打开；没看到的话再点一次「去这里付款」。'
    + '点右上角 × 关闭时会先核对付款：付过款的就当作到账；没付款的把这笔单作废'
    + '（之后确认付过款，在列表里点「我已支付」仍能补查入账）。';
  $('paymodal-open').style.display = payModalPayUrl ? '' : 'none';
  setPayModalLink(null);
  setPayModalButtons(false);
  $('paymask').classList.add('open');
  document.body.classList.add('modalopen');
}

/**
 * Waffo 的订单信息弹窗。和上面的 showPayModal **刻意不合并**：
 * 两条路径的按钮语义完全相反（爱发电要用户回来点「我已付款」；Waffo 全靠 Webhook 自动入账、
 * 付款页会自己跳到 /pay/success），合并成一个带一堆 if 的函数只会让两边的取舍都说不清。
 *
 * 界面不写上游服务商的名字：用户只需要知道「Waffo 是本站的收款渠道」。
 */
function showWaffoModal(o, checkoutUrl) {
  if (!o || o.id == null) return;
  payModalOrderId = o.id;
  payModalPayUrl = checkoutUrl || o.checkoutUrl || null;
  $('paymodal').classList.remove('loading');
  $('paymodal-title').textContent = 'Waffo 订单已创建';
  $('paymodal-open').style.display = 'none';
  setPayModalLink(payModalPayUrl, true);
  $('paymodal-lead').textContent = payModalPayUrl
    ? '请点下方「去收银台付款」打开付款页，付完会自动跳到「支付结果」页确认到账。'
    : '订单已创建，但这次没拿到收银台地址。请稍后重新点「去付款」——会沿用这张订单，不会多扣钱。';
  // 订单号很长，手机上单独占一行，别挤成两截看不清
  $('paymodal-kv').innerHTML =
    (o.orderNo ? kvHtml('订单号', o.orderNo, true, true) : '') +
    (o.usdAmount != null ? kvHtml('目标额度', usd2(o.usdAmount)) : '') +
    (o.feeUsd != null ? kvHtml('服务费', usd2(o.feeUsd)) : '') +
    kvHtml('应付', cny(o.amountCny));
  $('paymodal-tip').style.display = '';
  $('paymodal-tip').textContent = '付款完成后额度由平台通知自动加上，不用回本页点任何按钮；'
    + '到账可能有几秒延迟，收银台会把你带到「支付结果」页。'
    + '点右上角 × 关闭时会先核对付款：付过款的就当作到账；没付款的把这笔单作废'
    + '（之后确认付过款，在列表里点「我已支付」仍能补查入账）。';
  setPayModalButtons(false);
  $('paymask').classList.add('open');
  document.body.classList.add('modalopen');
}

/* ---------------- 可退款金额弹窗 ---------------- */

/**
 * 打开「可退款金额」弹窗。
 *
 * ## 只显示一个金额
 *
 * 用户明确要求「只需要展示一个可退款金额」。不展示本金、服务费、已用量、
 * 汇率这些中间量——用户要的是「我能退多少钱」，中间过程只会让他怀疑数字。
 *
 * ## 汇率从哪来
 *
 * 接口要求调用方传「退款时点汇率」。页面手上没有实时汇率的来源，
 * 所以用**最近一次报价接口拿到的汇率**（lastQuote.rate）——那是服务端
 * 刚刚算出来的、和下单同一套来源的数，比前端自己拼一个靠谱。
 * 拿不到就退回用最近一笔订单的汇率快照，再没有就提示稍后重试。
 *
 * ## 这个弹窗只算不退
 *
 * 按钮是「知道了」不是「确认退款」：退款动作还没上线，
 * 不能让用户以为点了就退钱。
 */
function openRefundModal() {
  const rate = refundRateUsdCny();
  if (!rate) {
    toastErr('暂时拿不到汇率，请稍后再试');
    return;
  }

  $('refund-loading').hidden = false;
  $('refund-loading').textContent = '正在计算…';
  $('refund-amount').hidden = true;
  $('refund-tip').textContent = '';
  $('refundmask').classList.add('open');
  document.body.classList.add('modalopen');

  api('/api/pay/orders/refund?rate=' + encodeURIComponent(String(rate)))
    .then(function (r) {
      const res = r.res, data = r.data;
      $('refund-loading').hidden = true;
      if (!res.ok) {
        $('refund-tip').textContent = '计算失败：' + (data.error || ('HTTP ' + res.status));
        return;
      }
      const refundable = Number(data.refundableCny) || 0;
      const amt = $('refund-amount');
      amt.hidden = false;
      amt.className = 'refundamount' + (refundable > 0 ? '' : ' zero');
      amt.textContent = refundable > 0 ? cny(refundable) : '暂无可退金额';
      $('refund-tip').textContent = refundable > 0
        ? '按账号已使用额度比例估算，实际退款金额以到账为准。'
        : '当前没有可退的金额。';
    })
    .catch(function (e) {
      $('refund-loading').hidden = true;
      $('refund-tip').textContent = '计算失败：' + String((e && e.message) || e);
    });
}

/** 关闭退款弹窗 */
function closeRefundModal() {
  $('refundmask').classList.remove('open');
  document.body.classList.remove('modalopen');
}

/**
 * 退款用的汇率（1 USD = rate CNY）。
 *
 * 优先用最近一次报价的 rate（服务端刚算的，和下单同一套来源）；
 * 没有报价就用最近一笔自己订单上的汇率快照。
 */
function refundRateUsdCny() {
  if (lastQuote && Number(lastQuote.rate) > 0) return Number(lastQuote.rate);
  for (let i = 0; i < orders.length; i++) {
    const r = Number(orders[i].rateUsdCny);
    if (Number.isFinite(r) && r > 0) return r;
  }
  return null;
}

function hidePayModal() {
  payModalOrderId = null;
  payModalPayUrl = null;
  // closing 是「点 × 正在核对付款」的中间态（见 closePayModalByCancel），关窗时一并清掉
  $('paymodal').classList.remove('loading', 'closing');
  $('paymask').classList.remove('open');
  document.body.classList.remove('modalopen');
  setPayModalLink(null);
  setPayModalButtons(false);
}

/** 30 秒冷却结束后，恢复弹窗里的「我已付款」按钮（只恢复仍对应同一订单的弹窗） */
function restorePayModalCheck(id) {
  if (payModalOrderId == null || (id != null && payModalOrderId !== id)) return;
  const b = $('paymodal-check');
  b.disabled = false;
  b.textContent = '我已付款';
}

/* ---------------- 渲染 ---------------- */

function badgeHtml(o) {
  // 状态用后端给的中文名：两条渠道共用一套状态词，页面不再维护一份映射
  const s = STATUS[o.status] || { label: o.statusLabel || String(o.status || '未知'), cls: 'done' };
  return '<span class="badge ' + s.cls + '">' + esc(o.statusLabel || s.label) + '</span>';
}

/**
 * 渠道标签。用户不需要知道具体是哪家，但**需要知道这笔钱走了哪条线**——
 * 两条线的到账方式不同（一条要手动点「我已支付」，一条自动），排障时这是第一眼要看的。
 */
function channelTagHtml(o) {
  return '<span class="ctag">' + esc(o.channelLabel || '') + '</span>';
}

/**
 * 资金状态角标：**和入账状态是两件事**。
 *
 * status 回答「这笔单入没入账」，这里回答「这笔钱还在不在」。
 * 两个必须分开展示：一笔已退款但额度还在的单，如果只显示「已到账」，
 * 用户和管理员都看不出来钱已经退了。
 *
 * 现在只显示、不冲减（退款处置暂缓）——所以这里如实写「额度未收回」，
 * 不假装已经处理过。
 */
function refundBadgeHtml(o) {
  const r = o.refund;
  if (!r || r.state === 'none') return '';
  if (r.state === 'refunded') {
    const amt = r.amountCny != null ? ' ' + cny(r.amountCny) : '';
    return '<span class="badge warn" title="平台已退款；当前口径下额度暂不冲减">' +
      '已退款' + esc(amt) + '</span>';
  }
  if (r.state === 'chargeback') {
    return '<span class="badge bad" title="银行拒付，需要处理">拒付处理中</span>';
  }
  if (r.state === 'dispute') {
    return '<span class="badge bad" title="用户投诉 / 争议，需要处理">有争议</span>';
  }
  return '';
}

function kvHtml(k, v, mono, wrap) {
  return '<div class="kv' + (wrap ? ' wrap' : '') + '"><span class="k">' + esc(k) + '</span>' +
    '<span class="v' + (mono ? ' mono' : '') + '">' + esc(v) + '</span></div>';
}

/**
 * 能不能补查：**直接用后端算好的 canRecheck**，页面不自己判断状态。
 *
 * 判定口径只有一份，在中介层 lib/payOrders.ts 的 canRecheck()，与爱发电一致：
 * pending / cancelled 可以，credited / unexpected 不可以。
 * 页面自己再写一份的话，两边迟早不一致——比如前端漏了 pending，
 * 用户在「等待支付」的单上就点不到补查。
 */
function canRecheck(o) {
  return o.canRecheck === true;
}

/** 「我已支付」按钮文案：补查态加个说明，免得用户以为只有待支付能点 */
function checkLabel(o) {
  return canRecheck(o) ? '我已支付，补查' : '我已支付';
}

function checkBtnHtml(o) {
  const cooling = cooldownUntil[o.id] > Date.now();
  return '<button class="primary" data-act="check" data-id="' + esc(o.id) + '"' +
    (cooling ? ' disabled' : '') + '>' + (cooling ? '稍后可再查' : checkLabel(o)) + '</button>';
}

/**
 * 订单卡片按钮：
 *   - pending：去付款 / 我已支付；
 *   - cancelled：重新下单 / 我已支付（补查）；
 *   - unexpected（异常）：无操作，等人工处理；
 *   - credited：什么都不给（对账依据）。
 *
 * **卡片上故意没有「取消订单」**（2026-12-10 用户定的语义）：取消只发生在付款弹窗里——
 * 点右上角 × 就是取消。用户不需要在列表里再找一个取消按钮，
 * 也避免了「列表里误点取消」把一笔正要付的单作废。
 */
function actsHtml(o) {

  /*
   * Waffo 那条线与爱发电**按钮一致**：data-act="pay" 会先弹付款引导窗
   * （见 onListClick 的 pay 分支），窗口里的 × 就是取消。
   *
   * ⚠️ 这里**不能只放一个收银台直链 <a>**（2026-12-10 复核抓到的洞）：直链是纯链接，
   * 点它不会弹窗；而「取消」只存在于弹窗的 × 上。于是用户一旦关掉建单时那个弹窗
   * （或者建单后换了设备、× 请求失败），这类 pending 单在列表里就**永远没有取消入口**，
   * 只能一直挂着「待支付」。而 Waffo 那边读列表时不自动作废（见 listWaffoOrders），
   * 没有任何兜底会替它收尾。
   * 所以按钮一律走 data-act="pay"：先弹窗，用户想付就在窗里点「去收银台付款」，
   * 不想付就把窗关掉(=取消)。收银台地址失效时按钮置灰，理由写进 title。
   */
  if (o.channel === 'waffo') {
    if (o.status === 'pending') {
      return '<button class="primary" data-act="pay" data-id="' + esc(o.id) + '"' +
          (o.payUrl ? '' : ' disabled title="收银台地址已失效，请重新下单"') +
          '>去付款</button>' + checkBtnHtml(o);
    }
    if (canRecheck(o)) {
      return '<button class="ghost" data-act="reorder" data-id="' + esc(o.id) + '">重新下单</button>' +
        checkBtnHtml(o);
    }
    return '';
  }

  // 爱发电：pending 只有「去付款 / 我已支付」两个按钮（取消见弹窗的 ×）
  if (o.status === 'pending') {
    const noPay = !o.payUrl;
    return '<button class="ghost" data-act="pay" data-id="' + esc(o.id) + '"' +
        (noPay ? ' disabled title="当前未启用爱发电充值"' : '') + '>去付款</button>' +
      checkBtnHtml(o);
  }
  if (canRecheck(o)) {
    // 已取消也要留「我已支付」：后端的查单入账对这两种状态同样适用，
    // 不补这一刀，用户付了款但由于到账延迟 / 取消竞态，钱就悬空了。
    // 超 24 小时自动取消的单也走这里——用户几天后回来才付款照样能查回来。
    return '<button class="ghost" data-act="reorder" data-id="' + esc(o.id) + '">重新下单</button>' +
      checkBtnHtml(o);
  }
  return '';
}

/**
 * 一笔订单 = 表格里的一行。
 *
 * 结构（2026-12-10 从卡片改成表格，用户反馈「卡片占视觉空间太大」）：
 *
 *   主行：[单号]  ................. [金额] [状态徽章] [箭头]
 *   次行：[渠道] · [创建时间] [退款角标]
 *   展开：[目标额度/服务费/实付/到账/平台单号…] + 操作按钮
 *
 * 主行只放「扫一眼要看的」三样：是谁（单号）、多少钱、什么状态。
 * 其余信息收进展开区，需要才点开——这样一屏能看十几笔，不用一直滑。
 */
function cardHtml(o) {
  /*
   * ---- 主行金额 ----
   * 已付款显示「实付」，没付款显示「应付」并加"应"字前缀——
   * 光看数字用户分不清这是已经扣的钱还是要扣的钱，待支付的单尤其容易误会。
   */
  let amountHtml;
  if (o.paidAmountCny != null) {
    amountHtml = cny(o.paidAmountCny);
  } else {
    amountHtml = '<span class="oamt-prefix">应</span>' + cny(o.amountCny);
  }
  const main =
    '<div class="orow" data-act="toggle" data-id="' + esc(o.id) + '">' +
      '<span class="ono">' + esc(o.orderNo) + '</span>' +
      '<span class="oamt">' + amountHtml + '</span>' +
      badgeHtml(o) +
      '<span class="oarrow">▾</span>' +
    '</div>';

  // ---- 次要行：渠道 · 时间 · 退款角标（这三样不放进主行，避免主行太挤） ----
  const sub =
    '<div class="osub">' +
      channelTagHtml(o) +
      '<span>' + esc(when(o.createdAt)) + '</span>' +
      refundBadgeHtml(o) +
    '</div>';

  // ---- 展开区：明细 + 操作 ----
  let rows = kvHtml('创建时间', when(o.createdAt));
  // 新口径：目标额度 / 服务费（美元）。迁移 20261211 已回填旧单（fee=0），正常都会显示；
  // null 只可能是回填前的老数据，兜底不显示。
  if (o.usdAmount != null) rows += kvHtml('目标额度', usd2(o.usdAmount));
  if (o.feeUsd != null) rows += kvHtml('服务费', usd2(o.feeUsd));
  rows += kvHtml('应付', cny(o.amountCny));
  if (o.paidAmountCny != null) {
    rows += kvHtml('实付', cny(o.paidAmountCny));
    // 付款页可以改金额：多付的部分不退也不多给（到账封顶目标本金），必须明说，
    // 否则用户会以为多付的钱也到账了。
    const over = Number(o.paidAmountCny) - Number(o.amountCny);
    if (over > 0.005) {
      rows += kvHtml('多付提示', '多付 ' + cny(over) + ' 未入账，请联系管理员');
    }
  }
  if (o.creditedUsd != null) rows += kvHtml('到账', usd(o.creditedUsd));
  if (o.outTradeNo) rows += kvHtml('平台单号', o.outTradeNo, true);
  // 还没到账的订单露出归户码：用户要在付款页的「订单留言」里核对它没被改过。
  // 只有爱发电那条线有归户码，Waffo 单不会带这个字段。
  if (o.channel === 'afdian' && o.status !== 'credited' && o.status !== 'unexpected' && o.remark) {
    rows += kvHtml('留言码', o.remark, true);
  }

  const acts = actsHtml(o);
  const detail = '<div class="odetail">' + rows +
    (acts ? '<div class="oacts">' + acts + '</div>' : '') + '</div>';

  return '<div class="order" data-order="' + esc(o.id) + '">' + main + sub + detail + '</div>';
}

function render() {
  const box = $('list');
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  // 空列表也要把分页状态算出来：取消 / 过期后最后一页可能变空，
  // 这时如果直接隐藏分页，用户会困在这一页回不去（只能刷新）。
  if (!orders.length) {
    box.innerHTML = page > 1
      ? '<p class="empty">这一页没有订单了，回上一页看看。</p>'
      : '<p class="empty">还没有充值订单。填好额度，点「去付款」创建第一笔。</p>';
    $('count').textContent = total > 0 ? '共 ' + total + ' 笔' : '';
  } else {
    box.innerHTML = '<div class="grid">' + orders.map(cardHtml).join('') + '</div>';
    $('count').textContent = '共 ' + total + ' 笔';
  }

  $('pager').style.display = pages > 1 ? 'flex' : 'none';
  $('pageinfo').textContent = '第 ' + page + ' / ' + pages + ' 页';
  $('prev').disabled = page <= 1;
  $('next').disabled = page >= pages;
}

/* ---------------- 数据 ---------------- */

async function load(p) {
  $('status').textContent = '加载中…';
  try {
    /*
     * 走**统一接口**：页面不再知道底下有两条渠道。
     * 合并、排序、跨渠道分页都在后端的中介层（lib/payOrders.ts）做完。
     * 直接请求 /api/pay/afdian/orders 等于绕过中介，会把「有两张表」漏回前端。
     */
    const { res, data } = await api('/api/pay/orders?page=' + encodeURIComponent(String(p)));
    if (!res.ok) {
      $('status').textContent = '加载失败';
      toastErr('订单加载失败：' + (data.error || ('HTTP ' + res.status)));
      return;
    }
    orders = Array.isArray(data.orders) ? data.orders : [];
    total = Number(data.total) || 0;
    page = Number(data.page) > 0 ? Number(data.page) : p;
    render();
    $('status').textContent = total ? '共 ' + total + ' 笔充值订单' : '还没有订单';
  } catch (e) {
    $('status').textContent = '加载失败';
    if (String(e && e.message) !== '需要登录') toastErr(String(e && e.message || '加载失败'));
  }
}

/* ---------------- 实时报价 ---------------- */

/** 最近一次成功报价（对应 lastQuoteUsd）；提交时用它拦下「应付超上限」的输入 */
let lastQuote = null;
let lastQuoteUsd = null;
/** 报价请求序号：只认最后一次，防止早发晚到的慢请求盖掉新输入的结果 */
let quoteSeq = 0;
let quoteTimer = null;

/**
 * 展示报价：服务费 / 合计 / 应付 / 汇率。
 * 数值全部来自 quote 接口（服务端 calcQuote 算的同一套），页面不自己算服务费——
 * 否则前后端两套算法，一旦阶梯配置变了就会「预览一个价、下单另一个价」。
 */
function renderQuote(quote, usdAmount) {
  $('quote').className = 'quote';
  $('quote').innerHTML =
    '服务费 <b>' + usd2(quote.fee_usd) + '</b>' +
    '　合计 <b>' + usd2(quote.total_usd) + '</b>' +
    '　应付 <b>' + cny(quote.cny) + '</b>' +
    '　（汇率 ' + rate4(quote.rate) + '）';
  lastQuote = quote;
  lastQuoteUsd = usdAmount;
}

function clearQuote(msg) {
  const box = $('quote');
  box.className = msg ? 'quote bad' : 'quote';
  box.textContent = msg || '';
  lastQuote = null;
  lastQuoteUsd = null;
}

/** 拉报价；输入非法时本地就直接给提示，不白跑一次接口 */
async function loadQuote() {
  const raw = Number($('amount').value);
  if (!Number.isFinite(raw) || raw < AMOUNT_MIN || raw > AMOUNT_MAX) {
    clearQuote('额度要在 $' + AMOUNT_MIN + '–$' + AMOUNT_MAX + ' 之间');
    return;
  }
  const seq = ++quoteSeq;
  $('quote').className = 'quote';
  $('quote').textContent = '计算中…';
  try {
    const { res, data } = await api('/api/pay/afdian/quote?usd=' + encodeURIComponent(String(raw)));
    if (seq !== quoteSeq) return;
    if (!res.ok) {
      clearQuote(data.error || '汇率查询失败，稍后再试');
      return;
    }
    renderQuote(data, raw);
    // 超出爱发电单笔上限：数字照常显示，再补一句怎么办，用户才知道要往低调
    if (Number(data.cny) > CNY_LIMIT) {
      $('quote').className = 'quote bad';
      $('quote').innerHTML += '<br>应付 ' + cny(data.cny) + ' 超出爱发电单笔上限 ¥' + CNY_LIMIT + '，请调低额度';
    } else if (Number(data.cny) < 1) {
      $('quote').className = 'quote bad';
      $('quote').innerHTML += '<br>应付金额不足 ¥1，请调高额度';
    }
  } catch (e) {
    if (seq !== quoteSeq) return;
    if (String(e && e.message) === '需要登录') return;
    clearQuote('汇率查询失败，稍后再试');
  }
}

/** 输入变化后 debounce：400ms 没再敲才发请求 */
function scheduleQuote() {
  clearTimeout(quoteTimer);
  quoteTimer = setTimeout(loadQuote, QUOTE_DEBOUNCE_MS);
}

/* ---------------- 新建充值 ---------------- */

/**
 * 「去付款」按钮的唯一入口。用户只看到这一个按钮，走哪条由服务端开关决定
 * （CHANNEL 常量，见文件头「用户永远只看到一个『去付款』按钮」）。
 *
 * 额度校验两条路径共用（范围一致、都读同一个 #amount）；CNY_LIMIT 那条只对爱发电有意义
 * （Waffo 收银台没有 ¥30000 单笔上限），所以放在分支里面。
 */
async function create() {
  if (CHANNEL === 'waffo') {
    await createWaffo();
    return;
  }
  await createAfdian();
}

async function createAfdian() {
  // 输入是「目标美元额度」，不是人民币；人民币金额由服务端按报价算出
  const usdAmount = Number($('amount').value);
  if (!Number.isFinite(usdAmount) || usdAmount < AMOUNT_MIN || usdAmount > AMOUNT_MAX) {
    toastErr('额度要在 $' + AMOUNT_MIN + '–$' + AMOUNT_MAX + ' 之间');
    $('amount').focus();
    return;
  }
  // 预览已经算过同一档输入、但应付超上限：这里直接拦住，别等到了爱发电付款页才发现付不了
  if (lastQuote && lastQuoteUsd === usdAmount && Number(lastQuote.cny) > CNY_LIMIT) {
    toastErr('应付 ' + cny(lastQuote.cny) + ' 超出爱发电单笔上限 ¥' + CNY_LIMIT + '，请调低额度');
    $('amount').focus();
    return;
  }

  // 跳转顺序（2026-12-03 修）：
  //   ① 点击后**不在当前页做跳转、也不预开 about:blank**——之前预开占位窗口会把焦点
  //      切到一个空白页上，用户不手动切回来就永远看不到模态，也看不到爱发电页面；
  //   ② 当前页弹「正在创建订单」模态 → 建单成功 → 换成订单信息模态（等它渲染完成）；
  //   ③ 模态展示出来后，由用户点模态里的「去这里付款」按钮打开付款页
  //      （用户点击 = 同步手势，浏览器一定放行；不在异步栈里自动开窗，避免被拦）。
  showPayModalLoading();
  const startedAt = Date.now();

  const btn = $('create');
  btn.disabled = true;
  btn.textContent = '创建中…';
  try {
    const { res, data } = await api('/api/pay/afdian/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ usd_amount: usdAmount }),
    });
    if (!res.ok) {
      // 403 = 充值未启用：后端给了中文说明，原样显示
      hidePayModal();
      toastErr(data.error || ('创建失败（HTTP ' + res.status + '）'));
      return;
    }
    if (!data.pay_url) {
      hidePayModal();
      toastErr('订单已创建，但没拿到付款页地址，请刷新列表后重试');
      await load(1);
      return;
    }
    // 建单会重新取一次汇率（可能比预览时新）；对不上就明说，避免用户照预览价付款
    const finalCny = data.order ? Number(data.order.amountCny) : NaN;
    if (lastQuote && Number.isFinite(finalCny) && Math.abs(finalCny - Number(lastQuote.cny)) >= 0.01) {
      toast('汇率刚刚更新，本次应付 ' + cny(finalCny) + '（预览 ' + cny(lastQuote.cny) + '），以付款页金额为准。', 'info');
    }
    // 「正在创建订单」至少展示 CREATE_MIN_SHOW_MS，再切换成订单信息
    const wait = CREATE_MIN_SHOW_MS - (Date.now() - startedAt);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    /* 建单期间用户已经点过 ×（cancelWhileCreating）：**别再把弹窗弹回来**，
     * 否则用户以为关掉了的窗口自己又冒出来，接着关一次就等于取消这笔刚建好的单。
     * 单子照样建出来了，会出现在下面的列表里，用户想付就点它的「去付款」。 */
    if (data.order && !cancelWhileCreating) showPayModal(data.order, data.pay_url);
    // 不自动开窗：异步栈里的 window.open 会被浏览器拦，体验反而更差。
    // 跳转交给模态里的「去这里付款」按钮（用户点击 = 同步手势，一定放行）。
    // 新订单按创建时间倒序排在最前：回第 1 页刷新
    await load(1);
  } catch (e) {
    hidePayModal();
    if (String(e && e.message) !== '需要登录') toastErr(String(e && e.message || '创建失败'));
  } finally {
    btn.disabled = false;
    btn.textContent = PAY_BTN_LABEL;
  }
}

/**
 * 按状态码给 Waffo 建单失败一句能照着做的事（话术表与建单路由的「状态码」一节一一对应）。
 *
 * 后端 error 字段本来就是给用户看的中文话术，能用就用；这里只在**后端没给**或
 * 给得像技术错误时补一句兜底。特别要说清 403 和 502 的差别——它们看着都像「失败」，
 * 但 502 时订单已经落库，用户稍后重试不该恐慌、也不该以为要重新下单。
 *
 * 404 / 405 / 503 这类不该出现在本页（同一份代码部署），单独说清楚是版本不一致，
 * 免得用户对着「HTTP 404」发呆。其余未知状态码原样带出状态码，方便报障时截图。
 *
 * ⚠️ 用户**看不到**「改用爱发电」这样的建议：页面只有一个「去付款」按钮、用户也不知道
 * 后台把渠道切到了 Waffo。让用户自己去换渠道只会更乱，遇到 403 的直接指向客服。
 */
function waffoErrorText(status, data, fallback) {
  if (data && data.error) return String(data.error);
  if (status === 400) return '额度不对，请检查后重试';
  if (status === 403) return '充值通道暂时没开通，请联系客服';
  if (status === 429) return '操作太频繁，等一分钟再试';
  if (status === 502) return '收银台暂时打不开（订单已保存，可稍后重试）';
  if (status === 500) return '服务器开小差了，请稍后再试';
  if (status === 404 || status === 405 || status === 503) {
    return '充值通道暂时不可用（服务可能刚更新过），请刷新页面后再试';
  }
  return fallback + '（HTTP ' + status + '）';
}

/**
 * Waffo 下单（CHANNEL === 'waffo' 时由 create() 调进来），共用同一个 #amount 输入框。
 *
 * ## 跳转时序为什么**不照抄** createAfdian() 的
 *
 * createAfdian() 那段注释（2026-12-03 修）的结论是：不在异步栈里自动开窗、也不自动跳走，
 * 而是等模态出现后由用户点按钮触发。Waffo 这边同理**不自动跳**（建单返回时用户
 * 正在等「创建中」的转圈，页面突然跳走会让人以为被劫持，订单号也没机会记下），
 * 但**触发方式不一样**：
 *
 *   - 爱发电：新窗口打开，window.open 必须是同步手势 → 只能放 <button> + openPay；
 *   - Waffo：收银台是**外部域名**，Safari / 手机内核对 window.open 的拦截是实测过的坑
 *     （见 api/pay/waffo/orders/route.ts 文件头），这条路走不通。
 *     而建单 API 每调一次就是一张新订单，不记下上一张的地址就等于把订单丢了。
 *
 * 所以模态里放的是 <a href=checkout_url>：链接的跳转**不需要脚本参与**，
 * 天然就是一次用户手势，连「点按钮时再赋值」都不需要。点完收银台付完会自动跳到
 * /pay/success（后端建会话时就把这个地址写死了），那一页轮询 Webhook 入账结果。
 *
 * 建单失败的顺序也和 createAfdian() 一致：先关模态、再 toast——
 * 模态（z-index 1000）会盖住 toast，反过来的话用户只看见模态消失、什么提示都没读到。
 */
async function createWaffo() {
  const usdAmount = Number($('amount').value);
  if (!Number.isFinite(usdAmount) || usdAmount < AMOUNT_MIN || usdAmount > AMOUNT_MAX) {
    toastErr('额度要在 $' + AMOUNT_MIN + '–$' + AMOUNT_MAX + ' 之间');
    $('amount').focus();
    return;
  }

  showPayModalLoading();
  const startedAt = Date.now();

  const btn = $('create');
  btn.disabled = true;
  btn.textContent = '创建中…';
  try {
    const { res, data } = await api('/api/pay/waffo/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ usd_amount: usdAmount }),
    });
    if (!res.ok) {
      hidePayModal();
      // 401 在 api() 里已经跳登录了，不用再弹提示（跳走前弹的 toast 也看不见）
      if (res.status !== 401) toastErr(waffoErrorText(res.status, data, '创建订单失败'));
      return;
    }
    const url = data.checkout_url || (data.order && data.order.checkoutUrl) || null;
    if (!url) {
      hidePayModal();
      toastErr('订单已创建，但没拿到收银台地址，请稍后再点一次「去付款」');
      return;
    }
    // 和爱发电那边一样：「正在创建订单」至少展示一会儿再换成订单信息，别让模态一闪而过
    const wait = CREATE_MIN_SHOW_MS - (Date.now() - startedAt);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    // 建单期间点过 ×：不再把弹窗弹回来（同 create 里的说明）
    if (!cancelWhileCreating) showWaffoModal(data.order, url);
  } catch (e) {
    hidePayModal();
    if (String(e && e.message) !== '需要登录') toastErr(String(e && e.message || '创建订单失败'));
  } finally {
    btn.disabled = false;
    btn.textContent = PAY_BTN_LABEL;
  }
}

/* ---------------- 我已支付（查单入账） ---------------- */

function restoreCheck(id) {
  const o = findOrder(id);
  const btn = document.querySelector('[data-act="check"][data-id="' + String(id) + '"]');
  if (!btn) return;
  btn.disabled = false;
  // 列表可能已经刷新过：以当前数据判断文案，找不到就退回默认文案
  btn.textContent = o ? checkLabel(o) : '我已支付';
}

/**
 * 查询期间和之后 30 秒都禁用。
 * 每次查询都会打爱发电接口：冷却既是防连点，也给「支付到账延迟」留时间——
 * 刚付完立刻查经常还查不到，30 秒后再试成功率更高。
 *
 * 冷却一开始就把按钮文案从「查询中…」换掉：否则用户要对着「查询中…」等满 30 秒，
 * 以为页面卡死（付款引导弹窗里的按钮更明显，它就在眼前）。
 */
function startCooldown(id) {
  cooldownUntil[id] = Date.now() + COOLDOWN_MS;
  setCoolingButtons(id);
  window.setTimeout(() => {
    delete cooldownUntil[id];
    restoreCheck(id);
    restorePayModalCheck(id);
  }, COOLDOWN_MS);
}

/** 冷却期按钮：列表卡片和付款弹窗里的「我已付款」一起锁住并说明还要等 */
function setCoolingButtons(id) {
  const listBtn = document.querySelector('[data-act="check"][data-id="' + String(id) + '"]');
  if (listBtn) { listBtn.disabled = true; listBtn.textContent = '稍后可再查'; }
  if (payModalOrderId != null && String(payModalOrderId) === String(id)) {
    const b = $('paymodal-check');
    b.disabled = true;
    b.textContent = '稍后可再查';
  }
}

async function check(id, btnEl) {
  const o = findOrder(id);
  // pending 和 cancelled 都允许查单：后者是「补查补入账」，
  // 取消可能是竞态（用户取消后其实已经付了款），也可能是超 24h 系统自动取消的。
  // 已到账 / 异常（要人工看）没有再查的必要。
  if (!o || o.status === 'credited' || o.status === 'unexpected') return;
  if (cooldownUntil[id] > Date.now()) return;
  const fromStatus = o.status;
  // 列表卡片和弹窗里的「我已付款」共用这个函数：优先操作传进来的按钮，
  // 没有就按 data-act 找列表里那个（保持原有调用方式不变）。
  const btn = btnEl || document.querySelector('[data-act="check"][data-id="' + String(id) + '"]');
  if (btn) { btn.disabled = true; btn.textContent = '查询中…'; }
  try {
    /*
     * 走统一补查接口：id 在路径里、**渠道在查询串里**。
     * 两条渠道的 id 是各自表的主键、**数字会撞**，所以必须带上渠道；
     * 只给 id 会查到另一条渠道的单——那在钱上是不可接受的。
     * 渠道为什么不做成路径段，见 api/pay/orders/[id]/cancel/route.ts 的文件头注释。
     */
    const { res, data } = await api('/api/pay/orders/' + encodeURIComponent(String(id)) +
      '/check?channel=' + encodeURIComponent(String(o.channel)), { method: 'POST' });
    if (!res.ok) {
      // 查询失败也进冷却：连续失败时用户会反复点，每次都打爱发电接口，
      // 既容易被平台限流，也会让「限流 429 → 再点 → 再 429」自我放大。
      startCooldown(id);
      toastErr('查询失败：' + (data.error || ('HTTP ' + res.status)));
      return;
    }
    // 新接口回 { status, credited, message }：状态语义和爱发电那套一致，
    // 再加一个 credited 字段告诉页面「这次是不是真的入账了」。
    const result = data.status;
    if (data.credited) {
      toast(data.message || '已到账，额度已经加上');
      hidePayModal();
      await load(page);
      return;
    }
    if (result === 'credited') {
      toast('已到账，额度已经加上');
      hidePayModal();
      await load(page);
      return;
    }
    if (result === 'pending') {
      startCooldown(id);
      toast('暂未查到支付记录，可能还没到账，30 秒后可再试');
      return;
    }
    if (result === 'cancelled') {
      // 注意**不是**「订单已取消」：补查只在 cancelled / pending 上开放，
      // 这里回到 cancelled 几乎总是「本来就是取消单、还是没查到付款」，
      // 说成「刚刚取消」会让用户以为订单被自己弄没了。
      startCooldown(id);
      toast('仍未查到支付记录，30 秒后可再试');
      // 点之前不是取消态（pending 被并发取消 / 被超时自动取消）：刷新成真实状态
      if (fromStatus !== 'cancelled') await load(page);
      return;
    }
    if (result === 'unexpected') {
      // 异常 = 系统没预期的状态：库里已经落了这个状态，页面必须刷新让它显示出来，
      // 再告诉用户去找人看，而不是假装修好了或再点几次就好。
      startCooldown(id);
      toastErr('这笔订单状态异常，请带上订单号联系客服');
      hidePayModal();
      await load(page);
      return;
    }
    toast('订单状态：' + result);
    hidePayModal();
    await load(page);
  } catch (e) {
    // 网络错误这类可以立刻重试，不进 30 秒冷却；按钮直接恢复可点
    if (String(e && e.message) !== '需要登录') toastErr(String(e && e.message || '查询失败'));
    restoreCheck(id);
    restorePayModalCheck(id);
  }
}

/* ---------------- 关闭弹窗 = 取消订单 ---------------- */

/**
 * 付款弹窗右上角的 ×：**这就是用户的「取消订单」**（2026-12-10 用户定的语义）。
 *
 * 流程必须**先查付款、再决定**，不能直接关窗了事：
 *
 *   点 × → 按钮进「处理中」→ POST /api/pay/orders/<id>/cancel?channel=
 *          ├─ 已付款  → 后端先入账（result=credited）→ 关窗 + 「已确认付款，额度已加上」
 *          └─ 没付款  → 后端把 pending 改成 cancelled → 关窗 + 「订单已取消」
 *
 * 为什么要在关窗的那一刻查：
 *   用户常常是「付完款顺手把弹窗叉掉」。如果叉掉只是关窗、什么都不做，
 *   这笔单会停在 pending 一直占着待支付的位置；如果叉掉就无条件标取消，
 *   用户可能刚付的钱就变成「取消单」（钱还在，但后台看着像白付了）。
 *   先查一次平台（爱发电查单 / Waffo 看入账事件）就能两种都对：
 *   付了就认账，没付就作废。
 *
 * **取消不是死态**：后端入账事务的 CAS 条件含 cancelled，卡片上的「我已支付」也仍然
 * 对已取消的单开放（canRecheck）。所以这里标了 cancelled 之后用户回来补查，
 * 钱照样认得回来。改这段时不要「顺手」把 cancelled 从补查集合里去掉。
 *
 * 注意取消和查单打的是同一个后端的「先查单再取消」逻辑：lib/payOrders.ts 的
 * cancelOrder()，它内部就是 cancel 前的那次核对。这里不额外再调一次 check，
 * 否则用户点一下 × 要打两次平台接口。
 */
async function closePayModalByCancel() {
  const id = payModalOrderId;
  if (id == null) {
    // 弹窗还在「正在创建订单」的加载态，没有订单 id 可取消（见 cancelWhileCreating 的说明）
    cancelWhileCreating = true;
    hidePayModal();
    return;
  }
  const o = findOrder(id);
  // 列表里可能还没刷新到这笔新单（建单后 load 是异步的）：渠道从入口常量 / 订单上取
  const ch = o ? o.channel : CHANNEL;
  const btn = $('paymodal-close');
  if (btn) btn.disabled = true;
  $('paymodal').classList.add('closing');
  $('paymodal-title').textContent = '正在核对付款状态…';
  $('paymodal-lead').textContent = '核对完会关闭本窗口：已付款的就当作到账，没付款的把这笔订单作废。';
  try {
    const { res, data } = await api('/api/pay/orders/' + encodeURIComponent(String(id)) +
      '/cancel?channel=' + encodeURIComponent(String(ch)), { method: 'POST' });
    if (!res.ok) {
      // 关窗失败不能默默吞掉：弹窗留在原地，把真实原因告诉用户
      if (res.status !== 401) {
        toastErr('核对付款状态失败：' + (data.error || ('HTTP ' + res.status)) + '，请稍后再点一次 ×');
      }
      restorePayModalAfterCloseFail();
      return;
    }
    if (data.result === 'credited') {
      toast('已确认付款，额度已经加到你的账号');
    } else if (data.result === 'cancelled') {
      toast('订单已取消。如果之后确认付过款，在订单列表点「我已支付」仍能补查入账');
    } else {
      // not_available：状态被并发改了（另一标签页付了款 / 已取消过），以刷新后的列表为准
      toast('订单状态刚刚变化，已刷新列表', 'info');
    }
    hidePayModal();
    await load(page);
  } catch (e) {
    if (String(e && e.message) !== '需要登录') {
      toastErr(String(e && e.message || '核对付款状态失败，请稍后再点一次 ×'));
    }
    restorePayModalAfterCloseFail();
  }
}

/** 关窗请求失败：把弹窗恢复成可关闭的原样（用户能重新点 × 或继续去付款） */
function restorePayModalAfterCloseFail() {
  const btn = $('paymodal-close');
  if (btn) btn.disabled = false;
  $('paymodal').classList.remove('closing');
  // 标题 / lead 是被 closePayModalByCancel 改掉的，恢复成打开时那句
  if (payModalOrderId != null) {
    const o = findOrder(payModalOrderId);
    if (o && o.channel === 'waffo') showWaffoModal(o, payModalPayUrl);
    else if (o) showPayModal(o, payModalPayUrl);
  }
}

/* ---------------- 重新下单 ---------------- */

function reorder(id) {
  const o = findOrder(id);
  if (!o) return;
  // 回填的是「目标额度」而不是应付人民币：输入框口径是美元。
  // 旧订单没有 usdAmount（迁移前建的单），按当前汇率快照把应付人民币粗算回美元；
  // 再兜底就用最低额度，避免空值写进输入框。
  let fill = NaN;
  if (o.usdAmount != null) {
    fill = Number(o.usdAmount);
  } else if (o.amountCny != null && Number(o.rateUsdCny) > 0) {
    fill = Math.round((Number(o.amountCny) / Number(o.rateUsdCny)) * 100) / 100;
  }
  $('amount').value = String(Number.isFinite(fill) && fill > 0 ? Math.max(fill, AMOUNT_MIN) : AMOUNT_MIN);
  toast('已把额度填回上面，点「去付款」重新下单', 'info');
  const input = $('amount');
  if (input.scrollIntoView) input.scrollIntoView({ block: 'center', behavior: 'smooth' });
  // preventScroll：滚动已经在做，聚焦时别再跳一次，避免手机上页面抖两下
  try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }
  // 回填后立刻刷新报价（不等 400ms debounce，用户已经明确点了「重新下单」）
  loadQuote();
}

/* ---------------- 事件 ---------------- */

/** 列表用事件委托：每次翻页 / 刷新都会重渲染，不用重新挂监听 */
function onListClick(e) {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const act = el.dataset.act;
  const id = Number(el.dataset.id);
  if (!Number.isFinite(id)) return;

  /*
   * 展开 / 收起一行。表格化的核心交互：主行默认只看单号/金额/状态，
   * 要明细和操作按钮才点开。
   *
   * 用 class 切换而不是重渲染：重渲染会丢掉展开状态，
   * 而且用户点一下就要重画整个列表，手机上会闪。
   * 同一时间允许多行展开——用户可能要对比两笔订单。
   */
  if (act === 'toggle') {
    const row = el.closest('.order');
    if (row) row.classList.toggle('open');
    return;
  }
  if (act === 'pay') {
    const o = findOrder(id);
    if (!o || !o.payUrl) {
      toast('这笔订单没有可用的付款地址，请点「重新下单」重开一笔', 'info');
      return;
    }
    /*
     * 两条渠道都先弹引导窗，再让用户在窗里决定去不去付款。
     * **弹窗是唯一的取消入口**（右上角 ×），所以这个分支必须覆盖 Waffo：
     * 只用直链的话，用户关掉建单弹窗之后这张 pending 单就再也没地方取消了。
     *
     * 爱发电：这里顺手把付款页开出去（老行为，用户点「去付款」就是想付）。
     * Waffo：**不自动开窗**，由窗里的「去收银台付款」链接跳——那是 <a href>，
     *   比脚本开窗可靠（Safari / 手机内核对 window.open 的拦截见 openPay 注释）。
     */
    if (o.channel === 'waffo') {
      showWaffoModal(o, o.payUrl);
    } else {
      openPay(o.payUrl);
      // 打开已有订单的付款页也弹引导：用户从爱发电回来同样需要看到「我已付款」
      showPayModal(o);
    }
    return;
  }
  if (act === 'check') { check(id); return; }
  /* 没有 act === 'cancel'：列表上不再有取消按钮，取消只发生在付款弹窗的 ×
   * （见 closePayModalByCancel）。这一段留个说明，免得后来人以为漏了。 */
  if (act === 'reorder') { reorder(id); return; }
}

/* 唯一的初始化入口：新挂的监听（包括 Waffo 那个）一律加在这里，不另开 DOMContentLoaded */
document.addEventListener('DOMContentLoaded', () => {
  $('list').addEventListener('click', onListClick);
  $('refresh').addEventListener('click', () => load(page));
  $('refundbtn').addEventListener('click', openRefundModal);
  $('refund-ok').addEventListener('click', closeRefundModal);
  $('refund-close').addEventListener('click', closeRefundModal);
  // 点遮罩空白处关闭（和付款弹窗一致的手感）
  $('refundmask').addEventListener('click', (e) => {
    if (e.target === $('refundmask')) closeRefundModal();
  });
  $('create').addEventListener('click', create);
  $('amount').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); create(); }
  });
  // 输入额度变化 → debounce 拉报价（输入时实时显示服务费/应付）
  $('amount').addEventListener('input', scheduleQuote);
  $('prev').addEventListener('click', () => { if (page > 1) load(page - 1); });
  $('next').addEventListener('click', () => load(page + 1));
  // 付款引导弹窗：× = 取消订单（先核对付款，已付就入账、没付就作废）/ 我已付款
  $('paymodal-close').addEventListener('click', closePayModalByCancel);
  $('paymodal-open').addEventListener('click', () => {
    if (payModalPayUrl == null) return;
    // 用户点击的同步调用栈：浏览器一定放行（这就是不自动开窗的原因）
    if (openPay(payModalPayUrl)) {
      $('paymodal-lead').textContent = '请在付款页完成支付，然后回到本页点「我已付款」。';
    }
  });
  $('paymodal-check').addEventListener('click', () => {
    if (payModalOrderId == null) return;
    /*
     * Waffo 的弹窗里这个按钮**没有订单可查**（订单在另一张表，列表接口也不存在），
     * 而那个 id 是 Waffo 订单的 id、拿去查爱发电路由会查到别人家的单或者 404。
     * 所以这里直接给一句「不用点」，而不是放一个点了报错的按钮。
     */
    if (CHANNEL === 'waffo') {
      toast('付款完成会自动到账，不用点这里；到账结果在「支付结果」页看', 'info');
      return;
    }
    check(payModalOrderId, $('paymodal-check'));
  });
  load(1);
  // 首屏就把默认额度（$10）的报价算出来，用户不用先改一次输入
  // 报价走的是爱发电那条接口：它算的服务费/汇率两条路径共用，Waffo 下也照常显示
  loadQuote();
});
`;
}

export default async function OrdersPage() {
  const me = await requireUser();
  // 未登录直接跳登录页，别先渲染一个空壳再让脚本自己发现 401
  if (!me) redirect("/login?next=%2Forders");
  /*
   * 渠道开关只影响「这一单走哪条」，所以放在登录之后读：未登录的请求不该消耗一次设置读取。
   * fail-closed 由 `getWaffoChannelMode()` + `channelOf()` 两道保证
   * （读不到 / 值非法 → `afdian`），这里不再兜一层 `try`——前两者本身都不抛。
   */
  const channel = channelOf(await getWaffoChannelMode());
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: css }} />
      <script dangerouslySetInnerHTML={{ __html: pageScript(channel) }} />
      {/* 提示统一走顶部 toast（toastify-js），不再往文档流里插提示条 */}
      <ToastBridge />
      <main>
        <div className="head">
          <div>
            <h1>我的订单</h1>
            <p className="sub" id="status">加载中…</p>
          </div>
          <div className="acts">
            <button id="refresh" className="ghost">刷新</button>
            {/* 看可退款金额：全局入口，不挂在某笔订单上——额度是账户级的共享池，
                按账户比例算，挂在单笔订单上会让用户以为「这笔能退这么多」 */}
            <button id="refundbtn" className="ghost">查看可退款金额</button>
            <a className="ghost" href="/console">← 返回控制台</a>
          </div>
        </div>

        {/* 新建充值：输入目标美元额度 → 服务端报价 → 一个「去付款」按钮。
            走爱发电还是 Waffo 由服务端渠道开关决定，用户界面不体现——两个按钮并排会被
            用户当成分流选择题，钱付给谁就说不清了（2026-12-10 用户明确否掉过）。 */}
        <section>
          <h2>新建充值</h2>
          <div className="newpay">
            <div className="field">
              <label htmlFor="amount">充值额度（美元）</label>
              <input
                id="amount"
                type="number"
                min={AMOUNT_MIN}
                max={AMOUNT_MAX}
                step="0.01"
                defaultValue={AMOUNT_DEFAULT}
                inputMode="decimal"
                aria-describedby="amount-hint quote"
              />
            </div>
            {/* 只有一个按钮。它同时是 `load()` / `loadQuote()` 依赖的既有节点，id 不能改 */}
            <button id="create" className="primary">{PAY_BTN_LABEL}</button>
          </div>
          {/* 实时报价：服务费 / 合计 / 应付人民币 / 汇率，由 GET /api/pay/afdian/quote 算 */}
          <p className="quote" id="quote" aria-live="polite">计算中…</p>
          <p className="hint" id="amount-hint">
            到账额度 = 你输入的美元本金；若在付款页改了金额，按「实付 / 应付」比例折算。
            多付不退、不多给（到账不超过目标本金），请按报价金额支付。
            {/* 下面这段只描述爱发电那条（列表只列爱发电单、入账要用户点「我已支付」）；
                Waffo 走的是「付完自动跳支付结果页、Webhook 自动入账」，说成一样会误导用户
                去等一个根本不会出现的按钮。 */}
            {channel === "afdian" && <>
              金额以实际付款页为准。付款页的「订单留言」REL-… 是到账凭证，请勿修改。
              付款完成后回到本页点「我已支付」入账；到账可能有延迟，查不到时等 30 秒再试
              （已取消的订单也能点「我已支付，补查」补入账，超时自动取消的同样可以）。
            </>}
            {channel === "waffo" && <>
              付款完成后额度由平台通知自动加上，不用回本页点任何按钮；
              付完会自动跳到「支付结果」页确认到账，那几秒没到账属正常。
            </>}
          </p>
        </section>

        <section>
          <div className="listhead">
            <h2>订单记录</h2>
            <span id="count" className="dim"></span>
          </div>
          <div id="list"><p className="dim">加载中…</p></div>
          {/* 两种渠道的订单在下面**是同一份合并列表**（`GET /api/pay/orders`，
              中介层把两张表合起来）。这里曾经写着「只列爱发电订单」，那是列表合流
              （dc43feb）之前的文案，留着会让走 Waffo 的用户以为自己的单没记录。 */}
          {channel === "waffo" && (
            <p className="hint" id="waffo-list-note">
              两种渠道的订单都列在下面。
              付款完成的单会在几秒内自动变成「已到账」，也可以打开支付结果页确认。
            </p>
          )}
          <div className="pager" id="pager" style={{ display: "none" }}>
            <button id="prev" className="ghost" disabled>‹ 上一页</button>
            <span id="pageinfo" className="dim"></span>
            <button id="next" className="ghost" disabled>下一页 ›</button>
          </div>
        </section>

        {/* 付款引导弹窗：创建订单 / 打开付款页后弹出；用户从爱发电切回来一眼看到「我已付款」。
            Waffo 复用同一块遮罩，但把「去这里付款」换成收银台直链（见 showWaffoModal）。

            右上角的 × **就是「取消订单」**（2026-12-10 用户定的语义）：点它会先核对
            这笔单到底付没付（已付就入账、没付就把单作废），然后关窗。所以这里不另放
            「取消」按钮，aria-label 也不能只写「关闭」——它做的事比关闭多。 */}
        <div className="modal-mask" id="paymask">
          <div className="modal" id="paymodal" role="dialog" aria-modal="true" aria-labelledby="paymodal-title">
            <div className="modalhead">
              <h2 id="paymodal-title">正在创建订单…</h2>
              <button className="modal-x" id="paymodal-close" aria-label="取消订单并关闭">×</button>
            </div>
            <div className="modalloading" id="paymodal-loading">
              <span className="modalspin" aria-hidden="true"></span>
              <p className="modalloadtext">稍等，正在为您创建订单…</p>
              <p className="modalloadsub">创建好之后在弹窗里点「去这里付款」</p>
            </div>
            <p className="modallead" id="paymodal-lead"></p>
            <div className="modalkv" id="paymodal-kv"></div>
            <div className="modalacts">
              <button className="primary" id="paymodal-open" disabled>去这里付款</button>
              {/* 收银台直链：Waffo 的主操作，也是爱发电 openPay 被拦时的兜底。</br>
                  放 <a> 而不是 <button>：链接的跳转本身就是用户手势，不需要脚本再赋值 */}
              <a className="ghost channellink" id="paymodal-link" href="#" target="_blank"
                rel="noopener noreferrer" hidden>去这里付款</a>
              <button className="ghost" id="paymodal-check" disabled>我已付款</button>
            </div>
            <p className="modaltip" id="paymodal-tip"></p>
          </div>
        </div>

        {/*
          退款弹窗：**只显示一个金额**（用户 2026-12-10 明确要求「只需展示一个可退款金额」）。
          不列本金/服务费/已用/汇率这些中间量——用户要的是「我能退多少钱」，
          中间过程只会让人怀疑数字对不对。

          这个弹窗**只算不退**：退款动作还没上线，接口只返回可退金额。
          所以按钮是「知道了」，不是「确认退款」——不能让用户以为点了就退钱。
        */}
        <div className="modal-mask" id="refundmask">
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="refund-title">
            <div className="modalhead">
              <h2 id="refund-title">可退款金额</h2>
              <button className="modal-x" id="refund-close" aria-label="关闭">×</button>
            </div>
            <div className="refundbody" id="refund-body">
              <p className="modallead" id="refund-loading">正在计算…</p>
              <p className="refundamount" id="refund-amount" hidden>—</p>
              <p className="modaltip" id="refund-tip"></p>
            </div>
            <div className="modalacts">
              <button className="primary" id="refund-ok">知道了</button>
            </div>
          </div>
        </div>
      </main>
    </>
  );
}
