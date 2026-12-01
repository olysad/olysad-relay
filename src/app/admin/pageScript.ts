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
  const bh = s.billing_header || {};
  const ci = s.charge_initial || {};

  $('cur-key').innerHTML = stateHtml(uk, '上游用量、账单金额都查不到');
  $('cur-key-at').textContent = atText(uk);

  $('cur-hdr').innerHTML = stateHtml(bh, '不发送额外请求头');
  $('cur-hdr-at').textContent = atText(bh);

  // 初始充值额：没设置时留空，占位符给提示；记下已保存值，用来判断有没有改动
  const ciVal = ci.value === null || ci.value === undefined ? '' : String(ci.value);
  $('f-initial').value = ciVal;
  $('f-initial').dataset.saved = ciVal;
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
    $('status').textContent = '';
  } catch {
    $('status').textContent = '网络错误，稍后刷新页面重试';
  }
}

const btns = ['save-key', 'save-hdr', 'save-initial', 'clear-key', 'clear-hdr'];
function setBusy(b) { btns.forEach(id => { $(id).disabled = b; }); }

/** 保存：只把「填了新内容」的字段带上；没填的不发，避免误清空 */
async function save() {
  const payload = {};
  const apiKey = $('f-key').value.trim();
  if (apiKey) payload.aihubmix_api_key = apiKey;
  const hdr = $('f-hdr').value.trim();
  if (hdr) payload.billing_header = hdr;
  const init = $('f-initial').value.trim();
  if (init !== ($('f-initial').dataset.saved || '')) payload.charge_initial = init;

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
    $('f-hdr').value = '';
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

function renderUsers() {
  const box = $('users');
  if (!box) return;
  if (!users.length) { box.innerHTML = '<p class="dim">还没有账号</p>'; return; }

  const rows = users.map(u => {
    const isMe = ME && u.username === ME;
    const badge = u.role === 'admin'
      ? '<span class="rolepill admin">管理员</span>'
      : '<span class="rolepill user">普通用户</span>';
    const roleBtn = u.role === 'admin'
      ? '<button class="link" data-act="demote" data-id="' + u.id + '">降为普通用户</button>'
      : '<button class="link" data-act="promote" data-id="' + u.id + '">设为管理员</button>';
    return '<tr>' +
      '<td>' + esc(u.username) + (isMe ? '<span class="me-tag">（你）</span>' : '') + '</td>' +
      '<td>' + badge + '</td>' +
      '<td class="dim">' + new Date(u.created_at).toLocaleString('zh-CN') + '</td>' +
      '<td>' + (u.key_count ?? 0) + '</td>' +
      '<td class="uacts">' +
        '<button class="link" data-act="reset" data-id="' + u.id + '">重置密码</button>' +
        roleBtn +
        '<button class="del" data-act="delete" data-id="' + u.id + '">删除</button>' +
      '</td>' +
    '</tr>';
  }).join('');

  box.innerHTML =
    '<table class="wide-only"><tr><th>用户名</th><th>角色</th><th>创建时间</th><th>密钥数</th><th></th></tr>' + rows + '</table>' +
    // 窄屏：一行一个账号，操作按钮换到第二行
    '<div class="recent-list">' + users.map(u => {
      const isMe = ME && u.username === ME;
      const roleBtn = u.role === 'admin'
        ? '<button class="link" data-act="demote" data-id="' + u.id + '">降为普通用户</button>'
        : '<button class="link" data-act="promote" data-id="' + u.id + '">设为管理员</button>';
      return '<div class="rrow"><div class="umain">' +
        '<div class="uname">' + esc(u.username) + (isMe ? '<span class="me-tag">（你）</span>' : '') +
          (u.role === 'admin' ? '<span class="rolepill admin">管理员</span>' : '') + '</div>' +
        '<div class="umeta">密钥 ' + (u.key_count ?? 0) + ' 把 · ' + new Date(u.created_at).toLocaleDateString('zh-CN') + '</div>' +
        '<div class="uacts">' +
          '<button class="link" data-act="reset" data-id="' + u.id + '">重置密码</button>' + roleBtn +
          '<button class="del" data-act="delete" data-id="' + u.id + '">删除</button>' +
        '</div></div></div>';
    }).join('') + '</div>';

  document.querySelectorAll('#users [data-act]').forEach(btn => {
    btn.addEventListener('click', () => {
      const u = users.find(x => String(x.id) === String(btn.dataset.id));
      if (!u) return;
      const act = btn.dataset.act;
      if (act === 'reset') openPwModal(u);
      else if (act === 'delete') removeUser(u);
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
  } catch (e) {
    box.innerHTML = '<p class="dim">网络错误，稍后刷新页面重试</p>';
  }
}

/** 新建账号：只有点「保存」才会走到这里发请求 */
async function createUser() {
  const name = $('nu-name').value.trim();
  const pw = $('nu-pw').value;
  const role = $('nu-role').value === 'admin' ? 'admin' : 'user';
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
      body: JSON.stringify({ username: name, password: pw, role }),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      tip('创建失败：' + (e.error || res.status), 'err');
      return;
    }
    await loadUsers();
    // 建完立刻提示「把账号密码发出去」——密码只在这一刻还看得见，清空之后就再也拿不回来了
    tip('账号「' + name + '」已创建（角色：' + (role === 'admin' ? '管理员' : '普通用户') + '）。' +
        '请把账号和密码发给对方自己留存——密码不可找回，关掉这一页就看不到了。', 'ok');
    // 密码留在输入框里不清空，方便管理员复制；只有用户名清掉防手滑重复提交
    $('nu-name').value = '';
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

document.addEventListener('DOMContentLoaded', () => {
  loadSettings();

  $('save-key').addEventListener('click', save);
  $('save-hdr').addEventListener('click', save);
  $('save-initial').addEventListener('click', save);
  $('clear-key').addEventListener('click', () => clearField('aihubmix_api_key', '上游密钥'));
  $('clear-hdr').addEventListener('click', () => clearField('billing_header', '计费请求头'));

  // 两个秘密输入框：回车直接保存
  ['f-key', 'f-hdr'].forEach(id => $(id).addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); save(); }
  }));

  /* ---- 用户管理 ---- */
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
    if (t && t.dataset && t.dataset.close === '1' && t.id === 'pw-modal') closePwModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('pw-modal').style.display !== 'none') closePwModal();
  });

  loadUsers();
});
`;
