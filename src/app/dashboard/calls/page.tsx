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
const esc = (v) => String(v ?? '-').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const LIMIT = 30;
let cur = 1;
let pages = 1;

/** 筛选条件从页面上的 select 现读，加维度只要多一个 select[data-filter] */
function currentQuery(page) {
  const params = new URLSearchParams();
  params.set('page', String(page));
  params.set('limit', String(LIMIT));
  document.querySelectorAll('.filters select[data-filter]').forEach(sel => {
    params.set(sel.dataset.filter, sel.value);
  });
  return params.toString();
}

function renderList(rows) {
  if (!rows.length) {
    $('list').innerHTML = '<p class="dim">没有符合条件的记录</p>';
    return;
  }
  $('list').innerHTML =
    '<table class="wide-only"><tr><th>时间</th><th>路径</th><th>IP</th><th>模型</th><th>状态</th><th>tokens</th><th>耗时</th><th>金额</th></tr>' +
    rows.map(r => '<tr><td>' + new Date(r.created_at).toLocaleString('zh-CN') + '</td><td class="mono">' +
      esc(r.path) + '</td><td class="mono">' +
      esc(r.client_ip || '-') + '</td><td>' + esc(r.model || '-') + '</td><td class="' + (r.status >= 400 ? 'bad' : 'ok') + '">' +
      r.status + '</td><td>' + (r.total_tokens ?? '-') + '</td><td>' + r.duration_ms + 'ms</td><td class="mono">' +
      costText(r) + '</td></tr>').join('') +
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
  if (!/^\\d+$/.test(s)) return;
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
  $('status').textContent = '加载中…';
  const res = await fetch('/api/calls?' + currentQuery(page));
  if (res.status === 401) { location.reload(); return; }
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    $('status').textContent = '加载失败：' + (e.error || res.status);
    return;
  }
  const d = await res.json();
  cur = d.page;
  pages = d.pages;
  $('status').textContent = '共 ' + d.total + ' 条 · 每页 ' + d.limit + ' 条';
  renderList(d.rows);
  updatePagers();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('.filters select[data-filter]').forEach(sel =>
    sel.addEventListener('change', () => load(1)));
  bindPagers();

  // 手动刷新：停在当前页，重新拉一次（不跳回第一页）
  $('refresh').addEventListener('click', () => load(cur));

  // 从别的标签页切回来时自动刷新，免得盯着陈旧数据
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) load(cur);
  });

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
            <button id="refresh" className="ghost">刷新</button>
            <a className="ghost" href="/dashboard">← 返回面板</a>
          </div>
        </div>

        <section>
          <div className="filters">
            <select data-filter="path" aria-label="按路径筛选">
              <option value="all">全部路径</option>
              <option value="chat">只看对话</option>
              <option value="aux">只看辅助</option>
            </select>
            <select data-filter="status" aria-label="按状态筛选">
              <option value="all">全部状态</option>
              <option value="failed">只看失败</option>
            </select>
          </div>

          <div className="pager">
            <button className="pnav" data-step="-1" aria-label="上一页">‹</button>
            <div className="pjump">
              <input className="jump" type="text" inputMode="numeric" autoComplete="off" aria-label="跳转到第几页，共几页" />
              <span className="jump-label" aria-hidden="true">…</span>
            </div>
            <button className="pnav" data-step="1" aria-label="下一页">›</button>
          </div>

          <div id="list"><p className="dim">加载中…</p></div>

          <div className="pager bottom">
            <button className="pnav" data-step="-1" aria-label="上一页">‹</button>
            <div className="pjump">
              <input className="jump" type="text" inputMode="numeric" autoComplete="off" aria-label="跳转到第几页，共几页" />
              <span className="jump-label" aria-hidden="true">…</span>
            </div>
            <button className="pnav" data-step="1" aria-label="下一页">›</button>
          </div>
        </section>
      </main>
    </>
  );
}
