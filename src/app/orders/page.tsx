import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/session";

/**
 * 我的订单：爱发电充值（下单 + 订单列表 + 查单/取消）。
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

/* ---- 顶部提示条 ---- */
.toast { display: none; border-radius: 6px; padding: 9px 12px; font-size: 13px; margin: 0 0 16px;
         border: 1px solid #b7e4b9; background: #f0fbf0; color: #1a7f37; }
#err { display: none; border-radius: 6px; padding: 9px 12px; font-size: 13px; margin: 0 0 16px;
       border: 1px solid #f0b8b3; background: #fff5f4; color: #cf222e; }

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
.msg { color: #656d76; font-size: 12.5px; min-height: 18px; margin: 8px 0 0; }
.msg a { color: #0969da; }

/* ---- 实时报价：服务费 / 应付 / 汇率 ---- */
.quote { font-size: 12.5px; color: #57606a; min-height: 18px; margin: 8px 0 0;
         font-variant-numeric: tabular-nums; }
.quote b { color: #1f2328; }
.quote.bad { color: #cf222e; }
.quote.bad b { color: #cf222e; }

/* ---- 列表头 / 卡片网格 ---- */
.listhead { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; margin-bottom: 14px; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 14px; }
.order { border: 1px solid #d8dee4; border-radius: 8px; padding: 14px 16px;
         display: flex; flex-direction: column; gap: 7px; min-width: 0; }
.otop { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
.ono { font-family: ui-monospace, Menlo, monospace; font-size: 13.5px; font-weight: 600; }
/* 状态徽章：黄=待支付，绿=已到账，灰=再也不能操作的终态 */
.badge { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; font-weight: 600;
         border-radius: 999px; padding: 2px 9px; border: 1px solid transparent; flex: none; }
.badge::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.badge.pending { color: #7a5b00; background: #fff8e1; border-color: #f0d58c; }
.badge.credited { color: #1a7f37; background: #f0fbf0; border-color: #b7e4b9; }
.badge.done { color: #8b949e; background: #f6f8fa; border-color: #e1e4e8; }
.kv { display: flex; justify-content: space-between; gap: 10px; font-size: 12.5px; }
.kv .k { color: #8b949e; flex: none; }
.kv .v { color: #1f2328; text-align: right; word-break: break-all; font-variant-numeric: tabular-nums; }
.kv .v.mono { font-family: ui-monospace, Menlo, monospace; font-size: 12px; }
.oacts { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 4px; }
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
.modalacts { display: flex; gap: 8px; }
.modalacts .primary, .modalacts .ghost { flex: 1; min-width: 0; padding: 11px 8px; font-size: 13.5px; white-space: nowrap; }
.modaltip { color: #8b949e; font-size: 12px; line-height: 1.6; margin: 12px 0 0; }
/* 加载态：转圈 + 一句等待文案，别让用户对着空白卡片等 */
.modalloading { display: none; flex-direction: column; align-items: center; padding: 34px 0 24px; }
.modal.loading .modalloading { display: flex; }
.modal.loading .modalhead,
.modal.loading .modallead,
.modal.loading .modalkv,
.modal.loading .modalacts,
.modal.loading .modaltip { display: none; }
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

const script = `
const $ = (id) => document.getElementById(id);
const PAGE_SIZE = ${PAGE_SIZE};
const AMOUNT_MIN = ${AMOUNT_MIN};
const AMOUNT_MAX = ${AMOUNT_MAX};
const CNY_LIMIT = ${CNY_LIMIT};
const COOLDOWN_MS = ${COOLDOWN_MS};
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
  expired: { label: '已过期', cls: 'done' },
  ignored: { label: '已忽略', cls: 'done' },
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

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.style.display = msg ? 'block' : 'none';
  clearTimeout(toast._t);
  if (msg) toast._t = setTimeout(() => { t.style.display = 'none'; }, 4000);
}

function showErr(msg) {
  $('err').textContent = msg || '';
  $('err').style.display = msg ? 'block' : 'none';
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
 * 当弹窗拦掉（Safari / Chrome 都会）。所以流程是「先弹模态 → 用户看到订单信息 →
 * 再尝试打开付款页」，被拦了就由页面上的「打开付款页」按钮兜底（那一次是同步点击）。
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
  $('create-msg').innerHTML = '浏览器拦截了新窗口，请 <a href="' + esc(url) +
    '" target="_blank" rel="noopener noreferrer">点这里打开付款页</a>';
  return false;
}

/* ---------------- 付款引导弹窗 ---------------- */

/**
 * 建单 / 打开付款页后弹的引导弹窗。
 *
 * 为什么要有：用户在新窗口付完款、切回本页时经常不知道下一步干什么，
 * 也找不到「我已付款」在哪。这里用遮罩 + 居中卡片把订单信息和按钮怼到眼前：
 * 从爱发电切回来一眼就能看到。弹窗**不自动消失**，直到用户点「我已付款」
 * （成功后自动关）或点「取消 / ×」手动关。「取消」只关提示，不取消订单——
 * 取消订单仍然走订单卡片上那个按钮（它带「先查单」的确认）。
 */
let payModalOrderId = null;
/** 弹窗对应订单的付款页地址（「打开付款页」按钮 + 自动跳转用） */
let payModalPayUrl = null;

/** 弹窗按钮整体可用性（创建中禁用，避免用户点到一个还没建好的单） */
function setPayModalButtons(disabled) {
  $('paymodal-open').disabled = disabled;
  $('paymodal-check').disabled = disabled;
  $('paymodal-cancel').disabled = disabled;
  $('paymodal-close').disabled = disabled;
}

/** 建单请求发出到返回之间：先占住屏幕，告诉用户「正在创建、别关页面」 */
function showPayModalLoading() {
  payModalOrderId = null;
  payModalPayUrl = null;
  $('paymodal').classList.add('loading');
  $('paymodal-title').textContent = '正在创建订单…';
  $('paymodal-lead').textContent = '';
  $('paymodal-kv').innerHTML = '';
  $('paymodal-tip').style.display = 'none';
  setPayModalButtons(true);
  $('paymask').classList.add('open');
  document.body.classList.add('modalopen');
}

/** 弹窗展示订单信息 + 三个按钮：打开付款页 / 我已付款 / 取消（取消只关弹窗） */
function showPayModal(o, payUrl) {
  if (!o || o.id == null) return;
  payModalOrderId = o.id;
  payModalPayUrl = payUrl || o.pay_url || null;
  $('paymodal').classList.remove('loading');
  $('paymodal-title').textContent = '订单已创建';
  $('paymodal-lead').textContent = '请在新窗口完成付款，然后回到本页点「我已付款」。';
  $('paymodal-kv').innerHTML =
    kvHtml('订单号', o.orderNo) +
    (o.usdAmount != null ? kvHtml('目标额度', usd2(o.usdAmount)) : '') +
    (o.feeUsd != null ? kvHtml('服务费', usd2(o.feeUsd)) : '') +
    kvHtml('应付', cny(o.amountCny)) +
    (o.remark ? kvHtml('留言码', o.remark, true) : '');
  $('paymodal-tip').style.display = '';
  $('paymodal-tip').textContent = '付款页在新窗口打开；没看到的话点「打开付款页」重新打开。'
    + '「取消」只关闭这个提示，订单会保留为已取消，可在下方订单卡片继续操作。';
  $('paymodal-open').style.display = payModalPayUrl ? '' : 'none';
  setPayModalButtons(false);
  $('paymask').classList.add('open');
  document.body.classList.add('modalopen');
}

function hidePayModal() {
  payModalOrderId = null;
  payModalPayUrl = null;
  $('paymodal').classList.remove('loading');
  $('paymask').classList.remove('open');
  document.body.classList.remove('modalopen');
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
  const s = STATUS[o.status] || { label: String(o.status || '未知'), cls: 'done' };
  return '<span class="badge ' + s.cls + '">' + esc(s.label) + '</span>';
}

function kvHtml(k, v, mono) {
  return '<div class="kv"><span class="k">' + esc(k) + '</span>' +
    '<span class="v' + (mono ? ' mono' : '') + '">' + esc(v) + '</span></div>';
}

/** 补查态：过期 / 已取消不是终点。用户可能过了 24h 才回来，或取消后才发现其实已付款 */
function canRecheck(o) {
  return o.status === 'expired' || o.status === 'cancelled';
}

/** 「我已支付」按钮文案：补查态加个说明，免得用户以为只有待支付能点 */
function checkLabel(o) {
  return canRecheck(o) ? '我已支付，补查' : '我已支付';
}

function checkBtnHtml(o) {
  const cooling = cooldownUntil[o.id] > Date.now();
  return '<button class="primary" data-act="check" data-id="' + esc(o.id) + '"' +
    (cooling ? ' disabled' : '') + '>' + (cooling ? '查询中…' : checkLabel(o)) + '</button>';
}

/**
 * 订单卡片按钮：
 *   - pending：打开付款页 / 我已支付 / 取消订单 / 删除订单（删除 = 先取消、再删除）；
 *   - cancelled / expired：重新下单 / 我已支付（补查）/ 删除订单；
 *   - ignored（0 元单）：删除订单；
 *   - credited：什么都不给（对账依据，不能删）。
 */
function actsHtml(o) {
  const del = '<button class="ghost danger" data-act="delete" data-id="' + esc(o.id) + '">删除订单</button>';
  if (o.status === 'pending') {
    const noPay = !o.pay_url;
    return '<button class="ghost" data-act="pay" data-id="' + esc(o.id) + '"' +
        (noPay ? ' disabled title="当前未启用爱发电充值"' : '') + '>打开付款页</button>' +
      checkBtnHtml(o) +
      '<button class="ghost danger" data-act="cancel" data-id="' + esc(o.id) + '">取消订单</button>' +
      del;
  }
  if (canRecheck(o)) {
    // 过期 / 已取消也要留「我已支付」：后端的查单入账对这两种状态同样适用，
    // 不补这一刀，用户付了款但由于到账延迟 / 取消竞态，钱就悬空了。
    return '<button class="ghost" data-act="reorder" data-id="' + esc(o.id) + '">重新下单</button>' +
      checkBtnHtml(o) + del;
  }
  if (o.status === 'ignored') return del;
  return '';
}

function cardHtml(o) {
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
  if (o.outTradeNo) rows += kvHtml('爱发电单号', o.outTradeNo, true);
  // 还没到账的订单露出归户码：用户要在付款页的「订单留言」里核对它没被改过
  if (o.status !== 'credited' && o.status !== 'ignored' && o.remark) {
    rows += kvHtml('留言码', o.remark, true);
  }
  const acts = actsHtml(o);
  return '<div class="order">' +
    '<div class="otop"><span class="ono">' + esc(o.orderNo) + '</span>' + badgeHtml(o) + '</div>' +
    rows + (acts ? '<div class="oacts">' + acts + '</div>' : '') +
    '</div>';
}

function render() {
  const box = $('list');
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  // 空列表也要把分页状态算出来：取消 / 过期后最后一页可能变空，
  // 这时如果直接隐藏分页，用户会困在这一页回不去（只能刷新）。
  if (!orders.length) {
    box.innerHTML = page > 1
      ? '<p class="empty">这一页没有订单了，回上一页看看。</p>'
      : '<p class="empty">还没有充值订单。填好额度，点「去爱发电支付」创建第一笔。</p>';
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
  showErr('');
  $('status').textContent = '加载中…';
  try {
    const { res, data } = await api('/api/pay/afdian/orders?page=' + encodeURIComponent(String(p)));
    if (!res.ok) {
      $('status').textContent = '加载失败';
      showErr('订单加载失败：' + (data.error || ('HTTP ' + res.status)));
      return;
    }
    orders = Array.isArray(data.orders) ? data.orders : [];
    total = Number(data.total) || 0;
    page = Number(data.page) > 0 ? Number(data.page) : p;
    render();
    $('status').textContent = total ? '共 ' + total + ' 笔充值订单' : '还没有订单';
  } catch (e) {
    $('status').textContent = '加载失败';
    if (String(e && e.message) !== '需要登录') showErr(String(e && e.message || '加载失败'));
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

async function create() {
  const msg = $('create-msg');
  msg.textContent = '';
  // 输入是「目标美元额度」，不是人民币；人民币金额由服务端按报价算出
  const usdAmount = Number($('amount').value);
  if (!Number.isFinite(usdAmount) || usdAmount < AMOUNT_MIN || usdAmount > AMOUNT_MAX) {
    msg.textContent = '额度要在 $' + AMOUNT_MIN + '–$' + AMOUNT_MAX + ' 之间';
    $('amount').focus();
    return;
  }
  // 预览已经算过同一档输入、但应付超上限：这里直接拦住，别等到了爱发电付款页才发现付不了
  if (lastQuote && lastQuoteUsd === usdAmount && Number(lastQuote.cny) > CNY_LIMIT) {
    msg.textContent = '应付 ' + cny(lastQuote.cny) + ' 超出爱发电单笔上限 ¥' + CNY_LIMIT + '，请调低额度';
    $('amount').focus();
    return;
  }

  // 跳转顺序（2026-12-03 修）：
  //   ① 点击后**不在当前页做跳转、也不预开 about:blank**——之前预开占位窗口会把焦点
  //      切到一个空白页上，用户不手动切回来就永远看不到模态，也看不到爱发电页面；
  //   ② 当前页弹「正在创建订单」模态 → 建单成功 → 换成订单信息模态（等它渲染完成）；
  //   ③ 模态出来之后才去开爱发电付款页。异步栈里的 window.open 可能被浏览器拦截，
  //      模态里的「打开付款页」按钮就是兜底（用户点它 = 同步手势，一定放行）。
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
      msg.textContent = data.error || ('创建失败（HTTP ' + res.status + '）');
      return;
    }
    if (!data.pay_url) {
      hidePayModal();
      msg.textContent = '订单已创建，但没拿到付款页地址，请刷新列表后重试';
      await load(1);
      return;
    }
    // 建单会重新取一次汇率（可能比预览时新），把最终应付回显出来；对不上就明说
    const finalCny = data.order ? Number(data.order.amountCny) : NaN;
    if (lastQuote && Number.isFinite(finalCny) && Math.abs(finalCny - Number(lastQuote.cny)) >= 0.01) {
      msg.textContent = '汇率刚刚更新，本次应付 ' + cny(finalCny) + '（预览 ' + cny(lastQuote.cny) + '），以付款页金额为准。';
    } else {
      msg.textContent = '订单已创建，正在打开爱发电付款页…';
    }
    // 「正在创建订单」至少展示 CREATE_MIN_SHOW_MS，再切换成订单信息
    const wait = CREATE_MIN_SHOW_MS - (Date.now() - startedAt);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    if (data.order) showPayModal(data.order, data.pay_url);
    // 等模态渲染完（下一帧）再尝试打开付款页：对应「模态展示成功之后才跳转」
    await new Promise((resolve) => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      } else {
        setTimeout(resolve, 0);
      }
    });
    if (!openPay(data.pay_url)) {
      // 被浏览器拦了：告诉用户点模态里的「打开付款页」（那一次是同步点击，不会被拦）
      $('paymodal-lead').textContent = '浏览器拦截了新窗口，请点下方「打开付款页」继续付款。';
    }
    // 新订单按创建时间倒序排在最前：回第 1 页刷新
    await load(1);
  } catch (e) {
    hidePayModal();
    if (String(e && e.message) !== '需要登录') msg.textContent = String(e && e.message || '创建失败');
  } finally {
    btn.disabled = false;
    btn.textContent = '去爱发电支付';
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
 */
function startCooldown(id) {
  cooldownUntil[id] = Date.now() + COOLDOWN_MS;
  window.setTimeout(() => {
    delete cooldownUntil[id];
    restoreCheck(id);
    restorePayModalCheck(id);
  }, COOLDOWN_MS);
}

async function check(id, btnEl) {
  const o = findOrder(id);
  // pending 和 expired/cancelled 都允许查单：后两种是「补查补入账」，
  // 过期只是展示态、取消也可能是竞态（用户取消后其实已经付了款）。
  // 已到账 / 已忽略（0 元单）没有再查的必要。
  if (!o || o.status === 'credited' || o.status === 'ignored') return;
  if (cooldownUntil[id] > Date.now()) return;
  const fromStatus = o.status;
  // 列表卡片和弹窗里的「我已付款」共用这个函数：优先操作传进来的按钮，
  // 没有就按 data-act 找列表里那个（保持原有调用方式不变）。
  const btn = btnEl || document.querySelector('[data-act="check"][data-id="' + String(id) + '"]');
  if (btn) { btn.disabled = true; btn.textContent = '查询中…'; }
  showErr('');
  try {
    const { res, data } = await api('/api/pay/afdian/orders/' +
      encodeURIComponent(String(id)) + '/check', { method: 'POST' });
    if (!res.ok) {
      showErr('查询失败：' + (data.error || ('HTTP ' + res.status)));
      restoreCheck(id);
      return;
    }
    const result = data.result;
    if (result === 'credited') {
      toast('已到账，额度已经加上');
      hidePayModal();
      await load(page);
      return;
    }
    if (result === 'pending') {
      startCooldown(id);
      toast('暂未查到支付记录，可能是到账延迟，1 分钟后再试');
      return;
    }
    if (result === 'expired') {
      // 补查后仍然没有支付记录：保持过期，冷却后再试或重新下单
      startCooldown(id);
      toast('仍未查到支付记录');
      // 原是待支付却收到 expired = 被并发标过期，刷新成真实状态
      if (fromStatus !== 'expired') await load(page);
      return;
    }
    if (result === 'cancelled') {
      startCooldown(id);
      if (fromStatus === 'cancelled') {
        // 点之前就是「已取消」：说明补查没查到已付款记录（后端会从 cancelled 补查入账）
        toast('仍未查到支付记录');
      } else {
        // 其它状态收到 cancelled = 被并发取消，刷新成真实状态
        toast('这笔订单已经取消了');
        await load(page);
      }
      return;
    }
    if (result === 'ignored') {
      toast('这笔订单金额为 0，未计入额度');
      hidePayModal();
      await load(page);
      return;
    }
    toast('订单状态：' + result);
    hidePayModal();
    await load(page);
  } catch (e) {
    if (String(e && e.message) !== '需要登录') showErr(String(e && e.message || '查询失败'));
    restoreCheck(id);
    restorePayModalCheck(id);
  }
}

/* ---------------- 取消订单 ---------------- */

async function doCancel(id, fromModal) {
  const o = findOrder(id);
  if (!o) return;
  // 文案必须说清「先查单」：已付款但还没点「我已支付」的订单取消时会先入账，不能取消
  if (!window.confirm('取消前会先查单，已支付的订单不能取消。确认取消订单 ' + o.orderNo + ' 吗？')) return;
  const btn = document.querySelector('[data-act="cancel"][data-id="' + String(id) + '"]');
  if (btn) { btn.disabled = true; btn.textContent = '取消中…'; }
  showErr('');
  try {
    const { res, data } = await api('/api/pay/afdian/orders/' +
      encodeURIComponent(String(id)) + '/cancel', { method: 'POST' });
    if (!res.ok) {
      showErr('取消失败：' + (data.error || ('HTTP ' + res.status)));
      if (btn) { btn.disabled = false; btn.textContent = '取消订单'; }
      return;
    }
    if (data.result === 'cancelled') toast('订单已取消（记录会保留在下方，可随时删除）');
    else if (data.result === 'credited') toast('这笔订单已经付款到账，不能取消');
    else toast('订单状态已变化，已刷新列表');
    // 从弹窗点「取消」：关掉遮罩，订单留成已取消状态（不删记录）
    if (fromModal) hidePayModal();
    await load(page);
  } catch (e) {
    if (String(e && e.message) !== '需要登录') showErr(String(e && e.message || '取消失败'));
    if (btn) { btn.disabled = false; btn.textContent = '取消订单'; }
  }
}

/* ---------------- 删除订单 ---------------- */

/**
 * 删除订单：先查单确认没付款才删（后端做），已付款的会先入账、然后拒绝删除。
 * 未付款且未取消的订单（pending）删除 = 先取消、再删除。
 * 删完如果当前页空了，自动回上一页，别让用户停在一页空白上。
 */
async function doDelete(id) {
  const o = findOrder(id);
  if (!o) return;
  const tip = o.status === 'pending'
    ? '这笔订单还没付款。删除会先取消、再删除记录，删除后无法恢复。确认删除 ' + o.orderNo + ' 吗？'
    : '删除会先查单确认没付款，删除后无法恢复。确认删除 ' + o.orderNo + ' 吗？';
  if (!window.confirm(tip)) return;
  const btn = document.querySelector('[data-act="delete"][data-id="' + String(id) + '"]');
  if (btn) { btn.disabled = true; btn.textContent = '删除中…'; }
  showErr('');
  try {
    const { res, data } = await api('/api/pay/afdian/orders/' + encodeURIComponent(String(id)),
      { method: 'DELETE' });
    if (!res.ok) {
      showErr('删除失败：' + (data.error || ('HTTP ' + res.status)));
      if (btn) { btn.disabled = false; btn.textContent = '删除订单'; }
      return;
    }
    if (data.result === 'deleted') {
      toast('订单已删除');
      hidePayModal();
      // 当前页删空时回上一页（最后一页删完的常见情况）
      const nextPage = orders.length <= 1 && page > 1 ? page - 1 : page;
      await load(nextPage);
    } else if (data.result === 'credited') {
      toast('这笔订单已经付款到账，不能删除');
      hidePayModal();
      await load(page);
    } else {
      toast('订单状态已变化，已刷新列表');
      await load(page);
    }
  } catch (e) {
    if (String(e && e.message) !== '需要登录') showErr(String(e && e.message || '删除失败'));
    if (btn) { btn.disabled = false; btn.textContent = '删除订单'; }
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
  $('amount').value = String(Number.isFinite(fill) && fill > 0 ? Math.max(fill, AMOUNT_MIN) : ${AMOUNT_MIN});
  $('create-msg').textContent = '已把额度填回上面，点「去爱发电支付」重新下单';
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
  if (act === 'pay') {
    const o = findOrder(id);
    if (o && o.pay_url) {
      openPay(o.pay_url);
      // 打开已有订单的付款页也弹引导：用户从爱发电回来同样需要看到「我已付款」
      showPayModal(o);
    } else {
      showErr('当前未启用爱发电充值，暂时无法打开付款页');
    }
    return;
  }
  if (act === 'check') { check(id); return; }
  if (act === 'cancel') { doCancel(id); return; }
  if (act === 'delete') { doDelete(id); return; }
  if (act === 'reorder') { reorder(id); return; }
}

document.addEventListener('DOMContentLoaded', () => {
  $('list').addEventListener('click', onListClick);
  $('refresh').addEventListener('click', () => load(page));
  $('create').addEventListener('click', create);
  $('amount').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); create(); }
  });
  // 输入额度变化 → debounce 拉报价（输入时实时显示服务费/应付）
  $('amount').addEventListener('input', scheduleQuote);
  $('prev').addEventListener('click', () => { if (page > 1) load(page - 1); });
  $('next').addEventListener('click', () => load(page + 1));
  // 付款引导弹窗：关闭 / 取消订单（保留记录）/ 我已付款
  $('paymodal-close').addEventListener('click', hidePayModal);
  $('paymodal-open').addEventListener('click', () => {
    if (payModalPayUrl == null) return;
    // 这一次是「用户点击的同步调用栈」，浏览器一定放行（自动跳转被拦时就靠它）
    openPay(payModalPayUrl);
    $('paymodal-lead').textContent = '请在付款页完成支付，然后回到本页点「我已付款」。';
  });
  $('paymodal-cancel').addEventListener('click', () => {
    if (payModalOrderId == null) return;
    // 模态里的「取消」= 把订单置为已取消（不删记录）+ 关闭模态
    doCancel(payModalOrderId, true);
  });
  $('paymodal-check').addEventListener('click', () => {
    if (payModalOrderId == null) return;
    check(payModalOrderId, $('paymodal-check'));
  });
  load(1);
  // 首屏就把默认额度（$10）的报价算出来，用户不用先改一次输入
  loadQuote();
});
`;

export default async function OrdersPage() {
  const me = await requireUser();
  // 未登录直接跳登录页，别先渲染一个空壳再让脚本自己发现 401
  if (!me) redirect("/login?next=%2Forders");
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: css }} />
      <script dangerouslySetInnerHTML={{ __html: script }} />
      <main>
        <div className="head">
          <div>
            <h1>我的订单</h1>
            <p className="sub" id="status">加载中…</p>
          </div>
          <div className="acts">
            <button id="refresh" className="ghost">刷新</button>
            <a className="ghost" href="/console">← 返回控制台</a>
          </div>
        </div>

        {/* 新建充值：输入目标美元额度 → 服务端报价 → 打开爱发电付款页（人民币金额预填、可改） */}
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
            <button id="create" className="primary">去爱发电支付</button>
          </div>
          {/* 实时报价：服务费 / 合计 / 应付人民币 / 汇率，由 GET /api/pay/afdian/quote 算 */}
          <p className="quote" id="quote" aria-live="polite">计算中…</p>
          <p className="hint" id="amount-hint">
            到账额度 = 你输入的美元本金；若在付款页改了金额，按「实付 / 应付」比例折算。
            多付不退、不多给（到账不超过目标本金），请按报价金额支付。
            金额以爱发电实际付款为准。付款页的「订单留言」REL-… 是到账凭证，请勿修改。
            付款完成后回到本页点「我已支付」入账；到账可能有延迟，查不到时稍等 1 分钟再试
            （已过期 / 已取消的订单也能点「我已支付，补查」补入账）。
          </p>
          <p className="msg" id="create-msg"></p>
        </section>

        <div className="toast" id="toast"></div>
        <div id="err"></div>

        <section>
          <div className="listhead">
            <h2>订单记录</h2>
            <span id="count" className="dim"></span>
          </div>
          <div id="list"><p className="dim">加载中…</p></div>
          <div className="pager" id="pager" style={{ display: "none" }}>
            <button id="prev" className="ghost" disabled>‹ 上一页</button>
            <span id="pageinfo" className="dim"></span>
            <button id="next" className="ghost" disabled>下一页 ›</button>
          </div>
        </section>

        {/* 付款引导弹窗：创建订单 / 打开付款页后弹出；用户从爱发电切回来一眼看到「我已付款」 */}
        <div className="modal-mask" id="paymask">
          <div className="modal" id="paymodal" role="dialog" aria-modal="true" aria-labelledby="paymodal-title">
            <div className="modalhead">
              <h2 id="paymodal-title">正在创建订单…</h2>
              <button className="modal-x" id="paymodal-close" aria-label="关闭">×</button>
            </div>
            <div className="modalloading" id="paymodal-loading">
              <span className="modalspin" aria-hidden="true"></span>
              <p className="modalloadtext">稍等，正在为您创建订单…</p>
              <p className="modalloadsub">创建好之后会自动打开爱发电付款页</p>
            </div>
            <p className="modallead" id="paymodal-lead"></p>
            <div className="modalkv" id="paymodal-kv"></div>
            <div className="modalacts">
              <button className="ghost" id="paymodal-open" disabled>打开付款页</button>
              <button className="primary" id="paymodal-check" disabled>我已付款</button>
              <button className="ghost" id="paymodal-cancel" disabled>取消</button>
            </div>
            <p className="modaltip" id="paymodal-tip"></p>
          </div>
        </div>
      </main>
    </>
  );
}
