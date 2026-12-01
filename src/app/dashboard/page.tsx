import { isLoggedIn } from "@/lib/dashAuth";
import { StatsCharts } from "./Charts";
import { LoginView } from "./LoginView";
import { css } from "./styles";

export const metadata = { title: "用量 · olysad-relay" };
export const dynamic = "force-dynamic";

export default async function Dashboard() {
  const loggedIn = await isLoggedIn();
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: css }} />
      {loggedIn ? <DataView /> : <LoginView />}
    </>
  );
}

/* ---------------- 数据 ---------------- */

const dataScript = `
const $ = (id) => document.getElementById(id);
/** 当前选中的统计周期（天）。点「刷新」时按这个周期重新拉，不会被重置回 7 天 */
let currentDays = 7;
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

async function load(days) {
  // 记住当前周期，「刷新」按钮按这个周期重新拉
  currentDays = days;
  const res = await fetch('/api/stats?days=' + days);
  if (res.status === 401) { location.reload(); return; }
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
    ? '<table class="wide-only"><tr><th>时间</th><th>IP</th><th>模型</th><th>状态</th><th>tokens</th><th>耗时</th><th>金额</th></tr>' +
      s.recent.map(r => '<tr><td>' + new Date(r.created_at).toLocaleString('zh-CN') + '</td><td class="mono">' +
        esc(r.client_ip || '-') + '</td><td>' + esc(r.model || '-') + '</td><td class="' + (r.status >= 400 ? 'bad' : 'ok') + '">' +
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
 * 之前「重新查询」只查账单，刚发生的调用要手动刷新整个页面才看得到，
 * 很不方便。现在一次点击把页面上所有数据都拉新的。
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
  if (res.status === 401) { location.reload(); return; }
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

  $('refresh-bill').addEventListener('click', refreshAll);

  $('chg-add').addEventListener('click', () => {
    const v = Number($('chg-input').value);
    if (!Number.isFinite(v) || v === 0) { alert('请输入一个非 0 的数字'); return; }
    adjustBilling({ amount: v, note: v > 0 ? '充值' : '扣减' });
    $('chg-input').value = '';
  });

  $('chg-set').addEventListener('click', () => {
    const v = Number($('chg-input').value);
    if (!Number.isFinite(v) || v < 0) { alert('请输入一个非负数字'); return; }
    if (!confirm('把充值额直接调整成 ' + usd(v) + '？')) return;
    adjustBilling({ set: v, note: '直接调整' });
    $('chg-input').value = '';
  });
  document.getElementById('logout').addEventListener('click', async () => {
    await fetch('/api/dashboard-login', { method: 'DELETE' });
    location.reload();
  });
});
`;

function DataView() {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: dataScript }} />
      <main>
        <div className="head">
          <div>
            <h1>用量面板</h1>
            <p className="sub" id="status">加载中…</p>
          </div>
          <div className="acts">
            <a className="ghost" href="/dashboard/calls">调用记录</a>
            <a className="ghost" href="/dashboard/pricing">模型单价</a>
            <button id="logout" className="ghost">退出</button>
          </div>
        </div>

        <div className="tabs">
          <button data-days="1">1 天</button>
          <button data-days="7" className="on">7 天</button>
          <button data-days="30">30 天</button>
        </div>

        <section className="bill">
          <div className="billhead">
            <h2>AIHubMix 账单</h2>
            <button id="refresh-bill" className="ghost">刷新</button>
          </div>
          <div className="cards">
            <div className="card"><div className="lbl">已用</div><div className="val" id="used">-</div></div>
            <div className="card"><div className="lbl">充值额</div><div className="val" id="charged">-</div></div>
            <div className="card"><div className="lbl">估算余额</div><div className="val" id="remain">-</div></div>
          </div>
          <p id="billnote" className="note" style={{ display: "none" }}></p>

          <div className="adjust">
            <input id="chg-input" type="number" step="0.01" min="0" placeholder="金额（美元）" />
            <button id="chg-add" className="primary">记一笔</button>
            <button id="chg-set" className="ghost">直接调成</button>
          </div>
          <p className="hint">记一笔：正数=充值、负数=扣减；文字记下每次变动，可撤回。</p>

          <div id="ledger"><p className="dim">加载中…</p></div>
        </section>

        <div className="cards">
          <div className="card"><div className="lbl">调用次数</div><div className="val" id="calls">-</div></div>
          <div className="card"><div className="lbl">输入 tokens</div><div className="val" id="ptok">-</div></div>
          <div className="card"><div className="lbl">输出 tokens</div><div className="val" id="ctok">-</div></div>
          <div className="card"><div className="lbl">平均耗时</div><div className="val" id="dur">-</div></div>
          <div className="card"><div className="lbl" id="cost-lbl">最近 7 天花费（估算）</div><div className="val" id="cost">-</div></div>
          <div className="card"><div className="lbl">失败次数</div><div className="val" id="errs">-</div></div>
        </div>

        <section>
          <h2>每日调用</h2>
          <StatsCharts kind="daily" />
        </section>

        <section>
          <h2>按模型</h2>
          <StatsCharts kind="model" />
        </section>

        <section>
          <h2>最近调用</h2>
          <div id="recent"><p className="dim">加载中…</p></div>
          <div className="more">
            <a className="ghost" href="/dashboard/calls">⋯ 查看全部记录</a>
          </div>
        </section>
      </main>
    </>
  );
}
