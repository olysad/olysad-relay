/**
 * 用量信息页的浏览器脚本：独立成模块，前后端都能 import。
 *
 * 为什么不直接写在 page.tsx 的模板字符串里：这里全是浏览器脚本，里面到处是反引号和 ${}，
 * 塞进模板字符串要一层层转义，改一次错一次。这里直接写原始源码，再用 String.raw 转成字符串。
 *
 * 注意：本文件正文里不能出现反引号，也不能出现 "${"（会被当成插值）。
 *
 * 页面顶部只有一块：#quota-*，「自己的额度」（限额 / 已用 / 余额），数据来自 /api/me/quota。
 * 管理员也一样——上游全站账单已整个搬到 /admin，这个页面不再请求 /api/billing。
 */
import { TOAST_HELPER_JS } from "../_components/toastHelper";

export const BODY = String.raw`
${TOAST_HELPER_JS}
const $ = (id) => document.getElementById(id);
/** 当前选中的统计周期（天）。点「刷新」时按这个周期重新拉，不会被重置回 7 天 */
let currentDays = 7;
/** 统计是否成功渲染过一次：决定失败时「清空成失败态」还是「保留上次数据 + 顶部报错」 */
let statsLoaded = false;
/**
 * 连续失败期间只弹一次 toast：切周期、换密钥、点刷新都可能反复打同一个失败的接口，
 * 每次都弹会把屏幕刷满；成功一次后重置，下次真失败再提醒。
 */
let statsFailToasted = false;
/** 额度块的连续失败同样只 toast 一次；额度是局部信息，内联提示才是主要反馈 */
let quotaFailToasted = false;
/** 当前筛选的密钥 id；null = 全部密钥。来源是地址栏 ?key_id=，由 KeyFilter 维护 */
const keyId = () => {
  const raw = new URLSearchParams(location.search).get('key_id');
  const n = Number(raw);
  return raw && Number.isFinite(n) && n > 0 ? String(n) : null;
};
/**
 * 「只看网页版」：地址栏 ?source=web（KeyFilter 的「网页版（无密钥）」那一项）。
 * 网页版记录 key_id 恒为 null，用 ?key_id= 是筛不出来的，后端把它翻译成 key_id is null。
 * 与 key_id 互斥：两个都在时**只发 key_id**（老链接 / 手改地址栏的兜底），
 * 免得把必然 400 的组合发出去、把整页统计打成失败态。
 */
const isWebSource = () => !keyId() && new URLSearchParams(location.search).get('source') === 'web';
/**
 * 列表行要显示「是哪把密钥调的」时用的短标签。
 * key_prefix 为空 = 没带密钥的调用（网页版）。这里**返回空串**，由调用方显示空白占位，
 * 真正的「网页版」标签在调用方按 key_prefix 为空判断后渲染（见 keyCell / keyName）。
 */
const keyTag = (r) => r.key_prefix ? '<span class="keytag" title="' + r.key_prefix + '">' + String(r.key_prefix).replace('sk-oly-', '') + '</span>' : '';
/** 密钥列（表格）：没有前缀就是网页版，显示成标签而不是留白——白让人以为数据缺了 */
const keyCell = (r) => keyTag(r) || '<span class="keytag web">网页版</span>';
/** 密钥名（窄屏详情 / 展开行）：同理，空前缀显示「网页版」 */
const keyName = (r) => (r.key_prefix ? esc(r.key_prefix) : '<span class="keytag web">网页版</span>');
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
/** 转义：拼 HTML 时所有来自接口的字符串都要过一遍 */
const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
/** 账单金额显示：两位小数到四位之间（和 /admin 一致） */
const usd = (n) => n === null || n === undefined ? '—'
  : '$' + Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const fmt = (n) => n >= 1e6 ? (n/1e6).toFixed(2)+'M' : n >= 1e3 ? (n/1e3).toFixed(1)+'k' : String(n);
/**
 * 耗时显示。**不要拿 fmt() 来做这件事**（2026-12 真实踩过）：
 * fmt 是给 token / 次数用的千位缩写，拿它格式化毫秒会拼出 "9.1kms" 这种
 * 根本不存在的单位（9120ms → "9.1k" + "ms"）。
 *
 * 规则：不到 1 秒按毫秒显示；1 秒以上换成秒，带一位小数。
 * 与下面明细表的「耗时」列共用，两处口径必须一致。
 */
const dur = (ms) => {
  if (ms === null || ms === undefined) return '—';
  const n = Number(ms);
  if (!Number.isFinite(n)) return '—';
  return n >= 1000 ? (n / 1000).toFixed(1) + 's' : Math.round(n) + 'ms';
};
/** 花费卡片的标题跟着统计周期变：1 天 / 7 天 / 30 天（一个月） */
const costLabel = (days) => days === 1 ? '今日花费（估算）' : '最近 ' + days + ' 天花费（估算）';

/**
 * 统计加载失败：顶部 #status 说原因，数据区 #load-error 给下一步，再弹一次 toast。
 *
 * 为什么不能只改 #status：以前失败后卡片还是「-」、最近调用还是「加载中…」，
 * 用户分不清是「还在加载」还是「已经失败」，只能干等。所以首次失败必须把数据区
 * 换成明确的失败态；已经有过成功数据时只挂横幅、保留旧数字——把用户刚看到的
 * 内容擦掉比留着旧数据更让人困惑。
 */
function statsError(msg) {
  $('status').textContent = '加载失败：' + msg;
  const banner = $('load-error');
  if (banner) {
    banner.textContent = '加载失败：' + msg + '。请点右上「刷新」重试。';
    banner.hidden = false;
  }
  if (!statsLoaded) {
    $('recent').innerHTML = '<p class="dim">加载失败，点右上「刷新」重试。</p>';
  }
  if (!statsFailToasted) {
    statsFailToasted = true;
    toastErr('统计加载失败：' + msg + '，点右上「刷新」重试');
  }
}

async function load(days) {
  // 记住当前周期，「刷新」按钮按这个周期重新拉
  currentDays = days;
  const k = keyId();
  const params = new URLSearchParams();
  params.set('days', String(days));
  if (k) params.set('key_id', k);
  else if (isWebSource()) params.set('source', 'web');
  let res;
  try {
    res = await fetch('/api/stats?' + params.toString());
  } catch {
    // 断网/服务没起来时 fetch 直接 reject。以前这里没人接，页面永远停在「加载中…」
    statsError('网络错误，请检查网络后重试');
    return;
  }
  if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search); return; }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    statsError(err.error || ('HTTP ' + res.status));
    return;
  }
  const s = await res.json();
  // 成功：收起失败横幅，并允许下一次失败重新弹提示
  statsLoaded = true;
  statsFailToasted = false;
  const banner = $('load-error');
  if (banner) banner.hidden = true;

  // 图表和表格都由 React 组件渲染，这里只派发数据
  window.dispatchEvent(new CustomEvent('relay:stats', { detail: s }));

  $('status').textContent = '统计周期：最近 ' + days + ' 天';
  $('calls').textContent = fmt(s.total_calls);
  $('ptok').textContent = fmt(s.total_prompt_tokens);
  $('ctok').textContent = fmt(s.total_completion_tokens);
  // 平均耗时用 dur() 而不是 fmt()+ 'ms'：后者会变成 "9.1kms" 这种假单位
  $('dur').textContent = dur(s.avg_duration_ms);
  // 「花费（估算）」跟着 1/7/30 天周期走，跟同一排的调用次数、tokens 是同一个口径；
  // 标题里的周期数字和待定计数一起换，免得用户以为数字没变
  $('cost-lbl').textContent = costLabel(days);
  $('cost').textContent = money(s.total_cost_usd) + (s.cost_pending ? ' +' + s.cost_pending + ' 待定' : '');
  $('errs').textContent = fmt(s.error_calls);

  $('recent').innerHTML = s.recent.length
    ? '<table class="wide-only"><tr><th>时间</th><th>IP</th><th>模型</th><th>密钥</th><th>状态</th><th>tokens</th><th>耗时</th><th>金额</th></tr>' +
      s.recent.map(r => '<tr><td>' + new Date(r.created_at).toLocaleString('zh-CN') + '</td><td class="mono">' +
        esc(r.client_ip || '-') + '</td><td>' + esc(r.model || '-') + '</td><td>' + keyCell(r) + '</td><td class="' + (r.status >= 400 ? 'bad' : 'ok') + '">' +
        r.status + '</td><td>' + (r.total_tokens ?? '-') + '</td><td>' + dur(r.duration_ms) + '</td><td class="mono">' +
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
            '<div><span>密钥</span><code>' + keyName(r) + '</code></div>' +
            '<div><span>tokens</span><b>' + (r.total_tokens ?? '-') + '</b></div>' +
            '<div><span>耗时</span><b>' + dur(r.duration_ms) + '</b></div>' +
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

/* ---------------- 我的额度（普通用户） ---------------- */

/**
 * 渲染自己的限额 / 已用 / 余额 + 进度条。数据来自 /api/me/quota。
 *
 * 显示规则（2026-12-01 起没有「不限」了）：
 *   - percent 为 null（限额是 0）→ 进度条不显示，提示行直接说「没有可用额度」；
 *   - 到顶 / 超额（over）→ 进度条变红、余额标红，底下加一句提示。
 */
function renderQuota(q) {
  $('quota-limit').textContent = usd(q.limit);
  $('quota-spent').textContent = usd(q.spent);
  // 余额可以是负数（超支了一点），照实显示，别兜成 0 让人以为还差多少
  $('quota-remain').textContent = usd(q.remaining);
  $('quota-remain').className = 'val' + (q.over ? ' warn' : '');

  const wrap = $('quota-bar-wrap');
  if (q.percent === null) {
    wrap.style.display = 'none';
  } else {
    wrap.style.display = 'block';
    wrap.classList.toggle('qbar-full', q.over);
    $('quota-bar').style.width = q.percent + '%';
  }

  if (q.over) {
    // 限额 0（还没分配额度）和「额度花完了」是两件事，说法要分开，
    // 否则新用户看到「已用完」会以为是自己花超了。
    $('quota-note').textContent = q.limit === 0
      ? '这个账号还没有分配可用额度（限额 $0），现在发起调用都会被拒绝。请联系管理员分配额度。'
      : '已用完限额：再发起新的调用会被拒绝，请联系管理员调整限额。';
    $('quota-note').className = 'note';
  } else {
    // 有限额但没到顶：把「用了几成」说清楚，百分比那句单独拼，免得限额算出 null 时留个空洞
    const pct = q.percent === null ? '' : '已用约 ' + q.percent + '%，';
    $('quota-note').textContent = '累计口径：本账号所有密钥加起来花掉的金额，不按天清零。' +
      pct + '允许最后一笔略微超额。';
    $('quota-note').className = 'hint';
  }
}

/** 拉自己的额度。失败只影响这一块：内联提示 + 一次 toast，不动下面的统计 */
async function loadQuota() {
  try {
    const res = await fetch('/api/me/quota', { cache: 'no-store' });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      quotaError('额度加载失败：' + (e.error || res.status));
      return;
    }
    renderQuota(await res.json());
    // 成功后允许下一次失败再提示
    quotaFailToasted = false;
  } catch {
    quotaError('额度加载失败：网络错误');
  }
}

/**
 * 额度加载失败的处理。
 *
 * 为什么 #quota-note 的内联提示继续保留：额度只是页面局部信息，失败不影响统计和最近调用，
 * 用一整块错误页去盖住已经拿到的数据反而更糟。但内联提示藏在页面中段、容易被忽略
 * （尤其是刷新后没有任何视觉变化），所以再补一次顶部 toast；连续失败只弹一次，别刷屏。
 */
function quotaError(msg) {
  $('quota-note').textContent = msg;
  $('quota-note').className = 'hint';
  if (!quotaFailToasted) {
    quotaFailToasted = true;
    toastErr(msg + '（只影响本块额度信息，点右上「刷新」可重试）');
  }
}

/* ---------------- 账单 ---------------- */
/*
 * 2026-12 归一化：这个页面**只管自己的额度**，#quota-* 那一套。
 *
 * 上游全站账单（#bill-*、/api/billing）从这里整个删掉了，改由 /admin 的
 * 「上游账单」Tab 负责。以前靠「DOM 在不在」判断跑哪一半，现在只有一半，
 * 也就不存在「管理员看到别人的钱」这条路了——页面上连请求代码都没有。
 */
function initBill() {
  if ($('quota-limit')) loadQuota();
}

/* ---------------- 刷新 ---------------- */

/**
 * 「刷新」按钮：重新拉统计、最近调用和自己的额度（管理员顺便重拉全站账单）。
 *
 * 复用 load / loadQuota 两处各自的逻辑，按钮只管禁用和文案。
 */
async function refreshAll() {
  const btn = $('refresh');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '刷新中…';
  try {
    await load(currentDays);
    if ($('quota-limit')) await loadQuota();
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  load(7);
  initBill();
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

  $('refresh').addEventListener('click', refreshAll);
});
`;
