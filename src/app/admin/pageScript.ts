/**
 * 管理员设置页的浏览器脚本：独立成模块，前后端都能 import。
 *
 * 为什么单独成文件：这里全是浏览器脚本，里面到处是反引号和 ${}，
 * 塞进模板字符串要一层层转义，改一次错一次。这里直接写原始源码，再用 String.raw 转成字符串。
 *
 * 注意：本文件正文里不能出现反引号，也不能出现 "${"（会被当成插值）。
 */
import { TOAST_HELPER_JS } from "../_components/toastHelper";

export const BODY = String.raw`
${TOAST_HELPER_JS}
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

  // 单价数据源地址（收费管理 Tab）。没配过就显示默认值，并标一句「默认」
  const src = s.pricing_source || {};
  if ($('f-src') && src.url) {
    $('f-src').value = src.url;
    $('src-note').textContent = src.is_default
      ? '当前用的是默认数据源（库里没单独配过）。改完点「保存地址」才会生效。'
      : '数据源已自定义。留空保存 = 恢复默认。';
  }

  // 服务费阶梯（收费管理 Tab）。渲染成可编辑的行，改动只影响计算器，保存才落库；
  // 保存后 /orders 的报价立刻按新阶梯算（这张表就是充值链路的收费规则）
  const fee = s.service_fee || {};
  if ($('fee-tiers') && Array.isArray(fee.tiers)) {
    feeTiers = fee.tiers.map(t => ({ from: Number(t.from), rate: Number(t.rate) }));
    feeTiersDefault = Boolean(fee.is_default);
    renderFeeTiers();
  }

  // 爱发电充值（收费管理 Tab）。user_id 完整回显、token 只给打码状态
  renderAfdian();
  renderWebSearch();

  // Waffo 验签公钥（网站设置 Tab，2026-12-10 加）。
  // 只拼「已配置 / 未配置」，不回显内容；settings.waffo 缺失时按未配置显示，不抛错。
  renderWaffoKeys();

  // Waffo 收款渠道 + 出站凭据（收费管理 Tab，2026-12-10 加）。
  // 跟上面那个是两条线：那边管「付完款通知收不收得到」，这边管「用户能不能下单」。
  // syncInput=true：加载时把生效值填进两个开关；私钥框永远清空（留空 = 不修改）。
  renderWaffoChannel(true);

  // 可信客户端 IP（网站设置 Tab，2026-12-04 加）
  renderIpTrust(s.ip_trust);

  // 图片存储 Cloudflare R2（网站设置 Tab，2026-12-06 加）。
  // syncInput=true：加载时把生效值填进输入框；之后保存完也重填一遍（值就是库里的值）
  renderR2(true);

  // 告警邮件（网站设置 Tab，2026-12-10 加）。密码永远留空（回显不了明文），
  // 其余五项回显生效值；mailBaseline 在这里建立，保存时据此判断「改了什么」。
  renderMail();

  // 网页对话模型白名单（网站设置 Tab，2026-12-05 加）。
  // 注意它在 last 顶层，不在 last.settings 里（见 lib/modelWhitelist.ts 的依赖方向说明）。
  // syncInput=true：只在加载时把名单写进文本框，之后的保存 / 刷新不覆盖管理员的编辑。
  renderWebModels(last && last.web_models, true);
}

/**
 * 可信客户端 IP 块的状态渲染。
 *
 * 数据来自 settings.ip_trust（{ mode, configured, origin_key_configured }）：
 *   - mode 是**解析后的生效值**（库里没配 / 配了乱码都落到 none）；
 *   - configured 区分「没配」和「配成了 none」——后者不该提示人去配；
 *   - origin_key_configured 只有布尔，界面**绝不能**显示密钥本身或任何打码预览
 *     （见 settings.ts 的注释：泄露一点就够缩小试错空间）。
 *
 * 下拉框的 value 用「库里的原值」语义：没配过就选中空选项，避免把 none 当成
 * 「已显式配成 none」，导致保存时静默写进一个值。
 */
function renderIpTrust(info) {
  const it = info || {};
  const mode = it.mode || 'none';
  const configured = it.configured === true;
  const keyOk = it.origin_key_configured === true;

  const el = $('ip-trust-state');
  if (el) {
    // 生效模式 + 两项各自的配置状态。
    // 「没配」和「配成 none」要分开说：前者要提示去配，后者是管理员有意关掉的。
    let html = '<span class="badge ' + (mode === 'none' ? 'off-badge' : 'ok-badge') + '">' +
      esc(mode) + '</span>';
    if (!configured) {
      html += '<span class="dim">（库中没有配置，IP 桶关闭）</span>';
    }
    html += '<span class="dim">· 共享密钥：</span>' +
      (keyOk
        ? '<span class="badge ok-badge">已配置</span>'
        : '<span class="badge off-badge">未配置</span>');
    el.innerHTML = html;
  }

  // 下拉只反映「库里配过什么」；没配过就留空选项，不改动它
  const sel = $('f-ip-mode');
  if (sel) sel.value = configured ? mode : '';

  // 提示 / 警告
  const note = $('ip-trust-note');
  const err = $('ip-trust-err');
  if (err) err.textContent = '';
  if (note) {
    if (mode === 'cloudflare' && !keyOk) {
      // 最危险的组合：有意漏配会静默退回 XFF，等于原来的 bug 原样回来
      note.innerHTML = '<b style="color:#b42318">⚠️ 已选 cloudflare 但共享密钥没配</b>：' +
        '这时无法区分真假 CF 头，会退回按 X-Forwarded-For 首段取 IP，' +
        '也就是 CF 节点 IP —— <b>IP 限流等于没修</b>。请把密钥也配上。';
    } else if (mode === 'cloudflare') {
      note.textContent = 'cloudflare 模式已就绪：只有带了正确 X-Relay-Origin-Key 的请求才认 CF-Connecting-IP。';
    } else if (mode === 'none') {
      note.textContent = configured
        ? '已显式关闭：不取客户端 IP，登录限流只按用户名。'
        : '未配置：不取客户端 IP。前置了 CDN 的话请选对应模式。';
    } else {
      note.textContent = '';
    }
  }
}

/** 保存取 IP 模式：只提交下拉当前选中的值（空 = 不改动） */
async function saveIpMode() {
  const sel = $('f-ip-mode');
  const v = sel ? sel.value : '';
  if (!v) {
    tip('先在下拉框里选一个模式。', 'info');
    return;
  }
  await postIpTrust({ ip_trust_mode: v }, '取 IP 模式已保存为 ' + v + '。');
}

/** 保存 CF 共享密钥：留空 = 不修改 */
async function saveOriginKey() {
  const inp = $('f-origin-key');
  const v = inp ? inp.value.trim() : '';
  if (!v) {
    tip('密钥是空的，没有要保存的改动。', 'info');
    return;
  }
  // 和后端（api/admin/settings 的 origin_verify_key 分支）保持**完全一致的**粗检：
  // 至少 8 位、不含空白。后端只查这两条，前端不要多查（否则后端能存的值前端存不进去）。
  if (v.length < 8) {
    tip('密钥太短（至少 8 位），检查是否粘贴完整。', 'err');
    return;
  }
  if (/\s/.test(v)) {
    tip('密钥不能含空格或换行（用 openssl rand -hex 32 生成）。', 'err');
    return;
  }
  await postIpTrust({ origin_verify_key: v }, 'CF 共享密钥已保存。');
  if (inp) inp.value = '';
}

/** 清除 CF 共享密钥：二次确认后发空串 */
async function clearOriginKey() {
  if (!confirm('确定清除 CF 共享密钥？\n\n清除后 cloudflare 模式无法校验「请求确实过了 CF」，' +
    '会退回按 X-Forwarded-For 首段取 IP（等于 IP 限流失效）。\n\n确定清除？')) return;
  await postIpTrust({ origin_verify_key: '' }, 'CF 共享密钥已清除。');
}

/**
 * 统一的 POST 入口：只发传进来的那几个字段，其余字段后端保持不动
 * （后端用 !== undefined 判断，所以传空串才是「清除」，不传就是「不动」）。
 */
async function postIpTrust(payload, okMsg) {
  const btnIds = ['save-ip-mode', 'save-origin-key', 'clear-origin-key'];
  btnIds.forEach(id => { const b = $(id); if (b) b.disabled = true; });
  tip('保存中…', 'info');
  try {
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      const errEl = $('ip-trust-err');
      if (errEl) errEl.textContent = '保存失败：' + (e.error || res.status);
      tip('保存失败：' + (e.error || res.status), 'err');
      return;
    }
    last = await res.json();
    renderIpTrust((last.settings || {}).ip_trust);
    // 选 cloudflare 但密钥没配时，后端会带回提示；这里再确认一次状态
    const it = (last.settings || {}).ip_trust || {};
    if (it.mode === 'cloudflare' && !it.origin_key_configured) {
      tip(okMsg + ' 但共享密钥还没配，IP 限流仍不生效。', 'err');
    } else {
      tip(okMsg, 'ok');
    }
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    btnIds.forEach(id => { const b = $(id); if (b) b.disabled = false; });
  }
}

/* ================= 网页对话模型白名单（网站设置 Tab） ================= */
/*
 * 2026-12-05 加：网页对话的**成本闸门**（见 lib/modelWhitelist.ts）。
 * 只有名单里的模型能在网页里用——查不到单价的模型在限额上等于免费。
 *
 * 数据来自 GET /api/admin/settings 顶层的 last.web_models：
 *   { models: string[], configured: boolean, defaults: string[] }
 * 注意它**不在 settings 里面**（跟 ip_trust 不同层级），别写到 s.web_models 上去。
 *
 * 三条容易搞错的语义：
 *   1. **configured=false 时 models 非空是正常的**——那是回退到了代码里的试点默认名单。
 *      「没配过」≠「关着」，所以这里绝不能按 configured 显示成空 / 禁用。
 *   2. 要判断「现在是不是关着」，看 models 是不是空（理论上不该出现，API 不让存空）。
 *   3. **web_models 传 [] 会被后端 400 拒掉**，这是有意的坑位防护：清空 = 删配置 =
 *      回退默认名单 = 对话重新打开，正好跟「清空 = 关闭」的直觉相反。
 *      所以**故意不做「清空」按钮**；「恢复默认」改走「把 defaults 原样填进文本框」，
 *      走的是普通的保存链路（不传空数组），接口那边本来就认这种用法。
 */

/** 白名单上限，跟后端 WEB_MODEL_WHITELIST_MAX 一致。只用来做前端粗检和「N / 50」的显示 */
const WEB_MODELS_MAX = 50;

/** 状态是否已经从服务端加载成功。没加载成功就不让保存（空文本框提交会被 400，或覆盖成别的名单） */
let wmLoaded = false;

/** 把 models 数组渲染成标签。只负责拼 HTML，esc 已经在外面做过 */
function webModelsChips(list) {
  if (!list.length) return '<span class="dim">（空）</span>';
  return list.map(m => '<span class="chipmodel">' + esc(m) + '</span>').join('');
}

/**
 * 渲染白名单块：状态行 + 文本框 + 两个提示位。
 * @param info GET/POST 返回的 last.web_models
 * @param syncInput 是否把名单写回文本框。保存成功后**不写**——管理员可能刚改完还没保存，
 *        一保存就被服务端回显的旧值覆盖掉会很怪；只有首次加载才填。
 */
function renderWebModels(info, syncInput) {
  const it = info || {};
  const models = Array.isArray(it.models) ? it.models : [];
  const configured = it.configured === true;
  const defaults = Array.isArray(it.defaults) ? it.defaults : [];
  /*
   * 读库失败（2026-12-05 后加的字段）。**这是三件不同的事，判定顺序不能乱**：
   *   1. read_failed      读不到 → models 为空是「读不出来」，不是「没配 / 配空了」
   *   2. models.length    名单空 = 网页对话关着
   *   3. configured       false = 在吃代码里的试点默认名单
   * read_failed 时后端回的 configured 不可信（它固定给 false），所以**先判它，
   * 判到就整块按「不可用」渲染，千万别混进 configured 分支说成「没配过」——
   * 管理员会以为是自己关的，跑去查错的地方。
   */
  const readFailed = it.read_failed === true;

  const el = $('web-models-state');
  if (el) {
    let html;
    if (readFailed) {
      // 红色、且不报条数：models 此时为空只是因为没读到。
      // adminCss 里没有 err-badge，红字走 inline（外框仍是 .badge，和其他徽章同尺寸、不新增样式类）
      html = '<span class="badge" style="color:#cf222e;border:1px solid #f5c2c0;background:#fff5f5;font-weight:600">' +
        '读取配置失败（名单不可用）</span>' +
        '<span class="dim">（读数据库失败，不是「没配过」，也不是「配成了空」）</span>';
    } else {
      html = '<span class="badge ' + (models.length ? 'ok-badge' : 'off-badge') + '">' +
        (models.length ? '生效中 ' + models.length + ' 个 / 上限 ' + WEB_MODELS_MAX : '名单为空（网页对话已关闭）') +
        '</span>';
      // 「在吃默认名单」是这块最重要的信息：管理员会以为自己配过，其实没有
      if (!configured) {
        html += '<span class="badge off-badge">正在使用内置试点默认名单</span>' +
          '<span class="dim">（库里没配过，见下方说明）</span>';
      } else {
        html += '<span class="dim">（以库里的配置为准）</span>';
      }
    }
    el.innerHTML = html;
  }

  // 读失败时 chips / 文本框都不反映真实配置：留一句提示，不要把「读不到」渲染成「空名单」
  const chips = $('web-models-chips');
  if (chips) chips.innerHTML = readFailed
    ? '<span class="dim">未知（配置读取失败）</span>'
    : webModelsChips(models);

  const note = $('web-models-note');
  if (note) {
    if (readFailed) {
      note.innerHTML = '<b style="color:#b42318">数据库暂时读不到模型名单配置，网页对话当前是关闭的</b>' +
        '（读不到配置时按「宁可不放行」处理，见 lib/modelWhitelist.ts）。' +
        '请<b>稍后刷新页面重试</b>，<b>不要在这时保存</b>——读不到当前状态时保存有覆盖风险，' +
        '所以「保存名单」按钮现在不可用。';
    } else if (!configured) {
      // 明确点名「这期用的是代码里的试点名单」，并把 defaults 也列出来（只读）
      note.innerHTML = '<b>当前使用代码内置的试点默认名单（' + defaults.length + ' 个）</b>：' +
        (defaults.length
          ? defaults.map(m => '<span class="chipmodel">' + esc(m) + '</span>').join('')
          : '<span class="dim">（接口没返回 defaults）</span>') +
        '<br>这份名单不落库、不可直接改。想要一份自己的名单，把模型名填进下面的文本框、' +
        '一行一个，再点「保存」——保存之后就以后台配的为准，不再吃默认值。' +
        '<br><b style="color:#b42318">注意：这份默认名单里的模型名没有对上游验证过。</b>' +
        '上线试过 <b>deepseek-v4-flash 返回 400</b>（上游不认这个名字）。' +
        '配名单前请先确认模型名在<b>上游</b>真实可用——见下方说明。';
    } else {
      note.innerHTML = '新名单<b>整份覆盖</b>旧名单，保存后立即生效，不用重启。' +
        '只做<b>精确匹配</b>（区分大小写，不支持 deepseek-* 这种通配），' +
        '名字写错的表现是用户那边「模型不可用」，不会报错。' +
        '只放<b>单价表里配过价</b>的模型——查不到单价的模型在限额上等于免费，放进来就是白嫖通道。' +
        '<br><b style="color:#b42318">但「单价表里有」不等于「上游认」：</b>' +
        '单价表（relay_pricing）是从 llm24.net 人工抄的，<b>不是</b>上游的模型列表。' +
        '上游不认的名字会在用户那边表现成 <b>HTTP 400</b>，而不是这里保存失败。' +
        '换名字前先在上游确认这个模型名真的能用。';
    }
  }

  const err = $('web-models-err');
  if (err) err.textContent = '';

  const ta = $('web-models-input');
  if (ta && syncInput) ta.value = models.join('\n');

  wmLoaded = true;
  // 读库失败时禁掉「保存名单」：现在 textarea 里是空串，后端读不到当前状态，
  // 这时保存要么覆盖成一份来路不明的名单，要么被 400 挡回来，两头都不如让他先刷新。
  wmSetBusy(false);
  wmSetReadFailed(readFailed);
}

/**
 * 读库失败时把「保存名单」按钮禁掉（另外置灰 + 给 title 说明原因）。
 *
 * 为什么单独一个函数而不是塞进 wmSetBusy：wmSetBusy 是「请求进行中」的瞬时状态，
 * 它的 finally 会把按钮**重新放开**——如果读失败的状态也挂在它身上，
 * 一次保存的 finally 就会把「读失败」的禁令冲掉。所以禁令单独记在 wmReadFailed 上，
 * 由 wmSetBusy 每次重算：disabled = 忙碌 || 没加载 || 读失败。
 * 「填入默认名单」读失败时也一起禁：它拿 defaults 覆盖文本框，同样带覆盖风险。
 */
let wmReadFailed = false;

function wmSetReadFailed(failed) {
  wmReadFailed = Boolean(failed);
  wmSetBusy(false);
}

/** 按钮置灰：保存中 / 配置没加载成功 / 读库失败时都不能点 */
function wmSetBusy(b) {
  ['save-web-models', 'reset-web-models'].forEach(id => {
    const el = $(id);
    if (!el) return;
    el.disabled = Boolean(b) || !wmLoaded || wmReadFailed;
    el.title = wmReadFailed ? '配置读取失败，请刷新页面后重试' : '';
  });
}

/**
 * 把文本框按「一行一个」拆成模型名数组。
 * 空白行跳过、重复的去掉（保持首次出现的顺序），其余**原样保留**——
 * 大小写和后端 modelWhitelist.ts 一样不做归一化，模型名是上游标识，改了就可能是另一个模型。
 */
function collectWebModels() {
  const ta = $('web-models-input');
  const raw = ta ? ta.value : '';
  const out = [];
  for (const line of String(raw).split('\n')) {
    const v = line.trim();
    if (!v) continue;
    if (out.indexOf(v) === -1) out.push(v);
  }
  return out;
}

/**
 * 保存名单：POST { web_models: [...] }，后端整份覆盖。
 *
 * 前端只做两条粗检（空、超过 50 个），**空数组不发请求**：
 * 后端一定 400，发了只会得到一个更绕的报错；这里直接告诉管理员「空不等于关闭」。
 * 单个模型名的合法性（空串 / 超 128 位）不重复判，交给后端，400 的中文原因原样显示。
 */
async function saveWebModels() {
  const errEl = $('web-models-err');
  if (errEl) errEl.textContent = '';
  if (!wmLoaded) {
    tip('配置未加载，请刷新页面后重试（避免把已有名单覆盖成空白）。', 'err');
    return;
  }
  const list = collectWebModels();
  if (!list.length) {
    // 不要静默发一个空数组（后端 400）；更不要顺手替他「恢复默认」
    if (errEl) errEl.textContent = '文本框是空的：清空名单不等于关闭对话，请填写要放行的模型名。';
    tip('文本框是空的，没有可保存的名单。', 'err');
    return;
  }
  if (list.length > WEB_MODELS_MAX) {
    if (errEl) errEl.textContent = '最多 ' + WEB_MODELS_MAX + ' 个模型，现在有 ' + list.length + ' 个。';
    tip('最多 ' + WEB_MODELS_MAX + ' 个模型，现在有 ' + list.length + ' 个。', 'err');
    return;
  }

  wmSetBusy(true);
  tip('保存中…', 'info');
  try {
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ web_models: list }),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      // 后端的中文 error 原样给管理员看：它写清楚了是第几个、为什么拒（见 route.ts 的 web_models 分支）
      if (errEl) errEl.textContent = '保存失败：' + (e.error || res.status);
      tip('保存失败：' + (e.error || res.status), 'err');
      return;
    }
    last = await res.json();
    // 不覆盖文本框：管理员可能刚手动整理过它，只刷新上面的状态
    renderWebModels(last.web_models, false);
    tip('网页对话白名单已保存（' + list.length + ' 个模型），立即生效。', 'ok');
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    wmSetBusy(false);
  }
}

/**
 * 「填入默认名单」：**不是清空**，而是把接口返回的 defaults 原样填进文本框，
 * 由管理员自己点保存（填之前二次确认）。按钮文案也叫「填入默认名单」而不是「恢复默认」，
 * 因为它确实没恢复任何东西——只改文本框，没点保存就不会生效。
 *
 * 为什么不直接发一个删配置的请求：接口没有「删除这个字段」的入口——
 * 不传 web_models 等于「不动」，传 [] 会被 400 拒。而把 defaults 原样存进去，
 * 生效名单跟默认名单**完全一样**（就是那 18 个名字），区别只是库里多了这条配置。
 * 语义上够用，也不用手打 curl。真要连配置行一起删，得去库 / 调接口，属于运维操作，不做进界面。
 */
async function resetWebModels() {
  if (!wmLoaded) {
    tip('配置未加载，请刷新页面后重试。', 'err');
    return;
  }
  const it = (last && last.web_models) || {};
  const defaults = Array.isArray(it.defaults) ? it.defaults : [];
  if (!defaults.length) {
    tip('接口没有返回默认名单，无法恢复。', 'err');
    return;
  }
  if (!confirm('把文本框换成代码内置的试点默认名单（' + defaults.length + ' 个）？\n\n' +
    '填好之后还要点「保存」才会生效；当前自定义的名单会被整份替换。')) return;
  const ta = $('web-models-input');
  if (ta) ta.value = defaults.join('\n');
  const errEl = $('web-models-err');
  if (errEl) errEl.textContent = '已填入默认名单，还没保存——确认无误后点「保存」。';
  tip('已填入默认名单，点「保存」后生效。', 'info');
}

/* ================= 模型单价明细 ================= */
/*
 * 2026-12 从 /dashboard/pricing 整个搬过来（那个页面已删）。
 *
 * 为什么搬：刷新费率刷出来的差异要落到这张表，补缺清单也是同一件事；
 * 而且缺价清单是**跨全站**的（别人在用什么模型 + 调用次数，能反推业务量），
 * 不该给普通用户看，收进管理员面板正好。
 *
 * 代码基本原样保留（id 也用原来的），改动只有：
 *   - 去掉了重复的 $ / esc 定义（本文件头上已有）；
 *   - 初始化从 DOMContentLoaded 挪进 init()，跟其他模块统一；
 *   - 少了「管理员才有表单」的分支（整页就只给管理员）。
 * 改的时候注意：id 不能跟「费率来源」那块撞（f-src / sync-refresh）。
 */

/** 现有单价表：模型名 -> 价格，用来判断「这次是新增还是修改」 */
let knownPrices = new Map();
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

async function loadPricesPage() {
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
  if (editing && !knownPrices.has(editing)) resetPriceForm();
}

/**
 * 有调用痕迹但没配单价的模型（**跨全站**，见 /api/pricing 的注释）。点一下填进上面的表单。
 *
 * 这份数据只有管理员能拿到（接口对非管理员返回空数组），整页也只对管理员开放，
 * 所以这里不用再按角色分叉。
 */
function renderMissing(items) {
  if (!items.length) {
    $('missing').innerHTML = '<p class="dim">最近调用过的模型都已配单价</p>';
    return;
  }
  $('missing').innerHTML =
    '<p class="hint" style="margin:0 0 10px">全站最近调用过、但还没配单价的模型' +
    '（金额只能靠差值估算）。点一下填进上面的表单：</p>' +
    items.map(it =>
      '<button class="mchip" data-fill="' + esc(it.model) + '">' + esc(it.model) +
      '<span class="mchip-n">' + it.calls + ' 次</span></button>'
    ).join('');

  document.querySelectorAll('[data-fill]').forEach((btn) =>
    btn.addEventListener('click', () => startNewPrice(btn.dataset.fill)));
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
    btn.addEventListener('click', () => startEditPrice(btn.dataset.edit)));
  document.querySelectorAll('[data-del]').forEach((btn) =>
    btn.addEventListener('click', () => remove(btn.dataset.del)));
}

async function remove(model) {
  if (!confirm('删除 ' + model + ' 的单价？\\n\\n之后这个模型的金额会改成按上游差值估算。')) return;
  const res = await fetch('/api/pricing?model=' + encodeURIComponent(model), { method: 'DELETE' });
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    toastErr('删除失败：' + (e.error || res.status));
    return;
  }
  loadPricesPage();
}

/** 单价最多 6 位小数，$0.15 这种不用显示成 0.150000 */
const fmtPrice = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return '-';
  return '$' + v.toFixed(6).replace(/0+$/, '').replace(/\\.$/, '');
};

/* ---------------- 新增 / 修改两种模式 ---------------- */

function setMode(mode, model) {
  // 防御：拿不到表单元素就直接返回，什么都不做。
  // 正常路径不会走到这，但只要有别的地方误调一次 startNew，
  // 就会在这一行抛 "Cannot set properties of null"，整页脚本跟着挂掉。
  if (!$('form-title')) return;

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

function startNewPrice(model) {
  if (!$('form-title')) return;
  setMode('new');
  clearFields();
  if (model) {
    $('f-model').value = model;
    const existing = knownPrices.get(model);
    if (existing) {
      // 这个模型其实配过：直接转成修改模式，别让用户以为是新增
      startEditPrice(model);
      return;
    }
  }
  refreshFieldStates();
  $('f-prompt').focus();
}

function startEditPrice(model) {
  const r = knownPrices.get(model);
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

function resetPriceForm() {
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

async function savePrice() {
  const model = $('f-model').value.trim();
  const p = numOrNull($('f-prompt').value);
  const c = numOrNull($('f-completion').value);
  const note = $('f-note').value.trim();

  $('formerr').textContent = '';
  if (!model) return ($('formerr').textContent = '模型名不能为空');
  if (Number.isNaN(p) || Number.isNaN(c)) return ($('formerr').textContent = '单价必须是非负数字');
  if (p === null && c === null) return ($('formerr').textContent = '输入和输出单价至少填一个');
  // 新增模式下撞上已有模型：停下来问，不静默覆盖
  if (!editing && knownPrices.has(model)) {
    if (confirm('「' + model + '」已经有单价了。\\n\\n点「确定」进入修改模式（保留你刚填的数），点「取消」放弃。')) {
      const filledP = $('f-prompt').value;
      const filledC = $('f-completion').value;
      const filledNote = $('f-note').value;
      startEditPrice(model);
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
        note: note || (editing ? knownPrices.get(model)?.note : '') || '',
      }),
    });
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      $('formerr').textContent = '保存失败：' + (e.error || res.status);
      return;
    }
    resetPriceForm();
    loadPricesPage();
  } finally {
    updateSaveState();
  }
}


/* ================= 服务费计算器 ================= */
/*
 * 分段累进：把 [0, 本金] 按阶梯起点切段，每段用自己的费率算，再累加。
 *     段长 / 10 × 费率
 * 例：阶梯 [0:1.0, 10:0.8, 30:0.5]，充 35
 *     [0,10) 10/10×1.0=1.00 + [10,30) 20/10×0.8=1.60 + [30,35) 5/10×0.5=0.25 = 2.85
 *
 * 和服务端 lib/serviceFee.ts 是**同一套规则的两份实现**（一份给页面实时试算、
 * 一份给 /orders 的报价与订单快照）。两边必须保持一致——改计算规则时两边一起改，
 * 否则这里显示的服务费和用户实际被收的会对不上。
 * 页面这一份只负责「算给你看」，写库/报价仍以服务端为准。
 */

/** 当前阶梯（页面上的可编辑副本） */
let feeTiers = [{ from: 0, rate: 1 }];
let feeTiersDefault = true;

const MAX_FEE_AMOUNT = 1000000;

/** 分段累进算服务费。返回 { fee, total, fee_percent, breakdown } */
function calcFee(amount, tiers) {
  const n = Math.min(Number(amount), MAX_FEE_AMOUNT);
  if (!Number.isFinite(n) || n <= 0) return { fee: 0, total: 0, fee_percent: 0, breakdown: [] };
  const sorted = tiers.slice().sort((a, b) => a.from - b.from);
  const breakdown = [];
  let fee = 0;
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i].from;
    if (start >= n) break;
    const nextStart = i + 1 < sorted.length ? sorted[i + 1].from : Infinity;
    const end = Math.min(nextStart, n);
    const width = end - start;
    if (width <= 0) continue;
    const seg = (width / 10) * sorted[i].rate;
    fee += seg;
    breakdown.push({ from: start, to: end, rate: sorted[i].rate, fee: round4(seg) });
  }
  return {
    fee: round4(fee),
    total: round4(n + fee),
    fee_percent: n > 0 ? round4((fee / n) * 100) : 0,
    breakdown: breakdown,
  };
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

/** 阶梯行渲染：每行「从 $X 起，每 10 美元收 $Y」+ 删除；最后一档到无穷 */
function renderFeeTiers() {
  const box = $('fee-tiers');
  if (!box) return;
  // 2026-12-06 起统一用 .frm / .frm-input（见 _components/styles.ts 的「表单一行」一套类）：
  // 原来 .tierrow 自带一套宽度，窄屏上会跟别的输入框长得不一样。
  // .tier-from / .tier-rate 保留：它们是脚本选择器，不是样式类；.bad 红框逻辑照旧。
  box.innerHTML = feeTiers.map((t, i) =>
    '<div class="frm" data-i="' + i + '">' +
      '<label>从 $</label>' +
      '<input class="frm-input w-sm tier-from" type="number" min="0" step="0.01" value="' + t.from + '"' +
        (i === 0 ? ' readonly title="第一档必须是 0"' : '') + '>' +
      '<label>起，每 10 美元收 $</label>' +
      '<input class="frm-input w-sm tier-rate" type="number" min="0" step="0.01" value="' + t.rate + '">' +
      '<button class="ghost danger tierdel" type="button" data-del="' + i + '"' +
        (feeTiers.length <= 1 ? ' disabled title="至少要有一档"' : '') + '>删除</button>' +
    '</div>'
  ).join('');
  $('fee-tiers-count').textContent = feeTiers.length + ' 档' + (feeTiersDefault ? '（默认）' : '');

  box.querySelectorAll('.frm').forEach(rowEl => {
    const i = Number(rowEl.dataset.i);
    const fromInp = rowEl.querySelector('.tier-from');
    const rateInp = rowEl.querySelector('.tier-rate');
    const onEdit = () => {
      feeTiers[i].from = Number(fromInp.value);
      feeTiers[i].rate = Number(rateInp.value);
      feeTiersDefault = false;
      validateTiersUI();
      runCalc();
    };
    fromInp.addEventListener('input', onEdit);
    rateInp.addEventListener('input', onEdit);
    const del = rowEl.querySelector('.tierdel');
    if (del) del.addEventListener('click', () => {
      if (feeTiers.length <= 1) return;
      feeTiers.splice(i, 1);
      // 删掉第一档后，新的第一档起点必须归 0（否则 [0, x) 没有价格）
      if (feeTiers.length && feeTiers[0].from !== 0) feeTiers[0].from = 0;
      feeTiersDefault = false;
      renderFeeTiers();
      runCalc();
    });
  });
  validateTiersUI();
}

/** 前端预校验：规则必须跟服务端 lib/serviceFee.ts 的 parseTiers 一致，否则保存时才报错 */
function validateTiersUI() {
  const err = [];
  if (!feeTiers.length) err.push('至少要有一档');
  if (feeTiers.length && feeTiers[0].from !== 0) err.push('第一档的起点必须是 0');
  for (let i = 0; i < feeTiers.length; i++) {
    const t = feeTiers[i];
    if (!Number.isFinite(t.from) || t.from < 0) err.push('第 ' + (i + 1) + ' 档起点必须是非负数字');
    if (!Number.isFinite(t.rate) || t.rate < 0) err.push('第 ' + (i + 1) + ' 档费率必须是非负数字');
    if (t.rate > 10) err.push('第 ' + (i + 1) + ' 档费率太高（每 10 美元最多收 10）');
    if (i > 0 && t.from <= feeTiers[i - 1].from) err.push('第 ' + (i + 1) + ' 档起点必须比上一档大');
  }
  $('fee-tier-err').textContent = err.join('；');
  $('fee-save-tiers').disabled = err.length > 0;
  // 标红有问题的行
  document.querySelectorAll('#fee-tiers .frm').forEach(rowEl => {
    const i = Number(rowEl.dataset.i);
    const t = feeTiers[i];
    const badFrom = !Number.isFinite(t.from) || t.from < 0 || (i > 0 && t.from <= feeTiers[i - 1].from);
    const badRate = !Number.isFinite(t.rate) || t.rate < 0 || t.rate > 10;
    rowEl.querySelector('.tier-from').classList.toggle('bad', badFrom);
    rowEl.querySelector('.tier-rate').classList.toggle('bad', badRate);
  });
  return err.length === 0;
}

/** 读输入框金额，重算并渲染结果 */
function runCalc() {
  const raw = Number($('fee-amount').value);
  const out = $('fee-result');
  if (!$('fee-amount').value.trim() || !Number.isFinite(raw) || raw <= 0) {
    $('fee-warn').textContent = '';
    out.innerHTML = '<p class="dim" style="margin:0">输入金额后自动计算</p>';
    return;
  }
  $('fee-warn').textContent = raw > MAX_FEE_AMOUNT ? '超过 $' + MAX_FEE_AMOUNT.toLocaleString() + '，按上限算' : '';
  const r = calcFee(raw, feeTiers);

  // 先把阶梯排序再算，保证页面上行的顺序不影响结果
  const brk = r.breakdown.map(b =>
    '<code>[' + usd(b.from) + ', ' + usd(b.to) + ') × ' + b.rate + '/10 = ' + usd(b.fee) + '</code>'
  ).join('　+　');

  out.innerHTML =
    '<div class="row">' +
      '<div class="item"><div class="lbl2">目标本金</div><div class="big">' + usd(r.total - r.fee) + '</div></div>' +
      '<div class="item"><div class="lbl2">服务费</div><div class="big" style="color:#cf222e">' + usd(r.fee) + '</div></div>' +
      '<div class="item"><div class="lbl2">总美元</div><div class="big">' + usd(r.total) + '</div></div>' +
      '<div class="item"><div class="lbl2">平均费率</div><div class="big">' + r.fee_percent.toFixed(2) + '%</div></div>' +
    '</div>' +
    (brk ? '<div class="brk">分档：' + brk + '</div>' : '');
}

/** 加一档：默认接在最后一档后面，费率取最后一档的一半（降档的直觉值，可改） */
function addFeeTier() {
  const last = feeTiers[feeTiers.length - 1];
  const nextFrom = Number(last.from) + 10;
  feeTiers.push({ from: nextFrom, rate: Math.max(0, round4(Number(last.rate) / 2)) });
  feeTiersDefault = false;
  renderFeeTiers();
  runCalc();
  // 焦点落到新加那行的「从」框
  const rows = document.querySelectorAll('#fee-tiers .frm');
  const lastRow = rows[rows.length - 1];
  if (lastRow) lastRow.querySelector('.tier-from').focus();
}

async function saveFeeTiers() {
  if (!validateTiersUI()) { tip('阶梯有错，先改好再保存。', 'err'); return; }
  $('fee-save-tiers').disabled = true;
  try {
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ service_fee_tiers: feeTiers }),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      tip('保存阶梯失败：' + (e.detail || e.error || res.status), 'err');
      return;
    }
    last = await res.json();
    renderStatus();
    tip('服务费阶梯已保存。', 'ok');
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    $('fee-save-tiers').disabled = false;
    validateTiersUI();
  }
}

async function resetFeeTiers() {
  if (!confirm('把服务费阶梯恢复成默认值？\\n\\n默认：0 起每 10 收 1.00，满 10 收 0.80，满 30 收 0.50。')) return;
  try {
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ service_fee_tiers: [] }),
    });
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      tip('恢复默认失败：' + (e.detail || e.error || res.status), 'err');
      return;
    }
    last = await res.json();
    renderStatus();
    runCalc();
    tip('服务费阶梯已恢复默认。', 'ok');
  } catch {
    tip('网络错误，稍后再试', 'err');
  }
}

/* ================= 板块 Tab ================= */
/*
 * 纯前端切换：点 tab → 对应的 .panel 加 active，其余去掉。
 * 不新增路由（管理功能多开一个入口就多一份攻击面），
 * 刷新后靠 location.hash 停在原来那个板块（#billing / #site / #users）。
 *
 * 为什么要「切到才加载」：4 个板块的 DOM 都在页面上，但数据各是各的。
 * 建议这里只做显隐、数据在 init 时统一加载——现在这几个接口都很轻，
 * 提前加载反而让切 Tab 没有等待感。等以后某个板块变重了再单独做懒加载。
 */
const TAB_KEY = 'olysad-admin-tab';

/**
 * 切到某个板块。**这个函数绝不能抛错、也绝不能递归**。
 *
 * ⚠️ 2026-12-01 线上事故：这里原来是
 *     if (!found) return showTab('bill', { writeHash: false });
 *   名字对不上就递归回落到 'bill'。只要 'bill' 也匹配不到（DOM 还没就绪、
 *   localStorage 存了个旧名字、hash 被手改），就**无限递归 → RangeError 栈溢出**。
 *   脚本一挂，init() 后半截（loadSettings / loadPricesPage / 所有 addEventListener）
 *   全都不执行 —— 表现是「单价模块一直加载中、计算器不自动算、按钮全没反应」。
 *   一个崩点，两个症状。
 *
 * 现在改成：找不到就退到**第一块面板**，纯循环、不递归、出错也只影响切 Tab。
 */
function showTab(name, opts) {
  try {
    const tabs = document.querySelectorAll('#adm-tabs .tab');
    const panels = document.querySelectorAll('[data-panel]');
    // 一个 tab 都没有（DOM 还没就绪 / 被别的东西清了）：什么都不做，别折腾
    if (!tabs.length) return;

    // 名字不认识：退到第一个 tab 的 data-tab，**不递归**
    let target = name;
    let found = false;
    tabs.forEach(t => { if (t.dataset.tab === target) found = true; });
    if (!found) target = tabs[0].dataset.tab || 'bill';
    // 退过去之后还是不认识，也只能作罢（防御，理论上到不了）
    if (!target) return;

    tabs.forEach(t => t.classList.toggle('active', t.dataset.tab === target));
    panels.forEach(p => p.classList.toggle('active', p.dataset.panel === target));

    if (!opts || opts.writeHash !== false) {
      try { history.replaceState(null, '', '#' + target); } catch (e) { /* 不给写就算了 */ }
    }
    // 存**真正生效的** target，不是传进来的 name——否则下次读出来还是那个坏名字
    try { localStorage.setItem(TAB_KEY, target); } catch (e) { /* 无痕模式会拦，忽略 */ }
  } catch (e) {
    // 切 Tab 失败不该拖垮整页脚本
    console.error('[admin] 切换板块失败:', e);
  }
}

function initTabs() {
  const nav = $('adm-tabs');
  if (!nav) return;
  nav.addEventListener('click', (e) => {
    const btn = e.target instanceof Element ? e.target.closest('.tab') : null;
    if (btn && btn.dataset.tab) showTab(btn.dataset.tab);
  });
  // 初始板块：hash 优先，其次上次停留，最后「账单」
  const fromHash = (location.hash || '').replace(/^#/, '');
  let initial = 'bill';
  if (fromHash) initial = fromHash;
  else {
    try { initial = localStorage.getItem(TAB_KEY) || 'bill'; } catch (e) { initial = 'bill'; }
  }
  showTab(initial);
  // 浏览器前进/后退
  window.addEventListener('hashchange', () => {
    showTab((location.hash || '').replace(/^#/, '') || 'bill', { writeHash: false });
  });
}

/* ---- 网站设置的子 Tab（2026-12-10）----
 *
 * 那一块原来七组配置一字排开，手机上要划好几屏。按「多久动一次」拆成两组：
 *   common   —— 配一次就不动的身份与渠道凭据
 *   advanced —— 平时不看、出问题才来的
 *
 * ## 实现方式：只改 data-sgroup-active 属性，不加 class
 *
 * CSS 里用 section[data-sgroup]:not([data-sgroup-active]) 隐藏，
 * 所以切换 = 给当前组的所有 section 打上这个属性、把别的组去掉。
 * 不动 class 是为了不跟各 section 自己的 class（比如 warn / bad 状态）抢同一个属性。
 *
 * ## 为什么不把每组拆成独立 data-panel
 *
 * 拆了就得让主 Tab 认识子 Tab，showTab 的「面板 == Tab 名」这个简单对应就破了，
 * 而 showTab 是有过递归栈溢出事故的地方（见上面那段注释）。**不碰它**。
 * 子 Tab 只在这一个面板内部切显隐，主 Tab 依旧整块显示/隐藏。
 */
const SITE_GROUP_KEY = 'olysad-admin-site-group';

/** 切到某个子分组。和 showTab 一样：**绝不抛错** */
function showSiteGroup(name) {
  try {
    const btns = document.querySelectorAll('#site-subtabs .subtab');
    if (!btns.length) return;
    // 名字不认识：退回第一个，**不递归**
    let target = name;
    let found = false;
    btns.forEach(b => { if (b.dataset.sgroup === target) found = true; });
    if (!found) target = btns[0].dataset.sgroup || 'common';
    if (!target) return;

    btns.forEach(b => b.classList.toggle('active', b.dataset.sgroup === target));
    document.querySelectorAll('[data-panel="site"] section[data-sgroup]').forEach(s => {
      if (s.dataset.sgroup === target) s.setAttribute('data-sgroup-active', '');
      else s.removeAttribute('data-sgroup-active');
    });
    try { localStorage.setItem(SITE_GROUP_KEY, target); } catch (e) { /* 无痕模式，忽略 */ }
  } catch (e) {
    console.error('[admin] 切换设置分组失败:', e);
  }
}

function initSiteSubtabs() {
  const nav = $('site-subtabs');
  if (!nav) return;
  nav.addEventListener('click', (e) => {
    const btn = e.target instanceof Element ? e.target.closest('.subtab') : null;
    if (btn && btn.dataset.sgroup) showSiteGroup(btn.dataset.sgroup);
  });
  // 初始分组：记住上次停留的那一组；没存过就落「常用」
  let initial = 'common';
  try { initial = localStorage.getItem(SITE_GROUP_KEY) || 'common'; } catch (e) { initial = 'common'; }
  showSiteGroup(initial);
}

/* ================= 收费管理：数据源 + 刷新费率 ================= */
/*
 * 「刷新费率」是**预览**，不是同步：
 *   点按钮 → 服务端抓数据源、跟库里比 → 把差异显示出来，**一行都不写库**。
 *   要写入必须在结果里再点「应用」（小幅变动 + 新增一批、大幅变动单独勾一块）。
 *
 * 为什么不做成「点一下自动全写」：价格直接关钱。数据源改版 / 抓错一次，
 * 自动写就是全表价格写歪，用户调一晚上亏一晚上。多一次确认值这个钱。
 * 服务端实现见 lib/priceSync.ts 和 api/admin/pricing/sync 的文件头。
 */

/** 最近一次 GET /api/admin/pricing/sync 的结果（应用时要按它回传模型名） */
let syncResult = null;

const fmtUsd = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return '-';
  return '$' + v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
};

/** 变动比例 → 「+100%」「-50%」「持平」 */
function ratioText(r) {
  const v = Number(r);
  if (!Number.isFinite(v)) return '-';
  if (Math.abs(v) < 1e-9) return '持平';
  return (v > 0 ? '+' : '') + Math.round(v * 1000) / 10 + '%';
}

function ratioClass(r) {
  const v = Number(r);
  if (!Number.isFinite(v) || Math.abs(v) < 1e-9) return 'ratio-same';
  return v > 0 ? 'ratio-up' : 'ratio-down';
}

async function loadSourceNote() {
  // 数据源地址在 loadSettings 里跟别的设置一起取，这里不用单独请求
}

async function saveSource() {
  const url = $('f-src').value.trim();
  $('src-note').textContent = '保存中…';
  try {
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // 传空串 = 恢复默认
      body: JSON.stringify({ pricing_source_url: url }),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      $('src-note').textContent = '保存失败：' + (e.detail || e.error || res.status);
      return;
    }
    last = await res.json();
    renderStatus();
    tip('数据源地址已保存。', 'ok');
  } catch {
    $('src-note').textContent = '网络错误，稍后再试';
  }
}

async function refreshPrices() {
  const btn = $('sync-refresh');
  const out = $('sync-out');
  btn.disabled = true;
  $('sync-meta').textContent = '抓取中…（最多 20 秒）';
  out.innerHTML = '';
  try {
    // 用当前输入框里的地址去试：管理员改完地址还没保存时，也能先「试抓一下」
    const typed = $('f-src').value.trim();
    const q = typed ? '?url=' + encodeURIComponent(typed) : '';
    const res = await fetch('/api/admin/pricing/sync' + q, { cache: 'no-store' });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      $('sync-meta').textContent = '';
      out.innerHTML = '<div class="syncbox bad"><h3>刷新失败</h3><p class="hint" style="margin:0">' +
        esc(e.detail || e.error || ('HTTP ' + res.status)) + '</p></div>';
      return;
    }
    syncResult = await res.json();
    renderSyncResult(syncResult);
  } catch (e) {
    $('sync-meta').textContent = '';
    out.innerHTML = '<div class="syncbox bad"><h3>网络错误</h3><p class="hint" style="margin:0">' +
      '稍后再试。</p></div>';
  } finally {
    btn.disabled = false;
  }
}

function renderSyncResult(r) {
  const d = r.diff || {};
  const changes = d.changes || [];
  const added = d.added || [];
  const missing = d.missing || [];
  const big = changes.filter(c => c.big);
  const small = changes.filter(c => !c.big);

  $('sync-meta').textContent =
    '数据源 ' + (r.upstream_count || 0) + ' 个模型 · 抓取用时 ' + (r.fetched_ms || 0) + ' ms · ' +
    '库里 ' + (d.total || 0) + ' 个';

  let html = '';

  // ---- 汇总 ----
  html += '<div class="syncstat">' +
    '<span>未变动 <b>' + (d.unchanged || 0) + '</b></span>' +
    '<span>小幅变动 <b>' + small.length + '</b></span>' +
    '<span>大幅变动 <b style="color:#cf222e">' + big.length + '</b></span>' +
    '<span>新增 <b>' + added.length + '</b></span>' +
    '<span>数据源未给 <b>' + missing.length + '</b></span>' +
    '</div>';

  // ---- 一键应用「安全的」那部分 ----
  const autoCount = small.length + added.length;
  if (autoCount) {
    html += '<div class="syncbox">' +
      '<h3>可自动应用：' + small.length + ' 个变动 + ' + added.length + ' 个新增</h3>' +
      '<p class="hint" style="margin:0 0 10px">这些变动幅度都在 20% 以内（或者本来就是库里没有的新模型），风险低，可以直接写。</p>' +
      '<button class="primary" id="sync-apply-auto" type="button">应用这 ' + autoCount + ' 个</button>' +
      '</div>';
  } else if (!big.length) {
    html += '<div class="syncbox"><h3>库里的价格已经是最新的</h3>' +
      '<p class="hint" style="margin:0">没有需要写入的变动。</p></div>';
  }

  // ---- 大幅变动：必须人工勾选 ----
  if (big.length) {
    html += '<div class="syncbox warn">' +
      '<h3>变动超过 20%，需要你确认</h3>' +
      '<p class="hint" style="margin:0 0 10px">价格翻倍或腰斩过猛，可能上游真调价了，' +
      '也可能数据源抓错了。逐条看过再决定。</p>' +
      '<table class="chgtable"><tr><th style="width:26px"></th><th>模型</th>' +
      '<th>输入价（旧 → 新）</th><th>输出价（旧 → 新）</th></tr>' +
      big.map((c, i) =>
        '<tr><td><input type="checkbox" class="big-pick" data-model="' + esc(c.model) + '" checked></td>' +
        '<td class="mono">' + esc(c.model) + '</td>' +
        '<td class="mono">' + fmtUsd(c.from.prompt) + ' → ' + fmtUsd(c.to.prompt) +
          ' <span class="' + ratioClass(c.prompt_ratio) + '">' + ratioText(c.prompt_ratio) + '</span></td>' +
        '<td class="mono">' + fmtUsd(c.from.completion) + ' → ' + fmtUsd(c.to.completion) +
          ' <span class="' + ratioClass(c.completion_ratio) + '">' + ratioText(c.completion_ratio) + '</span></td>' +
        '</tr>'
      ).join('') + '</table>' +
      '<div class="adjust" style="margin-top:12px">' +
      '<button class="primary" id="sync-apply-big" type="button">应用勾选的</button>' +
      '</div></div>';
  }

  // ---- 小幅变动明细 ----
  if (small.length) {
    html += '<div class="syncbox"><h3>小幅变动（≤ 20%）</h3>' +
      '<table class="chgtable"><tr><th>模型</th><th>输入价</th><th>输出价</th></tr>' +
      small.map(c =>
        '<tr><td class="mono">' + esc(c.model) + '</td>' +
        '<td class="mono">' + fmtUsd(c.from.prompt) + ' → ' + fmtUsd(c.to.prompt) +
          ' <span class="' + ratioClass(c.prompt_ratio) + '">' + ratioText(c.prompt_ratio) + '</span></td>' +
        '<td class="mono">' + fmtUsd(c.from.completion) + ' → ' + fmtUsd(c.to.completion) +
          ' <span class="' + ratioClass(c.completion_ratio) + '">' + ratioText(c.completion_ratio) + '</span></td>' +
        '</tr>').join('') + '</table></div>';
  }

  // ---- 新增模型 ----
  if (added.length) {
    html += '<div class="syncbox"><h3>新增模型（库里没有，数据源有）</h3>' +
      '<p style="margin:0">' + added.map(m => '<span class="chipmodel">' + esc(m) + '</span>').join('') + '</p></div>';
  }

  // ---- 数据源没给的 ----
  if (missing.length) {
    html += '<div class="syncbox"><h3>数据源这次没给（库里保留，不删）</h3>' +
      '<p class="hint" style="margin:0 0 8px">这些模型库里配了但这次抓不到，' +
      '可能上游下架了，也可能只是这次页面没渲染出来。<b>一律不删</b>——' +
      '删了会让它的调用退回「差值估算」，金额反而更不准。</p>' +
      '<p style="margin:0">' + missing.slice(0, 60).map(m => '<span class="chipmodel">' + esc(m) + '</span>').join('') +
      (missing.length > 60 ? '<span class="dim">（还有 ' + (missing.length - 60) + ' 个）</span>' : '') +
      '</p></div>';
  }

  $('sync-out').innerHTML = html || '<div class="syncbox"><p class="dim" style="margin:0">没有差异。</p></div>';

  const autoBtn = $('sync-apply-auto');
  if (autoBtn) autoBtn.addEventListener('click', () => applySync({ auto: true }, autoBtn));
  const bigBtn = $('sync-apply-big');
  if (bigBtn) bigBtn.addEventListener('click', () => {
    const picked = Array.from(document.querySelectorAll('.big-pick'))
      .filter(cb => cb.checked).map(cb => cb.dataset.model);
    if (!picked.length) { toastErr('一个都没勾，没什么可应用的。'); return; }
    applySync({ models: picked }, bigBtn);
  });
}

/** 真正写库。只传模型名，价格**由服务端重新抓一次决定**，前端改不了价 */
async function applySync(body, btn) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '写入中…';
  try {
    const res = await fetch('/api/admin/pricing/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
    if (!res.ok) {
      tip('写入失败：' + (data.detail || data.error || res.status), 'err');
      return;
    }
    tip('已写入 ' + (data.applied || 0) + ' 个模型的单价，立即生效。', 'ok');
    // 写完重新抓一次，把最新差异显示出来（刚写进去的会变成「未变动」）
    refreshPrices();
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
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
      // 容器 .frm + 输入框 .frm-input（2026-12-06 统一表单类，原来那套 .hdr-row 自带宽度）。
      // .hdr-name / .hdr-val / .hdr-del 保留：脚本靠它们选元素，跟样式无关。
      // 头名短（X-Api-Key 之类）、值长：值的框加 .frm-grow 吃掉剩余宽度，
      // 窄屏（≤520px）由 .frm 的换行规则统一处理，这里不写内联宽度。
      '<div class="frm" data-row="' + r.id + '">' +
        '<input class="frm-input frm-mono hdr-name" data-f="name" placeholder="头名，如 X-Api-Key" value="' + esc(r.name) + '" spellcheck="false" autocomplete="off">' +
        '<input class="frm-input frm-mono frm-grow hdr-val" data-f="value" type="text" placeholder="' + (r.saved ? esc(r.preview || '') : '头的值') + '" value="' + esc(r.value) + '" spellcheck="false" autocomplete="off">' +
        (r.saved ? '<span class="hdr-tag">已保存</span>' : '') +
        '<button class="del hdr-del" data-act="del" type="button">删除</button>' +
      '</div>'
    ).join('');
  }
  // 计数 + 输入绑定
  const savedCount = hdrRows.filter(r => r.saved && !r.value.trim()).length;
  if ($('hdr-count')) $('hdr-count').textContent = hdrRows.length ? hdrRows.length + ' 条' : '';

  document.querySelectorAll('#hdr-list .frm').forEach(rowEl => {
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

/**
 * 统一提示入口：一律走顶部 toast（toast 由插在脚本顶部的 TOAST_HELPER_JS 提供，
 * 底下是 window.__relayToast，见 _components/ToastBridge.tsx）。
 *
 * 为什么不再往页面里塞一条 #tip：以前提示写在文档流顶部，用户滚到页面中下部
 * （比如点了某个用户行的「限额」）时根本看不见；弹窗类操作又会被遮罩盖住。
 * toast 是 fixed + 最高层级，哪里触发都能看到，也和 /orders 页的行为一致。
 * 保留 tip 这个名字是因为全页几十处调用，改名没收益、还容易漏改。
 * type 语义不变：ok = 成功、err = 错误、info = 中性说明（缺省按 info）。
 */
function tip(msg, type) {
  toast(msg, type || 'info');
}

async function loadSettings() {
  // 注意：这里**不再**写 $('status')（2026-12-05 修）。
  // 那个 id 在 DOM 里是「模型单价明细」的状态位，而本函数是「网站设置」Tab 的加载器——
  // 原来它把加载/失败状态写到另一个 Tab 的状态位上，结果是：
  //   ①「网站设置」Tab 里看不到任何加载反馈；
  //   ② 切到「模型单价」Tab 会看到莫名冒出来的「加载中…」。
  // 本 Tab 的反馈本来就有更合适的地方：失败走 tip() 弹 toast + afLoadFailed() 把
  // 爱发电块标成「未加载」，成功则直接渲染出各块状态，不需要额外的文本状态位。
  try {
    const res = await fetch('/api/admin/settings', { cache: 'no-store' });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) {
      tip('当前账号不是管理员，无法读取或修改设置。', 'err');
      return;
    }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      afLoadFailed('设置加载失败：' + (e.error || res.status));
      return;
    }
    last = await res.json();
    renderStatus();
    // 请求头是列表，单独渲染（跟「上游密钥」那种单值状态块不一样）
    loadHeadersFromServer(last.headers);
  } catch {
    afLoadFailed('网络错误，稍后刷新页面重试');
  }
}

/**
 * 设置加载失败时的爱发电块：状态行改成「未加载」，并禁用保存。
 * 不这样做的话这里会一直显示「加载中…」，而保存按钮又点不动，管理员看不出原因。
 */
function afLoadFailed(msg) {
  afSetLoaded(false);
  const el = $('af-state');
  if (el) {
    el.innerHTML = '<span class="badge off-badge">未加载</span><span class="dim">' + esc(msg) + '</span>';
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

const btns = ['save-key', 'save-hdr', 'clear-key', 'clear-hdr', 'hdr-add',
  'save-ip-mode', 'save-origin-key', 'clear-origin-key'];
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


/* ================= 爱发电充值（收费管理） ================= */
/*
 * V1 充值通道的配置块：user_id / API Token / 启用开关。
 *
 * 约定（跟后端 POST /api/admin/settings 一致）：
 *   - 字段不传 = 不动，传空串 = 清除；
 *   - Token 输入框留空 = 不修改（打码回显，没法「编辑」，只能覆盖）；
 *   - user_id 是明码完整回显的：改成别的值直接提交；**清空**要先二次确认
 *     （清空 user_id 等于关掉充值入口，不能一删了之）。
 * 凭据存 relay_settings、token 加密，不读环境变量——改这里立即生效，不用重新部署。
 */

/**
 * 配置是否已从服务端**成功加载**。
 *
 * 为什么必须有这个状态：renderAfdian 没跑过（GET /api/admin/settings 失败、或还没返回）
 * 时输入框是空的、勾选框是未勾的。这时点保存会把库里的 user_id 清空、enabled 写成关闭，
 * 接口照样回 200——用户侧下单直接 403，而审计只记字段名，事后查不出是谁清空的。
 * 所以：没加载成功就禁止保存。
 *
 * 不用原生 disabled：禁用的按钮点不动，「配置未加载」的提示就永远没机会出现。
 * 改用 aria-disabled + 置灰，点击仍会进 saveAfdian，进去先给明确提示。
 */
let afLoaded = false;
/** 最近一次加载到的配置：判断「清空 user_id」是不是在清已有值，以及 enabled 有没有可信值 */
let afSnapshot = { userId: '', enabled: null };

function afSetLoaded(ok) {
  afLoaded = Boolean(ok);
  const btn = $('af-save');
  if (!btn) return;
  if (afLoaded) {
    btn.removeAttribute('aria-disabled');
    btn.title = '';
    btn.style.opacity = '';
    btn.style.cursor = '';
  } else {
    btn.setAttribute('aria-disabled', 'true');
    btn.title = '配置未加载，请刷新页面';
    btn.style.opacity = '.5';
    btn.style.cursor = 'default';
  }
}

/** 回显：状态行 + user_id / 开关；Token 输入框每次都清空（留空即不修改） */
function renderAfdian() {
  const el = $('af-state');
  if (!el) return;
  const s = (last && last.settings) || {};
  const af = s.afdian || {};
  const tok = af.token || {};
  el.innerHTML =
    (af.configured
      ? '<span class="badge ok-badge">已配置</span>'
      : '<span class="badge off-badge">未配置</span>') +
    '<span class="dim">user_id：' +
    (af.user_id ? '<code class="masked">' + esc(af.user_id) + '</code>' : '未填') +
    '　Token：' +
    (tok.configured ? '已配置（' + esc(tok.preview || '••••') + '）' : '未配置') +
    '　充值入口：' + (af.enabled === false ? '已关闭' : '已开启') +
    '</span>';

  const uid = $('af-uid');
  if (uid) uid.value = af.user_id || '';
  const chk = $('af-enabled');
  if (chk) chk.checked = af.enabled !== false;
  const tokInput = $('af-token');
  if (tokInput) tokInput.value = '';

  // 记快照并放开保存：之后「清空已有 user_id」要确认、enabled 也只有在有可信值时才提交
  afSnapshot = {
    userId: af.user_id || '',
    enabled: typeof af.enabled === 'boolean' ? af.enabled : null,
  };
  afSetLoaded(true);
}

/** 保存：只提交「跟库里不一样」的字段；token 只有填了才提交（留空 = 不修改） */
async function saveAfdian() {
  if ($('af-err')) $('af-err').textContent = '';
  // 没加载成功就不允许保存：空表单直接提交会清空 user_id 并关掉充值入口（见 afSetLoaded 注释）
  if (!afLoaded) {
    tip('配置未加载，请刷新页面后重试（避免把已有配置覆盖成空）', 'err');
    return;
  }
  const uidEl = $('af-uid');
  const tokEl = $('af-token');
  const chk = $('af-enabled');
  if (!uidEl || !tokEl || !chk) return;

  const payload = {};
  const uid = uidEl.value.trim();
  // user_id：跟库里不一样才提交。清空是在清已有值 -> 二次确认，取消就这一项不发
  if (uid !== afSnapshot.userId) {
    if (uid === '' && afSnapshot.userId) {
      if (!confirm('清空 user_id 会关闭充值入口（用户将无法下单），确定要清空吗？')) {
        tip('已取消清空 user_id，这一项没有提交。', 'info');
      } else {
        payload.afdian_user_id = '';
      }
    } else {
      payload.afdian_user_id = uid;
    }
  }
  // enabled 只在加载到可信值时才提交：没加载成功时不能凭「未勾选」就把开关写成关闭
  if (afSnapshot.enabled !== null) payload.afdian_enabled = Boolean(chk.checked);
  const tok = tokEl.value.trim();
  if (tok) payload.afdian_token = tok;
  // Token 格式粗检：只挡明显的粘贴不全，不做严格校验
  if (tok && tok.length < 8) {
    if ($('af-err')) $('af-err').textContent = 'Token 看起来太短了，检查一下是否粘贴完整。';
    return;
  }
  if (!Object.keys(payload).length) {
    tip('没有要保存的改动。', 'info');
    return;
  }

  tip('保存中…', 'info');
  const btn = $('af-save');
  if (btn) btn.disabled = true;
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
    last = await res.json();
    renderAfdian();
    tip('爱发电配置已保存。', 'ok');
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/** 清除 Token：单独走一次 POST 空串（输入框留空只是「不修改」，清空得显式点） */
async function clearAfdianToken() {
  if (!confirm('清除爱发电 API Token？\n\n清除后无法再查单，充值入口也会按「未配置」处理，需要重新填写。')) return;
  tip('清除中…', 'info');
  const btn = $('af-clear-token');
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ afdian_token: '' }),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      tip('清除失败：' + (e.error || res.status), 'err');
      return;
    }
    last = await res.json();
    renderAfdian();
    tip('爱发电 Token 已清除。', 'ok');
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/** 测试连接：后端真去请求一次爱发电开放 API，失败只提示、不抛 */
async function testAfdian() {
  if ($('af-err')) $('af-err').textContent = '';
  tip('正在测试爱发电连接…', 'info');
  const btn = $('af-test');
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/admin/afdian/test', { method: 'POST' });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    const d = await res.json().catch(() => ({}));
    if (d.ok) {
      tip('爱发电连接正常。', 'ok');
    } else {
      // 错误码 / 错误文案原样给管理员看：好判断是凭据问题还是网络问题
      tip('爱发电连接失败：' + (d.em || (d.ec ? 'ec=' + d.ec : '未知错误')), 'err');
    }
  } catch {
    tip('请求失败：网络错误，稍后再试', 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}



/* ================= Waffo 验签公钥（网站设置 Tab，2026-12-10 加） ================= */
/*
 * Waffo 的 webhook 用平台公钥签，本站验签。Test 与 Production 是**两套平台级公钥**，
 * 所以面板上并排两个输入框，各配各的、各存各的——一次只动一把。
 * 这个键组原来**完全没有界面**（管理员只能手打 curl），拆键之后补上。
 *
 * 数据来自 GET /api/admin/settings 的 settings.waffo.webhook_keys：
 *   { test: boolean, prod: boolean, legacy: boolean }
 * **只有三个布尔，没有任何内容**——公钥连同打码预览后端都不给
 * （理由见 lib/settings.ts 的 SettingsSummary.waffo 注释：一旦对象里能拿到明文，
 *  早晚会有人把它直接回显到页面上）。所以这里**永远不拼公钥内容**，只拼状态。
 *
 * 三条必须守住的语义：
 *   1. **渲染要能容忍 settings.waffo 整个不存在**（后端还没部署 / 老版本 / 缓存）：
 *      一律按「未配置」显示，不许抛错——抛了就是整块白屏，比显示旧状态更糟。
 *   2. **输入框永远留空**：写进去等于不修改；而且框里一旦有内容，就分不清
 *      「管理员刚粘的」和「页面自己填的」，保存到底提交了什么就说不清了。
 *   3. **保存后立刻用回包刷新**（last = await res.json()），不重查一次 GET，
 *      跟联网搜索 / R2 同一套写法。
 *
 * 清除用**单独的按钮**，不复用「输入框留空 + 保存」：后端语义里空串 = 清除，
 * 但空串在输入框里同时是「没填」，同一个按钮没法区分这两件事。
 * 所以保存按钮只负责「粘贴 / 覆盖」，清除走 wf-test-clear / wf-prod-clear 两个按钮
 * （会二次确认，因为清掉 Prod 那把等于关掉真实付款事件的接收）。
 * 旧单键遗留（legacy）只提示，不提供单独的清除入口——它不在 WF_KEYS 里，
 * 要清就等两把新键配好之后走后台接口。
 */

/** 上一次拿到 settings.waffo 了没有。没拿到就不让保存，免得把「不知道现状」当成「可以写」 */
let wfLoaded = false;

/** 两把公钥：输入框 id / 保存按钮 id / 字段名 / 面板上的叫法，都从这张表取，别处不许再拼 */
const WF_KEYS = [
  {
    input: 'wf-test',
    btn: 'wf-test-save',
    clearBtn: 'wf-test-clear',
    label: 'Test 环境',
    field: 'waffo_webhook_public_key_test',
    okTip: 'Test 环境公钥已保存，Waffo 测试环境的推送现在能验过。',
  },
  {
    input: 'wf-prod',
    btn: 'wf-prod-save',
    clearBtn: 'wf-prod-clear',
    label: 'Production 环境',
    field: 'waffo_webhook_public_key_prod',
    okTip: 'Production 环境公钥已保存，真实付款的推送现在能验过。',
  },
];

/** 保存 / 清除按钮在「配置没加载」时置灰但**不 disabled**（跟 R2 / 爱发电同一理由：得能给出提示） */
function wfSetLoaded(ok) {
  wfLoaded = Boolean(ok);
  for (const k of WF_KEYS) {
    for (const id of [k.btn, k.clearBtn]) {
      const btn = $(id);
      if (!btn) continue;
      btn.setAttribute('aria-disabled', wfLoaded ? 'false' : 'true');
      btn.title = wfLoaded ? '' : '配置未加载，请刷新页面';
    }
  }
}

/** 一把公钥的状态徽章。后端只给布尔，这里也只输出徽章，绝不输出内容 */
function wfBadge(configured) {
  return configured
    ? '<span class="badge ok-badge">已配置</span>'
    : '<span class="badge off-badge">未配置</span>';
}

/**
 * 渲染状态行 + 提示行。
 *
 * 状态行一次给三行：Test / Production / 旧单键遗留。
 * Production 那一行是**最要紧的一条**：prod 键没配时验签直接 503，而 503 的后果是
 * 「钱付了，事件收不到」——这是静默的、只有在真付款发生时才暴露的错误，
 * 所以它在三行里用的是警示色，而不是和另外两行一样的灰字。
 */
function renderWaffoKeys() {
  const el = $('wf-state');
  if (!el) return;

  /*
   * 容忍整个 settings.waffo 缺失（后端还没部署 / 老版本 / 回包里没有这个键）：
   * 两级兜底把 undefined 吃成 {}，三个布尔都判 === true，拿不到就是 false，
   * 于是显示「未配置」而不是抛错白屏。这是刻意的取舍——整块不出现比显示旧状态更难查。
   *
   * 但「拿不到」和「库里真的没配」在页面上是同一个样子，所以拿不到时
   * 提示行要说明这一点，否则管理员会以为是自己没配。
   */
  const s = (last && last.settings) || {};
  const wk = (s.waffo && s.waffo.webhook_keys) || {};
  const testOk = wk.test === true;
  const prodOk = wk.prod === true;
  const legacyOk = wk.legacy === true;

  let html = '';
  html += '<div class="staterow"><span class="slbl">Test 环境</span><span>' + wfBadge(testOk) +
    '<span class="dim">Waffo 测试环境的推送</span></span></div>';
  html += '<div class="staterow"><span class="slbl">Production 环境</span><span>' + wfBadge(prodOk) +
    (prodOk
      ? '<span class="dim">真实付款的推送能验过</span>'
      : '<b style="color:#b42318">没配就等于关掉了收款事件：真实付款推过来会回 503，' +
        '钱付了事件收不到</b>') +
    '</span></div>';
  html += '<div class="staterow"><span class="slbl">旧单键遗留</span><span>' + wfBadge(legacyOk) +
    (legacyOk
      ? '<span class="dim">waffo_webhook_public_key 还在库里，目前被当作 Test 那把使用</span>'
      : '<span class="dim">没有旧单键</span>') +
    '</span></div>';
  el.innerHTML = html;

  // 提示行：只讲「现在是什么状态、接下来该干什么」，不复述上面三行
  const note = $('wf-note');
  if (note) {
    const parts = [];
    if (!testOk && !legacyOk) {
      parts.push('Test 那把没配：Waffo 测试环境推过来的事件一律验签失败，本地联调没法端到端跑通。');
    }
    if (!prodOk) {
      parts.push('<b style="color:#b42318">Prod 那把没配：真实付款推过来会 503，钱付了事件收不到。</b>');
    }
    if (legacyOk) {
      parts.push('检测到旧的单键 waffo_webhook_public_key，目前被当作 Test 那把用；' +
        '请把两把新的都配好之后清除它。');
    }
    if (testOk && prodOk && !legacyOk) {
      parts.push('两把都配好了，旧单键也清掉了。');
    }
    if (typeof s.waffo === 'undefined') {
      parts.push('这次没读到后端返回的公钥配置状态（可能是后端版本还旧），上面按「未配置」显示，' +
        '不代表库里真的没有——刷新一下再看。');
    }
    // 面板里有清除按钮（见本块文件头），这里只说「改不了也清不掉」以后怎么核
    parts.push('这里只显示「已配置 / 未配置」，任何时候都不回显公钥内容；' +
      '输入框留空 = 不修改。要核对填进去的到底是哪把，去数据库看 relay_settings 表。');
    note.innerHTML = parts.join(' ');
  }

  wfSetLoaded(true);
}

/**
 * 保存一把公钥。index 取 WF_KEYS 的下标——按钮绑定的时候就把下标给死，
 * 不走「从按钮反查输入框」那套，省得以后改 id 时两边对不上。
 *
 * 结构照抄 saveWebSearch()：401 跳登录、403 提示无权限、!ok 取 e.error、
 * catch 网络错误、finally 复位按钮。校验规则一条都不在这里重写——
 * 后端那三道门（私钥 / 公钥块 / 能解析）才是权威，前端再抄一遍只会两边口径分叉。
 */
async function saveWaffoKey(index) {
  const k = WF_KEYS[index];
  if (!k) return;
  const inputEl = $(k.input);
  const v = inputEl ? inputEl.value.trim() : '';
  if (!v) {
    tip('没有可保存的内容（留空 = 不修改）。', 'info');
    return;
  }
  if (!wfLoaded) {
    tip('配置未加载，请刷新页面后重试', 'err');
    return;
  }
  const btn = $(k.btn);
  if (btn) btn.disabled = true;
  tip('保存中…', 'info');
  try {
    const body = {};
    body[k.field] = v;
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    if (!res.ok) {
      // 后端的 400 文案是给人看的（尤其「检测到这是私钥」那句），原样转出去，不要改写
      const e = await res.json().catch(function () { return {}; });
      tip('保存失败：' + (e.error || res.status), 'err');
      return;
    }
    last = await res.json();
    renderWaffoKeys();
    // 回包渲染完，输入框里那把其实已经落库了，这里清掉它，避免下次点保存重复提交同一段内容
    if (inputEl) inputEl.value = '';
    tip(k.okTip, 'ok');
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/**
 * 清除一把公钥。**必须二次确认**，因为后端语义是「发空串 = 删掉这一项」，
 * 清掉之后那个环境的所有推送立刻验不过：
 *   - 清 Test → Waffo 测试环境的推送全部 401，本地联调断掉；
 *   - 清 Prod → **真实付款的推送全部 503，钱付了事件收不到**。这一条要在确认框里说清楚。
 *
 * 为什么不能复用「输入框留空 + 保存」：空串在输入框里同时表示「没填」，
 * 保存按钮必须把它当「不修改」。两个语义挤在一个按钮上，迟早有人清了个寂寞还以为是清掉了。
 */
async function clearWaffoKey(index) {
  const k = WF_KEYS[index];
  if (!k) return;
  if (!wfLoaded) {
    tip('配置未加载，请刷新页面后重试', 'err');
    return;
  }
  const warn = k.label === 'Production 环境'
    ? '\\n\\n注意：清掉之后真实付款的推送会全部验不过（回 503），钱付了事件收不到，' +
      '要等重新配置并让 Waffo 重放才行。'
    : '\\n\\n清掉之后 Waffo 测试环境的推送会全部验签失败。';
  if (!confirm('清除「' + k.label + '」的公钥？' + warn)) return;

  const btn = $(k.clearBtn);
  if (btn) btn.disabled = true;
  tip('清除中…', 'info');
  try {
    const body = {};
    // 空串 = 清除这一项（后端 setSetting 的语义：空值删行）
    body[k.field] = '';
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    if (!res.ok) {
      const e = await res.json().catch(function () { return {}; });
      tip('清除失败：' + (e.error || res.status), 'err');
      return;
    }
    last = await res.json();
    renderWaffoKeys();
    tip(k.label + '的公钥已清除。', 'ok');
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ================= Waffo 收款渠道 + 出站凭据（收费管理 Tab，2026-12-10 加） ================= */
/*
 * 这里是「用户能不能从 Waffo 下单」那条线。跟上面「Waffo 验签公钥」是**两件事**：
 *   - 验签公钥（网站设置 Tab）：Waffo 付完款推通知过来，我们能不能验过；
 *   - 这里（收费管理 Tab）：我们的后端能不能以商户身份去 Waffo 建会话。
 *
 * ## 两个开关，不是一个三选一
 *
 * 数据来自 GET /api/admin/settings 的 settings.waffo.channel：
 *   {
 *     channel_mode: "afdian" | "waffo",  // 生效值
 *     channel_mode_configured: boolean,           // 库里显式配过没有
 *     environment: "test" | "prod",               // 生效值
 *     environment_configured: boolean,
 *     merchant_id / store_id / product_id_test / product_id_prod: string | null,
 *     api_key_test / api_key_prod: { configured, preview, updated_at },
 *     ready: { test: boolean, prod: boolean },
 *     missing: string[]                            // 当前生效环境还缺哪几项
 *   }
 *
 * 分成两个独立控件是**硬要求**：合成一个三选一会让「切到 test 联调」顺手关掉
 * 正在收真钱的爱发电（这是设计稿改掉的原因，见 page.tsx 那段注释）。
 *
 * ## 三条必须守住的语义（照抄上面爱发电 / 公钥那几块）
 *
 * 1. **容忍 settings.waffo 整个不存在**（后端版本还旧 / 回包里没有）：一律按默认值
 *    显示，不许抛错。抛了整个 init 就断在那，下面的按钮全部没反应。
 * 2. **私钥框永远留空**：放进去的内容等于「不修改」。框里一旦有值就分不清
 *    「管理员刚粘的」和「页面自己填的」，保存到底提交了什么就说不清。
 * 3. **配置没加载成功时不许保存**：空表单提交会把库里的渠道写成默认值、
 *    把已有凭据清掉。用一个 wcLoaded 标记守住（跟 afLoaded / wfLoaded 同款）。
 */

/** 上一次从服务端成功拿到 settings.waffo.channel 了没有。false 时禁止任何保存 */
let wcLoaded = false;

/**
 * 两个开关的合法取值。**和 lib/settings.ts 的 WAFFO_CHANNEL_MODES / WAFFO_ENVIRONMENTS
 * 必须逐字一致**——这里只是下拉框的兜底校验（万一后端回了个没见过的值），
 * 真正的白名单在后端，非法值那边会 400。
 */
const WC_MODES = ['afdian', 'waffo', 'both'];
const WC_ENVS = ['test', 'prod'];

/** 上一次拿到的生效值，用来判断「管理员到底改没改」以及切 prod 要不要确认 */
let wcSnapshot = { mode: 'afdian', env: 'test' };

/**
 * 上一次补账的结果（E1，2026-12-10 加）。null = 这次打开页面还没点过。
 *
 * 它**只由补账按钮写**，服务端不提供、页面加载时也不去查——
 * 查「现在积压多少条」要扫一遍事件表，为一个状态行多打一次库不划算（任务里明确说不扩大范围）。
 * 所以状态行写的是「上次补账的结果」，不是「此刻的积压」，文案必须把这一点说清楚，
 * 否则刷新页面后看到一行旧数字会以为是实时值。
 */
let wcReconcile = null;

/**
 * 补账按钮的进行中标记：防连点。
 *
 * 后端有进程内限流（同一个管理员 20 秒 3 次）兜底，但那个是**兜底**：
 * 让用户点了没反应、等一会儿弹「太频繁」是很差的体验。正常的防抖在按钮自己身上——
 * disabled 由浏览器保证第二次点击根本不会触发 click。
 */
let wcReconciling = false;

/**
 * 渲染状态行 + 开关 + 凭据状态。
 *
 * @param syncInput true = 把生效值填进两个下拉框（只在加载时和保存成功后做）。
 *                  中途刷新不该覆盖管理员已经拨到一半的开关。
 */
function renderWaffoChannel(syncInput) {
  const el = $('wc-state');
  // 元素不存在（页面版本对不上）就直接退出：不能因为这一块把 renderStatus 后面全打断
  if (!el) return;

  // 两级兜底把 undefined 吃成 {}：settings.waffo 缺失时按「全未配置」显示，不抛错
  const s = (last && last.settings) || {};
  const wch = (s.waffo && s.waffo.channel) || {};

  // 两个开关：拿不到就是默认值（afdian / test）。**方向和后端一致**，
  // 界面上显示的和运行时实际用的必须是同一个值，否则管理员会看着 afdian 却在收 Waffo 的钱。
  const mode = WC_MODES.indexOf(String(wch.channel_mode)) >= 0 ? String(wch.channel_mode) : 'afdian';
  const env = WC_ENVS.indexOf(String(wch.environment)) >= 0 ? String(wch.environment) : 'test';
  const modeSet = wch.channel_mode_configured === true;
  const envSet = wch.environment_configured === true;

  const ready = wch.ready || {};
  const keyTest = wch.api_key_test || {};
  const keyProd = wch.api_key_prod || {};

  // 「渠道」徽章：afdian 用灰（现状）、waffo 用绿、both 用绿
  const modeLabel = mode === 'afdian' ? '只走爱发电' : mode === 'waffo' ? '只走 Waffo' : '两条都给';
  const modeBadge = mode === 'afdian'
    ? '<span class="badge off-badge">' + esc(modeLabel) + '</span>'
    : '<span class="badge ok-badge">' + esc(modeLabel) + '</span>';
  // 「环境」徽章：prod **必须是警示色**——它是这一整块里唯一「真扣钱」的状态
  const envBadge = env === 'prod'
    ? '<span class="badge" style="background:#fee4e2;color:#b42318;border-color:#fda29b">prod · 收真钱</span>'
    : '<span class="badge off-badge">test · 不扣钱</span>';

  el.innerHTML =
    '渠道：' + modeBadge + (modeSet ? '' : '<span class="dim">（默认值）</span>') +
    '　环境：' + envBadge + (envSet ? '' : '<span class="dim">（默认值）</span>') +
    '<br><span class="dim">Test 凭据：' + (ready.test === true ? '已配齐' : '未配齐') +
    '　Prod 凭据：' + (ready.prod === true ? '已配齐' : '未配齐') +
    '　私钥：Test ' + (keyTest.configured ? '已配置（' + esc(keyTest.preview || '••••') + '）' : '未配置') +
    '，Prod ' + (keyProd.configured ? '已配置（' + esc(keyProd.preview || '••••') + '）' : '未配置') +
    '</span>' +
    /*
     * 补账那一行（E1）。只有点过按钮才出现，且**永远带「上次补账」前缀**——
     * 这一整行是补账按钮写进去的结果，不是服务端给的实时积压数。
     * 写成「等待 3 条」而不带前缀的话，刷新页面后那个数字会看起来像实时值。
     */
    (wcReconcile ? wcReconcileHtml(wcReconcile) : '');

  // 同步开关（只在加载 / 保存成功后）
  if (syncInput) {
    const modeSel = $('wc-mode');
    if (modeSel) modeSel.value = mode;
    const envSel = $('wc-env');
    if (envSel) envSel.value = env;
    // 明文四项回显（id 类不是秘密，product_id 的 test / prod 填反要靠人眼比对）
    const m = $('wc-merchant');
    if (m) m.value = wch.merchant_id || '';
    const st = $('wc-store');
    if (st) st.value = wch.store_id || '';
    const pt = $('wc-product-test');
    if (pt) pt.value = wch.product_id_test || '';
    const pp = $('wc-product-prod');
    if (pp) pp.value = wch.product_id_prod || '';
    // 私钥框**永远清空**：留空 = 不修改（见本块文件头第 2 条）
    const kt = $('wc-key-test');
    if (kt) kt.value = '';
    const kp = $('wc-key-prod');
    if (kp) kp.value = '';
    // 快照：之后判断「改没改」和「是不是要切 prod」都靠它
    wcSnapshot = { mode: mode, env: env };
  }

  // 提示行：只讲「现在是什么状态、接下来该做什么」，不复述上面的徽章
  const note = $('wc-note');
  if (note) {
    const parts = [];
    if (mode === 'afdian') {
      parts.push('当前<b>只走爱发电</b>：用户看不到 Waffo 入口，等于没接 Waffo 之前。');
    } else if (mode === 'waffo') {
      parts.push('当前<b>只走 Waffo</b>：爱发电入口对用户隐藏，请确认 Waffo 那套凭据已经配齐并能用。');
    } else {
      parts.push('当前<b>两条路径都给用户</b>：用户在 /orders 上自己选。');
    }
    // 渠道切到 Waffo 但凭据没配齐：这是最容易被忽略的前后矛盾，必须单独说
    if (mode !== 'afdian') {
      const missing = Array.isArray(wch.missing) ? wch.missing : [];
      if (missing.length) {
        parts.push('<b style="color:#b42318">但 ' + esc(env) + ' 环境还缺：' +
          esc(missing.join(' / ')) + '，现在下单会失败（会提示未配置）。</b>');
      }
    }
    if (env === 'prod') {
      parts.push('<b style="color:#b42318">环境是 prod：这是真的在收钱。</b>');
    }
    if (typeof s.waffo === 'undefined' || typeof wch.channel_mode === 'undefined') {
      parts.push('这次没读到后端的渠道配置（可能是后端版本还旧），上面按默认值显示，' +
        '不代表库里真的是默认值——刷新一下再看。');
    }
    note.innerHTML = parts.join(' ');
  }

  wcSetLoaded(true);
}

/**
 * 补账结果 → 状态行里那一行 HTML（E1）。
 *
 * 只写**能让人做决定**的那几个数：扫描 / 已入账 / 仍等待 / 要人看 / 失败。
 * 「skipped」（被别人占着）不进状态行——它是正常现象，进 toast 里说一句就够了，
 * 放进这一行只会让人以为多了个新指标。
 *
 * 数字为空（后端版本还旧、字段缺失）时按 0 显示。**不显示 undefined**：
 * 那会让管理员以为补账真的扫了 0 条，而实际是「这次没读到结果」。
 */
function wcReconcileHtml(r) {
  const n = (v) => { const x = Number(v); return isFinite(x) ? x : 0; };
  const parts = [
    '扫描 ' + n(r.scanned) + ' 条',
    '已入账 ' + n(r.credited) + ' 条',
    '仍等待 ' + n(r.stillAwaiting) + ' 条',
  ];
  // 需要人看的：lib 只给合计（anomaly + unattributable），这里如实叫「要人看」，
  // 不拆成两个数——拆出来的必然是编的
  if (n(r.needsAttention) > 0) parts.push('要人看 ' + n(r.needsAttention) + ' 条');
  // 失败 / 跳过只在非零时出现：每次补账都是 0 的话，这一行会变成噪声
  if (n(r.errors) > 0) parts.push('没处理完 ' + n(r.errors) + ' 条');
  if (n(r.skipped) > 0) parts.push('跳过 ' + n(r.skipped) + ' 条');
  return '<br><span class="dim">上次补账：' + parts.join('　') + '</span>';
}

/**
 * 保存 / 测试按钮在「配置没加载」时置灰但**不 disabled**，跟 afSetLoaded / wfSetLoaded 同一理由：
 * 禁用的按钮点不动，「配置未加载」的提示就永远没机会出现。
 */
function wcSetLoaded(ok) {
  wcLoaded = Boolean(ok);
  const ids = ['wc-save-switch', 'wc-save-cred', 'wc-test', 'wc-clear-key-test', 'wc-clear-key-prod', 'wc-reconcile'];
  for (const id of ids) {
    const btn = $(id);
    if (!btn) continue;
    // 正在补账的那个按钮**不许**被这里恢复成可用：它的 disabled 归补账流程自己管
    if (id === 'wc-reconcile' && wcReconciling) {
      btn.setAttribute('aria-disabled', 'false');
      btn.title = '';
      btn.style.opacity = '';
      continue;
    }
    btn.setAttribute('aria-disabled', wcLoaded ? 'false' : 'true');
    btn.title = wcLoaded ? '' : '配置未加载，请刷新页面';
    btn.style.opacity = wcLoaded ? '' : '.5';
  }
}

/**
 * 保存两个开关。**只提交改过的那个**（或两个都改了就都提交）。
 *
 * 为什么切 prod 要单独二次确认：它不是「改个配置」——点了之后用户下单就开始真的扣钱。
 * 下拉框总共两格，手滑拨一下的代价不可撤销（已经付掉的钱不会自己退，退款要去 Waffo 后台）。
 * 所以只有「从别的值切到 prod」才弹确认；已经是 prod 再保存不弹（否则每存一次烦一次）。
 */
async function saveWaffoChannelSwitch() {
  const errEl = $('wc-err');
  if (errEl) errEl.textContent = '';
  if (!wcLoaded) {
    tip('配置未加载，请刷新页面后重试（避免把已有配置覆盖成默认值）', 'err');
    return;
  }
  const modeSel = $('wc-mode');
  const envSel = $('wc-env');
  if (!modeSel || !envSel) return;

  const mode = modeSel.value;
  const env = envSel.value;

  // 兜底校验：正常情况下下拉框只可能是那几项，但别拿「浏览器给的」当可信输入
  if (WC_MODES.indexOf(mode) < 0 || WC_ENVS.indexOf(env) < 0) {
    if (errEl) errEl.textContent = '开关的取值不认识，请刷新页面后重试。';
    return;
  }

  const payload = {};
  if (mode !== wcSnapshot.mode) payload.waffo_channel_mode = mode;
  if (env !== wcSnapshot.env) payload.waffo_environment = env;

  if (!Object.keys(payload).length) {
    tip('开关没有变化，不用保存。', 'info');
    return;
  }

  /*
   * 切到 prod：确认框要**把后果说具体**，不能只说「确定吗」。
   * 只说「确定吗」的话，管理员一天点十几次确认框，根本不会读。
   */
  if (payload.waffo_environment === 'prod') {
    if (!confirm(
      '把 Waffo 环境切到 prod？\n\n' +
      '切过去之后，用户从 Waffo 下单会**真的被扣钱**，每一笔都进 Waffo 生产环境。\n' +
      '请确认：① prod 的商品 ID 和私钥都配好了；② 已经点过「测试连接」。\n\n' +
      '切错了可以把环境切回 test，但**已经付掉的钱不会自己退**（退款要去 Waffo 后台操作）。'
    )) {
      // 取消：把下拉拨回快照值。留着 prod 不提交 = 界面在骗人（显示 prod、实际还是 test）
      envSel.value = wcSnapshot.env;
      tip('已取消，环境没有切换。', 'info');
      return;
    }
  }

  /*
   * 从 prod 切回 test 也确认一下：这不是因为危险，而是因为切回去之后
   * **正在进行中的 pending 订单会对不上环境**（重试建会话会被拒）。
   * 一句话提示比让人事后猜好。
   */
  if (wcSnapshot.env === 'prod' && payload.waffo_environment === 'test') {
    if (!confirm('把 Waffo 环境切回 test？\n\n已经在 prod 下单但还没付的订单会对不上环境，' +
      '用户需要重新下单。已付的订单不受影响（Webhook 那边按环境各验各的）。')) {
      envSel.value = wcSnapshot.env;
      tip('已取消，环境没有切换。', 'info');
      return;
    }
  }

  const btn = $('wc-save-switch');
  if (btn) btn.disabled = true;
  tip('保存中…', 'info');
  try {
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    if (!res.ok) {
      const e = await res.json().catch(function () { return {}; });
      tip('保存失败：' + (e.error || res.status), 'err');
      return;
    }
    last = await res.json();
    renderWaffoChannel(true);
    /*
     * 切过环境的这次保存，**把缓存窗口那句话一并显示出来**。
     *
     * 文案由后端给（回包里的 waffo_switch_warning，秒数就是 SETTINGS_CACHE_MS），
     * 这里只负责显示、**不自己拼数字**——写死在前端的话，后端哪天改了 TTL，
     * 这里就变成一句过期的承诺。别把这件事简化成本地拼字符串。
     *
     * 同一句话也会进 wc-err：toast 会消失，而这个提醒要能回头再看一眼。
     */
    if (last && last.waffo_switch_warning) {
      tip(last.waffo_switch_warning, 'ok');
      const errEl = $('wc-err');
      if (errEl) errEl.textContent = String(last.waffo_switch_warning);
    } else {
      tip('开关已保存。', 'ok');
    }
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/**
 * 保存凭据六项。**只提交改过的字段**：
 *   - ID 类（merchant / store / 两个 product）：跟库里的值比较，改过才提交；
 *   - 私钥：只有框里填了才提交（留空 = 不修改，清除走单独的按钮）。
 *
 * 为什么 ID 类要做「改过才提交」：这四项是明码完整回显的，如果每次都全量提交，
 * 某个人在另一个标签页改了 merchant_id，这边一保存就把它覆盖回旧值——
 * 而审计只记字段名，事后完全查不出是谁覆盖的。
 */
async function saveWaffoChannelCreds() {
  const errEl = $('wc-err');
  if (errEl) errEl.textContent = '';
  if (!wcLoaded) {
    tip('配置未加载，请刷新页面后重试（避免把已有配置覆盖成空）', 'err');
    return;
  }
  const s = (last && last.settings) || {};
  const wch = (s.waffo && s.waffo.channel) || {};

  const payload = {};
  // 字段名 → 输入框 id → 库里当前值。三样放一张表，避免三个地方各写一遍拼错
  const FIELDS = [
    { field: 'waffo_merchant_id', id: 'wc-merchant', current: wch.merchant_id || '' },
    { field: 'waffo_store_id', id: 'wc-store', current: wch.store_id || '' },
    { field: 'waffo_product_id_test', id: 'wc-product-test', current: wch.product_id_test || '' },
    { field: 'waffo_product_id_prod', id: 'wc-product-prod', current: wch.product_id_prod || '' },
  ];
  for (const f of FIELDS) {
    const el = $(f.id);
    if (!el) continue;
    const v = el.value.trim();
    if (v !== String(f.current).trim()) payload[f.field] = v;
  }

  // 私钥：填了才提交。textContent 用 .value，**不 trim 掉中间内容**（多行 PEM 的换行必须保留）；
  // 只在首尾去掉空白——粘贴时常带一个尾巴换行，服务端也 trim，两边一致。
  const kt = $('wc-key-test');
  const keyTest = kt ? kt.value.trim() : '';
  if (keyTest) payload.waffo_api_key_test = keyTest;
  const kp = $('wc-key-prod');
  const keyProd = kp ? kp.value.trim() : '';
  if (keyProd) payload.waffo_api_key_prod = keyProd;

  if (!Object.keys(payload).length) {
    tip('没有要保存的改动。', 'info');
    return;
  }

  // 前端粗检：只拦「明显不是私钥」的（填了公钥 / 太短）。
  // 真正的解析校验在后端（loadPrivateKey 那一步），这里绝不重复实现一遍，
  // 否则两边口径迟早分叉。
  for (const [field, v] of [['waffo_api_key_test', keyTest], ['waffo_api_key_prod', keyProd]]) {
    if (!v) continue;
    if (v.indexOf('BEGIN PUBLIC KEY') >= 0) {
      if (errEl) errEl.textContent = '「' + field + '」里填的看起来是**公钥**。这里要填 API 私钥，' +
        '公钥请填到「网站设置 → Waffo 验签公钥」那一块。';
      return;
    }
    if (v.length < 100) {
      if (errEl) errEl.textContent = '「' + field + '」看起来太短，检查一下是否粘贴完整（私钥一般有一千多字符）。';
      return;
    }
  }

  const btn = $('wc-save-cred');
  if (btn) btn.disabled = true;
  tip('保存中…', 'info');
  try {
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    if (!res.ok) {
      // 后端的 400 文案是给人看的（尤其「这是公钥不是私钥」那句），原样转出去，不要改写
      const e = await res.json().catch(function () { return {}; });
      tip('保存失败：' + (e.error || res.status), 'err');
      return;
    }
    last = await res.json();
    renderWaffoChannel(true);
    tip('Waffo 凭据已保存。', 'ok');
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/**
 * 清除一把私钥。**必须二次确认**：清掉之后那个环境立刻不可用
 * （下单会提示「缺少 waffo_api_key_xxx」），正在用 prod 收钱时清掉就等于停收。
 */
async function clearWaffoApiKey(env) {
  const errEl = $('wc-err');
  if (errEl) errEl.textContent = '';
  if (!wcLoaded) {
    tip('配置未加载，请刷新页面后重试', 'err');
    return;
  }
  const isProd = env === 'prod';
  const field = 'waffo_api_key_' + env;
  const warn = isProd
    ? '\n\n注意：如果现在环境是 prod，清掉之后**真实收款立刻停掉**（下单会提示未配置），' +
      '要等重新配上才行。'
    : '\n\n清掉之后 Test 环境没法下单联调。';
  if (!confirm('清除 ' + env + ' 环境的 API 私钥？' + warn)) return;

  const btn = $(isProd ? 'wc-clear-key-prod' : 'wc-clear-key-test');
  if (btn) btn.disabled = true;
  tip('清除中…', 'info');
  try {
    const body = {};
    // 空串 = 清除这一项（setSetting 的语义：空值删行）
    body[field] = '';
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    if (!res.ok) {
      const e = await res.json().catch(function () { return {}; });
      tip('清除失败：' + (e.error || res.status), 'err');
      return;
    }
    last = await res.json();
    renderWaffoChannel(true);
    tip(env + ' 环境的私钥已清除。', 'ok');
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/**
 * 「测试连接」：调 POST /api/admin/waffo/test，测**当前生效环境**。
 *
 * 结果按 steps 逐条拼出来，而不是只说「成功 / 失败」——
 * 因为「凭据缺失」「私钥解析失败」「签名失败」三种情况的修法完全不同，
 * 糊成一句「失败」等于让人去猜。
 *
 * 界面上那句边界提示（page.tsx 的 wc-note）和这里的成功文案必须一致：
 * 这个按钮**不发请求、不建单、不花钱**，通过只代表本地能力齐了。
 */
async function testWaffo() {
  const errEl = $('wc-err');
  if (errEl) errEl.textContent = '';
  if (!wcLoaded) {
    tip('配置未加载，请刷新页面后重试', 'err');
    return;
  }
  tip('正在检查 Waffo 凭据…', 'info');
  const btn = $('wc-test');
  if (btn) btn.disabled = true;
  try {
    // 不传 env = 用后端当前生效的环境，跟用户此刻看到的开关一致
    const res = await fetch('/api/admin/waffo/test', { method: 'POST' });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    const d = await res.json().catch(function () { return {}; });
    const steps = Array.isArray(d.steps) ? d.steps : [];
    // 把每一步拼成「✔ / ⚠ / ✘ + 名称 + 说明」。
    // **warn 不能画成 ✘**：ID 前缀不像 Waffo 的写法只是提醒（见后端注释），
    // 画成失败会让人去改一个本来没错的配置。
    const lines = steps.map(function (st) {
      const mark = st && st.level === 'warn' ? '⚠ ' : (st && st.level === 'fail' ? '✘ ' : '✔ ');
      return mark + String((st && st.name) || '') +
        (st && st.detail ? '：' + String(st.detail) : '');
    });
    /*
     * 成功文案要区分「远程层跑过没有」：
     *   - remote=true → Waffo 真的认了这把签名，可以放心；
     *   - remote=false → 只验了本地，**不能说「通过」**（那会让人以为 Waffo 侧也验了）。
     * 这个区别是这块提示的全部意义所在，别图省事合成一句。
     */
    const head = d.ok
      ? (d.remote === true
        ? 'Waffo 凭据检查通过（' + String(d.env || '') + ' 环境）：本地能力齐了，且 Waffo 已接受这把私钥的签名。它不建单、不扣钱；但签名通过不等于一定能收款（商品 / 环境 / 风控仍可能拦）。'
        : '本地检查通过（' + String(d.env || '') + ' 环境），但**没有做远程验签**：「Waffo 认不认这把钥匙」这次没验。')
      : 'Waffo 凭据检查未通过（' + String(d.env || '') + ' 环境）。';
    if (lines.length) {
      // 用 err 通道显示细节：它就在按钮下方，比 toast 能停留，也不会一闪而过
      if (errEl) errEl.textContent = head + '\n' + lines.join('\n');
      tip(d.ok ? '凭据检查通过。' : '凭据检查未通过，详情见按钮下方。', d.ok ? 'ok' : 'err');
    } else {
      // 后端没给 steps（版本还旧 / 异常）：至少把 ok 讲清楚，别静默
      tip(d.ok ? 'Waffo 凭据检查通过。' : ('Waffo 凭据检查失败：' + (d.em || '未知原因')), d.ok ? 'ok' : 'err');
    }
  } catch {
    tip('请求失败：网络错误，稍后再试', 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/**
 * 「补录入账」：调 POST /api/admin/waffo/reconcile（E1，2026-12-10 加）。
 *
 * ## 它和「测试连接」的区别（必须讲清楚，否则用法全错）
 *
 * 测试连接只读探测：不碰库、不动钱。补账**会真的改订单状态、会真的加额度**
 * （test 订单只改状态），也是这一块里唯一会动钱的动作。所以：
 *   - 成功时按「补了几条」分档文案：补到钱了说补到了，一条没补不能说「成功」；
 *   - 有「needsAttention」时**必须**提示「要人去事件行上看」——那几条不会自己好；
 *   - 有「stillAwaiting」时提示「订单可能还没落库，过一会儿再点一次」。
 *
 * ## 防抖
 *
 * 两层，顺序不重要但两层都要有：
 *   1. 按钮「disabled」（同步设的，第二次点击根本不会触发 click；「wcReconciling」
 *      另外挡住「键盘回车 / 脚本重复调用」这条路）；
 *   2. 后端进程内限流（同一个管理员 20 秒 3 次）。
 * 第 1 层是给人看的，第 2 层是兜底——**不能只靠第 2 层**：让人点了没反应、
 * 过一会儿才弹「太频繁」是很差的体验。
 *
 * ## 结果去哪
 *
 * 一个地方只显示一次不够：toast 会消失，而「仍等待 3 条」这种数字需要能回头看。
 * 所以 toast 说一句话（带结论），「wc-state」状态行里留一行明细（带数字），
 * 两处口径一致，都由 「wcReconcileHtml」/ 这里的「head」 从同一份回包里拼。
 */
async function reconcileWaffoOrders() {
  const errEl = $('wc-err');
  if (errEl) errEl.textContent = '';
  if (wcReconciling) return;
  const btn = $('wc-reconcile');
  if (!wcLoaded) {
    tip('配置未加载，请刷新页面后重试', 'err');
    return;
  }

  wcReconciling = true;
  if (btn) {
    btn.disabled = true;
    // 按钮文字临时改成进度：这一块最长会跑好几个事务，只转个圈不知道它在干嘛
    btn.setAttribute('data-label', btn.textContent || '');
    btn.textContent = '补录中…';
  }
  tip('正在补录入账…', 'info');
  try {
    // 不带 limit = 用后端默认值（50）。**不在前端写死数字**：
    // 上限是后端的事，写死在前端的话哪天改了规则这里就成了一句假承诺。
    const res = await fetch('/api/admin/waffo/reconcile', { method: 'POST' });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    const d = await res.json().catch(function () { return {}; });
    if (!res.ok) {
      // 后端原则上不会走到这里（业务结果一律 200）；真走到了说明是网关 / 版本问题，
      // 原样把状态码报出来，别编一个「补账完成」
      tip('补账请求失败：HTTP ' + res.status, 'err');
      return;
    }

    /*
     * 五个数都按「拿不到就是 0」处理：后端版本还旧、回包缺字段时，
     * 宁可显示 0 也不能显示 undefined / NaN。但**结论文案只依赖这几个 0/非 0**，
     * 所以缺字段时最坏的结果是「看起来一条没补」，不会假装补到了。
     */
    const n = (v) => { const x = Number(v); return isFinite(x) ? x : 0; };
    const scanned = n(d.scanned);
    const credited = n(d.credited);
    const awaiting = n(d.stillAwaiting);
    const attention = n(d.needsAttention);
    const errors = n(d.errors);
    const skipped = n(d.skipped);

    // 状态行：先把结果存下来再重渲染，重渲染会把整行按最新数据重拼
    wcReconcile = { scanned: scanned, credited: credited, stillAwaiting: awaiting,
      needsAttention: attention, skipped: skipped, errors: errors };
    renderWaffoChannel(false);

    /*
     * 结论文案分档。顺序是**从严重到轻微**：有错误先说错误，
     * 因为那一条盖过其余所有数字（这次补账根本没跑完，其余数字不可信）。
     */
    let head;
    if (d.em) {
      // 后端给的 em 已经是一句人话（太频繁 / 读库失败），原样转出，不改写
      head = '补账没跑成：' + String(d.em);
    } else if (errors > 0) {
      head = '补账跑完了，但有 ' + errors + ' 条没处理完，过一会儿再点一次。';
    } else if (credited > 0) {
      head = '补账完成：扫描 ' + scanned + ' 条，入账 ' + credited + ' 条' +
        (awaiting > 0 ? '，仍有 ' + awaiting + ' 条订单还没落库（过一会儿再点一次补）。' : '。');
    } else if (scanned === 0) {
      head = '补账完成：没有等待补账的事件（现在没有积压）。';
    } else {
      head = '补账完成：扫描 ' + scanned + ' 条，入账 0 条' +
        (awaiting > 0 ? '，' + awaiting + ' 条的订单还没落库，过一会儿再点一次。' : '。');
    }
    // 要人看的那几条**必须单独提**：它们不会因为多等一会儿或再点一次就自己好
    if (attention > 0) {
      head += ' ⚠ 另有 ' + attention + ' 条需要人工看（撞单 / 环境不符 / 无法归户），' +
        '去看这些事件行的 credit_note，再点也不会自己好。';
    }
    if (skipped > 0) head += ' 跳过 ' + skipped + ' 条（另一个补账正在处理它们）。';

    /*
     * 明细写进 err 通道（按钮下方那块，会停留）而不是只发 toast：
     * 补账是「点一下看看结果」的动作，结果要能回头再看一眼。
     * 但**颜色不能按错误处理**：除「没跑成 / 没处理完」之外，这些都是正常结论。
     */
    if (errEl) errEl.textContent = head;
    const bad = Boolean(d.em) || errors > 0 || attention > 0;
    tip(bad ? '补账完成，有需要留意的地方，详情见按钮下方。' : '补账完成。', bad ? 'err' : 'ok');
  } catch {
    tip('补账请求失败：网络错误，稍后再试', 'err');
  } finally {
    /*
     * 恢复按钮必须在 finally 里：上面 401 那条 return 会直达这里。
     * 少了这一段，401 之后按钮会永远卡在「补录中…」——用户只能刷新页面。
     */
    wcReconciling = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = btn.getAttribute('data-label') || '补录入账（扫描等待中的事件）';
      btn.removeAttribute('data-label');
    }
  }
}

/* ================= 联网搜索（2026-12-06） ================= */
/*
 * 跟爱发电 Token 同一套写法：加密存库、只回打码预览、留空 = 不修改、
 * 清除要显式点按钮 + 二次确认。
 *
 * 为什么没有「测试连接」：测试要发一次真实搜索（花钱且有副作用），
 * 不适合放在「保存」旁边随手点。配错的表现是联网回 401，
 * 日志里看得到，比一个会花钱的测试按钮更可预期。
 */
let wsLoaded = false;

function wsSetLoaded(ok) {
  wsLoaded = Boolean(ok);
  const btn = $('ws-save');
  if (!btn) return;
  if (wsLoaded) {
    btn.removeAttribute('aria-disabled');
    btn.title = '';
    btn.style.opacity = '';
    btn.style.cursor = '';
  } else {
    btn.setAttribute('aria-disabled', 'true');
    btn.title = '配置未加载，请刷新页面';
    btn.style.opacity = '.5';
    btn.style.cursor = 'default';
  }
}

/** 回显状态行；输入框每次清空（留空 = 不修改，避免把打码值当新值提交上去） */
function renderWebSearch() {
  const el = $('ws-state');
  if (!el) return;
  const s = (last && last.settings) || {};
  const ws = s.web_search || {};
  const k = ws.key || {};
  el.innerHTML = ws.configured
    ? '<span class="badge ok-badge">已配置</span>' +
      '<span class="dim">联网可用（Key：' + esc(k.preview || '••••') + '）</span>'
    : '<span class="badge off-badge">未配置</span>' +
      '<span class="dim">用户点联网会看到「暂未开放」</span>';
  const input = $('ws-key');
  if (input) input.value = '';
  /*
   * 今日搜索花费（2026-12-06）：这笔钱是站长自己出的，必须能直接看见，
   * 否则「每日限额」只是纸面数字，真花多少只能等下月看供应商账单。
   * 拿不到就显示「—」，不显示假数据（和额度那块的原则一致）。
   */
  const spend = (last && last.web_search_spend) || null;
  if (el && spend) {
    el.innerHTML +=
      '<span class="dim" style="margin-left:10px">今日搜索：' +
      esc(String(spend.total ?? 0)) + ' 次，计费 ' + esc(String(spend.billable ?? 0)) +
      ' 次，共 ¥' + esc(Number(spend.costCny ?? 0).toFixed(3)) + '</span>';
  }
  wsSetLoaded(true);
}

async function saveWebSearch() {
  const el = $('ws-key');
  const v = el ? el.value.trim() : '';
  if (!v) {
    tip('没有要保存的改动（留空 = 不修改）。', 'info');
    return;
  }
  if (!wsLoaded) {
    tip('配置未加载，请刷新页面后重试', 'err');
    return;
  }
  if (v.length < 16) {
    tip('Key 看起来太短了，检查一下是否粘贴完整。', 'err');
    return;
  }
  const btn = $('ws-save');
  if (btn) btn.disabled = true;
  tip('保存中…', 'info');
  try {
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ web_search_key: v }),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      tip('保存失败：' + (e.error || res.status), 'err');
      return;
    }
    last = await res.json();
    renderWebSearch();
    tip('搜索 Key 已保存，联网立即可用。', 'ok');
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function clearWebSearch() {
  if (!confirm('清除联网搜索 Key？\n\n清除后用户点联网会看到「暂未开放」，需要重新填写才能恢复。')) return;
  const btn = $('ws-clear');
  if (btn) btn.disabled = true;
  tip('清除中…', 'info');
  try {
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ web_search_key: '' }),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      tip('清除失败：' + (e.error || res.status), 'err');
      return;
    }
    last = await res.json();
    renderWebSearch();
    tip('搜索 Key 已清除。', 'ok');
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}


/* ================= 图片存储 Cloudflare R2（网站设置 Tab，2026-12-06） ================= */
/*
 * 网页对话的图片字节落在 R2（见 lib/r2.ts 文件头）；配齐了才开，缺一项就整体关闭
 * （fail-closed：「看起来配好了、其实一直 403」比「明确没配」难查得多）。
 *
 * 数据来自 GET /api/admin/settings：
 *   settings.r2 = { configured, account_id, bucket, endpoint, access_key_id,
 *                   secret: { configured }, source: { accountId, bucket, endpoint, accessKeyId, secretKey } }
 *   顶层 r2_missing = 还差哪几项（空数组 = 配齐）
 *
 * 三条必须守住的语义：
 *   1. **secret 只进不出**：库里有也只显示「已配置」，连打码预览都不给
 *      （R2 的 secret 只有 32 个随机字符，露头尾就是在帮着缩小尝试空间）。
 *      所以 secret 输入框永远留空，留空 = 不修改，清掉得点「清除」。
 *   2. **四个明文项是「回显 + 留空不改」**：它们能读回来，所以输入框里预填当前值；
 *      只提交跟库里不一样的字段（跟爱发电 user_id 同一套做法）。
 *      直接发空串会被后端当成「清除」——那样一保存就把整份配置抹了。
 *   3. **source.X = "env"** 要提示出来：那一项是环境变量兜底的，面板里清了它值还在。
 *
 * 「测试连接」走独立端点 POST /api/admin/r2/test：headBucket() 是服务端函数，
 * 前端只能让服务端代跑一次 bucket 级的 HEAD。
 */

/** 配置是否已从服务端加载成功。没加载成功就不让保存——空表单提交会把库里的值全清掉 */
let r2Loaded = false;

/** 上一次从服务端拿到的明文四项，用来判断「改没改」（secret 不在里面，它永远不回显） */
let r2Snapshot = { account_id: '', bucket: '', endpoint: '', access_key_id: '' };

/** 输入框 id ↔ 字段名，顺序就是面板上的顺序 */
const R2_PLAIN = [
  ['r2-account-id', 'account_id'],
  ['r2-bucket', 'bucket'],
  ['r2-endpoint', 'endpoint'],
  ['r2-access-key', 'access_key_id'],
];

/** source 的键名是驼峰（settings.ts 的 R2Settings.source），跟下划线字段名不是同一套 */
const R2_SOURCE_KEY = {
  account_id: 'accountId',
  bucket: 'bucket',
  endpoint: 'endpoint',
  access_key_id: 'accessKeyId',
  secret_key: 'secretKey',
};

/** 字段名 → 面板上的中文名，提示文案统一从这里取 */
const R2_LABEL = {
  account_id: 'account_id',
  bucket: 'bucket',
  endpoint: 'endpoint',
  access_key_id: 'access_key_id',
  secret_key: 'secret_key',
};

/**
 * 保存按钮在「配置没加载」时置灰但**不 disabled**：
 * 和爱发电那块同一个理由——真 disabled 了没法给提示，管理员只会觉得按钮坏了。
 */
function r2SetLoaded(ok) {
  r2Loaded = Boolean(ok);
  const btn = $('r2-save');
  if (btn) btn.setAttribute('aria-disabled', r2Loaded ? 'false' : 'true');
}

/** 状态行 + 预填输入框。syncInput=false 时不动输入框（保存完不覆盖管理员正在改的东西） */
function renderR2(syncInput) {
  const el = $('r2-state');
  if (!el) return;
  const s = (last && last.settings) || {};
  const r2 = s.r2 || {};
  const src = r2.source || {};
  const sec = r2.secret || {};

  // 主状态：配齐了 / 没配齐（没配齐时把缺的项列出来，比一个「未配置」有用得多）
  let html = r2.configured
    ? '<span class="badge ok-badge">已配置</span><span class="dim">网页对话的图片会存进 R2</span>'
    : '<span class="badge off-badge">未配置</span>';
  const missing = (last && last.r2_missing) || [];
  if (!r2.configured) {
    html += '<span class="dim">图片存储整体关闭，历史图在对话里只显示「[N 张图片]」' +
      (missing.length ? '；还缺 ' + esc(missing.map(function (k) { return R2_LABEL[k] || k; }).join(' / ')) : '') +
      '</span>';
  }
  // secret 永远只有布尔。哪怕配齐了也只说「已配置」，不给任何预览
  html += '<span class="dim">· secret：</span>' +
    (sec.configured ? '<span class="badge ok-badge">已配置</span>' : '<span class="badge off-badge">未配置</span>');
  el.innerHTML = html;

  if (syncInput !== false) {
    // 四项明文：回显生效值（endpoint 可能是拼出来的默认值，照实显示最直观）
    const ep = $('r2-endpoint');
    if (ep) ep.value = r2.endpoint || '';
    const acc = $('r2-account-id');
    if (acc) acc.value = r2.account_id || '';
    const bkt = $('r2-bucket');
    if (bkt) bkt.value = r2.bucket || '';
    const ak = $('r2-access-key');
    if (ak) ak.value = r2.access_key_id || '';
  }
  // secret 框：**无条件清空**。它是密码框，预填任何东西（哪怕是占位符）都会让人以为「已经填好了」
  const sk = $('r2-secret');
  if (sk) sk.value = '';

  r2Snapshot = {
    account_id: r2.account_id || '',
    bucket: r2.bucket || '',
    endpoint: r2.endpoint || '',
    access_key_id: r2.access_key_id || '',
  };

  // 环境变量兜底的项：那一格是「库里没配、但值在生效」，单列一行提示。
  // 不说的话，管理员在面板里清了它、保存成功、值却还在，看起来像「清除没生效」。
  const envNote = $('r2-env-note');
  if (envNote) {
    const fromEnv = Object.keys(R2_SOURCE_KEY).filter(function (f) {
      return src[R2_SOURCE_KEY[f]] === 'env';
    });
    envNote.innerHTML = fromEnv.length
      ? '⚠️ 这几项来自环境变量兜底（面板里没有值）：<b>' +
        esc(fromEnv.map(function (f) { return R2_LABEL[f]; }).join(' / ')) +
        '</b>。在面板里保存后会以面板的值为准；想彻底关掉得去改环境变量。'
      : '';
    envNote.style.display = fromEnv.length ? '' : 'none';
  }

  // 「清除」按钮只在 secret 配过时才有意义
  const clearBtn = $('r2-clear-secret');
  if (clearBtn) clearBtn.style.display = sec.configured ? '' : 'none';

  r2SetLoaded(true);
}

/**
 * 收集要提交的字段：四项明文只提交**跟库里不一样**的，secret 只有填了才提交。
 * 一个都没改就返回 null（不发空请求）。
 *
 * ⚠️ 这里绝不能「把输入框的值原样全发一遍」：后端收空串 = 清除，
 * 手滑清空一格再点保存，就等于把那一项抹掉了（endpoint 抹掉倒还好，会被拼回来）。
 */
function collectR2() {
  const payload = {};
  for (const pair of R2_PLAIN) {
    const el = $(pair[0]);
    if (!el) continue;
    const v = el.value.trim();
    if (v !== (r2Snapshot[pair[1]] || '')) payload[pair[1]] = v;
  }
  const skEl = $('r2-secret');
  const sk = skEl ? skEl.value.trim() : '';
  if (sk) payload.secret_key = sk;
  return Object.keys(payload).length ? payload : null;
}

/** 保存：只发改动过的字段（见 collectR2） */
async function saveR2() {
  if (!r2Loaded) {
    tip('配置未加载，请刷新页面后重试（避免把已有配置覆盖成空）', 'err');
    return;
  }
  const patch = collectR2();
  if (!patch) {
    tip('没有要保存的改动。输入框留空 = 不修改，要清掉 secret 请点「清除 secret」。', 'info');
    return;
  }

  // 前端粗检只做**一眼就是错的**那几条，规则跟后端 api/admin/settings 的 R2 分支同一把尺子。
  // 前端多查的话，后端能存的值前端存不进去；少查的话，用户得等一个来回才知道错了。
  const err = r2Validate(patch);
  if (err) { tip(err, 'err'); return; }

  const body = {};
  for (const k in patch) body['r2_' + k] = patch[k];

  const btn = $('r2-save');
  if (btn) btn.disabled = true;
  tip('保存中…', 'info');
  try {
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    if (!res.ok) {
      const e = await res.json().catch(function () { return {}; });
      tip('保存失败：' + (e.error || res.status), 'err');
      return;
    }
    last = await res.json();
    renderR2(true);
    const missing = (last && last.r2_missing) || [];
    if (missing.length) {
      // 保存成功但还没配齐：这很常见（一次只填一项），说清楚「保存了，但功能还没开」
      tip('已保存，但还缺 ' + missing.map(function (k) { return R2_LABEL[k] || k; }).join(' / ') +
        '，图片存储仍然关闭。', 'info');
    } else {
      tip('图片存储配置已保存，可以点「测试连接」确认能不能用。', 'ok');
    }
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/** 前端粗检，规则与后端对应（后端才是权威，这里只为了少一个来回） */
function r2Validate(patch) {
  if (patch.account_id && !/^[0-9a-f]{32}$/i.test(patch.account_id)) {
    return 'account_id 看起来不对：应该是 32 位十六进制字符（不要带域名后缀）';
  }
  if (patch.bucket && !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(patch.bucket)) {
    return 'bucket 看起来不对：3–63 位小写字母 / 数字 / 连字符，且不能以连字符开头或结尾';
  }
  if (patch.endpoint && !/^https:\/\/[^\s]+$/i.test(patch.endpoint)) {
    return 'endpoint 必须是 https:// 开头的地址（留空 = 按 account_id 自动拼）';
  }
  if (patch.access_key_id && patch.access_key_id.length < 16) {
    return 'access_key_id 看起来太短，检查是否粘贴完整';
  }
  if (patch.secret_key && patch.secret_key.length < 32) {
    return 'secret_key 看起来太短（R2 的是 64 位十六进制），检查是否粘贴完整';
  }
  for (const k in patch) {
    if (/\s/.test(patch[k])) return (R2_LABEL[k] || k) + ' 不能包含空格或换行（常见于复制时带了换行）';
  }
  return '';
}

/**
 * 清除 secret：二次确认后发空串。
 *
 * 为什么要单独一个按钮：secret 不回显，所以输入框留空一定是「不修改」；
 * 「清除」只能走显式指令，否则清空输入框再保存就等于偷偷清掉凭据。
 */
async function clearR2Secret() {
  if (!confirm('确定清除 R2 的 secret key？\n\n图片存储会立刻整体关闭（缺一项就关闭），' +
    '新发的图不会再存 R2；要恢复得重新填一遍。')) return;
  const btn = $('r2-clear-secret');
  if (btn) btn.disabled = true;
  tip('清除中…', 'info');
  try {
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ r2_secret_key: '' }),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    if (!res.ok) {
      const e = await res.json().catch(function () { return {}; });
      tip('清除失败：' + (e.error || res.status), 'err');
      return;
    }
    last = await res.json();
    renderR2(true);
    tip('secret key 已清除，图片存储已关闭。', 'ok');
  } catch {
    tip('网络错误，稍后再试', 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/**
 * 测试连接：让服务端用当前生效的配置发一次 bucket 级 HEAD（headBucket）。
 *
 * 只读、不写任何东西，所以配完随手点没关系（跟联网搜索不同：那个测一次要花一次钱）。
 * 失败一律 200 + {ok:false, error}，原因原样给管理员看——他要知道是凭据错还是没配齐。
 */
async function testR2() {
  const btn = $('r2-test');
  const out = $('r2-test-result');
  if (out) out.textContent = '';
  if (btn) btn.disabled = true;
  tip('正在测试图片存储连接…', 'info');
  try {
    const res = await fetch('/api/admin/r2/test', { method: 'POST' });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    if (!res.ok) {
      const e = await res.json().catch(function () { return {}; });
      const msg = '测试失败：' + (e.error || res.status);
      if (out) out.textContent = msg;
      tip(msg, 'err');
      return;
    }
    const d = await res.json().catch(function () { return {}; });
    if (d.ok) {
      // 结果同时写进页面（toast 会消失，管理员可能想对着看）
      if (out) out.textContent = '✓ 连接正常：这个 bucket 能访问，图片可以存了。';
      tip('图片存储连接正常。', 'ok');
    } else {
      const msg = '连接失败：' + (d.error || '未知错误');
      if (out) out.textContent = msg;
      tip(msg, 'err');
    }
  } catch {
    if (out) out.textContent = '请求失败：网络错误';
    tip('请求失败：网络错误，稍后再试', 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ================= 告警邮件（2026-12-10） ================= */
/*
 * 拒付 / 争议事件发信提醒运营者。三个操作：
 *   renderMail() —— 回显配置（密码只有「已配置」状态，永远不回显）
 *   saveMail()   —— 提交六个字段，**只提交改动过的**
 *   testMail()   —— 调 POST /api/admin/mail/test，**真的发一封出去**
 *
 * ## 为什么「测试发信」一定要有
 *
 * 告警邮件有一个本地永远验证不了的环节：**Vercel 的出网 IP 能不能连阿里企业邮箱**。
 * 本机能发不代表线上能发。没有这个按钮，唯一的验证办法是「等真来一笔拒付」，
 * 那时候钱已经悬着了。有了它，管理员部署完点一下就知道通不通。
 *
 * ## 文案里的两个坑要写进提示
 *
 *   1. 主机必须是 smtp.mxhichina.com（填 smtp.aliyun.com 会一直 526 认证失败）；
 *   2. 密码是登录密码，阿里企业邮箱没有「授权码」这回事。
 * 这两个坑都是真踩过的，写在这里是为了让管理员少走一遍。
 */

/**
 * 当前的生效值，用来判断「哪个字段改动过」。
 *
 * 为什么要比对：留空 = 不修改（密码框尤其重要——它回显不了明文，
 * 每次都提交空串会把已存的密码清掉）。只有真改了才提交。
 */
let mailBaseline = null;

/** 把 settings.mail 回显到表单 */
function renderMail() {
  const el = $('mail-state');
  if (!el) return;
  const s = (last && last.settings) || {};
  const m = s.mail || {};

  el.innerHTML = m.configured
    ? '<span class="badge ok-badge">已配置</span>'
    : '<span class="badge off-badge">未配置</span><span class="dim">拒付来了不会通知你</span>' +
      '<span class="dim">· 密码：</span>' +
      (m.smtp_pass && m.smtp_pass.configured
        ? '<span class="badge ok-badge">已配置</span>'
        : '<span class="badge off-badge">未配置</span>');

  const host = $('mail-host');
  if (host) host.value = m.smtp_host || '';
  const port = $('mail-port');
  if (port) port.value = m.smtp_port || '';
  const user = $('mail-user');
  if (user) user.value = m.smtp_user || '';
  const from = $('mail-from');
  if (from) from.value = m.from || '';
  const to = $('mail-to');
  if (to) to.value = m.to || '';
  // 密码框永远留空：回显不了明文，留空 = 不改
  const pass = $('mail-pass');
  if (pass) pass.value = '';

  mailBaseline = {
    host: m.smtp_host || '',
    port: m.smtp_port || '',
    user: m.smtp_user || '',
    from: m.from || '',
    to: m.to || '',
  };
}

/** 保存六个字段（只提交改动过的） */
async function saveMail() {
  const body = {};
  const v = (id) => { const e = $(id); return e ? String(e.value).trim() : ''; };

  const host = v('mail-host');
  if (host !== mailBaseline.host) body.mail_smtp_host = host;
  const port = v('mail-port');
  if (port !== mailBaseline.port) body.mail_smtp_port = port;
  const user = v('mail-user');
  if (user !== mailBaseline.user) body.mail_smtp_user = user;
  const from = v('mail-from');
  if (from !== mailBaseline.from) body.mail_from = from;
  const to = v('mail-to');
  if (to !== mailBaseline.to) body.mail_to = to;
  // 密码：填了才提交，留空 = 不改
  const pass = v('mail-pass');
  if (pass) body.mail_smtp_pass = pass;

  if (!Object.keys(body).length) {
    tip('没有改动。密码框留空表示不修改。', 'info');
    return;
  }

  const btn = $('mail-save');
  if (btn) btn.disabled = true;
  tip('保存中…', 'info');
  try {
    const res = await fetch('/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    if (!res.ok) {
      const e = await res.json().catch(function () { return {}; });
      tip('保存失败：' + (e.error || res.status), 'err');
      return;
    }
    last = await res.json();
    renderMail();
    const m = (last && last.settings && last.settings.mail) || {};
    tip(m.configured
      ? '告警邮件配置已保存，点「发送测试邮件」确认能不能真发出去。'
      : '已保存，但还没配齐（需要：主机 / 登录名 / 密码 / 收件人），告警仍然不会发。',
      m.configured ? 'ok' : 'info');
  } catch {
    tip('保存失败：网络错误，稍后再试', 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/** 真的发一封测试信——这是验证线上能不能发信的唯一办法 */
async function testMail() {
  const btn = $('mail-test');
  const out = $('mail-test-result');
  if (out) out.textContent = '';
  if (btn) btn.disabled = true;
  tip('正在发送测试邮件…', 'info');
  try {
    const res = await fetch('/api/admin/mail/test', { method: 'POST' });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { tip('没有权限：需要管理员账号。', 'err'); return; }
    if (res.status === 429) { tip('点得太频繁了，等一分钟再试。', 'err'); return; }
    if (!res.ok) {
      const e = await res.json().catch(function () { return {}; });
      const msg = '测试失败：' + (e.error || res.status);
      if (out) out.textContent = msg;
      tip(msg, 'err');
      return;
    }
    const d = await res.json().catch(function () { return {}; });
    if (d.ok) {
      const to = (d.to || []).join(', ');
      if (out) out.textContent = '✓ 已发出，请去 ' + to + ' 查看（注意垃圾箱）。';
      tip('测试邮件已发送至 ' + to, 'ok');
    } else {
      // 失败一律 200 + {ok:false, error}：这里拿到的是「检测结果」不是异常
      const msg = '发送失败：' + (d.error || '未知错误');
      if (out) out.textContent = msg;
      tip(msg, 'err');
    }
  } catch {
    if (out) out.textContent = '请求失败：网络错误';
    tip('请求失败：网络错误，稍后再试', 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ================= 待办：拒付 / 争议（2026-12-10） ================= */
/*
 * 数据来自 GET /api/admin/payback。为什么要有这块见 lib/payback.ts 文件头，
 * 一句话：时限早就存进库了，但以前没有任何入口能让人看见。
 *
 * ## 三档紧急度，配色跟着紧急度走
 *
 *   已逾期   —— 红底。逾期判输 + 拒付费，这是已经在亏钱的
 *   24h 内   —— 黄底。还来得及，但别拖
 *   其他     —— 普通。还有时间
 *   没时限   —— 灰字说明「事件里没有时限字段」，不是不紧急，是我们不知道多急
 *
 * ## 为什么不用 toast 报错
 *
 * 这块是**页面的一部分**，加载失败要留在原地说清楚（「加载失败：xxx」），
 * toast 三秒就消失，管理员回头看不到。
 */

/** 把小时数说成人话：逾期说「已逾期 3 小时」，未逾期说「还剩 5 小时」 */
function humanHours(h) {
  if (h == null) return '事件里没有时限字段';
  const abs = Math.abs(h);
  let span;
  if (abs < 1) span = Math.max(1, Math.round(abs * 60)) + ' 分钟';
  else if (abs < 48) span = Math.round(abs) + ' 小时';
  else span = Math.round(abs / 24) + ' 天';
  return h < 0 ? '已逾期 ' + span : '还剩 ' + span;
}

/** 渲染一条待办 */
function paybackRowHtml(t) {
  const h = t.hoursLeft;
  // 档位：overdue / soon / normal / unknown（没有时限）
  let level = 'normal';
  if (h == null) level = 'unknown';
  else if (h < 0) level = 'overdue';
  else if (h <= 24) level = 'soon';

  const kind = t.eventType.indexOf('dispute.') === 0 ? '争议' : '拒付';
  const badge = level === 'overdue'
    ? '<span class="pb-badge pb-overdue">已逾期</span>'
    : level === 'soon'
      ? '<span class="pb-badge pb-soon">24 小时内</span>'
      : level === 'unknown'
        ? '<span class="pb-badge pb-unknown">无时限字段</span>'
        : '<span class="pb-badge pb-normal">还有时间</span>';

  // test 环境单独标出来：测试事件不该让人当成真钱去申诉
  const envTag = t.mode === 'prod'
    ? ''
    : '<span class="pb-env">' + esc(t.mode || '未知环境') + '</span>';

  const amount = t.amountCny != null ? '¥' + Number(t.amountCny).toFixed(2) : '—';

  return '<div class="pb-row pb-' + level + '">' +
    '<div class="pb-main">' +
      '<div class="pb-top">' +
        '<span class="pb-no">' + esc(t.orderNo || '（无单号）') + '</span>' +
        '<span class="pb-amt">' + esc(amount) + '</span>' +
      '</div>' +
      '<div class="pb-sub">' +
        esc(kind) + ' · ' + esc(t.eventType) + ' · ' + esc(amount) +
        (t.mode ? ' · ' + esc(t.mode) : '') + envTag +
      '</div>' +
      '<div class="pb-due">' + badge + ' ' + esc(humanHours(h)) +
        (t.dueAt ? '（截止 ' + esc(t.dueAt) + '）' : '') +
      '</div>' +
    '</div>' +
  '</div>';
}

/** 渲染整块清单 */
function renderPayback(data) {
  const box = $('payback-list');
  if (!box) return;
  const tasks = (data && data.tasks) || [];
  if (!tasks.length) {
    box.innerHTML = '<p class="empty">目前没有待处理的拒付 / 争议。' +
      '有的话会出现在这里，也会发一封告警邮件。</p>';
    return;
  }

  const overdue = (data && data.overdue) || 0;
  const soon = (data && data.soon) || 0;
  let head = '共 <b>' + tasks.length + '</b> 条';
  if (overdue) head += '，其中 <b class="pb-danger">' + overdue + ' 条已逾期</b>';
  if (soon) head += '，<b class="pb-warn">' + soon + ' 条 24 小时内到期</b>';

  box.innerHTML = '<p class="pb-sum">' + head + '</p>' + tasks.map(paybackRowHtml).join('');
}

/** 拉一次清单。失败在原地说明，不弹 toast（见上面注释） */
async function loadPayback() {
  const box = $('payback-list');
  const btn = $('payback-refresh');
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/admin/payback');
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); return; }
    if (res.status === 403) { if (box) box.innerHTML = '<p class="empty">没有权限：需要管理员账号。</p>'; return; }
    if (!res.ok) {
      const e = await res.json().catch(function () { return {}; });
      if (box) box.innerHTML = '<p class="empty">加载失败：' + esc(e.error || res.status) + '</p>';
      return;
    }
    renderPayback(await res.json().catch(function () { return {}; }));
  } catch {
    if (box) box.innerHTML = '<p class="empty">加载失败：网络错误，点「刷新」重试。</p>';
  } finally {
    if (btn) btn.disabled = false;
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

  // 只展示最近 100 条：金额合计（b.charged_usd）是后端按全部流水算的，这里说明一句，
  // 免得管理员看到列表只有 100 行，以为总额也只算了这些
  const ledgerTip = b.ledger.length >= 100
    ? '<p class="hint" style="margin:0 0 8px">仅显示最近 100 条充值流水；金额合计已按全部流水计算</p>'
    : '';

  $('ledger').innerHTML = b.ledger.length
    ? ledgerTip + '<table><tr><th>时间</th><th>调整</th><th>说明</th><th></th></tr>' +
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
 *
 * **超没超只认后端算好的 q.over**：余额是 4 位小数、页面只显示 2 位，
 * 前端自己比会出「两个 $19.85 却提示超支」的假警报（之前就是这么错的）。
 * 判定口径必须和保存时的 checkAllocation 是同一份（按分比较），所以只在服务端做。
 */
function renderQuotaSummary(q) {
  const box = $('quota-summary');
  if (!box || !q) return;
  const remain = q.remaining_usd === null || q.remaining_usd === undefined ? null : q.remaining_usd;
  const over = q.over === true;
  box.innerHTML =
    '<span>已分配限额 <b>' + usdLim(q.allocated_usd || 0) + '</b></span>' +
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
    // 封禁只做永久版；解封就是改回 active。
    // 被封的行整行加 .banned 淡显，名字后面挂个红标——不用点开就知道这人已经停用了。
    const banned = u.status === 'banned';
    const banBtn = banned
      ? '<button class="link" data-act="unban" data-id="' + u.id + '">解封</button>'
      : '<button class="link warn" data-act="ban" data-id="' + u.id + '">封禁</button>';
    return '<tr' + (banned ? ' class="banned"' : '') + '>' +
      '<td class="uname-cell">' + esc(u.username) + (isMe ? '<span class="me-tag">（你）</span>' : '') +
        (banned ? '<span class="ban-tag">已封禁</span>' : '') + '</td>' +
      '<td>' + badge + '</td>' +
      '<td class="dim">' + new Date(u.created_at).toLocaleString('zh-CN') + '</td>' +
      '<td>' + (u.key_count ?? 0) + '</td>' +
      '<td class="ulim">' + limCell(u) + '</td>' +
      '<td class="uacts">' +
        limBtn(u) +
        '<button class="link" data-act="reset" data-id="' + u.id + '">重置密码</button>' +
        roleBtn + banBtn +
        '<button class="link" data-act="kick" data-id="' + u.id + '">下线</button>' +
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
      const banned = u.status === 'banned';
      const banBtn = banned
        ? '<button class="link" data-act="unban" data-id="' + u.id + '">解封</button>'
        : '<button class="link warn" data-act="ban" data-id="' + u.id + '">封禁</button>';
      return '<div class="mcard' + (banned ? ' banned' : '') + '">' +
        '<div class="mhead">' +
          '<span class="mname">' + esc(u.username) + '</span>' +
          (u.role === 'admin'
            ? '<span class="rolepill admin">管理员</span>'
            : '<span class="rolepill user">普通用户</span>') +
          (banned ? '<span class="ban-tag">已封禁</span>' : '') +
          (isMe ? '<span class="me-badge">（你）</span>' : '') +
        '</div>' +
        '<div class="mmeta">密钥 ' + (u.key_count ?? 0) + ' 把 · ' +
          new Date(u.created_at).toLocaleDateString('zh-CN') + '</div>' +
        mQuota(u) +
        '<div class="macts">' +
          limBtn(u) +
          '<button class="link" data-act="reset" data-id="' + u.id + '">重置密码</button>' + roleBtn + banBtn +
          '<button class="link" data-act="kick" data-id="' + u.id + '">下线</button>' +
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
      else if (act === 'ban') setBan(u, true);
      else if (act === 'unban') setBan(u, false);
      else if (act === 'kick') forceLogout(u);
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

/**
 * 封禁 / 解封账号（目前只有永久封禁，没有期限）。
 *
 * 封禁的实际效果，在确认框里必须说全，否则管理员以为自己只是「停了他登录」，
 * 实际连他所有程序都在用的密钥一起停了：
 *   - 不能登录网站，已经登录的会话立即失效
 *   - **名下所有 API 密钥立即拒绝服务**（key 本身不动，解封后自动恢复）
 *
 * 解封是把 status 改回 active，那些密钥随即恢复，不需要重新发。
 */
async function setBan(u, ban) {
  const n = u.key_count ?? 0;
  const okMsg = ban
    ? '封禁账号「' + u.username + '」？\n\n' +
      '封禁后：\n' +
      '· 他不能登录网站，已登录的会话立即失效\n' +
      '· 名下 ' + n + ' 把 API 密钥立即全部失效，任何调用都会被拒\n\n' +
      '密钥本身不会被删除，解封后自动恢复能用。\n' +
      '（这是永久封禁，没有到期时间；要解封请点「解封」。）'
    : '解封账号「' + u.username + '」？\n\n' +
      '解封后他就能重新登录，名下 ' + n + ' 把密钥也会恢复调用。\n' +
      '之前已花的额度不变，限额也不变。';
  if (!confirm(okMsg)) return;
  const label = ban ? '封禁' : '解封';
  try {
    const res = await fetch('/api/admin/users/' + encodeURIComponent(u.id), {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: ban ? 'banned' : 'active' }),
    });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      tip(label + '失败：' + (e.error || res.status), 'err');
      return;
    }
    await loadUsers();
    tip('已' + label + '：' + u.username + (ban ? '（名下密钥已全部失效）' : '（密钥已恢复）'), 'ok');
  } catch (e) {
    tip('网络错误，稍后再试', 'err');
  }
}

/**
 * 强制下线（2026-12-02 加）：把该用户所有已登录会话踢下线。
 * 跟封禁的区别要在确认框里说清楚：只清会话、不动账号状态，
 * 他马上能重新登录，名下 API 密钥也不受任何影响。
 */
async function forceLogout(u) {
  if (!confirm('强制下线账号「' + u.username + '」？\n\n' +
      '他所有已登录的会话会立即失效，需要重新登录。\n' +
      '账号本身不受影响（不封禁），名下 API 密钥照常能用。')) return;
  try {
    const res = await fetch('/api/admin/users/' + encodeURIComponent(u.id) + '/sessions', { method: 'POST' });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      tip('下线失败：' + (e.error || res.status), 'err');
      return;
    }
    await loadUsers();
    tip('已踢下线：' + u.username + '（所有会话已失效，需重新登录）', 'ok');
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

/* ================= 审计日志（2026-12-02 加） ================= */
/*
 * 只读板块：GET /api/admin/audit 按时间倒序给记录，offset 分页、每次 50 条。
 * 页面上没有任何修改入口；detail 由后端保证不含密码/密钥，这里原样展示（截断 + title 看全）。
 *
 * 动作中文映射只做展示用，也是动作下拉的唯一数据源（下拉选项由 initAudit 按它填充，
 * 两边不会各写一份对不上）。未知动作原样显示，不做拦截。
 */
const AUDIT_ACTION_LABELS = {
  'auth.login': '登录',
  'auth.login_failed': '登录失败',
  'auth.logout_all': '退出所有设备',
  'user.create': '建号',
  'user.password': '改密码',
  'user.role': '改角色',
  'user.ban': '封禁',
  'user.unban': '解封',
  'user.limit': '改限额',
  'user.delete': '删号',
  'user.force_logout': '强制下线',
  'settings.update': '改站点设置',
  'pricing.upsert': '改单价',
  'pricing.delete': '删单价',
  'pricing.sync': '应用费率',
  'billing.charge': '调整充值',
  'billing.delete': '撤回充值',
  'afdian.order_created': '创建充值订单',
  'afdian.order_credited': '充值入账',
  'afdian.order_cancelled': '取消充值订单',
  'afdian.order_deleted': '删除充值订单',
};

/** 审计分页状态：offset 累加，rows 是已加载的全部行（append 时往后拼） */
const state = { auditOffset: 0, auditTotal: 0, auditRows: [] };

/**
 * 拉审计记录。append=false 是重新加载（刷新 / 换筛选），true 是「加载更多」。
 * 失败只在列表里显示一行「加载失败」（append 失败用顶部提示条，别把已加载的清掉），
 * offset 只在成功后累加，失败后还能原样重试。
 */
async function loadAudit(append) {
  const list = $('audit-list');
  if (!list) return;
  if (!append) { state.auditOffset = 0; state.auditRows = []; }
  const action = $('audit-action') ? $('audit-action').value : '';
  const more = $('audit-more');
  if (more) more.disabled = true;
  try {
    const res = await fetch('/api/admin/audit?limit=50&offset=' + state.auditOffset +
      '&action=' + encodeURIComponent(action), { cache: 'no-store' });
    if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent('/admin'); return; }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      if (append) tip('审计加载失败：' + (e.error || res.status), 'err');
      else list.innerHTML = '<p class="dim">加载失败：' + esc(e.error || res.status) + '</p>';
      return;
    }
    const d = await res.json();
    const rows = Array.isArray(d.rows) ? d.rows : [];
    state.auditRows = append ? state.auditRows.concat(rows) : rows;
    state.auditTotal = Number(d.total) || 0;
    state.auditOffset += rows.length;
    renderAudit();
  } catch (e) {
    if (append) tip('网络错误，稍后再试', 'err');
    else list.innerHTML = '<p class="dim">加载失败：网络错误，稍后再试</p>';
  } finally {
    if (more) more.disabled = false;
  }
}

/** 渲染已加载的审计行 + 计数 + 「加载更多」显隐。所有文本走 esc() */
function renderAudit() {
  const list = $('audit-list');
  if (!list) return;
  const rows = state.auditRows;
  const cnt = $('audit-count');
  if (cnt) cnt.textContent = '已显示 ' + rows.length + ' / 共 ' + state.auditTotal + ' 条';
  const more = $('audit-more');
  if (more) more.style.display = rows.length < state.auditTotal ? '' : 'none';

  if (!rows.length) {
    list.innerHTML = '<p class="dim">没有审计记录</p>';
    return;
  }
  list.innerHTML =
    '<table class="chgtable"><tr><th>时间</th><th>操作者</th><th>动作</th><th>目标</th><th>来源 IP</th><th>详情</th></tr>' +
    rows.map(r => {
      // 目标：target_type#target_id；缺哪块就省哪块，全缺显示「—」
      const hasType = r.target_type !== null && r.target_type !== undefined && r.target_type !== '';
      const hasId = r.target_id !== null && r.target_id !== undefined && r.target_id !== '';
      const target = hasType
        ? String(r.target_type) + (hasId ? '#' + r.target_id : '')
        : (hasId ? '#' + r.target_id : '—');
      // 详情截断 80 字符，鼠标悬停 title 看全（title 里的引号由 esc 转义）
      const detail = String(r.detail ?? '');
      const short = detail.length > 80 ? detail.slice(0, 80) + '…' : detail;
      return '<tr>' +
        '<td>' + esc(new Date(r.created_at).toLocaleString('zh-CN')) + '</td>' +
        '<td>' + esc(r.actor_username || '—') + '</td>' +
        '<td>' + esc(AUDIT_ACTION_LABELS[r.action] || r.action || '—') + '</td>' +
        '<td class="mono">' + esc(target) + '</td>' +
        '<td class="mono">' + esc(r.client_ip || '—') + '</td>' +
        '<td title="' + esc(detail) + '">' + esc(short || '—') + '</td>' +
      '</tr>';
    }).join('') + '</table>';
}

/** 填动作下拉（选项来自上面那份映射，第一项「全部动作」在 page.tsx 里）+ 绑事件 + 首次加载 */
function initAudit() {
  const sel = $('audit-action');
  if (sel) {
    Object.keys(AUDIT_ACTION_LABELS).forEach((act) => {
      const opt = document.createElement('option');
      opt.value = act;
      opt.textContent = AUDIT_ACTION_LABELS[act];
      sel.appendChild(opt);
    });
    // 换筛选 = 重新从第一页拉
    sel.addEventListener('change', () => loadAudit(false));
  }
  $('audit-refresh').addEventListener('click', () => loadAudit(false));
  $('audit-more').addEventListener('click', () => loadAudit(true));
  loadAudit(false);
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

/**
 * 按模块隔离的初始化：**一个模块崩了不能连累别的**。
 *
 * ⚠️ 2026-12-01 线上事故的教训：init() 原来是一长串裸调用，
 *    前面某一句抛错（那次是 showTab 无限递归），后面的服务费计算器、单价明细、
 *    账单、用户管理**全部不执行**，也没人知道——页面就是「全都加载中、按钮没反应」。
 *    现在每块包在 safeInit 里，坏一块只坏一块，其余照常，并且控制台能看出是哪块。
 */
function safeInit(label, fn) {
  try {
    fn();
  } catch (e) {
    console.error('[admin] 初始化「' + label + '」失败，其他模块继续:', e);
  }
}

function init() {
  safeInit('板块 Tab', initTabs);
  // 子分组必须在主 Tab 之后：它要的 section 都在 data-panel="site" 里，
  // 主 Tab 先跑完才保证 DOM 已就绪（两者都不抛错，顺序其实不敏感，但读起来更清楚）
  safeInit('网站设置分组', initSiteSubtabs);
  safeInit('站点设置', loadSettings);

  /* ---- 收费管理 ---- */
  safeInit('模型单价-数据源', () => {
  $('save-src').addEventListener('click', saveSource);
  $('f-src').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveSource(); }
  });
  $('sync-refresh').addEventListener('click', refreshPrices);
  });

  /* ---- 模型单价明细 ---- */
  safeInit('模型单价-明细', () => {
  // 搜索：边打字边筛；Esc 清空恢复全部
  $('search').addEventListener('input', applySearch);
  $('search').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { $('search').value = ''; applySearch(); }
  });
  $('btn-save').addEventListener('click', savePrice);
  $('btn-cancel').addEventListener('click', resetPriceForm);
  ['f-model', 'f-prompt', 'f-completion', 'f-note'].forEach((id) => {
    $(id).addEventListener('input', refreshFieldStates);
    $(id).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); if (!$('btn-save').disabled) savePrice(); }
    });
  });
  // 新增模式下直接输入一个已有模型名 -> 提示并转成修改模式
  $('f-model').addEventListener('blur', () => {
    const m = $('f-model').value.trim();
    if (!editing && m && knownPrices.has(m)) {
      if (confirm('「' + m + '」已经有单价了，要修改它吗？')) startEditPrice(m);
    }
    refreshFieldStates();
  });
  setMode('new');
  loadPricesPage();
  });

  /* ---- 服务费计算器 ---- */
  safeInit('收费管理-服务费计算器', () => {
  $('fee-amount').addEventListener('input', runCalc);
  $('fee-add-tier').addEventListener('click', addFeeTier);
  $('fee-save-tiers').addEventListener('click', saveFeeTiers);
  $('fee-reset-tiers').addEventListener('click', resetFeeTiers);
  });

  /* ---- 爱发电充值（收费管理） ---- */
  safeInit('收费管理-爱发电充值', () => {
  // 加载成功之前禁止保存（见 afSetLoaded 的注释：空表单保存会清空库里配置）
  afSetLoaded(false);
  $('af-save').addEventListener('click', saveAfdian);
  $('af-test').addEventListener('click', testAfdian);
  $('af-clear-token').addEventListener('click', clearAfdianToken);
  // 两个输入框回车 = 保存（Token 那格本来就要粘贴后提交，省得再去点按钮）
  $('af-uid').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveAfdian(); }
  });
  $('af-token').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveAfdian(); }
  });
  });

  /* ---- Waffo 收款渠道 + 出站凭据（收费管理，2026-12-10 加） ---- */
  safeInit('收费管理-Waffo 收款', () => {
  // 加载成功前禁止保存（同爱发电 / R2：不拿「不知道现状」当「可以写」）
  wcSetLoaded(false);
  $('wc-save-switch').addEventListener('click', saveWaffoChannelSwitch);
  $('wc-save-cred').addEventListener('click', saveWaffoChannelCreds);
  $('wc-test').addEventListener('click', testWaffo);
  $('wc-clear-key-test').addEventListener('click', () => clearWaffoApiKey('test'));
  $('wc-clear-key-prod').addEventListener('click', () => clearWaffoApiKey('prod'));
  /*
   * 补录入账（E1）。绑定必须写在**已有的那一个 safeInit 里**，不要再开一个
   * safeInit / DOMContentLoaded：这块的所有元素都只有一份，多一个初始化块只会多一处
   * 「点了没反应」的可能来源（本文件的大坑，见 page.tsx 注释与 ADMIN 脚本注入那段）。
   * 这个按钮不写库、只发一次 POST，所以不跟 wcLoaded 抢 disabled；
   * 防连点由 reconcileWaffoOrders 自己管（见那里的注释）。
   */
  $('wc-reconcile').addEventListener('click', reconcileWaffoOrders);
  /*
   * 环境下拉一旦拨到 prod 就**立刻**在页面上标红提示，不等保存——
   * 因为「拨过去但还没点保存」这个中间状态最危险：人以为已经生效了。
   * 提示文案只说事实（还没保存 / 保存后就是收真钱）。
   */
  const envSel = $('wc-env');
  if (envSel) {
    envSel.addEventListener('change', () => {
      const errEl = $('wc-err');
      if (!errEl) return;
      if (envSel.value === 'prod' && wcSnapshot.env !== 'prod') {
        errEl.textContent = '已选 prod 但**还没保存**。点「保存开关」之后才会真的切到生产环境，' +
          '那时候用户下单就会真的被扣钱。';
      } else if (errEl.textContent.indexOf('已选 prod') >= 0) {
        // 拨回去了：把这条临时提示清掉，别让旧状态留在页面上
        errEl.textContent = '';
      }
    });
  }
  /*
   * 六个凭据输入框回车 = 保存（粘贴完顺手敲回车，省得回鼠标）。
   * 但两个私钥是 **textarea**：回车必须是换行（多行 PEM 只能这么输入），
   * 所以它们走 Ctrl / ⌘ + Enter 保存——跟上面 Waffo 验签公钥那组同一个约定。
   */
  ['wc-merchant', 'wc-store', 'wc-product-test', 'wc-product-prod'].forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); saveWaffoChannelCreds(); }
    });
  });
  ['wc-key-test', 'wc-key-prod'].forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveWaffoChannelCreds(); }
    });
  });
  });

  /* ---- 联网搜索 Key（网站设置） ---- */
  safeInit('网站设置-联网搜索', () => {
  // 同爱发电：加载成功前禁止保存，避免空表单把已有 Key 清掉
  wsSetLoaded(false);
  $('ws-save').addEventListener('click', saveWebSearch);
  $('ws-clear').addEventListener('click', clearWebSearch);
  $('ws-key').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveWebSearch(); }
  });
  });

  /* ---- 上游账单 ---- */
  safeInit('上游账单', () => {
  loadBilling(false);
  $('bill-refresh').addEventListener('click', refreshBilling);
  $('chg-add').addEventListener('click', () => {
    const v = Number($('chg-input').value);
    if (!Number.isFinite(v) || v === 0) { toastErr('请输入一个非 0 的数字'); return; }
    adjustBilling({ amount: v, note: v > 0 ? '充值' : '扣减' });
    $('chg-input').value = '';
  });
  $('chg-set').addEventListener('click', () => {
    const v = Number($('chg-input').value);
    if (!Number.isFinite(v) || v < 0) { toastErr('请输入一个非负数字'); return; }
    if (!confirm('把充值额直接调整成 ' + usd(v) + '？')) return;
    adjustBilling({ set: v, note: '直接调整' });
    $('chg-input').value = '';
  });

  });

  /* ---- 上游密钥 + 可信 IP + 请求头 + 网页对话白名单 ---- */
  safeInit('网站设置', () => {
  $('save-key').addEventListener('click', save);
  $('clear-key').addEventListener('click', () => clearField('aihubmix_api_key', '上游密钥'));

  /* ---- 可信客户端 IP（2026-12-04 加）---- */
  $('save-ip-mode').addEventListener('click', saveIpMode);
  $('save-origin-key').addEventListener('click', saveOriginKey);
  $('clear-origin-key').addEventListener('click', clearOriginKey);
  // 密钥框回车 = 保存，和别处的输入习惯一致
  $('f-origin-key').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveOriginKey(); }
  });

  /* ---- 网页对话模型白名单（2026-12-05 加）----
   * 加载成功前禁止保存（见 wmLoaded 的注释）；文本框是 textarea，
   * 回车要留给换行（一行一个模型），所以**不绑回车保存**，只认按钮。 */
  $('save-web-models').addEventListener('click', saveWebModels);
  $('reset-web-models').addEventListener('click', resetWebModels);

  /* ---- 图片存储 R2（2026-12-06 加）----
   * 同爱发电 / 联网搜索：加载成功前不让保存，避免空表单把已有配置清掉。
   * 五个输入框回车 = 保存（粘贴凭据之后顺手敲回车，省得回鼠标）。 */
  r2SetLoaded(false);
  $('r2-save').addEventListener('click', saveR2);
  $('r2-test').addEventListener('click', testR2);
  $('r2-clear-secret').addEventListener('click', clearR2Secret);
  ['r2-account-id', 'r2-bucket', 'r2-endpoint', 'r2-access-key', 'r2-secret'].forEach((id) => {
    $(id).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); saveR2(); }
    });
  });

  /* ---- Waffo 验签公钥（2026-12-10 加）----
   * 两把各有自己的按钮和输入框，回车 = 保存对应的那一把。
   * 加载成功前不让保存（同 R2 / 爱发电：不拿「不知道现状」当「可以写」）。
   * 绑定用 WF_KEYS 的下标，不用闭包里现算的变量——for + var 那个坑这里不用碰。 */
  wfSetLoaded(false);
  WF_KEYS.forEach((k, i) => {
    const b = $(k.btn);
    if (b) b.addEventListener('click', () => saveWaffoKey(i));
    const cb = $(k.clearBtn);
    if (cb) cb.addEventListener('click', () => clearWaffoKey(i));
    const inp = $(k.input);
    if (inp) {
      /*
       * 这是 **textarea**，不是单行 input（理由见 page.tsx 里的注释：单行控件会把
       * 多行 PEM 的换行压成空格）。所以回车必须是**换行**，绝不能拦下来当保存——
       * 拦了就没法往框里粘多行内容，而多行正是这块唯一的输入形态。
       * 想要键盘保存就走 Ctrl / Cmd + Enter，这是多行输入框的通用约定。
       */
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          saveWaffoKey(i);
        }
      });
    }
  });

  /* ---- 告警邮件（2026-12-10 加）----
   * 六个字段共用一个「保存」，因为它们是一组配置（发一封信用得到全部六样），
   * 不像 Waffo 两把公钥那样各自独立。
   * 回车 = 保存；密码框也一样（它不是多行框，不存在 PEM 那种换行问题）。 */
  $('mail-save').addEventListener('click', saveMail);
  $('mail-test').addEventListener('click', testMail);
  ['mail-host', 'mail-port', 'mail-user', 'mail-pass', 'mail-from', 'mail-to'].forEach((id) => {
    $(id).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); saveMail(); }
    });
  });

  /* ---- 待办：拒付 / 争议（2026-12-10 加）----
   * 进页面就拉一次：待办是「进来就该看见」的东西，不该藏在按钮后面。
   * 刷新按钮只是给「刚在后台处理完 Waffo、想确认列表变了」用的。 */
  const pbRefresh = $('payback-refresh');
  if (pbRefresh) pbRefresh.addEventListener('click', loadPayback);
  loadPayback();

  /* ---- 请求头 ---- */
  $('hdr-add').addEventListener('click', () => {
    if (hdrRows.length >= 20) { tip('最多 20 条', 'err'); return; }
    hdrRows.push({ id: ++hdrSeq, name: '', preview: '', value: '', saved: false });
    renderHeaders();
    // 焦点落到新加那行的头名框
    const rows = document.querySelectorAll('#hdr-list .frm');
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
  });

  /* ---- 用户管理 ---- */
  safeInit('用户管理', () => {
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
  });

  /* ---- 审计日志 ---- */
  safeInit('审计日志', initAudit);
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
