/**
 * 日志正文：独立成模块，前后端都能 import。
 *
 * 为什么不直接写字符串字面量：这里全是浏览器脚本，里面到处是反引号和 ${}，
 * 塞进模板字符串要一层层转义，改一次错一次。这里直接写原始源码，
 * 再用 String.raw 转成字符串，JS 里写了什么就是什么，不用和转义打架。
 *
 * 注意：日志正文里不能出现反引号，也不能出现 `${`（会被当成插值）。
 */

import { TOAST_HELPER_JS } from "../../_components/toastHelper";

export const BODY = String.raw`
${TOAST_HELPER_JS}
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '-').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** 单次调用金额：上游计价到 $0.000001，低于 1 分也照实显示 */
const money = (n) => {
  if (n === null || n === undefined) return '—';
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return '$' + v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
};
/** 失败请求不显示金额：没产生消耗，统一显示「—」 */
const costText = (r) => {
  if (r.status >= 400) return '—';
  if (r.cost_pending) return '待定';
  return r.cost_usd === null || r.cost_usd === undefined ? '—' : money(r.cost_usd);
};
/**
 * 密钥短标签：只显示 sk-oly- 后的 4 位，完整前缀放在 title 里。
 *
 * key_prefix 为空 = 这次调用没带密钥（网页版）。**不能留白**：
 * 空单元格看起来像「数据缺了」，用户分不清是网页版还是接口出问题。
 * 所以空前缀一律渲染成「网页版」标签（.keytag.web，样式在 keyfilterCss.ts）。
 */
const keyTag = (r) => r.key_prefix
  ? '<span class="keytag" title="' + esc(r.key_prefix) + '">' + esc(String(r.key_prefix).replace('sk-oly-', '')) + '</span>'
  : '<span class="keytag web">网页版</span>';

const LIMIT = 30;
let cur = 1;
let pages = 1;
/**
 * 连续失败期间只弹一次 toast：翻页、换筛选、切回标签页都可能连着打同一个失败的接口，
 * 每次弹会把屏幕刷满；成功一次后重置，下次真失败再提醒。
 */
let failToasted = false;

/** 筛选条件从页面上的 select 现读，加维度只要多一个 select[data-filter] */
function currentQuery(page) {
  const params = new URLSearchParams();
  params.set('page', String(page));
  params.set('limit', String(LIMIT));
  document.querySelectorAll('.filters select[data-filter]').forEach(sel => {
    params.set(sel.dataset.filter, sel.value);
  });
  // 密钥筛选：KeyFilter 把选择写在地址栏上，这里直接读。
  //   - ?key_id=N → 只看这把密钥
  //   - ?source=web → 只看网页版（key_id is null 的那批），后端翻成 is null 筛选
  // 两者互斥（后端同时收到回 400）：地址栏手改成两个都在时只发 key_id，不把必然失败的组合发出去。
  const sp = new URLSearchParams(location.search);
  const k = sp.get('key_id');
  if (k && /^\d+$/.test(k)) params.set('key_id', k);
  else if (sp.get('source') === 'web') params.set('source', 'web');
  return params.toString();
}

function renderList(rows) {
  if (!rows.length) {
    $('list').innerHTML = '<p class="dim">没有符合条件的记录</p>';
    return;
  }
  $('list').innerHTML =
    '<table class="wide-only"><tr><th>时间</th><th>路径</th><th>IP</th><th>模型</th><th>状态</th><th>tokens</th><th>耗时</th><th>金额</th><th>密钥</th></tr>' +
    rows.map(r => '<tr><td>' + new Date(r.created_at).toLocaleString('zh-CN') + '</td><td class="mono">' +
      esc(r.path) + '</td><td class="mono">' +
      esc(r.client_ip || '-') + '</td><td>' + esc(r.model || '-') + '</td><td class="' + (r.status >= 400 ? 'bad' : 'ok') + '">' +
      r.status + '</td><td>' + (r.total_tokens ?? '-') + '</td><td>' + r.duration_ms + 'ms</td><td class="mono">' +
      costText(r) + '</td><td>' + keyTag(r) + '</td></tr>').join('') +
    '</table>' +
    // 窄屏：一行只放时间/模型/状态，其余折叠，点 ⋯ 展开
    '<div class="recent-list">' + rows.map(r => {
      const when = new Date(r.created_at);
      const hhmm = String(when.getHours()).padStart(2, '0') + ':' + String(when.getMinutes()).padStart(2, '0');
      const date = (when.getMonth() + 1) + '/' + when.getDate();
      return '<div class="rrow">' +
        '<div class="rmain">' +
          '<div class="rtime"><b>' + hhmm + '</b><span>' + date + '</span></div>' +
          '<div class="rmodel">' + esc(r.model || r.path) + '</div>' +
          '<div class="rstat ' + (r.status >= 400 ? 'bad' : 'ok') + '">' + r.status + '</div>' +
          '<button class="rbtn" data-row="' + r.id + '" aria-expanded="false" aria-label="展开详情">⋯</button>' +
        '</div>' +
        '<div class="rdetail"><div class="rinner">' +
          '<div><span>路径</span><code>' + esc(r.path) + '</code></div>' +
          '<div><span>IP</span><code>' + esc(r.client_ip || '-') + '</code></div>' +
          '<div><span>密钥</span><code>' + keyTag(r) + '</code></div>' +
          '<div><span>tokens</span><b>' + (r.total_tokens ?? '-') + '</b></div>' +
          '<div><span>耗时</span><b>' + r.duration_ms + 'ms</b></div>' +
          '<div><span>金额</span><b class="cost">' + costText(r) + '</b></div>' +
        '</div></div>' +
      '</div>';
    }).join('') + '</div>';

  document.querySelectorAll('#list .rbtn').forEach(btn =>
    btn.addEventListener('click', () => {
      const row = btn.closest('.rrow');
      const open = row.classList.toggle('open');
      btn.setAttribute('aria-expanded', String(open));
    }));
}

/** 更新两份分页控件上的「当前页/总页数」和箭头可用状态 */
function updatePagers() {
  document.querySelectorAll('.jump-label').forEach(el => {
    el.textContent = cur + '/' + pages;
  });
  document.querySelectorAll('.pnav').forEach(b => {
    const step = Number(b.dataset.step);
    b.disabled = step < 0 ? cur <= 1 : cur >= pages;
  });
}

/** 回车跳页：只认纯数字，越界夹到首尾，跟当前页相同就什么也不做 */
function jumpTo(raw) {
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return;
  const target = Math.min(Math.max(Number(s), 1), pages);
  if (target !== cur) load(target);
}

function bindPagers() {
  document.querySelectorAll('.pnav').forEach(b => {
    b.addEventListener('click', () => {
      const target = cur + Number(b.dataset.step);
      if (target >= 1 && target <= pages) load(target);
    });
  });
  document.querySelectorAll('.pjump .jump').forEach(inp => {
    // 点进来先把当前页填上并全选，直接输数字就能覆盖
    inp.addEventListener('focus', () => {
      inp.value = String(cur);
      requestAnimationFrame(() => inp.select());
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        jumpTo(inp.value);
        inp.blur();
      } else if (e.key === 'Escape') {
        inp.value = '';
        inp.blur();
      }
    });
    // 离开输入框就恢复成「当前页/总页数」的显示态
    inp.addEventListener('blur', () => { inp.value = ''; });
  });
}

async function load(page) {
  // 上一次失败过就先恢复「加载中…」：失败文案一直挂着，用户会以为重试没生效
  if (failToasted) $('list').innerHTML = '<p class="dim">加载中…</p>';
  $('status').textContent = '加载中…';
  let res;
  try {
    res = await fetch('/api/calls?' + currentQuery(page));
  } catch {
    // 断网/服务没起来时 fetch 直接 reject。以前这里没人接，列表永远停在上一页或「加载中…」
    listError('网络错误，请检查网络后重试');
    return;
  }
  if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search); return; }
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    listError(e.error || ('HTTP ' + res.status));
    return;
  }
  const d = await res.json();
  failToasted = false;
  cur = d.page;
  pages = d.pages;
  $('status').textContent = '共 ' + d.total + ' 条 · 每页 ' + d.limit + ' 条';
  renderList(d.rows);
  updatePagers();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

/**
 * 列表请求失败（首屏 / 翻页 / 换筛选 / 手动刷新 / 切回标签页都走这里）。
 *
 * 以前只把顶部 #status 改成「加载失败」一行小字，数据区却留着「加载中…」或上一页
 * 的旧内容，用户既看不出失败、也不知道该干什么。现在数据区直接写失败态：
 * 原因 + 下一步（刷新 / 换筛选），并补一次顶部 toast——手机上数据区可能已经滚出屏幕。
 * 分页和筛选失败不做特殊处理：请求本身就带不过去，用户能做的动作是同一套。
 */
function listError(msg) {
  $('status').textContent = '加载失败：' + msg;
  $('list').innerHTML = '<p class="dim">加载失败：' + esc(msg) + '。点右上「刷新」重试，或换个筛选条件。</p>';
  if (!failToasted) {
    failToasted = true;
    toastErr('调用记录加载失败：' + msg + '，点右上「刷新」重试');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('.filters select[data-filter]').forEach(sel =>
    sel.addEventListener('change', () => load(1)));
  bindPagers();

  // 密钥筛选：KeyFilter 改完地址栏就派发；换密钥相当于换了数据集，回到第 1 页
  window.__relayKeyFilterBound = true;
  window.addEventListener('relay:keyfilter', () => load(1));

  // 手动刷新：停在当前页，重新拉一次（不跳回第一页）
  $('refresh').addEventListener('click', () => load(cur));

  // 从别的标签页切回来时自动刷新，免得盯着陈旧数据
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) load(cur);
  });

  load(1);
});
`;
