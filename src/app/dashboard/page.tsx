import { isLoggedIn } from "@/lib/dashAuth";
import { StatsCharts } from "./Charts";

export const metadata = { title: "用量 · olysad-relay" };
export const dynamic = "force-dynamic";

export default async function Dashboard() {
  const loggedIn = await isLoggedIn();
  return loggedIn ? <DataView /> : <LoginView />;
}

/* ---------------- 登录 ---------------- */

function LoginView() {
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: css }} />
      <main className="center">
        <form id="login" className="card">
          <h1>用量面板</h1>
          <p className="sub">输入访问口令</p>
          <input id="pw" type="password" placeholder="口令" autoComplete="current-password" required />
          <button type="submit">进入</button>
          <p id="msg" className="err"></p>
          <a className="back" href="/">← 返回主页</a>
        </form>
        <script
          dangerouslySetInnerHTML={{
            __html: `
document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('login');
  const pw = document.getElementById('pw');
  const msg = document.getElementById('msg');
  pw.focus();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    msg.textContent = '';
    const btn = form.querySelector('button');
    btn.disabled = true;
    try {
      const res = await fetch('/api/dashboard-login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: pw.value }),
      });
      if (res.ok) { location.reload(); return; }
      const j = await res.json().catch(() => ({}));
      msg.textContent = j.error || '登录失败';
    } catch {
      msg.textContent = '网络错误，稍后再试';
    }
    btn.disabled = false;
  });
});
`,
          }}
        />
      </main>
    </>
  );
}

/* ---------------- 数据 ---------------- */

const dataScript = `
const $ = (id) => document.getElementById(id);
const fmt = (n) => n >= 1e6 ? (n/1e6).toFixed(2)+'M' : n >= 1e3 ? (n/1e3).toFixed(1)+'k' : String(n);

async function load(days) {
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
  $('errs').textContent = fmt(s.error_calls);

  const esc = (v) => String(v ?? '-').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  $('recent').innerHTML = s.recent.length
    ? '<table class="wide-only"><tr><th>时间</th><th>IP</th><th>模型</th><th>状态</th><th>tokens</th><th>耗时</th></tr>' +
      s.recent.map(r => '<tr><td>' + new Date(r.created_at).toLocaleString('zh-CN') + '</td><td class="mono">' +
        esc(r.client_ip || '-') + '</td><td>' + esc(r.model || '-') + '</td><td class="' + (r.status >= 400 ? 'bad' : 'ok') + '">' +
        r.status + '</td><td>' + (r.total_tokens ?? '-') + '</td><td>' + r.duration_ms + 'ms</td></tr>').join('') +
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
      load(Number(b.dataset.days));
    }));

  $('refresh-bill').addEventListener('click', () => loadBilling(true));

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
      <style dangerouslySetInnerHTML={{ __html: css }} />
      <script dangerouslySetInnerHTML={{ __html: dataScript }} />
      <main>
        <div className="head">
          <div>
            <h1>用量面板</h1>
            <p className="sub" id="status">加载中…</p>
          </div>
          <button id="logout" className="ghost">退出</button>
        </div>

        <div className="tabs">
          <button data-days="1">1 天</button>
          <button data-days="7" className="on">7 天</button>
          <button data-days="30">30 天</button>
        </div>

        <section className="bill">
          <div className="billhead">
            <h2>AIHubMix 账单</h2>
            <button id="refresh-bill" className="ghost">重新查询</button>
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
        </section>
      </main>
    </>
  );
}

/* ---------------- 样式 ---------------- */

const css = `
* { box-sizing: border-box; }
body { font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
       margin: 0; padding: 32px 20px; background: #fafbfc; color: #1f2328; }
main { max-width: 960px; margin: 0 auto; }
main.center { display: flex; align-items: center; justify-content: center; min-height: 60vh; }
h1 { font-size: 22px; margin: 0 0 4px; }
.sub { color: #656d76; font-size: 13px; margin: 0 0 20px; }
.head { display: flex; justify-content: space-between; align-items: flex-start; }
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
section { background: #fff; border: 1px solid #d8dee4; border-radius: 8px; padding: 18px 20px; margin-bottom: 20px; }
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
.billhead { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; }
.billhead h2 { margin: 0; }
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

/* ---- 最近调用：宽屏用表格，窄屏换成可展开的列表 ---- */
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

@media (max-width: 640px) {
  .recent-list { display: block; }
  .wide-only { display: none; }
}
`;
