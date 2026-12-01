/**
 * 用量信息页的浏览器脚本：独立成模块，前后端都能 import。
 *
 * 为什么不直接写在 page.tsx 的模板字符串里：这里全是浏览器脚本，里面到处是反引号和 ${}，
 * 塞进模板字符串要一层层转义，改一次错一次。这里直接写原始源码，再用 String.raw 转成字符串。
 *
 * 注意：本文件正文里不能出现反引号，也不能出现 "${"（会被当成插值）。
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
const fmt = (n) => n >= 1e6 ? (n/1e6).toFixed(2)+'M' : n >= 1e3 ? (n/1e3).toFixed(1)+'k' : String(n);
/** 花费卡片的标题跟着统计周期变：1 天 / 7 天 / 30 天（一个月） */
const costLabel = (days) => days === 1 ? '今日花费（估算）' : '最近 ' + days + ' 天花费（估算）';
/**
 * 是不是管理员：以「页面上有没有调整控件」为准。
 * 普通用户的页面在服务端就不渲染记一笔 / 直接调成 / 流水列表，
 * 脚本这边自然拿不到这些元素，所有相关逻辑直接跳过（不请求、不绑定、不报错）。
 */
const CAN_EDIT_BILLING = Boolean($('chg-add') && $('ledger'));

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

  const esc = (v) => String(v ?? '-').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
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

/* ---------------- 账单 ---------------- */

const usd = (n) => n === null || n === undefined ? '—'
  : '$' + Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });

function renderBilling(b) {
  $('used').textContent = usd(b.used_usd);
  $('charged').textContent = usd(b.charged_usd);
  $('remain').textContent = usd(b.remaining_usd);

  const left = b.remaining_usd;
  $('remain').className = 'val' + (left !== null && left < 0 ? ' neg' : '');

  const notes = [];
  if (b.usage_source !== 'upstream') notes.push('查不到上游用量：' + (b.usage_error || '未知原因'));
  if (b.fallback_initial) notes.push('还没有任何调整记录，充值额按初始值 ' + usd(b.charged_usd) + ' 算');
  $('billnote').textContent = notes.join('；');
  $('billnote').style.display = notes.length ? 'block' : 'none';

  // 普通用户：服务端没给流水（后端对非管理员返回空），这一块在页面上也不存在
  if (!CAN_EDIT_BILLING || !$('ledger')) return;

  $('ledger').innerHTML = b.ledger.length
    ? '<table><tr><th>时间</th><th>调整</th><th>说明</th><th></th></tr>' +
      b.ledger.slice().reverse().map(r =>
        '<tr><td>' + new Date(r.created_at).toLocaleString('zh-CN') + '</td><td class="' +
        (r.amount < 0 ? 'bad' : 'ok') + '">' + (r.amount > 0 ? '+' : '') + usd(r.amount) +
        '</td><td>' + (r.note || '-') + '</td><td><button class="del" data-id="' + r.id + '">撤回</button></td></tr>'
      ).join('') + '</table>'
    : '<p class="dim">还没有充值 / 调整记录</p>';

  document.querySelectorAll('#ledger .del').forEach(btn =>
    btn.addEventListener('click', async () => {
      if (!confirm('撤回这条调整记录？')) return;
      const res = await fetch('/api/billing?id=' + btn.dataset.id, { method: 'DELETE' });
      if (res.ok) renderBilling(await res.json());
      else $('billnote').textContent = '撤回失败';
    }));
}

/**
 * 整页刷新：账单 + 统计 + 最近调用一起重新查。
 *
 * 顺序：先查账单（会顺带把上游用量快照推到最新、把待定金额结算掉），
 * 再查统计，这样刚结算出来的金额能立刻显示出来。
 */
async function refreshAll() {
  const btn = $('refresh-bill');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '刷新中…';
  try {
    await loadBilling(true);
    await load(currentDays);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

async function loadBilling(recheck) {
  const res = await fetch('/api/billing' + (recheck ? '?recheck=1' : ''));
  if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search); return; }
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    $('billnote').textContent = '账单加载失败：' + (e.error || res.status);
    $('billnote').style.display = 'block';
    return;
  }
  renderBilling(await res.json());
}

async function adjustBilling(payload) {
  $('billnote').textContent = '保存中…';
  $('billnote').style.display = 'block';
  try {
    const res = await fetch('/api/billing', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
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

document.addEventListener('DOMContentLoaded', () => {
  load(7);
  loadBilling(false);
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

  $('refresh-bill').addEventListener('click', refreshAll);

  // 账单调整只对管理员渲染。普通用户页面里没有这些元素，
  // 绑定前先判空，免得 addEventListener 在 null 上抛 TypeError 把整个初始化打断。
  if ($('chg-add')) $('chg-add').addEventListener('click', () => {
    const v = Number($('chg-input').value);
    if (!Number.isFinite(v) || v === 0) { alert('请输入一个非 0 的数字'); return; }
    adjustBilling({ amount: v, note: v > 0 ? '充值' : '扣减' });
    $('chg-input').value = '';
  });

  if ($('chg-set')) $('chg-set').addEventListener('click', () => {
    const v = Number($('chg-input').value);
    if (!Number.isFinite(v) || v < 0) { alert('请输入一个非负数字'); return; }
    if (!confirm('把充值额直接调整成 ' + usd(v) + '？')) return;
    adjustBilling({ set: v, note: '直接调整' });
    $('chg-input').value = '';
  });
});
`;
