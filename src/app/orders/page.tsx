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
const AMOUNT_DEFAULT = 10;
/** 一次充值的最低金额：低于 10 元换算成美元额度太少，手续/查单成本不成比例（2026-12 定） */
const AMOUNT_MIN = 10;
/** 爱发电自定义金额上限 ¥30000（docs/V2/AFDIAN.md 实测记录） */
const AMOUNT_MAX = 30000;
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

/* ---- 新建充值：金额输入 + 支付按钮 ---- */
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
const COOLDOWN_MS = ${COOLDOWN_MS};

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

/** 人民币两位小数；美元额度四位小数（后端 cnyToUsd 也是四位） */
function cny(v) {
  const n = Number(v);
  return Number.isFinite(n) ? '¥' + n.toFixed(2) : '—';
}
function usd(v) {
  const n = Number(v);
  return Number.isFinite(n) ? '$' + n.toFixed(4) : '—';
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
 * 把已经打开的占位窗口导航到付款页。
 * 断开 opener：付款页是外部站点，不给它通过 window.opener 回到本站上下文的机会。
 * 返回 false = 这个窗口已经不可用（用户关掉了 / 浏览器不允许导航），调用方自己兜底。
 */
function navigatePayWin(win, url) {
  if (!win || win.closed) return false;
  try { win.opener = null; } catch (e) { /* 部分浏览器只读，忽略 */ }
  try { win.location.href = url; return true; } catch (e) { return false; }
}

/**
 * 同步打开付款页（「打开付款页」按钮用：在点击的同步调用栈里开窗，不会被拦截）。
 * 真被拦了就给一个可点的链接，别让用户以为点了没反应。
 */
function openPay(url) {
  let win = null;
  try { win = window.open('about:blank', '_blank'); } catch (e) { win = null; }
  if (navigatePayWin(win, url)) return;
  $('create-msg').innerHTML = '浏览器拦截了新窗口，请 <a href="' + esc(url) +
    '" target="_blank" rel="noopener noreferrer">点这里打开付款页</a>';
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

/** 待支付可付款/查单/取消；过期和已取消不能付款但可补查、重新下单；已到账什么都不给 */
function actsHtml(o) {
  if (o.status === 'pending') {
    const noPay = !o.pay_url;
    return '<button class="ghost" data-act="pay" data-id="' + esc(o.id) + '"' +
        (noPay ? ' disabled title="当前未启用爱发电充值"' : '') + '>打开付款页</button>' +
      checkBtnHtml(o) +
      '<button class="ghost danger" data-act="cancel" data-id="' + esc(o.id) + '">取消订单</button>';
  }
  if (canRecheck(o)) {
    // 过期 / 已取消也要留「我已支付」：后端的查单入账对这两种状态同样适用，
    // 不补这一刀，用户付了款但由于到账延迟 / 取消竞态，钱就悬空了。
    return '<button class="ghost" data-act="reorder" data-id="' + esc(o.id) + '">重新下单</button>' +
      checkBtnHtml(o);
  }
  return '';
}

function cardHtml(o) {
  let rows = kvHtml('创建时间', when(o.createdAt));
  rows += kvHtml('金额', cny(o.amountCny));
  if (o.paidAmountCny != null) rows += kvHtml('实付', cny(o.paidAmountCny));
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
      : '<p class="empty">还没有充值订单。填好金额，点「去爱发电支付」创建第一笔。</p>';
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

/* ---------------- 新建充值 ---------------- */

async function create() {
  const msg = $('create-msg');
  msg.textContent = '';
  const raw = Number($('amount').value);
  if (!Number.isFinite(raw) || raw < AMOUNT_MIN || raw > AMOUNT_MAX) {
    msg.textContent = '金额要在 ' + AMOUNT_MIN + '–' + AMOUNT_MAX + ' 元之间';
    $('amount').focus();
    return;
  }
  // 和后端一样归一化到分：页面显示多少、订单记多少、爱发电预填多少，三处一致
  const amount = Math.round(raw * 100) / 100;

  // 付款页必须在「点击的同步调用栈」里开窗，否则会被弹窗拦截（Safari 尤其严格）：
  // 先占一个空白窗口，建单成功后把地址改成 pay_url；失败就把占位窗口关掉。
  let payWin = null;
  try { payWin = window.open('about:blank', '_blank'); } catch (e) { payWin = null; }
  const closePayWin = () => {
    if (!payWin) return;
    try { payWin.close(); } catch (e) { /* 已经关了 */ }
    payWin = null;
  };

  const btn = $('create');
  btn.disabled = true;
  btn.textContent = '创建中…';
  try {
    const { res, data } = await api('/api/pay/afdian/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount_cny: amount }),
    });
    if (!res.ok) {
      // 403 = 充值未启用：后端给了中文说明，原样显示
      closePayWin();
      msg.textContent = data.error || ('创建失败（HTTP ' + res.status + '）');
      return;
    }
    if (!data.pay_url) {
      closePayWin();
      msg.textContent = '订单已创建，但没拿到付款页地址，请刷新列表后重试';
      await load(1);
      return;
    }
    msg.textContent = '订单已创建，正在打开爱发电付款页…';
    if (!navigatePayWin(payWin, data.pay_url)) {
      closePayWin();
      // 占位窗口不可用（被用户关掉 / 浏览器不允许导航）：退回同步开窗，再不行给可点的链接
      openPay(data.pay_url);
    }
    // 新订单按创建时间倒序排在最前：回第 1 页刷新
    await load(1);
  } catch (e) {
    closePayWin();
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
  }, COOLDOWN_MS);
}

async function check(id) {
  const o = findOrder(id);
  // pending 和 expired/cancelled 都允许查单：后两种是「补查补入账」，
  // 过期只是展示态、取消也可能是竞态（用户取消后其实已经付了款）。
  // 已到账 / 已忽略（0 元单）没有再查的必要。
  if (!o || o.status === 'credited' || o.status === 'ignored') return;
  if (cooldownUntil[id] > Date.now()) return;
  const fromStatus = o.status;
  const btn = document.querySelector('[data-act="check"][data-id="' + String(id) + '"]');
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
    if (result === 'ignored') { toast('这笔订单金额为 0，未计入额度'); await load(page); return; }
    toast('订单状态：' + result);
    await load(page);
  } catch (e) {
    if (String(e && e.message) !== '需要登录') showErr(String(e && e.message || '查询失败'));
    restoreCheck(id);
  }
}

/* ---------------- 取消订单 ---------------- */

async function doCancel(id) {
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
    if (data.result === 'cancelled') toast('订单已取消');
    else if (data.result === 'credited') toast('这笔订单已经付款到账，不能取消');
    else toast('订单状态已变化，已刷新列表');
    await load(page);
  } catch (e) {
    if (String(e && e.message) !== '需要登录') showErr(String(e && e.message || '取消失败'));
    if (btn) { btn.disabled = false; btn.textContent = '取消订单'; }
  }
}

/* ---------------- 重新下单 ---------------- */

function reorder(id) {
  const o = findOrder(id);
  if (!o) return;
  const n = Number(o.amountCny);
  $('amount').value = String(Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : ${AMOUNT_MIN});
  $('create-msg').textContent = '已把金额填回上面，点「去爱发电支付」重新下单';
  const input = $('amount');
  if (input.scrollIntoView) input.scrollIntoView({ block: 'center', behavior: 'smooth' });
  // preventScroll：滚动已经在做，聚焦时别再跳一次，避免手机上页面抖两下
  try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }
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
    if (o && o.pay_url) openPay(o.pay_url);
    else showErr('当前未启用爱发电充值，暂时无法打开付款页');
    return;
  }
  if (act === 'check') { check(id); return; }
  if (act === 'cancel') { doCancel(id); return; }
  if (act === 'reorder') { reorder(id); return; }
}

document.addEventListener('DOMContentLoaded', () => {
  $('list').addEventListener('click', onListClick);
  $('refresh').addEventListener('click', () => load(page));
  $('create').addEventListener('click', create);
  $('amount').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); create(); }
  });
  $('prev').addEventListener('click', () => { if (page > 1) load(page - 1); });
  $('next').addEventListener('click', () => load(page + 1));
  load(1);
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

        {/* 新建充值：创建订单后打开爱发电付款页（金额预填、可改） */}
        <section>
          <h2>新建充值</h2>
          <div className="newpay">
            <div className="field">
              <label htmlFor="amount">金额（元）</label>
              <input
                id="amount"
                type="number"
                min={AMOUNT_MIN}
                max={AMOUNT_MAX}
                step="0.01"
                defaultValue={AMOUNT_DEFAULT}
                inputMode="decimal"
                aria-describedby="amount-hint"
              />
            </div>
            <button id="create" className="primary">去爱发电支付</button>
          </div>
          <p className="hint" id="amount-hint">
            金额以爱发电实际付款为准（付款页里可以改）。付款页的「订单留言」REL-… 是到账凭证，请勿修改。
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
      </main>
    </>
  );
}
