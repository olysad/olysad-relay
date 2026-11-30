import { isLoggedIn } from "@/lib/dashAuth";
import { LoginView } from "../LoginView";
import { css } from "../styles";

export const metadata = { title: "调用记录 · olysad-relay" };
export const dynamic = "force-dynamic";

export default async function CallsPage() {
  const loggedIn = await isLoggedIn();
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: css }} />
      {loggedIn ? <CallsView /> : <LoginView />}
    </>
  );
}

const script = `
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '-').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const LIMIT = 30;
let cur = 1;
let pathFilter = 'all';
let statusFilter = 'all';

/** 分页按钮：‹ 1 … 4 5 6 … 20 › */
function pagerHTML(page, total) {
  const out = [];
  const btn = (label, target, disabled, on) =>
    '<button data-page="' + target + '"' + (disabled ? ' disabled' : '') + (on ? ' class="on"' : '') + '>' + label + '</button>';
  out.push(btn('‹', page - 1, page <= 1, false));
  const nums = new Set([1, total, page - 2, page - 1, page, page + 1, page + 2]);
  const sorted = [...nums].filter(n => n >= 1 && n <= total).sort((a, b) => a - b);
  let prev = 0;
  for (const n of sorted) {
    if (n - prev > 1) out.push('<span class="gap">…</span>');
    out.push(btn(String(n), n, false, n === page));
    prev = n;
  }
  out.push(btn('›', page + 1, page >= total, false));
  return out.join('');
}

function renderList(rows) {
  if (!rows.length) {
    $('list').innerHTML = '<p class="dim">没有符合条件的记录</p>';
    return;
  }
  $('list').innerHTML =
    '<table class="wide-only"><tr><th>时间</th><th>路径</th><th>IP</th><th>模型</th><th>状态</th><th>tokens</th><th>耗时</th></tr>' +
    rows.map(r => '<tr><td>' + new Date(r.created_at).toLocaleString('zh-CN') + '</td><td class="mono">' +
      esc(r.path) + '</td><td class="mono">' +
      esc(r.client_ip || '-') + '</td><td>' + esc(r.model || '-') + '</td><td class="' + (r.status >= 400 ? 'bad' : 'ok') + '">' +
      r.status + '</td><td>' + (r.total_tokens ?? '-') + '</td><td>' + r.duration_ms + 'ms</td></tr>').join('') +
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
          '<div><span>tokens</span><b>' + (r.total_tokens ?? '-') + '</b></div>' +
          '<div><span>耗时</span><b>' + r.duration_ms + 'ms</b></div>' +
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

function bindPager() {
  document.querySelectorAll('.pager button').forEach(b => {
    if (b.disabled) return;
    b.addEventListener('click', () => {
      const p = Number(b.dataset.page);
      if (p && p !== cur) load(p);
    });
  });
}

function bindFilters() {
  document.querySelectorAll('#path-tabs button').forEach(b =>
    b.addEventListener('click', () => {
      if (b.classList.contains('on')) return;
      pathFilter = b.dataset.path;
      document.querySelectorAll('#path-tabs button').forEach(x => x.classList.remove('on'));
      b.classList.add('on');
      load(1);
    }));
  document.querySelectorAll('#status-tabs button').forEach(b =>
    b.addEventListener('click', () => {
      if (b.classList.contains('on')) return;
      statusFilter = b.dataset.status;
      document.querySelectorAll('#status-tabs button').forEach(x => x.classList.remove('on'));
      b.classList.add('on');
      load(1);
    }));
}

async function load(page) {
  $('status').textContent = '加载中…';
  const res = await fetch('/api/calls?page=' + page + '&limit=' + LIMIT +
    '&path=' + pathFilter + '&status=' + statusFilter);
  if (res.status === 401) { location.reload(); return; }
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    $('status').textContent = '加载失败：' + (e.error || res.status);
    return;
  }
  const d = await res.json();
  cur = d.page;
  $('status').textContent = '共 ' + d.total + ' 条 · 每页 ' + d.limit + ' 条 · 第 ' + d.page + ' / ' + d.pages + ' 页';
  const html = pagerHTML(d.page, d.pages);
  $('pager-top').innerHTML = html;
  $('pager-bottom').innerHTML = html;
  renderList(d.rows);
  bindPager();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

document.addEventListener('DOMContentLoaded', () => {
  bindFilters();
  load(1);
});
`;

function CallsView() {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: script }} />
      <main>
        <div className="head">
          <div>
            <h1>调用记录</h1>
            <p className="sub" id="status">加载中…</p>
          </div>
          <div className="acts">
            <a className="ghost" href="/dashboard">← 返回面板</a>
          </div>
        </div>

        <section>
          <div className="filters">
            <div className="tabs" id="path-tabs">
              <button data-path="all" className="on">全部路径</button>
              <button data-path="chat">对话</button>
              <button data-path="aux">辅助</button>
            </div>
            <div className="tabs" id="status-tabs">
              <button data-status="all" className="on">全部状态</button>
              <button data-status="failed">只看失败</button>
            </div>
          </div>
          <div id="pager-top" className="pager"></div>
          <div id="list"><p className="dim">加载中…</p></div>
          <div id="pager-bottom" className="pager bottom"></div>
        </section>
      </main>
    </>
  );
}
