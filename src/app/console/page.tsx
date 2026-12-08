import { redirect } from "next/navigation";
import { requireUser } from "@/lib/session";
import ToastBridge from "../_components/ToastBridge";
import { TOAST_HELPER_JS } from "../_components/toastHelper";

/**
 * 控制台：API 密钥管理。
 *
 * 沿用 dashboard/calls 的写法：服务端组件只做「壳 + 内联脚本」，数据全部由
 * 浏览器 fetch 后端接口拿，避免服务端组件再去调自己的 API。
 *
 * 和别的页面不同，这里的样式是**内联写在本文件里**的，没有往
 * dashboard/styles.ts 末尾追加——那个文件同时有好几个人在改，
 * 追加段容易互相覆盖。
 *
 * 提示统一走顶部 toast（toastify-js，见 _components/ToastBridge.tsx）：
 * 本页有「新建 / 弹窗」这类流程，以前的 .toast / #err 提示条写在文档流里，
 * 模态遮罩一开就被压在下面，用户根本看不到失败原因；改成浮层后一定盖在遮罩之上。
 */
export const metadata = { title: "控制台 · olysad-relay" };
export const dynamic = "force-dynamic";

/**
 * 密钥上限的兜底值。真正的上限从 GET /api/keys 的 limit 字段读（后端触发器说了算），
 * 这里只在首屏还没拿到数据时显示用。
 */
const KEY_LIMIT_DEFAULT = 5;
/** 名称最长字数，和后端（src/lib/keys.ts 的 trim + 60 字限制）保持一致 */
const NAME_MAX = 60;

const css = `
/* ---- 基础（与 dashboard/styles.ts 同款，只取本页用得到的部分，避免依赖别人的文件） ---- */
* { box-sizing: border-box; }
body { font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
       margin: 0; padding: 32px 20px; background: #fafbfc; color: #1f2328; }
main { max-width: 960px; margin: 0 auto; }
h1 { font-size: 22px; margin: 0 0 4px; }
h2 { font-size: 15px; margin: 0 0 14px; }
.sub { color: #656d76; font-size: 13px; margin: 0 0 20px; }
.head { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
.head .acts { display: flex; gap: 8px; align-items: center; flex: none; }
.ghost { border: 1px solid #d8dee4; background: #fff; border-radius: 6px;
         padding: 5px 12px; font-size: 13px; cursor: pointer; color: #57606a; }
.ghost:hover:not(:disabled) { background: #f3f4f6; }
.ghost:disabled { opacity: .5; cursor: default; }
a.ghost { display: inline-block; text-decoration: none; line-height: 1.4; }
.primary { background: #1f2328; color: #fff; border: 0; border-radius: 6px;
           padding: 7px 14px; font-size: 13px; cursor: pointer; }
.primary:hover:not(:disabled) { background: #30363d; }
.primary:disabled { background: #c4ccd4; cursor: default; }
button:disabled { cursor: default; }
section { background: #fff; border: 1px solid #d8dee4; border-radius: 8px; padding: 18px 20px; margin-bottom: 20px; }
table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
th { text-align: left; color: #656d76; font-weight: 500; border-bottom: 1px solid #d8dee4; padding: 6px 8px; }
td { padding: 8px; border-bottom: 1px solid #f0f2f4; vertical-align: middle; }
tr:last-child td { border-bottom: 0; }
.mono { font-family: ui-monospace, Menlo, monospace; }
.ok { color: #1a7f37; }
.dim { color: #8b949e; font-size: 13px; }
.hint { color: #8b949e; font-size: 12px; margin: 0; }
.link { border: 0; background: none; color: #0969da; font-size: 12px; cursor: pointer; padding: 2px 6px; }
.link:hover { text-decoration: underline; }
.del { border: 0; background: none; color: #cf222e; font-size: 12px; cursor: pointer; padding: 2px 6px; }
.del:hover { text-decoration: underline; }
.rowacts { white-space: nowrap; text-align: right; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; margin-bottom: 24px; }
.card { background: #fff; border: 1px solid #d8dee4; border-radius: 8px; padding: 14px 16px; }
.card .lbl { font-size: 12px; color: #656d76; }
.card .val { font-size: 22px; font-weight: 600; margin-top: 4px; }

/* ---- 配额卡：未满 / 已满 两种状态一眼能分清 ---- */
.quota { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap;
         background: #fff; border: 1px solid #d8dee4; border-radius: 8px;
         padding: 14px 16px; margin-bottom: 20px; }
.quota .qlbl { font-size: 12px; color: #656d76; }
.quota .qval { font-size: 22px; font-weight: 600; margin-top: 2px; font-variant-numeric: tabular-nums; }
.quota .qval .qmax { font-size: 14px; color: #8b949e; font-weight: 500; }
.quota .qright { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.quota .qmsg { font-size: 12.5px; }
.quota.full { border-color: #f0b8b3; background: #fff8f7; }
.quota.full .qmsg { color: #cf222e; }

/* ---- 提示统一走顶部 toast（toastify-js，见 ToastBridge.tsx） ----
 * 以前这里有两块文档流提示条（.toast / #err），模态遮罩（z-index: 50）一开
 * 就把它们盖住，失败原因用户看不见。现在全部归一化到顶部浮层，
 * 不再往页面里插提示 DOM。 */

/* ---- 列表 ---- */
.keyname { font-weight: 500; }
.kmask { font-size: 12.5px; color: #57606a; letter-spacing: .2px; }

/* 状态徽标：绿=启用，灰=停用 */
.st { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; font-weight: 600; }
.st::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: #1a7f37; flex: none; }
.st.off { color: #8b949e; }
.st.off::before { background: #afb8c1; }
/* 停用：整行压暗，名称加删除线感（只灰化名称，掩码和按钮保持清楚） */
tr.off .keyname { color: #8b949e; }
tr.off .kmask { color: #a5adb6; }

/* 删除二次确认：行内展开的一条红底提示，比 window.confirm 更清楚「删了会怎样」 */
.confirmbar { display: none; }
tr.confirming td { background: #fff8f7; border-bottom-color: #f0b8b3; }
tr.confirming .confirmbar { display: block; margin-top: 6px; }
.confirmbar .cmsg { font-size: 12px; color: #7a271a; margin-bottom: 6px; }
.confirmbar .cbtns { display: flex; gap: 8px; flex-wrap: wrap; }
.confirmbar .cok { border: 0; background: #cf222e; color: #fff; border-radius: 6px;
                   padding: 5px 12px; font-size: 12px; cursor: pointer; }
.confirmbar .cok:hover:not(:disabled) { background: #a40e26; }
.confirmbar .cok:disabled { opacity: .6; }

/* ---- 窄屏：宽屏用表格，窄屏换成可展开的卡片列表 ---- */
.keylist-mobile { display: none; }
.krow { border-bottom: 1px solid #f0f2f4; }
.krow:last-child { border-bottom: 0; }
.kmain { display: flex; align-items: center; gap: 8px; padding: 10px 2px; }
.kleft { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.kleft .kn { font-size: 13.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kleft .km { font-size: 12px; color: #57606a; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kright { display: flex; flex-direction: column; align-items: flex-end; gap: 3px; flex: none; }
.rbtn { flex: none; width: 30px; height: 26px; line-height: 1; padding: 0;
        border: 1px solid #d8dee4; background: #fff; border-radius: 6px;
        color: #57606a; font-size: 14px; cursor: pointer; }
.rbtn:hover { background: #f3f4f6; }
.rbtn[aria-expanded="true"] { background: #f3f4f6; border-color: #b9c0c8; }
/* 0fr -> 1fr 的高度过渡：内容多高都能自然展开 */
.kdetail { display: grid; grid-template-rows: 0fr; transition: grid-template-rows .25s ease; }
.krow.open .kdetail { grid-template-rows: 1fr; }
.kinner { overflow: hidden; }
.kinner > div { display: flex; gap: 10px; padding: 2px 2px 4px; font-size: 12px; }
.kinner span { color: #8b949e; min-width: 56px; flex: none; }
.kinner code { font-family: ui-monospace, Menlo, monospace; word-break: break-all; }
.kacts { display: flex; gap: 4px; padding: 2px 0 10px; flex-wrap: wrap; }

@media (max-width: 700px) {
  .keylist-wide { display: none; }
  .keylist-mobile { display: block; }
}
@media (max-width: 520px) {
  body { padding: 20px 12px; }
  section { padding: 14px 14px; }
  .quota { flex-direction: column; align-items: stretch; }
  .quota .qright { justify-content: space-between; }
  .quota .qright .primary { flex: 1; padding: 9px 14px; }
  .head { flex-wrap: wrap; }
}

/* ---- 模态框（新建 + 明文只显示一次） ---- */
.modal-mask { display: none; position: fixed; inset: 0; background: rgba(31, 35, 40, .45);
              z-index: 50; align-items: center; justify-content: center; padding: 16px; }
.modal-mask.open { display: flex; }
.modal { background: #fff; border-radius: 10px; width: 100%; max-width: 460px;
         padding: 20px 20px 16px; box-shadow: 0 8px 32px rgba(31, 35, 40, .24); }
.modal h3 { font-size: 16px; margin: 0 0 4px; }
.modal .mdesc { font-size: 12.5px; color: #656d76; margin: 0 0 16px; }
.modal label { display: block; font-size: 12px; color: #656d76; margin-bottom: 6px; }
.modal input[type="text"] { width: 100%; border: 1px solid #d8dee4; border-radius: 6px;
                             padding: 9px 12px; font-size: 14px; margin-bottom: 4px; }
.modal input[type="text"]:focus { outline: 2px solid #4a7dff; outline-offset: -1px; border-color: transparent; }
.modal .merr { color: #cf222e; font-size: 12.5px; min-height: 18px; margin: 4px 0 10px; }
.modal .macts { display: flex; justify-content: flex-end; gap: 8px; }
.modal .macts .primary { padding: 8px 16px; font-size: 13px; }
.modal .macts .ghost { padding: 7px 14px; font-size: 13px; }

/* 明文展示：警告条最显眼，密钥本体用大号等宽字，复制按钮占满一行方便拇指点 */
.warn { display: flex; gap: 8px; align-items: flex-start; background: #fff8e1;
        border: 1px solid #f0d58c; border-radius: 6px; padding: 9px 12px;
        font-size: 12.5px; color: #7a5b00; line-height: 1.5; margin-bottom: 14px; }
.warn b { color: #5c3d00; }
.secret { font-family: ui-monospace, Menlo, monospace; font-size: 13px; line-height: 1.6;
          background: #f6f8fa; border: 1px solid #d8dee4; border-radius: 6px;
          padding: 10px 12px; word-break: break-all; user-select: all; margin-bottom: 10px; }
.secret.plain { margin-bottom: 14px; }
.copyrow { display: flex; gap: 8px; margin-bottom: 4px; }
.copyrow .primary { flex: 1; padding: 9px 14px; }
.copyrow .ghost { flex: none; }
.copyok { color: #1a7f37; font-size: 12.5px; min-height: 18px; margin: 2px 0 10px; }
.copyok.bad { color: #cf222e; }
`;

const script = `
${TOAST_HELPER_JS}
const $ = (id) => document.getElementById(id);
/** 密钥上限：以 GET /api/keys 返回的 limit 为准，拿不到才用兜底值 */
let LIMIT = ${KEY_LIMIT_DEFAULT};
/** 名称最长字数（页面顶部的 TS 常量插值进来，跟 JSX 的 maxLength 用同一个数） */
const NAME_MAX = ${NAME_MAX};

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

/** 当前列表数据（原样保留后端返回的，不在这里改字段） */
let rows = [];
/** 正在行内等二次确认删除的密钥 id（null = 没有） */
let confirming = null;
/** 上一次聚焦的元素：模态框关掉后把焦点还回去，键盘用户不丢位置 */
let lastFocus = null;
/** 模态框当前处于 'create' 还是 'secret' 阶段 */
let modalStage = null;

/* ---------------- 工具 ---------------- */

/** 时间：今天只显示时分，今年显示 M/D HH:MM，更早带年份。无效值显示 — */
function when(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const now = new Date();
  const hhmm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) return '今天 ' + hhmm;
  const md = (d.getMonth() + 1) + '/' + d.getDate();
  if (d.getFullYear() === now.getFullYear()) return md + ' ' + hhmm;
  return d.getFullYear() + '/' + md + ' ' + hhmm;
}

/** 掩码：后端直接给拼好的 masked（形如 sk-oly-abcd…wxyz），拿来就显示 */
function maskOf(k) {
  return String(k.masked || k.key_prefix || 'sk-oly••••');
}

/**
 * 401 一律当「没登录」处理，跳登录页，并带上返回地址。
 * 登录页（relay-shell 写的）支持 ?next= 时登完回到原页；不支持时它也会落到
 * /console，反正不会把用户送去别处。
 */
function toLogin() {
  location.href = '/login?next=' + encodeURIComponent('/console');
}

/* 本页原来的 toast() / showErr() 已删除：统一用宿主注入的 TOAST_HELPER_JS
 * （toast / toastErr）。原来的 #err 提示条还承担「常驻到下次操作」的语义，
 * 现在 toast 会自己消失；长期状态（加载中 / 共 N 把密钥）仍写在页面顶部的 #status 里。 */

/**
 * 统一的请求包装：返 {res, data}；401 直接跳登录，网络错误抛出去由调用方兜底。
 * 会话是 httpOnly Cookie（relay_session），同源 fetch 默认就带上，这里显式写一遍
 * 免得以后被改成跨域/换配置时丢 Cookie。
 */
async function api(url, init) {
  let res;
  try {
    res = await fetch(url, Object.assign({ credentials: 'same-origin',
      headers: { accept: 'application/json' } }, init || {}));
  } catch (e) {
    throw new Error('网络错误，检查一下连接再试');
  }
  if (res.status === 401) { toLogin(); throw new Error('需要登录'); }
  let data = {};
  try { data = await res.json(); } catch (e) { data = {}; }
  return { res, data };
}

/* ---------------- 渲染 ---------------- */

function renderQuota() {
  const n = rows.length;
  const full = n >= LIMIT;
  $('qval').textContent = String(n);
  $('qmax').textContent = ' / ' + LIMIT;
  // classList 增删（不直接覆盖 className），页面上的其它 class 不会被冲掉
  $('quota').classList.toggle('full', full);
  $('qmsg').textContent = full
    ? '已到上限 ' + LIMIT + ' 把，先删掉不用的才能新建'
    : '还能新建 ' + (LIMIT - n) + ' 把';
  // 新建按钮：满了就禁用，title 提示原因（手机上点不到 disabled 按钮，所以旁边还有文字提示）
  const openBtn = $('open-create');
  openBtn.disabled = full;
  openBtn.title = full ? '已到上限 ' + LIMIT + ' 把' : '新建密钥';
}

/** 每行的操作按钮：停用/启用 + 删除 */
function actsHtml(k) {
  const active = k.status === 'active';
  return '<button class="link" data-act="toggle" data-id="' + esc(k.id) + '">' +
    (active ? '停用' : '启用') + '</button>' +
    '<button class="del" data-act="del" data-id="' + esc(k.id) + '">删除</button>';
}

function confirmHtml(k) {
  return '<div class="confirmbar">' +
    '<div class="cmsg">删除「' + esc(k.name || maskOf(k)) + '」？<br>' +
      '这把密钥立刻失效；它之前产生的调用记录会保留，但不再归属到这把密钥。此操作不能撤销。</div>' +
    '<div class="cbtns">' +
      '<button class="cok" data-act="del-ok" data-id="' + esc(k.id) + '">确认删除</button>' +
      '<button class="ghost" data-act="del-cancel" data-id="' + esc(k.id) + '">再想想</button>' +
    '</div></div>';
}

function renderList() {
  const box = $('list');
  if (!rows.length) {
    box.innerHTML = '<p class="dim">还没有密钥。点上面的「新建密钥」生成第一把。</p>';
    return;
  }

  // 宽屏表格
  const wide =
    '<table class="keylist-wide"><tr><th>名称</th><th>密钥</th><th>状态</th>' +
    '<th>创建时间</th><th>最近使用</th><th></th></tr>' +
    rows.map(k => {
      const active = k.status === 'active';
      return '<tr class="' + (active ? '' : 'off') + (confirming === k.id ? ' confirming' : '') + '">' +
        '<td class="keyname">' + esc(k.name || '未命名') + '</td>' +
        '<td class="kmask mono">' + esc(maskOf(k)) + '</td>' +
        '<td><span class="st' + (active ? '' : ' off') + '">' + (active ? '启用' : '停用') + '</span></td>' +
        '<td class="dim">' + esc(when(k.created_at)) + '</td>' +
        '<td class="dim">' + esc(k.last_used_at ? when(k.last_used_at) : '从未使用') + '</td>' +
        '<td class="rowacts">' + actsHtml(k) + confirmHtml(k) + '</td>' +
        '</tr>';
    }).join('') + '</table>';

  // 窄屏：名称 + 掩码 + 状态一行，点 ⋯ 展开看时间和操作按钮
  const mobile = '<div class="keylist-mobile">' + rows.map(k => {
    const active = k.status === 'active';
    return '<div class="krow' + (active ? '' : ' off') + (confirming === k.id ? ' confirming' : '') + '">' +
      '<div class="kmain">' +
        '<div class="kleft">' +
          '<div class="kn">' + esc(k.name || '未命名') + '</div>' +
          '<div class="km mono">' + esc(maskOf(k)) + '</div>' +
        '</div>' +
        '<div class="kright">' +
          '<span class="st' + (active ? '' : ' off') + '">' + (active ? '启用' : '停用') + '</span>' +
        '</div>' +
        '<button class="rbtn" data-act="expand" aria-expanded="false" aria-label="展开详情和操作">⋯</button>' +
      '</div>' +
      '<div class="kdetail"><div class="kinner">' +
        '<div><span>创建时间</span><code>' + esc(when(k.created_at)) + '</code></div>' +
        '<div><span>最近使用</span><code>' + esc(k.last_used_at ? when(k.last_used_at) : '从未使用') + '</code></div>' +
        '<div class="kacts">' + actsHtml(k) + '</div>' +
        confirmHtml(k) +
      '</div></div>' +
    '</div>';
  }).join('') + '</div>';

  box.innerHTML = wide + mobile;
}

function render() {
  renderQuota();
  renderList();
}

/* ---------------- 数据 ---------------- */

/**
 * 拉列表。失败只弹 toast、不改变已有列表——网络抖一下不该把用户眼前的密钥清空；
 * 长期状态仍写 #status，用户随时能看见「加载失败」而不是靠一条会自动消失的提示。
 */
async function load() {
  $('status').textContent = '加载中…';
  try {
    const { res, data } = await api('/api/keys');
    if (!res.ok) {
      $('status').textContent = '加载失败';
      toastErr('密钥列表加载失败：' + (data.error || res.status));
      return;
    }
    // 接口：{ keys: ApiKey[], limit: n }
    rows = Array.isArray(data) ? data : (Array.isArray(data.keys) ? data.keys : []);
    if (Number.isFinite(Number(data.limit)) && Number(data.limit) > 0) LIMIT = Number(data.limit);
    render();
    $('status').textContent = '共 ' + rows.length + ' 把密钥 · 上限 ' + LIMIT + ' 把';
  } catch (e) {
    $('status').textContent = '加载失败';
    if (String(e && e.message) !== '需要登录') toastErr(String(e && e.message || '加载失败'));
  }
}

/* ---------------- 新建：第一步填名称 ---------------- */

function openModal(stage) {
  lastFocus = document.activeElement;
  modalStage = stage;
  $('m-create').style.display = stage === 'create' ? 'block' : 'none';
  $('m-secret').style.display = stage === 'secret' ? 'block' : 'none';
  $('modal').classList.add('open');
  document.body.style.overflow = 'hidden';
  if (stage === 'create') {
    $('m-name').value = '';
    $('m-save-err').textContent = '';
    $('m-cancel').textContent = '取消';
    // 手机上自动弹键盘能省一步；桌面端不急，用 focus 不 select 免得覆盖粘贴
    setTimeout(() => $('m-name').focus(), 30);
  } else {
    $('m-close').textContent = '我已保存';
    setTimeout(() => $('m-copy').focus(), 30);
  }
}

function closeModal() {
  // 只负责关窗和清状态；「明文弹窗要不要先确认」由调用方决定（见 canCloseModal），
  // 因为「我已保存」按钮本身就是确认，不该再弹一次。
  $('modal').classList.remove('open');
  document.body.style.overflow = '';
  $('m-name').value = '';
  $('m-plain').textContent = '';
  $('m-save-err').textContent = '';
  $('m-copy-msg').textContent = '';
  modalStage = null;
  if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus();
  lastFocus = null;
}

/**
 * 关窗前的守卫：明文弹窗一关，密钥就再也拿不回来了。
 * 所以除了「我已保存」这个明确的确认动作，点遮罩、按 Esc 这类顺手关闭都要
 * 先问一句——两条路径用同一套确认，避免「Esc 会拦、点遮罩不拦」的不一致。
 */
function canCloseModal() {
  return modalStage !== 'secret' || confirm('关掉就看不到这把密钥了，确定已经保存好了吗？');
}

/** 复制明文：优先 Clipboard API；http 环境下它会不可用，退回 execCommand */
async function copySecret() {
  const text = $('m-plain').textContent || '';
  if (!text) return;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (!ok) throw new Error('copy failed');
    }
    $('m-copy-msg').textContent = '已复制到剪贴板，可以粘贴到别处保存了';
    $('m-copy-msg').className = 'copyok';
    $('m-copy').textContent = '已复制';
  } catch (e) {
    $('m-copy-msg').textContent = '复制失败：请长按上面的密钥手动全选复制';
    $('m-copy-msg').className = 'copyok bad';
  }
}

async function createKey() {
  const name = $('m-name').value.trim();
  const errEl = $('m-save-err');
  errEl.textContent = '';
  if (!name) {
    errEl.textContent = '给它起个名字，方便以后认出是哪把密钥';
    $('m-name').focus();
    return;
  }
  if (name.length > NAME_MAX) {
    errEl.textContent = '名称最多 ' + NAME_MAX + ' 个字';
    $('m-name').focus();
    return;
  }
  const btn = $('m-save');
  btn.disabled = true;
  btn.textContent = '创建中…';
  try {
    const { res, data } = await api('/api/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: name }),
    });
    // 接口：201 { key: ApiKey, plaintext: string }，明文在顶层、只此一次
    const plain = data.plaintext;
    if (!res.ok || !plain) {
      // 429 = 到上限：后端给了中文话术，原样显示
      errEl.textContent = data.error || ('创建失败（' + res.status + '）');
      // 到上限说明本地列表过期了，顺手拉一次让按钮正确变灰
      if (res.status === 429) load();
      return;
    }
    $('m-plain').textContent = plain;
    $('m-plain-name').textContent = name;
    $('m-copy').textContent = '复制';
    $('m-copy-msg').textContent = '';
    openModal('secret');
    // 本地先补一行占位，真正的数据随后拉一次（拿后端给的 id / 掩码 / 时间）
    load();
  } catch (e) {
    const m = String(e && e.message || '');
    if (m === '需要登录') return;
    // 「到上限」这类后端错误原样显示，比自己编一句更准确
    errEl.textContent = m || '创建失败';
  } finally {
    btn.disabled = false;
    btn.textContent = '创建';
  }
}

/* ---------------- 停用 / 启用 / 删除 ---------------- */

async function toggleStatus(id) {
  const k = rows.find(r => String(r.id) === String(id));
  if (!k) return;
  const next = k.status === 'active' ? 'disabled' : 'active';
  const label = next === 'active' ? '启用' : '停用';
  try {
    // 接口：PATCH /api/keys/<id>，id 在路径里
    const { res, data } = await api('/api/keys/' + encodeURIComponent(k.id), {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: next }),
    });
    if (!res.ok) { toastErr(label + '失败：' + (data.error || res.status)); return; }
    // 本地先改，界面立刻有反馈；再拉一次确认后端值
    rows = rows.map(r => String(r.id) === String(id) ? Object.assign({}, r, { status: next }) : r);
    confirming = null;
    render();
    toast((next === 'active' ? '已启用「' : '已停用「') + (k.name || maskOf(k)) + '」' +
      (next === 'active' ? '，可以继续用了' : '，用它发请求会被拒绝'));
    load();
  } catch (e) {
    if (String(e && e.message) !== '需要登录') toastErr(String(e && e.message || '请求失败'));
  }
}

function askDelete(id) {
  confirming = id;
  render();
  // 异步等渲染完成后再滚过去、把焦点给「再想想」（更安全的默认动作）
  requestAnimationFrame(() => {
    const row = document.querySelector('.krow.confirming, tr.confirming');
    if (!row) return;
    const bar = row.querySelector('.confirmbar');
    if (bar && bar.scrollIntoView) bar.scrollIntoView({ block: 'nearest' });
    // 窄屏要先把详情展开才看得到确认条
    const btn = row.querySelector('[data-act="del-cancel"]');
    if (btn) btn.focus();
  });
}

async function doDelete(id) {
  const k = rows.find(r => String(r.id) === String(id));
  const btn = document.querySelector('[data-act="del-ok"][data-id="' + id + '"]');
  if (btn) { btn.disabled = true; btn.textContent = '删除中…'; }
  try {
    // 接口：DELETE /api/keys/<id>
    const { res, data } = await api('/api/keys/' + encodeURIComponent(id), { method: 'DELETE' });
    if (!res.ok) {
      toastErr('删除失败：' + (data.error || res.status));
      if (btn) { btn.disabled = false; btn.textContent = '确认删除'; }
      return;
    }
    rows = rows.filter(r => String(r.id) !== String(id));
    confirming = null;
    render();
    toast('已删除「' + (k ? (k.name || maskOf(k)) : '') + '」' + (k ? '，这把密钥立刻失效' : ''));
    load();
  } catch (e) {
    if (String(e && e.message) !== '需要登录') toastErr(String(e && e.message || '请求失败'));
    if (btn) { btn.disabled = false; btn.textContent = '确认删除'; }
  }
}

/* ---------------- 退出所有设备 ---------------- */

/**
 * 把当前账号所有会话踢下线（后端顺带清 Cookie），成功后回登录页。
 * 走统一的 api() 包装：401 会被它直接送去登录页，其余失败弹提示、留在本页。
 */
async function logoutAll() {
  const btn = $('logout-all');
  btn.disabled = true;
  try {
    const { res, data } = await api('/api/auth/logout-all', { method: 'POST' });
    if (!res.ok) { toastErr('退出失败：' + (data.error || res.status)); return; }
    location.href = '/login';
  } catch (e) {
    if (String(e && e.message) !== '需要登录') toastErr(String(e && e.message || '退出失败'));
  } finally {
    btn.disabled = false;
  }
}

/* ---------------- 事件 ---------------- */

/** 列表区用事件委托，重渲染后不用重新绑 */
function bindList() {
  $('list').addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    const id = el.dataset.id;
    if (act === 'toggle') { toggleStatus(id); return; }
    if (act === 'del') {
      // 窄屏：先展开这一行，确认条才看得见
      const row = el.closest('.krow');
      if (row) {
        row.classList.add('open');
        const exp = row.querySelector('[aria-expanded]');
        if (exp) exp.setAttribute('aria-expanded', 'true');
      }
      askDelete(id);
      return;
    }
    if (act === 'del-ok') { doDelete(id); return; }
    if (act === 'del-cancel') { confirming = null; render(); return; }
    if (act === 'expand') {
      const row = el.closest('.krow');
      const open = row.classList.toggle('open');
      el.setAttribute('aria-expanded', String(open));
      return;
    }
  });
}

function bindModal() {
  $('open-create').addEventListener('click', () => {
    if (rows.length >= LIMIT) return; // 按钮已禁用，这里再兜一层
    openModal('create');
  });
  $('m-cancel').addEventListener('click', closeModal);
  // 「我已保存」就是这个弹窗的确认动作，不用再问一遍
  $('m-close').addEventListener('click', closeModal);
  $('m-copy').addEventListener('click', copySecret);
  $('m-save').addEventListener('click', createKey);
  $('m-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); createKey(); }
    if (e.key === 'Escape') { e.preventDefault(); closeModal(); }
  });
  // 点遮罩（不是点里面的弹窗）关闭；和 Esc 走同一个守卫，明文弹窗先确认
  $('modal').addEventListener('click', (e) => {
    if (e.target === $('modal') && canCloseModal()) closeModal();
  });
  // Esc 关闭；明文弹窗要拦一下——关了就拿不回来了，别手滑
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !$('modal').classList.contains('open')) return;
    if (!canCloseModal()) return;
    closeModal();
  });
  // 离开页面前拦一下：明文还在屏幕上没复制走，提醒一句
  window.addEventListener('beforeunload', (e) => {
    if (modalStage === 'secret' && $('m-plain').textContent) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

document.addEventListener('DOMContentLoaded', () => {
  bindList();
  bindModal();
  $('refresh').addEventListener('click', () => load());
  $('logout-all').addEventListener('click', logoutAll);
  load();
});
`;

function ConsoleView() {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: script }} />
      {/* 提示统一走顶部 toast（toastify-js），不再往文档流里插提示条 */}
      <ToastBridge />
      <main>
        <div className="head">
          <div>
            <h1>控制台</h1>
            <p className="sub" id="status">加载中…</p>
          </div>
          <div className="acts">
            <button id="refresh" className="ghost">刷新</button>
            {/* 充值入口放在控制台：用户要加额度时先来这里找密钥，顺路就能看到订单入口 */}
            <a className="ghost" href="/orders">充值订单 →</a>
            {/* 退出所有设备：踢掉当前账号的全部会话（含本机），成功后回登录页 */}
            <button id="logout-all" className="ghost" title="让所有已登录的设备退出，需要重新登录">退出所有设备</button>
          </div>
        </div>

        {/* 配额：已创建 N / 5，到上限时整块变红并禁用新建 */}
        <div className="quota" id="quota">
          <div>
            <div className="qlbl">已创建密钥</div>
            <div className="qval">
              <span id="qval">-</span><span className="qmax" id="qmax"> / {KEY_LIMIT_DEFAULT}</span>
            </div>
          </div>
          <div className="qright">
            <span className="qmsg" id="qmsg"></span>
            <button id="open-create" className="primary">新建密钥</button>
          </div>
        </div>

        <section>
          <h2>我的密钥</h2>
          <div id="list"><p className="dim">加载中…</p></div>
          <p className="hint" style={{ marginTop: 14 }}>
            密钥明文只在创建时显示一次，之后只能看到前后几位。丢了就删掉重建一把。
          </p>
        </section>
      </main>

      {/* 模态框：先填名称，创建成功后同一个框切成「明文只显示一次」 */}
      <div className="modal-mask" id="modal" role="dialog" aria-modal="true" aria-labelledby="m-title">
        <div className="modal">
          {/* 第一步：填名称 */}
          <div id="m-create" style={{ display: "none" }}>
            <h3 id="m-title">新建密钥</h3>
            <p className="mdesc">给这把密钥起个名字，方便以后在用量里认出它。</p>
            <label htmlFor="m-name">名称</label>
            <input id="m-name" type="text" maxLength={NAME_MAX} placeholder="例如：手机端 / 测试脚本" autoComplete="off" />
            <p className="merr" id="m-save-err"></p>
            <div className="macts">
              <button className="ghost" id="m-cancel">取消</button>
              <button className="primary" id="m-save">创建</button>
            </div>
          </div>

          {/* 第二步：明文只显示一次 */}
          <div id="m-secret" style={{ display: "none" }}>
            <h3>密钥已创建</h3>
            <p className="mdesc">名称：<b id="m-plain-name"></b></p>
            <div className="warn">
              <span aria-hidden="true">⚠️</span>
              <span>
                <b>关掉这个窗口就看不到了。</b>
                密钥明文只显示这一次，刷新或离开本页后也无法再查看。
                请现在复制好，存到安全的地方（比如密码管理器）。
              </span>
            </div>
            <div className="secret plain" id="m-plain"></div>
            <div className="copyrow">
              <button className="primary" id="m-copy">复制</button>
            </div>
            <p className="copyok" id="m-copy-msg"></p>
            <div className="macts">
              <button className="ghost" id="m-close">我已保存</button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

export default async function ConsolePage() {
  const me = await requireUser();
  // 和 dashboard / orders / chat / admin 一样在服务端拦：未登录直接跳登录页，
  // 别先把整页壳（密钥管理、配额、退出所有设备这些功能文案）端出去，再靠
  // 下面脚本 api() 收到 401 才 toLogin() —— 那等于任何人都能把这页抓下来看。
  // 脚本里的 401 分支仍然保留：它管的是「页面打开后会话过期」这另一种情况。
  if (!me) redirect("/login?next=%2Fconsole");
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: css }} />
      <ConsoleView />
    </>
  );
}
