/**
 * 用量信息页的浏览器脚本：独立成模块，前后端都能 import。
 *
 * 为什么不直接写在 page.tsx 的模板字符串里：这里全是浏览器脚本，里面到处是反引号和 ${}，
 * 塞进模板字符串要一层层转义，改一次错一次。这里直接写原始源码，再用 String.raw 转成字符串。
 *
 * 注意：本文件正文里不能出现反引号，也不能出现 "${"（会被当成插值）。
 *
 * 页面顶部有两套互斥的账单块，服务端已经按角色只渲染其中一套（见 page.tsx）：
 *   - 管理员：#bill-* 那一套，AIHubMix 全站账单，数据来自 /api/billing（仅管理员）；
 *   - 普通用户：#quota-* 那一套，自己的限额 / 已用 / 余额，数据来自 /api/me/quota。
 * 这里靠「DOM 在不在」判断该跑哪一半，不用再问一次角色，也不会误请求没权限的接口。
 */
export const BODY = String.raw`
const $ = (id) => document.getElementById(id);
/** 当前选中的统计周期（天）。点「刷新」时按这个周期重新拉，不会被重置回 7 天 */
let currentDays = 7;
/** 当前筛选的密钥 id；null = 全部密钥。来源是地址栏 ?key_id=，由 KeyFilter 维护 */
const keyId = () => {
  const raw = new URLSearchParams(location.search).get('key_id');
  const n = Number(raw);
  return raw && Number.isFinite(n) && n > 0 ? String(n) : null;
};
/** 列表行要显示「是哪把密钥调的」时用的短标签 */
const keyTag = (r) => r.key_prefix ? '<span class="keytag" title="' + r.key_prefix + '">' + String(r.key_prefix).replace('sk-oly-', '') + '</span>' : '';
/** 单次调用金额：上游计价到 $0.000001，低于 1 分也照实显示 */
const money = (n) => {
  if (n === null || n === undefined) return '—';
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return '$' + v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
};
/** 待定：有 token 但金额还没结清（上游计费延迟，下一次查询会补上） */
/** 失败请求不显示金额：没产生消耗，统一显示「—」 */
const costText = (r) => {
  if (r.status >= 400) return '—';
  if (r.cost_pending) return '待定';
  return r.cost_usd === null || r.cost_usd === undefined ? '—' : money(r.cost_usd);
};
/** 转义：拼 HTML 时所有来自接口的字符串都要过一遍 */
const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
/** 账单金额显示：两位小数到四位之间（和 /admin 一致） */
const usd = (n) => n === null || n === undefined ? '—'
  : '$' + Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const fmt = (n) => n >= 1e6 ? (n/1e6).toFixed(2)+'M' : n >= 1e3 ? (n/1e3).toFixed(1)+'k' : String(n);
/** 花费卡片的标题跟着统计周期变：1 天 / 7 天 / 30 天（一个月） */
const costLabel = (days) => days === 1 ? '今日花费（估算）' : '最近 ' + days + ' 天花费（估算）';
async function load(days) {
  // 记住当前周期，「刷新」按钮按这个周期重新拉
  currentDays = days;
  const k = keyId();
  const res = await fetch('/api/stats?days=' + days + (k ? '&key_id=' + encodeURIComponent(k) : ''));
  if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search); return; }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    $('status').textContent = '加载失败：' + (err.error || res.status);
    return;
  }
  const s = await res.json();

  // 图表和表格都由 React 组件渲染，这里只派发数据
  window.dispatchEvent(new CustomEvent('relay:stats', { detail: s }));

  $('status').textContent = '统计周期：最近 ' + days + ' 天';
  $('calls').textContent = fmt(s.total_calls);
  $('ptok').textContent = fmt(s.total_prompt_tokens);
  $('ctok').textContent = fmt(s.total_completion_tokens);
  $('dur').textContent = fmt(s.avg_duration_ms) + 'ms';
  // 「花费（估算）」跟着 1/7/30 天周期走，跟同一排的调用次数、tokens 是同一个口径；
  // 标题里的周期数字和待定计数一起换，免得用户以为数字没变
  $('cost-lbl').textContent = costLabel(days);
  $('cost').textContent = money(s.total_cost_usd) + (s.cost_pending ? ' +' + s.cost_pending + ' 待定' : '');
  $('errs').textContent = fmt(s.error_calls);

  $('recent').innerHTML = s.recent.length
    ? '<table class="wide-only"><tr><th>时间</th><th>IP</th><th>模型</th><th>密钥</th><th>状态</th><th>tokens</th><th>耗时</th><th>金额</th></tr>' +
      s.recent.map(r => '<tr><td>' + new Date(r.created_at).toLocaleString('zh-CN') + '</td><td class="mono">' +
        esc(r.client_ip || '-') + '</td><td>' + esc(r.model || '-') + '</td><td>' + (keyTag(r) || '-') + '</td><td class="' + (r.status >= 400 ? 'bad' : 'ok') + '">' +
        r.status + '</td><td>' + (r.total_tokens ?? '-') + '</td><td>' + r.duration_ms + 'ms</td><td class="mono">' +
        costText(r) + '</td></tr>').join('') +
      '</table>' +
      // 窄屏：一行只放时间/模型/状态，其余折叠，点 ⋯ 展开
      '<div class="recent-list">' + s.recent.map((r, i) => {
        const when = new Date(r.created_at);
        const hhmm = String(when.getHours()).padStart(2, '0') + ':' + String(when.getMinutes()).padStart(2, '0');
        const date = (when.getMonth() + 1) + '/' + when.getDate();
        return '<div class="rrow">' +
          '<div class="rmain">' +
            '<div class="rtime"><b>' + hhmm + '</b><span>' + date + '</span></div>' +
            '<div class="rmodel">' + esc(r.model || '(未知)') + '</div>' +
            '<div class="rstat ' + (r.status >= 400 ? 'bad' : 'ok') + '">' + r.status + '</div>' +
            '<button class="rbtn" data-row="' + i + '" aria-expanded="false" aria-label="展开详情">⋯</button>' +
          '</div>' +
          '<div class="rdetail"><div class="rinner">' +
            '<div><span>IP</span><code>' + esc(r.client_ip || '-') + '</code></div>' +
            '<div><span>密钥</span><code>' + (r.key_prefix ? esc(r.key_prefix) : '-') + '</code></div>' +
            '<div><span>tokens</span><b>' + (r.total_tokens ?? '-') + '</b></div>' +
            '<div><span>耗时</span><b>' + r.duration_ms + 'ms</b></div>' +
            '<div><span>金额</span><b class="cost">' + costText(r) + '</b></div>' +
          '</div></div>' +
        '</div>';
      }).join('') + '</div>'
    : '<p class="dim">暂无数据</p>';

  document.querySelectorAll('#recent .rbtn').forEach(btn =>
    btn.addEventListener('click', () => {
      const row = btn.closest('.rrow');
      const open = row.classList.toggle('open');
      btn.setAttribute('aria-expanded', String(open));
    }));
}

/* ---------------- 我的额度（普通用户） ---------------- */

/**
 * 渲染自己的限额 / 已用 / 余额 + 进度条。数据来自 /api/me/quota。
 *
 * 显示规则：
 *   - limit 为 null（不限）→ 限额显示「不限」，余额「—」，进度条整条不显示；
 *   - percent 为 null（限额是 0，算不出百分比）→ 进度条也不显示，只靠提示文案说明已到顶；
 *   - 到顶 / 超额（over）→ 进度条变红、余额标红，底下加一句提示。
 */
function renderQuota(q) {
  $('quota-limit').textContent = q.limit === null ? '不限' : usd(q.limit);
  $('quota-spent').textContent = usd(q.spent);
  $('quota-remain').textContent = q.remaining === null ? '—' : usd(q.remaining);
  $('quota-remain').className = 'val' + (q.over ? ' warn' : '');

  const wrap = $('quota-bar-wrap');
  if (q.percent === null) {
    wrap.style.display = 'none';
  } else {
    wrap.style.display = 'block';
    wrap.classList.toggle('qbar-full', q.over);
    $('quota-bar').style.width = q.percent + '%';
  }

  if (q.over) {
    $('quota-note').textContent = '已用完限额：再发起新的调用会被拒绝，请联系管理员调整限额。';
    $('quota-note').className = 'note';
  } else if (q.limit === null) {
    $('quota-note').textContent = '当前没有限额，可以正常调用。口径：本账号所有密钥累计花费，不按天清零。';
    $('quota-note').className = 'hint';
  } else {
    // 有限额但没到顶：把「用了几成」说清楚，百分比那句单独拼，免得限额算出 null 时留个空洞
    const pct = q.percent === null ? '' : '已用约 ' + q.percent + '%，';
    $('quota-note').textContent = '累计口径：本账号所有密钥加起来花掉的金额，不按天清零。' +
      pct + '允许最后一笔略微超额。';
    $('quota-note').className = 'hint';
  }
}

/** 拉自己的额度。失败不弹窗，只在提示行里说一声，不影响下面的统计 */
async function loadQuota() {
  try {
    const res = await fetch('/api/me/quota', { cache: 'no-store' });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      $('quota-note').textContent = '额度加载失败：' + (e.error || res.status);
      $('quota-note').className = 'hint';
      return;
    }
    renderQuota(await res.json());
  } catch {
    $('quota-note').textContent = '额度加载失败：网络错误';
    $('quota-note').className = 'hint';
  }
}

/* ---------------- AIHubMix 全站账单（管理员） ---------------- */
/*
 * 结构和逻辑是从 /admin 复制过来的（那边是同一份账单，接口 /api/billing 只有管理员能调）。
 * 没做成共用模块：两页的脚本各自内联注入，抽公共文件反而要把整个脚本都搬走；
 * 以后账单要改，两边一起改——id 用 bill- 前缀就是为了两边能放在同一份 CSS 下而不打架。
 */

function renderBilling(b) {
  $('bill-used').textContent = usd(b.used_usd);
  $('bill-charged').textContent = usd(b.charged_usd);
  $('bill-remain').textContent = usd(b.remaining_usd);

  const left = b.remaining_usd;
  $('bill-remain').className = 'val' + (left !== null && left < 0 ? ' neg' : '');

  const notes = [];
  if (b.usage_source !== 'upstream') notes.push('查不到上游用量：' + (b.usage_error || '未知原因'));
  if (b.fallback_initial) notes.push('还没有任何充值记录，充值额按 $0 算——先「记一笔」把真实充值登进来');
  $('billnote').textContent = notes.join('；');
  $('billnote').className = 'note';
  $('billnote').style.display = notes.length ? 'block' : 'none';

  $('bill-ledger').innerHTML = b.ledger.length
    ? '<table><tr><th>时间</th><th>调整</th><th>说明</th><th></th></tr>' +
      b.ledger.slice().reverse().map(r =>
        '<tr><td>' + new Date(r.created_at).toLocaleString('zh-CN') + '</td><td class="' +
        (r.amount < 0 ? 'bad' : 'ok') + '">' + (r.amount > 0 ? '+' : '') + usd(r.amount) +
        '</td><td>' + esc(r.note || '-') + '</td><td><button class="del" data-id="' + r.id + '">撤回</button></td></tr>'
      ).join('') + '</table>'
    : '<p class="dim">还没有充值 / 调整记录</p>';

  document.querySelectorAll('#bill-ledger .del').forEach(btn =>
    btn.addEventListener('click', async () => {
      if (!confirm('撤回这条调整记录？')) return;
      const res = await fetch('/api/billing?id=' + encodeURIComponent(btn.dataset.id), { method: 'DELETE' });
      if (res.ok) renderBilling(await res.json());
      else $('billnote').textContent = '撤回失败';
    }));
}

/** 拉全站账单。recheck=true 时告诉服务端「现在就问上游」，不用缓存 */
async function loadBilling(recheck) {
  // 普通用户的页面上没有这块 DOM，直接不请求——那个接口对普通用户是 403
  if (!$('bill-ledger')) return;
  const res = await fetch('/api/billing' + (recheck ? '?recheck=1' : ''), { cache: 'no-store' });
  if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search); return; }
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    $('billnote').textContent = '账单加载失败：' + (e.error || res.status);
    $('billnote').style.display = 'block';
    return;
  }
  renderBilling(await res.json());
}

/** 账单区自己的「刷新」：强制重查上游，顺带把待定金额结掉（和 /admin 一致） */
async function refreshBilling() {
  const btn = $('bill-refresh');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '刷新中…';
  try {
    await loadBilling(true);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

/** 记一笔 / 直接调成 */
async function adjustBilling(payload) {
  $('billnote').textContent = '保存中…';
  $('billnote').className = 'note';
  $('billnote').style.display = 'block';
  try {
    const res = await fetch('/api/billing', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      $('billnote').textContent = '保存失败：' + (e.error || res.status);
      return;
    }
    renderBilling(await res.json());
  } catch {
    $('billnote').textContent = '网络错误，稍后再试';
  }
}

/** 顶部的账单 / 额度块：按页面上实际存在的 DOM 决定跑哪一半 */
function initBill() {
  if ($('bill-ledger')) {
    loadBilling(false);
    $('bill-refresh').addEventListener('click', refreshBilling);
    $('bill-add').addEventListener('click', () => {
      const v = Number($('bill-input').value);
      if (!Number.isFinite(v) || v === 0) { alert('请输入一个非 0 的数字'); return; }
      adjustBilling({ amount: v, note: v > 0 ? '充值' : '扣减' });
      $('bill-input').value = '';
    });
    $('bill-set').addEventListener('click', () => {
      const v = Number($('bill-input').value);
      if (!Number.isFinite(v) || v < 0) { alert('请输入一个非负数字'); return; }
      if (!confirm('把充值额直接调整成 ' + usd(v) + '？')) return;
      adjustBilling({ set: v, note: '直接调整' });
      $('bill-input').value = '';
    });
    // 金额框里回车 = 记一笔，省得去点按钮
    $('bill-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); $('bill-add').click(); }
    });
    return;
  }
  if ($('quota-limit')) loadQuota();
}

/* ---------------- 刷新 ---------------- */

/**
 * 「刷新」按钮：重新拉统计、最近调用和自己的额度（管理员顺便重拉全站账单）。
 *
 * 复用 load / loadQuota / loadBilling 三处各自的逻辑，按钮只管禁用和文案。
 */
async function refreshAll() {
  const btn = $('refresh');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '刷新中…';
  try {
    await load(currentDays);
    if ($('quota-limit')) await loadQuota();
    if ($('bill-ledger')) await loadBilling(true);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  load(7);
  initBill();
  document.querySelectorAll('[data-days]').forEach(b =>
    b.addEventListener('click', () => {
      document.querySelectorAll('[data-days]').forEach(x => x.classList.remove('on'));
      b.classList.add('on');
      currentDays = Number(b.dataset.days);
      load(currentDays);
    }));

  // 密钥筛选：KeyFilter 改完地址栏就派发这个事件，这里重新拉统计
  window.__relayKeyFilterBound = true;
  window.addEventListener('relay:keyfilter', () => { load(currentDays); });

  $('refresh').addEventListener('click', refreshAll);
});
`;
