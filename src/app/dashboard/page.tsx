import { isLoggedIn } from "@/lib/dashAuth";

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
  $('status').textContent = '统计周期：最近 ' + days + ' 天';
  $('calls').textContent = fmt(s.total_calls);
  $('ptok').textContent = fmt(s.total_prompt_tokens);
  $('ctok').textContent = fmt(s.total_completion_tokens);
  $('dur').textContent = fmt(s.avg_duration_ms) + 'ms';
  $('errs').textContent = fmt(s.error_calls);

  const max = Math.max(1, ...s.by_day.map(d => d.calls));
  $('chart').innerHTML = s.by_day.map(d => {
    const h = Math.round((d.calls / max) * 100);
    return '<div class="bar" title="' + d.day + '：' + d.calls + ' 次 / ' + fmt(d.total_tokens) + ' tokens">' +
      '<div class="fill" style="height:' + h + '%"></div><span>' + d.day.slice(5) + '</span></div>';
  }).join('') || '<p class="dim">暂无数据</p>';

  $('models').innerHTML = s.by_model.length
    ? '<table><tr><th>模型</th><th>调用</th><th>tokens</th></tr>' +
      s.by_model.map(m => '<tr><td>' + m.model + '</td><td>' + m.calls + '</td><td>' + fmt(m.total_tokens) + '</td></tr>').join('') +
      '</table>'
    : '<p class="dim">暂无数据</p>';

  $('recent').innerHTML = s.recent.length
    ? '<table><tr><th>时间</th><th>路径</th><th>模型</th><th>状态</th><th>tokens</th><th>耗时</th></tr>' +
      s.recent.map(r => '<tr><td>' + new Date(r.created_at).toLocaleString('zh-CN') + '</td><td class="mono">' +
        r.path + '</td><td>' + (r.model || '-') + '</td><td class="' + (r.status >= 400 ? 'bad' : 'ok') + '">' +
        r.status + '</td><td>' + (r.total_tokens ?? '-') + '</td><td>' + r.duration_ms + 'ms</td></tr>').join('') +
      '</table>'
    : '<p class="dim">暂无数据</p>';
}

document.addEventListener('DOMContentLoaded', () => {
  load(7);
  document.querySelectorAll('[data-days]').forEach(b =>
    b.addEventListener('click', () => {
      document.querySelectorAll('[data-days]').forEach(x => x.classList.remove('on'));
      b.classList.add('on');
      load(Number(b.dataset.days));
    }));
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

        <div className="cards">
          <div className="card"><div className="lbl">调用次数</div><div className="val" id="calls">-</div></div>
          <div className="card"><div className="lbl">输入 tokens</div><div className="val" id="ptok">-</div></div>
          <div className="card"><div className="lbl">输出 tokens</div><div className="val" id="ctok">-</div></div>
          <div className="card"><div className="lbl">平均耗时</div><div className="val" id="dur">-</div></div>
          <div className="card"><div className="lbl">失败次数</div><div className="val" id="errs">-</div></div>
        </div>

        <section>
          <h2>每日调用</h2>
          <div id="chart"><p className="dim">加载中…</p></div>
        </section>

        <section>
          <h2>按模型</h2>
          <div id="models"><p className="dim">加载中…</p></div>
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
#chart { display: flex; align-items: flex-end; gap: 8px; height: 140px; }
.bar { flex: 1; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; height: 100%; }
.bar .fill { width: 100%; background: #4a7dff; border-radius: 3px 3px 0 0; min-height: 2px; }
.bar span { font-size: 10px; color: #656d76; margin-top: 6px; }
table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
th { text-align: left; color: #656d76; font-weight: 500; border-bottom: 1px solid #d8dee4; padding: 6px 8px; }
td { padding: 6px 8px; border-bottom: 1px solid #f0f2f4; }
.mono { font-family: ui-monospace, Menlo, monospace; }
.ok { color: #1a7f37; } .bad { color: #cf222e; font-weight: 600; }
.dim { color: #8b949e; font-size: 13px; }
`;
