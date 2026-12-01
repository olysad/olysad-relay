/**
 * 管理员设置页的浏览器脚本：独立成模块，前后端都能 import。
 *
 * 为什么单独成文件：这里全是浏览器脚本，里面到处是反引号和 ${}，
 * 塞进模板字符串要一层层转义，改一次错一次。这里直接写原始源码，再用 String.raw 转成字符串。
 *
 * 注意：本文件正文里不能出现反引号，也不能出现 "${"（会被当成插值）。
 */
export const BODY = String.raw`
const $ = (id) => document.getElementById(id);
/** 上一次拿到的 settings，用来判断「有没有改过」 */
let last = null;

const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** 把「已配置 / 未配置 + 掩码」渲染进一个状态块 */
function stateHtml(item, offText) {
  if (item && item.configured) {
    return '<span class="badge ok-badge">已配置</span>' +
      '<code class="masked">' + esc(item.preview || '••••') + '</code>';
  }
  return '<span class="badge off-badge">未配置</span><span class="dim">' + esc(offText) + '</span>';
}

/** 状态块右下角的小字：更新时间 */
function atText(item) {
  return item && item.configured && item.updated_at
    ? '更新于 ' + new Date(item.updated_at).toLocaleString('zh-CN')
    : '';
}

function renderStatus() {
  const s = (last && last.settings) || {};
  const uk = s.upstream_key || {};

  $('cur-key').innerHTML = stateHtml(uk, '上游用量、账单金额都查不到');
  $('cur-key-at').textContent = atText(uk);
}

/* ================= 请求头 ================= */
/*
 * 2026-12 改：以前是「一条计费请求头」，只加在查账单的请求上。
 * 现在是一组，**加进所有发往上游的请求**，不按路径区分。
 *
 * 交互约定（跟「上游密钥」那种「填了就覆盖」不一样，这里要能管理多条）：
 *   - 已保存的行只回显掩码，value 框留空；
 *   - 某行 value 留空 = 这条不算数（等于删除），但**没动过的旧行**要能原样保留；
 *   - 所以判断规则是：value 框有内容 = 改写成新值；名字跟某条已存的一样且 value 空 = 保持原值不动。
 *     为了让「保持原样」能和「删掉这行」区分开，已保存的行会在行尾标一个「已保存」小字，
 *     删行用右侧的「删除」，不是清空输入框。
 */

/** 当前展示的行：[{ id, name, preview, value, saved }]；saved=true 表示值还没被改过 */
let hdrRows = [];
let hdrSeq = 0;

/** 把已保存的请求头渲染成行 */
function renderHeaders() {
  const list = $('hdr-list');
  if (!list) return;
  if (!hdrRows.length) {
    list.innerHTML = '<p class="dim">还没有配置请求头</p>';
  } else {
    list.innerHTML = hdrRows.map(r =>
      '<div class="hdr-row" data-row="' + r.id + '">' +
        '<input class="hdr-name" data-f="name" placeholder="头名，如 X-Api-Key" value="' + esc(r.name) + '" spellcheck="false" autocomplete="off">' +
        '<input class="hdr-val" data-f="value" type="text" placeholder="' + (r.saved ? esc(r.preview || '') : '头的值') + '" value="' + esc(r.value) + '" spellcheck="false" autocomplete="off">' +
        (r.saved ? '<span class="hdr-tag">已保存</span>' : '') +
        '<button class="del hdr-del" data-act="del" type="button">删除</button>' +
      '</div>'
    ).join('');
  }
  // 计数 + 输入绑定
  const savedCount = hdrRows.filter(r => r.saved && !r.value.trim()).length;
  if ($('hdr-count')) $('hdr-count').textContent = hdrRows.length ? hdrRows.length + ' 条' : '';

  document.querySelectorAll('#hdr-list .hdr-row').forEach(rowEl => {
    const id = Number(rowEl.dataset.row);
    const row = hdrRows.find(r => r.id === id);
    if (!row) return;
    rowEl.querySelectorAll('input').forEach(inp => {
      inp.addEventListener('input', () => {
        const f = inp.dataset.f;
        if (f === 'name' || f === 'value') row[f] = inp.value;
      });
    });
    const del = rowEl.querySelector('.hdr-del');
    if (del) del.addEventListener('click', () => {
      hdrRows = hdrRows.filter(r => r.id !== id);
      renderHeaders();
    });
  });
  return savedCount;
}

/** 用后端返回的头列表重建行（保存成功后 / 首次加载） */
function loadHeadersFromServer(list) {
  hdrRows = (Array.isArray(list) ? list : []).map(h => ({
    id: ++hdrSeq, name: h.name || '', preview: h.preview || '', value: '', saved: true,
  }));
  renderHeaders();
}

/** 从表单收集要提交的整份列表；保留原值的行用它的名字（值是掩码，不回传） */
function collectHeaders() {
  const out = [];
  for (const r of hdrRows) {
    const name = String(r.name || '').trim();
    const value = String(r.value || '').trim();
    if (!name && !value) continue;                       // 整行空：跳过
    if (!name) return { error: '有一行的头名是空的' };
    if (!value) {
      // 值没填：这条要么保持原值（已保存过），要么是新增行没填完
      if (!r.saved) return { error: '请求头「' + name + '」还没填值' };
      continue;                                          // 已保存且没改：不提交，后端保持原样
    }
    out.push({ name, value });
  }
  return { list: out };
}

/** 顶部提示条：type = ok | err | info */
function tip(msg, type) {
  const el = $('tip');
  if (!msg) { el.style.display = 'none'; el.textContent = ''; return; }
  el.className = 'tip ' + (type || 'info');
  el.textContent = msg;
  el.style.display = 'block';
}

async function loadSettings() {
  $('status').textContent = '加载中…';
  try {
    const res = await fetch('/api/admin/settings', { cache: 'no-store' });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) {
      $('status').textContent = '没有权限';
      tip('当前账号不是管理员，无法读取或修改设置。', 'err');
      return;
    }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      $('status').textContent = '加载失败：' + (e.error || res.status);
      return;
    }
    last = await res.json();
    renderStatus();
    // 请求头是列表，单独渲染（跟「上游密钥」那种单值状态块不一样）
    loadHeadersFromServer(last.headers);
    $('status').textContent = '';
  } catch {
    $('status').textContent = '网络错误，稍后刷新页面重试';
  }
}

/**
 * 保存请求头：整份覆盖。
 * 收集失败（有空名 / 新增行没填值）时直接提示，不发请求。
 */
async function saveHeaders() {
  const r = collectHeaders();
  if (r.error) { tip(r.error, 'err'); return; }
  if (!r.list.length && !confirm('现在一条请求头都没有，保存会把上游请求头全部清空。确定？')) return;

  tip('保存中…', 'info');
  setBusy(true);
  try {
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ headers: r.list }),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      tip('保存失败：' + (e.error || res.status), 'err');
      return;
    }
    last = await res.json();
    loadHeadersFromServer(last.headers);
    tip(r.list.length
      ? '请求头已保存（' + r.list.length + ' 条），对所有上游请求生效。'
      : '请求头已全部清空。', 'ok');
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    setBusy(false);
  }
}

/** 全部清除：二次确认后走 saveHeaders 的同一条路 */
async function clearAllHeaders() {
  if (!hdrRows.length) { tip('本来就没有配置请求头。', 'info'); return; }
  if (!confirm('清除全部 ' + hdrRows.length + ' 条上游请求头？\n\n清除后立即不再发送，需要重新填写。')) return;
  hdrRows = [];
  renderHeaders();
  await saveHeaders();
}

const btns = ['save-key', 'save-hdr', 'clear-key', 'clear-hdr', 'hdr-add'];
function setBusy(b) { btns.forEach(id => { $(id).disabled = b; }); }

/** 保存：只把「填了新内容」的字段带上；没填的不发，避免误清空 */
async function save() {
  const payload = {};
  const apiKey = $('f-key').value.trim();
  if (apiKey) payload.aihubmix_api_key = apiKey;

  if (!Object.keys(payload).length) {
    tip('还没填新内容，没有要保存的改动。', 'info');
    return;
  }
  // 密钥格式粗检：只挡明显的粘贴不全，不做严格校验
  if (payload.aihubmix_api_key && payload.aihubmix_api_key.length < 12) {
    tip('密钥看起来太短了，检查一下是否粘贴完整。', 'err');
    return;
  }

  tip('保存中…', 'info');
  setBusy(true);
  try {
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      tip('保存失败：' + (e.error || res.status), 'err');
      return;
    }
    // 后端直接回整份 settings，拿来刷新状态，不用再查一次
    last = await res.json();
    renderStatus();
    $('f-key').value = '';
    tip(payload.aihubmix_api_key ? '上游密钥已保存并生效。' : '设置已保存。', 'ok');
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    setBusy(false);
  }
}

/** 清除某项：单独走一次 POST 空串，必须二次确认 */
async function clearField(field, label) {
  if (!confirm('确定清除' + label + '？\n\n清除后相关内容会立即失效，需要重新填写。')) return;
  tip('清除中…', 'info');
  setBusy(true);
  const body = {};
  body[field] = '';
  try {
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      tip('清除失败：' + (e.error || res.status), 'err');
      return;
    }
    last = await res.json();
    renderStatus();
    tip(label + '已清除。', 'ok');
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    setBusy(false);
  }
}


/* ================= 上游账单 ================= */
/*
 * 2026-12 从 /dashboard 整体搬过来。接口 /api/billing 现在也只剩管理员能调，
 * 所以这里不用再判角色，页面能渲染出这块就说明是管理员。
 */

/** 金额显示：两位小数到四位之间 */
const usd = (n) => n === null || n === undefined ? '—'
  : '$' + Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });

/**
 * 限额显示：两位小数。
 *
 * 2026-12-01 起**没有「不限」了**：库里存的一律是数字，0 就是「不给用」。
 * null / undefined 只剩一种含义——这一行没读到（后端 limitsOfAllUsers 读失败），
 * 显示成「未确认」，绝不能写成「不限」，否则管理员会以为这个人还能随便花。
 */
const LIM_UNKNOWN = '未确认';
const usdLim = (n) => n === null || n === undefined || n === '' ? LIM_UNKNOWN
  : '$' + Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function renderBilling(b) {
  $('used').textContent = usd(b.used_usd);
  $('charged').textContent = usd(b.charged_usd);
  $('remain').textContent = usd(b.remaining_usd);

  const left = b.remaining_usd;
  $('remain').className = 'val' + (left !== null && left < 0 ? ' neg' : '');

  const notes = [];
  if (b.usage_source !== 'upstream') notes.push('查不到上游用量：' + (b.usage_error || '未知原因'));
  if (b.fallback_initial) notes.push('还没有任何充值记录，充值额按 $0 算——先「记一笔」把真实充值登进来');
  $('billnote').textContent = notes.join('；');
  $('billnote').style.display = notes.length ? 'block' : 'none';

  $('ledger').innerHTML = b.ledger.length
    ? '<table><tr><th>时间</th><th>调整</th><th>说明</th><th></th></tr>' +
      b.ledger.slice().reverse().map(r =>
        '<tr><td>' + new Date(r.created_at).toLocaleString('zh-CN') + '</td><td class="' +
        (r.amount < 0 ? 'bad' : 'ok') + '">' + (r.amount > 0 ? '+' : '') + usd(r.amount) +
        '</td><td>' + esc(r.note || '-') + '</td><td><button class="del" data-id="' + r.id + '">撤回</button></td></tr>'
      ).join('') + '</table>'
    : '<p class="dim">还没有充值 / 调整记录</p>';

  document.querySelectorAll('#ledger .del').forEach(btn =>
    btn.addEventListener('click', async () => {
      if (!confirm('撤回这条调整记录？')) return;
      const res = await fetch('/api/billing?id=' + encodeURIComponent(btn.dataset.id), { method: 'DELETE' });
      if (res.ok) renderBilling(await res.json());
      else $('billnote').textContent = '撤回失败';
    }));
}

/** 拉账单。recheck=true 时告诉服务端「现在就问上游」，不用缓存 */
async function loadBilling(recheck) {
  const res = await fetch('/api/billing' + (recheck ? '?recheck=1' : ''), { cache: 'no-store' });
  if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    $('billnote').textContent = '账单加载失败：' + (e.error || res.status);
    $('billnote').style.display = 'block';
    return;
  }
  renderBilling(await res.json());
}

/** 「刷新」：强制重查上游，顺带把待定金额结掉 */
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

/* ================= 用户管理 ================= */

/** 当前账号名，列表里给自己加个「你」标记，避免误删自己 */
const ME = $('users') && $('users').dataset.me || '';
/** 列表数据缓存：重置密码 / 改角色后局部重绘用 */
let users = [];

/**
 * 随机密码。
 * 用一个不含 0/O/1/l/I 的字母表：生成出来的密码要人工念给对方或者打字输入，
 * 这些字符最容易看错，先排除掉。长度 16，含大小写和数字。
 */
function randomPassword() {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnpqrstuvwxyz';
  const digits = '23456789';
  const all = upper + lower + digits;
  const buf = new Uint32Array(16);
  crypto.getRandomValues(buf);
  let out = '';
  for (let i = 0; i < 16; i++) out += all[buf[i] % all.length];
  return out;
}

/**
 * 「随机生成」按钮的唯一职责：把生成的密码写进输入框。
 * 不保存、不发请求、不调接口——真正创建 / 重置要等管理员点保存。
 * 顺手复制到剪贴板，方便直接发给对方；复制失败也不影响填框。
 */
function fillRandom(inputId, noteEl) {
  const pw = randomPassword();
  const el = $(inputId);
  el.value = pw;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  if (noteEl) noteEl.textContent = '已生成并填入（还没提交）';
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(pw).then(() => {
        tip('已生成随机密码并填入输入框，也复制到了剪贴板。确认后再点「保存」才会生效。', 'info');
      }).catch(() => {
        tip('已生成随机密码并填入输入框。确认后再点「保存」才会生效。', 'info');
      });
      return;
    }
  } catch (e) {}
  tip('已生成随机密码并填入输入框。确认后再点「保存」才会生效。', 'info');
}

/**
 * 这人有没有真的超限：以服务端 over_limit 为准，没给就按「已用 >= 限额」自己算（跟后端同一口径）。
 * 限额读不到（null）时按「超限」处理——不确定就等于不能用，标红让人去查。
 */
function isOver(u) {
  if (typeof u.over_limit === 'boolean') return u.over_limit;
  const lim = u.credit_limit_usd;
  if (lim === null || lim === undefined) return true;
  return Number(u.spent_usd) >= Number(lim);
}

/**
 * **表格**里的「已用 / 限额」：一个小进度条 + 数字（窄屏不走这条，见 mQuota）。
 *
 * 为什么不用纯文字：现在一屏要扫好几个人的额度，纯文字「$4.90 / $5.00」得逐个读数字，
 * 有条形以后「谁快满了」一眼就能看出来。超限变红。
 * 限额读不到（null）时显示「未确认」并标红——那种情况等于「不能用」，不是「不限」。
 */
function limCell(u) {
  const lim = u.credit_limit_usd;
  const unknown = lim === null || lim === undefined;
  const spent = Number(u.spent_usd) || 0;
  const over = isOver(u);

  if (unknown) {
    return '<div class="uq"><div class="uqn"><span class="uqsp">' + usd(spent) + '</span>' +
      '<span class="uqinf">' + LIM_UNKNOWN + '</span>' +
      '<span class="uqtip">已超限</span></div></div>';
  }
  // 限额 0：进度条画满、标红，一眼能看出「这个人是停用状态」
  const pct = lim > 0 ? Math.min((spent / lim) * 100, 100) : 100;
  return '<div class="uq">' +
    '<div class="uqn"><span class="uqsp">' + usd(spent) + '</span>' +
      '<span class="uqsep">/</span><span class="uqlim">' + usdLim(lim) + '</span>' +
      (over ? '<span class="uqtip">已超限</span>' : '') + '</div>' +
    '<div class="uqbar"><i class="uqfill' + (over ? ' over' : pct >= 80 ? ' warn' : '') +
      '" style="width:' + pct.toFixed(1) + '%"></i></div>' +
    '</div>';
}

/**
 * **窄屏卡片**里的额度块：数字大一点 + 通栏进度条。
 *
 * 为什么和 limCell 分开：表格里那列窄（132px），进度条只能压到 46px，
 * 放在手机上根本看不出是条；卡片是整行宽度，能画清楚。
 *
 * 特殊状态：
 *   - 限额 0（停用）：不画满格红条——满格看着像「花爆了」，实际是「压根没给额度」，
 *     改说一句「还没分配额度」更准确；
 *   - 读不到（null）：显示「未确认」并标红，跟判定层的「按 0 拦」一致但不误导。
 */
function mQuota(u) {
  const lim = u.credit_limit_usd;
  const spent = Number(u.spent_usd) || 0;
  const over = isOver(u);
  const unknown = lim === null || lim === undefined;

  const num = unknown
    ? '<span class="mqsp">' + usd(spent) + '</span><span class="mqsep">/</span>' +
      '<span class="mqlim">' + LIM_UNKNOWN + '</span><span class="mqtip">未确认</span>'
    : '<span class="mqsp">' + usd(spent) + '</span><span class="mqsep">/</span>' +
      '<span class="mqlim">' + usdLim(lim) + '</span>' +
      (over ? '<span class="mqtip">已超限</span>' : '');

  // 限额 0 或读不到：不画条，给一句话
  if (unknown || lim === 0) {
    const why = unknown
      ? '限额没读到，这个账号现在调不动，去查一下数据库连接'
      : '还没分配额度，这个账号现在调不动';
    return '<div class="mquo' + (over ? ' over' : '') + '"><div class="mqn">' + num + '</div>' +
      '<div class="mzero">' + why + '</div></div>';
  }

  const pct = Math.min((spent / lim) * 100, 100);
  const cls = over ? 'over' : pct >= 80 ? 'warn' : '';
  return '<div class="mquo' + (over ? ' over' : '') + '"><div class="mqn">' + num + '</div>' +
    '<div class="mbar"><i' + (cls ? ' class="' + cls + '"' : '') +
      ' style="width:' + pct.toFixed(1) + '%"></i></div></div>';
}

/** 「限额」按钮：这页最常用的操作，样式做成小按钮（超限变红），扫一眼就能发现 */
function limBtn(u) {
  return '<button class="limbtn' + (isOver(u) ? ' overlim' : '') + '" data-act="limit" data-id="' + u.id + '">限额</button>';
}

/**
 * 用户管理顶部的「已分配 / 剩余余额」汇总。
 *
 * 为什么放在这里：给谁设限额之前，管理员得先知道总共还剩多少钱能分
 * （后端 PATCH 会用这个数字硬拦，这里只是提前让人看见，省得点保存才报错）。
 * 余额查不到时显示「未知」并说明原因——那是上游接口没回应，不是数据错。
 */
function renderQuotaSummary(q) {
  const box = $('quota-summary');
  if (!box || !q) return;
  const alloc = usdLim(q.allocated_usd || 0);
  const remain = q.remaining_usd === null || q.remaining_usd === undefined ? null : q.remaining_usd;
  const over = remain !== null && (q.allocated_usd || 0) > remain;
  box.innerHTML =
    '<span>已分配限额 <b>' + alloc + '</b></span>' +
    '<span>剩余估算余额 <b class="' + (over ? 'over' : '') + '">' + (remain === null ? '未知' : usdLim(remain)) + '</b></span>' +
    (over ? '<span class="over">已分配超过余额，请调低某些人的限额或先充值</span>' : '') +
    (remain === null && q.error ? '<span class="dim">（' + esc(q.error) + '）</span>' : '');
}

/**
 * 按搜索框里的词过滤，再渲染。
 *
 * 跟 /dashboard/pricing 的 applySearch 同一套路（用户要求复用那块代码的交互）：
 * 数据已经在 users 里了，过滤只改渲染、不发请求，边打字边筛；
 * 空搜索词 = 显示全部；右边写「找到 N / 总数」。
 * 只匹配用户名，大小写不敏感，支持前缀 / 中缀 / 后缀。
 */
function filteredUsers() {
  const el = $('usearch');
  const q = el ? String(el.value || '').trim().toLowerCase() : '';
  return q ? users.filter((u) => String(u.username).toLowerCase().includes(q)) : users;
}

function renderUsers() {
  const box = $('users');
  if (!box) return;

  // 搜索计数放标题行右边（跟 pricing 页一样）：没有数据时也照常更新，免得留着上一次的旧数字
  const cnt = $('usearchcount');
  const total = users.length;
  const shown = filteredUsers();

  if (!total) {
    box.innerHTML = '<p class="dim">还没有账号</p>';
    if (cnt) cnt.textContent = '';
    return;
  }
  if (cnt) cnt.textContent = shown.length === total
    ? '共 ' + total + ' 个'
    : '找到 ' + shown.length + ' / ' + total + ' 个';

  if (!shown.length) {
    // 搜索没命中：说清楚是「筛没了」，别让人以为账号被删了
    const cur = $('usearch');
    const q = cur && typeof cur.value === 'string' ? cur.value.trim() : '';
    box.innerHTML = '<p class="dim">没有用户名包含「' + esc(q) + '」的账号</p>';
    return;
  }

  const rows = shown.map(u => {
    const isMe = ME && u.username === ME;
    const badge = u.role === 'admin'
      ? '<span class="rolepill admin">管理员</span>'
      : '<span class="rolepill user">普通用户</span>';
    const roleBtn = u.role === 'admin'
      ? '<button class="link" data-act="demote" data-id="' + u.id + '">降为普通用户</button>'
      : '<button class="link" data-act="promote" data-id="' + u.id + '">设为管理员</button>';
    return '<tr>' +
      '<td class="uname-cell">' + esc(u.username) + (isMe ? '<span class="me-tag">（你）</span>' : '') + '</td>' +
      '<td>' + badge + '</td>' +
      '<td class="dim">' + new Date(u.created_at).toLocaleString('zh-CN') + '</td>' +
      '<td>' + (u.key_count ?? 0) + '</td>' +
      '<td class="ulim">' + limCell(u) + '</td>' +
      '<td class="uacts">' +
        limBtn(u) +
        '<button class="link" data-act="reset" data-id="' + u.id + '">重置密码</button>' +
        roleBtn +
        '<button class="del" data-act="delete" data-id="' + u.id + '">删除</button>' +
      '</td>' +
    '</tr>';
  }).join('');

  box.innerHTML =
    '<table class="wide-only"><tr><th>用户名</th><th>角色</th><th>创建时间</th><th>密钥数</th><th>已用 / 限额</th><th></th></tr>' + rows + '</table>' +
    // 窄屏：真正的卡片——标题 / 用量 / 额度 / 操作各占一行（见 adminCss 的 .mcard 注释）
    '<div class="mlist">' + shown.map(u => {
      const isMe = ME && u.username === ME;
      const roleBtn = u.role === 'admin'
        ? '<button class="link" data-act="demote" data-id="' + u.id + '">降为普通用户</button>'
        : '<button class="link" data-act="promote" data-id="' + u.id + '">设为管理员</button>';
      return '<div class="mcard">' +
        '<div class="mhead">' +
          '<span class="mname">' + esc(u.username) + '</span>' +
          (u.role === 'admin'
            ? '<span class="rolepill admin">管理员</span>'
            : '<span class="rolepill user">普通用户</span>') +
          (isMe ? '<span class="me-badge">（你）</span>' : '') +
        '</div>' +
        '<div class="mmeta">密钥 ' + (u.key_count ?? 0) + ' 把 · ' +
          new Date(u.created_at).toLocaleDateString('zh-CN') + '</div>' +
        mQuota(u) +
        '<div class="macts">' +
          limBtn(u) +
          '<button class="link" data-act="reset" data-id="' + u.id + '">重置密码</button>' + roleBtn +
          '<button class="del" data-act="delete" data-id="' + u.id + '">删除</button>' +
        '</div>' +
      '</div>';
    }).join('') + '</div>';

  document.querySelectorAll('#users [data-act]').forEach(btn => {
    btn.addEventListener('click', () => {
      const u = users.find(x => String(x.id) === String(btn.dataset.id));
      if (!u) return;
      const act = btn.dataset.act;
      if (act === 'reset') openPwModal(u);
      else if (act === 'delete') removeUser(u);
      else if (act === 'limit') openLimitModal(u);
      else if (act === 'promote' || act === 'demote') changeRole(u, act === 'promote' ? 'admin' : 'user');
    });
  });
}

async function loadUsers() {
  const box = $('users');
  if (!box) return;
  try {
    const res = await fetch('/api/admin/users', { cache: 'no-store' });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
    if (res.status === 403) { box.innerHTML = '<p class="dim">没有权限</p>'; return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      box.innerHTML = '<p class="dim">加载失败：' + esc(e.error || res.status) + '</p>';
      return;
    }
    const d = await res.json();
    users = Array.isArray(d.users) ? d.users : [];
    renderUsers();
    renderQuotaSummary(d.quota);
  } catch (e) {
    box.innerHTML = '<p class="dim">网络错误，稍后刷新页面重试</p>';
  }
}

/** 新建账号：只有点「保存」才会走到这里发请求 */
async function createUser() {
  const name = $('nu-name').value.trim();
  const pw = $('nu-pw').value;
  const role = $('nu-role').value === 'admin' ? 'admin' : 'user';
  // 额度是建号的一部分：留空 = 0 = 一律拦（没有「不限」了）。
  // 建号时就校验，别等建完了才发现填错，还得再点一次限额。
  const limitRaw = String(($('nu-limit') && $('nu-limit').value) || '').trim();
  let limit_usd = 0;
  if (limitRaw !== '') {
    const v = Number(limitRaw);
    if (!Number.isFinite(v) || v < 0) {
      tip('额度要填一个大于等于 0 的数字，或者留空（= $0，不给用）', 'err');
      $('nu-limit').focus();
      return;
    }
    limit_usd = Math.round(v * 100) / 100;
  }
  if (!/^[A-Za-z0-9_-]{3,32}$/.test(name)) {
    tip('用户名 3-32 位，只能用字母、数字、下划线和连字符', 'err');
    $('nu-name').focus();
    return;
  }
  if (pw.length < 8 || pw.length > 128) {
    tip('密码至少 8 位、最多 128 位', 'err');
    $('nu-pw').focus();
    return;
  }

  $('nu-create').disabled = true;
  tip('创建中…', 'info');
  try {
    const res = await fetch('/api/admin/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: name, password: pw, role, limit_usd }),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      tip('创建失败：' + (e.error || res.status), 'err');
      return;
    }
    const saved = await res.json().catch(() => ({}));
    await loadUsers();
    // 建完立刻提示「把账号密码发出去」——密码只在这一刻还看得见，清空之后就再也拿不回来了
    tip('账号「' + name + '」已创建（角色：' + (role === 'admin' ? '管理员' : '普通用户') +
        '，额度：' + usdLim(limit_usd) + '）。' +
        '请把账号和密码发给对方自己留存——密码不可找回，关掉这一页就看不到了。' +
        (limit_usd === 0 ? ' 注意：额度是 $0，他现在调不动，要等下分配额度。' : '') +
        (saved.allocation_warning ? ' ' + saved.allocation_warning : ''), 'ok');
    // 密码留在输入框里不清空，方便管理员复制；只有用户名清掉防手滑重复提交
    $('nu-name').value = '';
    if ($('nu-limit')) $('nu-limit').value = '';
  } catch (e) {
    tip('网络错误，稍后再试', 'err');
  } finally {
    $('nu-create').disabled = false;
  }
}

/** 改角色：降级前先确认；后端还会再拦「最后一个管理员」 */
async function changeRole(u, role) {
  const label = role === 'admin' ? '设为管理员' : '降为普通用户';
  if (role === 'user') {
    if (!confirm('把「' + u.username + '」降为普通用户？\n\n降级后他就不能再改上游密钥、单价和充值额。')) return;
  } else {
    if (!confirm('把「' + u.username + '」提升为管理员？\n\n管理员可以改上游密钥、单价、充值额，也能管理所有账号。')) return;
  }
  try {
    const res = await fetch('/api/admin/users/' + encodeURIComponent(u.id), {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role }),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      tip(label + '失败：' + (e.error || res.status), 'err');
      return;
    }
    await loadUsers();
    tip('已' + label + '：' + u.username, 'ok');
  } catch (e) {
    tip('网络错误，稍后再试', 'err');
  }
}

/** 删除账号：二次确认里写清楚「会连带删密钥、记录会保留」 */
async function removeUser(u) {
  if (!confirm('删除账号「' + u.username + '」？\n\n' +
      '这会连带删除他的 ' + (u.key_count ?? 0) + ' 把密钥，删掉后旧密钥立即失效、不能再调用。\n' +
      '调用记录会保留，但不再归属任何账号。\n\n此操作不可撤销。')) return;
  try {
    const res = await fetch('/api/admin/users/' + encodeURIComponent(u.id), { method: 'DELETE' });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      tip('删除失败：' + (e.error || res.status), 'err');
      return;
    }
    await loadUsers();
    tip('已删除账号：' + u.username, 'ok');
  } catch (e) {
    tip('网络错误，稍后再试', 'err');
  }
}

/* ---- 重置密码弹窗 ---- */

/** 当前正在重置谁的密码 */
let pwTarget = null;

function openPwModal(u) {
  pwTarget = u;
  $('pw-who').textContent = u.username;
  $('pw-new').value = '';
  $('pw-err').textContent = '';
  $('pw-modal').style.display = 'flex';
  setTimeout(() => $('pw-new').focus(), 30);
}

function closePwModal() {
  pwTarget = null;
  $('pw-modal').style.display = 'none';
  $('pw-new').value = '';
  $('pw-err').textContent = '';
}

async function savePw() {
  if (!pwTarget) return;
  const pw = $('pw-new').value;
  if (pw.length < 8 || pw.length > 128) {
    $('pw-err').textContent = '密码至少 8 位、最多 128 位';
    return;
  }
  $('pw-save').disabled = true;
  $('pw-err').textContent = '';
  const who = pwTarget.username;
  try {
    const res = await fetch('/api/admin/users/' + encodeURIComponent(pwTarget.id), {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: pw }),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      $('pw-err').textContent = '保存失败：' + (e.error || res.status);
      return;
    }
    closePwModal();
    tip('「' + who + '」的密码已重置，旧密码立即失效。请把新密码发给对方自己留存。', 'ok');
  } catch (e) {
    $('pw-err').textContent = '网络错误，稍后再试';
  } finally {
    $('pw-save').disabled = false;
  }
}

/* ---- 限额弹窗 ---- */
/*
 * 给某个账号设「累计花费上限」（美元）。跟重置密码弹窗同一套路：
 *   - 已用金额只读展示，是统计出来的，不是可填字段；
 *   - 只有限额能改：填正数 = 设成额度，**留空 = 0 = 不给用**（2026-12-01 起没有「不限」了）；
 *   - 走的接口是 PATCH /api/admin/users/<id>，body 里只有 { limit_usd }。
 * 点遮罩 / Esc 关闭跟 pw-modal 共用底下那组原生监听。
 */

/** 当前正在改谁 */
let limTarget = null;

function openLimitModal(u) {
  limTarget = u;
  const lim = u.credit_limit_usd;
  $('limit-who').textContent = u.username;
  $('limit-spent').textContent = usd(u.spent_usd) + (isOver(u) ? '（已超限）' : '');
  $('limit-cur').textContent = usdLim(lim);
  // 预填当前限额，方便在它基础上微调；读不到（null）就留空，
  // 留空保存 = 设成 0（不给用），这是刻意的默认——不确定时先停住，别放钱出去。
  $('limit-input').value = (lim === null || lim === undefined) ? '' : String(lim);
  $('limit-err').textContent = '';
  $('limit-modal').style.display = 'flex';
  setTimeout(() => $('limit-input').focus(), 30);
}

function closeLimitModal() {
  limTarget = null;
  $('limit-modal').style.display = 'none';
  $('limit-input').value = '';
  $('limit-err').textContent = '';
}

/**
 * 保存限额。**输入框留空（或只填空格）= 0，也就是不给用**。
 * 这跟以前正好相反（以前留空 = 取消限额 = 不限），所以留空时要 confirm 一次，
 * 免得管理员想「清空输入框」结果把人停了 —— 虽然现在停了是安全的那一边，
 * 但让人莫名其妙调不动也是事故。
 */
async function saveLimit() {
  if (!limTarget) return;
  const raw = String($('limit-input').value || '').trim();
  const who = limTarget.username;
  let limit_usd = 0;
  if (raw !== '') {
    const v = Number(raw);
    // 跟后端 parseLimit 同一口径：非有限数、负数都不收；0 是合法的（等于一开始就停）
    if (!Number.isFinite(v) || v < 0) {
      $('limit-err').textContent = '限额要填一个大于等于 0 的数字；留空表示 0（不给用）';
      $('limit-input').focus();
      return;
    }
    limit_usd = Math.round(v * 100) / 100;
  }
  if (limit_usd === 0 &&
      !confirm('把「' + who + '」的额度设为 $0？\n\n设为 $0 后他的所有调用都会被拒绝（402），' +
               '要恢复只能再给一个大于 0 的数。')) {
    return;
  }

  // 请求期间必须有可见反馈：以前只把按钮置灰，文字不变，
  // 上游慢的时候（余额校核要查上游）人看着就是「点了没反应」。
  const btn = $('limit-save');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '保存中…';
  $('limit-err').textContent = '';
  $('limit-err').className = 'err';
  try {
    const res = await fetch('/api/admin/users/' + encodeURIComponent(limTarget.id), {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ limit_usd }),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
    if (res.status === 403) { $('limit-err').textContent = '没有权限：需要管理员账号'; return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      $('limit-err').textContent = '保存失败：' + (e.error || res.status);
      return;
    }
    const saved = await res.json().catch(() => ({}));
    closeLimitModal();
    await loadUsers();
    if (saved.allocation_warning) {
      // 后端没拿到余额，放行了但提醒一句：这个限额没做总额校核，管理员自己心里有数
      tip('已把「' + who + '」的限额设为 ' + usdLim(limit_usd) + '。' + saved.allocation_warning, 'err');
    } else {
      tip(limit_usd === 0
        ? '已把「' + who + '」的额度设为 $0，他现在调不动了（所有调用 402）。'
        : '已把「' + who + '」的限额设为 ' + usdLim(limit_usd) + '（统计名下所有密钥的累计总花费，超了暂停服务）。',
        'ok');
    }
  } catch (e) {
    $('limit-err').textContent = '网络错误，稍后再试';
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

/**
 * 初始化入口。
 *
 * 为什么不再直接监听 DOMContentLoaded：
 * 这段脚本是用 script dangerouslySetInnerHTML 注入的，注入时机受 React 水合影响，
 * 某些浏览器 / 缓存场景下脚本执行时 DOMContentLoaded 已经烧过去了，整段绑定就静默不生效
 * ——而且不报错，非常难查。改成「先判 readyState」：
 * 已经 interactive / complete 就立刻跑，还在 loading 才挂监听，同时兜一层 window.load，
 * 用 booted 去重保证只跑一遍。代价为零，收益是 init 一定跑得到。
 */
let booted = false;
function boot() {
  if (booted) return;
  booted = true;
  document.removeEventListener('DOMContentLoaded', boot);
  window.removeEventListener('load', boot);
  init();
}

function init() {
  loadSettings();

  /* ---- 上游账单 ---- */
  loadBilling(false);
  $('bill-refresh').addEventListener('click', refreshBilling);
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

  $('save-key').addEventListener('click', save);
  $('clear-key').addEventListener('click', () => clearField('aihubmix_api_key', '上游密钥'));

  /* ---- 请求头 ---- */
  $('hdr-add').addEventListener('click', () => {
    if (hdrRows.length >= 20) { tip('最多 20 条', 'err'); return; }
    hdrRows.push({ id: ++hdrSeq, name: '', preview: '', value: '', saved: false });
    renderHeaders();
    // 焦点落到新加那行的头名框
    const rows = document.querySelectorAll('#hdr-list .hdr-row');
    const lastRow = rows[rows.length - 1];
    if (lastRow) lastRow.querySelector('.hdr-name').focus();
  });
  $('save-hdr').addEventListener('click', saveHeaders);
  $('clear-hdr').addEventListener('click', clearAllHeaders);
  // 请求头列表里回车 = 保存（省得去点按钮）
  $('hdr-list').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveHeaders(); }
  });

  // 上游密钥输入框：回车直接保存
  $('f-key').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); save(); }
  });

  /* ---- 用户管理 ---- */
  // 用户搜索：边打字边筛（跟 pricing 页的模型搜索一样）。
  // Esc 清空并恢复全部——手机上 type=search 自带的叉在某些浏览器不出现，留个键盘退路。
  //
  // 2026-12-01 修：用户反馈「搜索框打了字、计数变了、列表却没筛」。
  // 计数能变，说明 init() 确实跑起来了，问题出在「筛完没重渲染」这条路上——
  // 现在 input 和 change 都绑上，并且只调 renderUsers()，中间不做别的判断。
  // 初始化不再依赖 DOMContentLoaded（见下面 boot() 的注释），避免脚本注入时序出岔子。
  const us = $('usearch');
  if (us) {
    us.addEventListener('input', () => { renderUsers(); });
    us.addEventListener('change', () => { renderUsers(); });
    us.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { us.value = ''; renderUsers(); }
    });
  }
  // 随机生成：只填输入框，不发请求（见 fillRandom 注释）
  $('nu-rand').addEventListener('click', () => fillRandom('nu-pw'));
  $('nu-create').addEventListener('click', createUser);
  $('nu-pw').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); createUser(); }
  });
  $('nu-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('nu-pw').focus(); }
  });

  // 重置密码弹窗
  $('pw-rand').addEventListener('click', () => fillRandom('pw-new'));
  $('pw-save').addEventListener('click', savePw);
  $('pw-cancel').addEventListener('click', closePwModal);
  $('pw-new').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); savePw(); }
  });
  // 点遮罩空白处 / Esc 关闭（原生监听，不依赖合成事件）
  document.addEventListener('click', (e) => {
    const t = e.target;
    if (t && t.dataset && t.dataset.close === '1') {
      if (t.id === 'pw-modal') closePwModal();
      else if (t.id === 'limit-modal') closeLimitModal();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if ($('pw-modal').style.display !== 'none') closePwModal();
    else if ($('limit-modal').style.display !== 'none') closeLimitModal();
  });

  // 限额弹窗
  $('limit-save').addEventListener('click', saveLimit);
  $('limit-cancel').addEventListener('click', closeLimitModal);
  // 回车 = 保存（留空的二次确认会拦住误触）
  $('limit-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveLimit(); }
  });

  loadUsers();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
  // 兜底：内联脚本注入得晚、DOMContentLoaded 已经错过时，靠 load 再拉一次（booted 保证只跑一遍）
  window.addEventListener('load', boot);
} else {
  // 文档已经解析完（interactive / complete）：立刻初始化，不等任何事件
  boot();
}
`;
