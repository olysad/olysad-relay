import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/session";
import { css } from "../styles";

export const metadata: Metadata = { title: "模型单价 · olysad-relay" };
export const dynamic = "force-dynamic";

export default async function PricingPage() {
  const me = await requireUser();
  if (!me) redirect("/login?next=%2Fdashboard/pricing");
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: css }} />
      <PricingView />
    </>
  );
}

const script = `
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** 现有单价表：模型名 -> 价格，用来判断「这次是新增还是修改」 */
let known = new Map();
/** 已配置列表的全量数据；搜索时只改这份数据的过滤结果，不重新请求 */
let allRows = [];
/** 当前正在改哪个模型（null = 新增模式） */
let editing = null;

const numOrNull = (v) => {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 && s !== '-' ? n : NaN;
};

async function load() {
  const res = await fetch('/api/pricing');
  if (res.status === 401) { location.reload(); return; }
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    $('status').textContent = '加载失败：' + (e.error || res.status);
    return;
  }
  const d = await res.json();
  known = new Map(d.rows.map((r) => [r.model, r]));
  allRows = d.rows;
  $('status').textContent = d.rows.length
    ? '已配置 ' + d.rows.length + ' 个模型；没在这里的模型按上游差值估算'
    : '还没有配置单价；所有调用的金额都按上游差值估算（并发多时会算得不满准）';
  renderMissing(d.missing || []);
  applySearch();
  // 如果正在改的条目被删了，退回新增模式
  if (editing && !known.has(editing)) resetForm();
}

/** 最近调用过但没配单价的模型：点一下把它填进表单 */
function renderMissing(items) {
  if (!items.length) {
    $('missing').innerHTML = '<p class="dim">最近调用过的模型都已配单价</p>';
    return;
  }
  $('missing').innerHTML = '<p class="hint" style="margin:0 0 10px">这些模型最近调用过，但还没配单价，金额只能靠差值估算。点一下填进上面的表单：</p>' +
    items.map(it =>
      '<button class="mchip" data-fill="' + esc(it.model) + '">' + esc(it.model) +
      '<span class="mchip-n">' + it.calls + ' 次</span></button>'
    ).join('');

  document.querySelectorAll('[data-fill]').forEach((btn) =>
    btn.addEventListener('click', () => startNew(btn.dataset.fill)));
}

/** 按搜索框里的词过滤，再渲染。空搜索词 = 显示全部 */
function applySearch() {
  const q = ($('search').value || '').trim().toLowerCase();
  const rows = q ? allRows.filter((r) => String(r.model).toLowerCase().includes(q)) : allRows;
  render(rows, q);
}

function render(rows, q) {
  if (!allRows.length) {
    $('list').innerHTML = '<p class="dim">还没有配单价</p>';
    $('searchcount').textContent = '';
    return;
  }
  // 搜索时把命中数量写在输入框右边，让人知道筛掉了多少
  $('searchcount').textContent = q
    ? '找到 ' + rows.length + ' / ' + allRows.length + ' 个'
    : '共 ' + allRows.length + ' 个';

  if (!rows.length) {
    $('list').innerHTML = '<p class="dim">没有模型名包含「' + esc(q) + '」的单价</p>';
    return;
  }
  $('list').innerHTML =
    '<table class="wide-only"><tr><th>模型</th><th>输入（美元/百万 tokens）</th><th>输出（美元/百万 tokens）</th><th>备注</th><th>更新时间</th><th></th></tr>' +
    rows.map((r) =>
      '<tr><td class="mono">' + esc(r.model) + '</td><td class="mono">' + fmtPrice(r.prompt_per_mtok) +
      '</td><td class="mono">' + fmtPrice(r.completion_per_mtok) +
      '</td><td>' + esc(r.note || '-') + '</td><td class="dim">' + new Date(r.updated_at).toLocaleString('zh-CN') +
      '</td><td class="rowacts"><button class="link" data-edit="' + esc(r.model) + '">修改</button>' +
      '<button class="del" data-del="' + esc(r.model) + '">删除</button></td></tr>'
    ).join('') + '</table>' +
    // 窄屏：一行一个模型可点开看
    '<div class="recent-list">' + rows.map((r) =>
      '<div class="rrow"><div class="rmain">' +
        '<div class="rmodel mono">' + esc(r.model) + '</div>' +
        '<div class="rstat ok">' + fmtPrice(r.prompt_per_mtok) + ' / ' + fmtPrice(r.completion_per_mtok) + '</div>' +
        '<button class="link" data-edit="' + esc(r.model) + '">修改</button>' +
        '<button class="del" data-del="' + esc(r.model) + '">删除</button>' +
      '</div></div>'
    ).join('') + '</div>';

  document.querySelectorAll('[data-edit]').forEach((btn) =>
    btn.addEventListener('click', () => startEdit(btn.dataset.edit)));
  document.querySelectorAll('[data-del]').forEach((btn) =>
    btn.addEventListener('click', () => remove(btn.dataset.del)));
}

async function remove(model) {
  if (!confirm('删除 ' + model + ' 的单价？\\n\\n之后这个模型的金额会改成按上游差值估算。')) return;
  const res = await fetch('/api/pricing?model=' + encodeURIComponent(model), { method: 'DELETE' });
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    alert('删除失败：' + (e.error || res.status));
    return;
  }
  load();
}

/** 单价最多 6 位小数，$0.15 这种不用显示成 0.150000 */
const fmtPrice = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return '-';
  return '$' + v.toFixed(6).replace(/0+$/, '').replace(/\\.$/, '');
};

/* ---------------- 新增 / 修改两种模式 ---------------- */

function setMode(mode, model) {
  editing = mode === 'edit' ? model : null;

  const isEdit = mode === 'edit';
  $('form-title').textContent = isEdit ? '修改单价' : '新增单价';
  $('form-badge').className = 'badge ' + (isEdit ? 'badge-edit' : 'badge-new');
  $('form-badge').textContent = isEdit ? '修改已有' : '新增';
  $('f-model').readOnly = isEdit;
  $('f-model').classList.toggle('ro', isEdit);
  $('btn-save').textContent = isEdit ? '保存修改' : '新增';
  $('btn-cancel').style.display = isEdit ? '' : 'none';
  $('formerr').textContent = '';
  refreshFieldStates();
}

function startNew(model) {
  setMode('new');
  clearFields();
  if (model) {
    $('f-model').value = model;
    const existing = known.get(model);
    if (existing) {
      // 这个模型其实配过：直接转成修改模式，别让用户以为是新增
      startEdit(model);
      return;
    }
  }
  refreshFieldStates();
  $('f-prompt').focus();
}

function startEdit(model) {
  const r = known.get(model);
  if (!r) return;
  setMode('edit', model);
  $('f-model').value = model;
  $('f-prompt').value = fmtPrice(r.prompt_per_mtok).replace(/^\\$/, '');
  $('f-completion').value = fmtPrice(r.completion_per_mtok).replace(/^\\$/, '');
  $('f-note').value = r.note || '';
  refreshFieldStates();
  $('form').scrollIntoView({ behavior: 'smooth', block: 'center' });
  $('f-prompt').focus();
}

function clearFields() {
  ['f-model', 'f-prompt', 'f-completion', 'f-note'].forEach((id) => ($(id).value = ''));
}

function resetForm() {
  setMode('new');
  clearFields();
  refreshFieldStates();
}

/**
 * 输入框状态：
 *   empty  还没填（灰底虚线框）
 *   filled 填了内容（白底实线，跟没填的一眼能分开）
 *   error  内容不合法（红框）
 *   ro     修改模式下的模型名（灰底、不可改）
 */
function fieldState(el, invalid) {
  el.classList.remove('empty', 'filled', 'invalid', 'ro');
  if (el.readOnly) { el.classList.add('ro'); return; }
  if (invalid) { el.classList.add('invalid'); return; }
  el.classList.add(el.value.trim() ? 'filled' : 'empty');
}

/**
 * 刷新输入框状态。
 * 注意：空着不算错，只有「填了但内容不合法」才标红——
 * 否则一打开页面满屏红框，比不标还让人慌。
 */
function refreshFieldStates() {
  const pv = $('f-prompt').value;
  const cv = $('f-completion').value;
  const p = numOrNull(pv);
  const c = numOrNull(cv);
  // 空着永远不算错（后台会把空的当 0）。只有填了不合法的内容才标红。
  // 两个都空着时按钮置灰提示「至少填一个」，靠按钮而不是红框来表达。
  const promptBad = Number.isNaN(p);
  const completionBad = Number.isNaN(c);

  fieldState($('f-model'), false);
  fieldState($('f-prompt'), promptBad);
  fieldState($('f-completion'), completionBad);
  fieldState($('f-note'), false);
  updateSaveState();
}

/** 条件不满足时按钮置灰，避免点了才报错 */
function updateSaveState() {
  const model = $('f-model').value.trim();
  const p = numOrNull($('f-prompt').value);
  const c = numOrNull($('f-completion').value);
  const ok = Boolean(model) && !Number.isNaN(p) && !Number.isNaN(c) && !(p === null && c === null);
  $('btn-save').disabled = !ok;
}

async function save() {
  const model = $('f-model').value.trim();
  const p = numOrNull($('f-prompt').value);
  const c = numOrNull($('f-completion').value);
  const note = $('f-note').value.trim();

  $('formerr').textContent = '';
  if (!model) return ($('formerr').textContent = '模型名不能为空');
  if (Number.isNaN(p) || Number.isNaN(c)) return ($('formerr').textContent = '单价必须是非负数字');
  if (p === null && c === null) return ($('formerr').textContent = '输入和输出单价至少填一个');
  // 新增模式下撞上已有模型：停下来问，不静默覆盖
  if (!editing && known.has(model)) {
    if (confirm('「' + model + '」已经有单价了。\\n\\n点「确定」进入修改模式（保留你刚填的数），点「取消」放弃。')) {
      const filledP = $('f-prompt').value;
      const filledC = $('f-completion').value;
      const filledNote = $('f-note').value;
      startEdit(model);
      if (filledP.trim()) $('f-prompt').value = filledP;
      if (filledC.trim()) $('f-completion').value = filledC;
      if (filledNote.trim()) $('f-note').value = filledNote;
      refreshFieldStates();
    }
    return;
  }

  $('btn-save').disabled = true;
  try {
    const res = await fetch('/api/pricing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt_per_mtok: p === null ? 0 : p,
        completion_per_mtok: c === null ? 0 : c,
        note: note || (editing ? known.get(model)?.note : '') || '',
      }),
    });
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      $('formerr').textContent = '保存失败：' + (e.error || res.status);
      return;
    }
    resetForm();
    load();
  } finally {
    updateSaveState();
  }
}

document.addEventListener('DOMContentLoaded', () => {
  // 已配置列表的搜索：边打字边筛；清空就恢复全部
  $('search').addEventListener('input', applySearch);
  $('search').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { $('search').value = ''; applySearch(); }
  });

  $('btn-save').addEventListener('click', save);
  $('btn-cancel').addEventListener('click', resetForm);
  ['f-model', 'f-prompt', 'f-completion', 'f-note'].forEach((id) => {
    $(id).addEventListener('input', refreshFieldStates);
    $(id).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); if (!$('btn-save').disabled) save(); }
    });
  });
  // 新增模式下直接输入一个已有模型名 -> 提示并转成修改模式
  $('f-model').addEventListener('blur', () => {
    const m = $('f-model').value.trim();
    if (!editing && m && known.has(m)) {
      if (confirm('「' + m + '」已经有单价了，要修改它吗？')) startEdit(m);
    }
    refreshFieldStates();
  });
  setMode('new');
  load();
});
`;

function PricingView() {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: script }} />
      <main>
        <div className="head">
          <div>
            <h1>模型单价</h1>
            <p className="sub" id="status">加载中…</p>
          </div>
          <div className="acts">
            <a className="ghost" href="/dashboard/calls">调用记录</a>
            <a className="ghost" href="/dashboard">← 返回用量信息</a>
          </div>
        </div>

        <section id="form">
          <div className="billhead">
            <h2 id="form-title">新增单价</h2>
            <span className="badge badge-new" id="form-badge">新增</span>
          </div>

          <div className="adjust">
            <input id="f-model" className="field" type="text" placeholder="模型名，如 claude-haiku-5-5" style={{ width: 230 }} />
            <input id="f-prompt" className="field" type="text" inputMode="decimal" placeholder="输入价 $/百万" style={{ width: 120 }} />
            <input id="f-completion" className="field" type="text" inputMode="decimal" placeholder="输出价 $/百万" style={{ width: 120 }} />
          </div>
          <div className="adjust">
            <input id="f-note" className="field" type="text" placeholder="备注（可选）" style={{ width: 320 }} />
          </div>
          <div className="adjust">
            <button id="btn-save" className="primary" disabled>新增</button>
            <button id="btn-cancel" className="ghost" style={{ display: "none" }}>取消修改</button>
          </div>

          <p className="hint">
            单位是<b>美元 / 百万 tokens</b>（1M = million = 1,000,000 个 token）。
            比如填「输入 0.1、输出 0.5」，就是每 100 万个输入 token 收 $0.1。
            灰底虚线框 = 还没填；白底实线 = 已填写。
            填了单价的模型，每次调用按它自己的 token 数精确算金额；没填的只能用上游差值估算。
            模型名可以写通配，比如 <code>claude-*</code> 兜底。
          </p>
          <p className="err" id="formerr"></p>
        </section>

        <section>
          <h2>没配单价的模型</h2>
          <div id="missing"><p className="dim">加载中…</p></div>
        </section>

        <section>
          <div className="billhead">
            <h2>已配置</h2>
            <div className="searchwrap">
              <input
                id="search"
                className="search"
                type="search"
                placeholder="搜索模型名，支持前缀/中缀/后缀"
                autoComplete="off"
                aria-label="按模型名搜索已配置的单价"
              />
              <span className="searchcount" id="searchcount"></span>
            </div>
          </div>
          <div id="list"><p className="dim">加载中…</p></div>
        </section>
      </main>
    </>
  );
}
