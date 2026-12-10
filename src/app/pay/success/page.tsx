import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/session";
import ToastBridge from "../../_components/ToastBridge";

/**
 * 支付成功回跳页（`/pay/success`）：Waffo 收银台付完款跳回这里。
 *
 * ## 这一页只做一件事：念事实，不做判断
 *
 * **成功与否不由 URL 决定。** 任何人改一下 `?order_no=` 都能让这一页显示「成功」，
 * 所以「付没付成功」的唯一依据是**库里订单行的 status**，而它只由 Waffo 的
 * Webhook 改（验签 → 事务入账）。这一页因此做成**轮询**：
 *
 *   打开 → 立刻查一次 → 之后每 3 秒查一次 → 最多查 2 分钟
 *         → 状态变成 credited 就停（显示「已到账」）
 *         → 2 分钟还没到 → 停轮询，显示「处理中，可稍后到『我的订单』查看」
 *
 * 为什么不直接信任 `chargedAmount` / 收银台带回来的参数：那两个数都能由前端构造，
 * 而且 Webhook 才是入账的触发器——页面上显示「已成功」而库里还是 pending，
 * 用户会以为钱丢了，反过来更糟。
 *
 * ## 为什么打开那一刻不显示「支付成功」
 *
 * 用户从收银台回来时，Webhook **可能还没到**（正常几百毫秒到几秒，也可能因为重试更久）。
 * 所以标题写「支付已完成，正在确认到账」这类**不承诺结果**的话，
 * 等库里真变成 `credited` 才换成「已到账」。宁可多说一句「正在确认」，
 * 也不能让用户看到假的成功提示。
 *
 * ## 样式
 *
 * 内联在本文件，不从 `/orders` 那边复用——那一页的 CSS 是它自己的一大段字符串，
 * 跨文件抽出来会牵动别人的写域。这里只要一个居中卡片，重复几行样式是值得的
 * （比为一个卡片建公共组件、再让两页都依赖它更安全）。
 */
export const metadata: Metadata = { title: "支付结果 · olysad-relay" };
export const dynamic = "force-dynamic";

const css = `
* { box-sizing: border-box; }
body { font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
       margin: 0; padding: 48px 20px; background: #fafbfc; color: #1f2328; }
main { max-width: 560px; margin: 0 auto; }
.card { background: #fff; border: 1px solid #d8dee4; border-radius: 10px;
        padding: 28px 26px; }
.icon { width: 44px; height: 44px; border-radius: 50%; display: flex;
        align-items: center; justify-content: center; margin-bottom: 16px;
        font-size: 22px; font-weight: 700; }
.icon.wait { background: #fff8c5; color: #9a6700; }
.icon.ok   { background: #dafbe1; color: #1a7f37; }
.icon.bad  { background: #ffebe9; color: #cf222e; }
h1 { font-size: 20px; margin: 0 0 8px; }
p  { font-size: 13.5px; line-height: 1.75; color: #57606a; margin: 0 0 10px; }
p.note { font-size: 12.5px; color: #8b949e; }
dl { display: grid; grid-template-columns: auto 1fr; gap: 6px 16px;
     font-size: 13px; margin: 18px 0; padding: 14px 0;
     border-top: 1px solid #eaeef2; border-bottom: 1px solid #eaeef2; }
dt { color: #656d76; }
dd { margin: 0; font-variant-numeric: tabular-nums; text-align: right; }
dd b { color: #1f2328; }
.spin { display: inline-block; width: 12px; height: 12px; border: 2px solid #d0d7de;
        border-top-color: #57606a; border-radius: 50%; margin-right: 6px;
        vertical-align: -1px; animation: sp .8s linear infinite; }
@keyframes sp { to { transform: rotate(360deg); } }
.acts { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 18px; }
.btn { border: 1px solid #d8dee4; background: #fff; border-radius: 6px;
       padding: 8px 16px; font-size: 13px; color: #24292f; text-decoration: none;
       display: inline-block; }
.btn:hover { background: #f3f4f6; }
.btn.primary { background: #1f2328; color: #fff; border-color: #1f2328; }
.btn.primary:hover { background: #30363d; }
.hidden { display: none; }
`;

/**
 * 页面脚本。
 *
 * 全部逻辑都在这里（服务端只给壳），照 `/orders` 的路子写：
 * 数据走浏览器 fetch，不把订单数据塞进 HTML——那样会进 CDN 缓存和搜索结果的风险面更大，
 * 而且这一页是 `force-dynamic` + 登录才可达，本来就不该缓存。
 */
const script = `
/* ⚠️ 必须等 DOM 建好再取元素。
 *
 * 这个 <script> 在页面里排在 <main> **之前**，浏览器执行到它时 #icon / #title
 * 这些节点还不存在，document.getElementById 全返回 null，紧接着
 * els.icon.className 赋值抛 TypeError，整个轮询没跑起来——
 * 页面就永远停在服务端渲染的「正在确认」+ 转圈上（2026-12-10 实测，
 * 这才是「一直转圈」的真正根因；数据库一直是好的，订单几秒就入账了）。
 *
 * 同目录的 /orders 页是同一个结构，它没出问题就是因为所有取元素的代码
 * 都包在 DOMContentLoaded 里。
 */
document.addEventListener('DOMContentLoaded', function () {
(function () {
  var POLL_MS = 3000;          // 轮询间隔：Webhook 一般几秒内到
  var MAX_MS  = 120000;        // 最多等 2 分钟，之后交给「我的订单」页
  var els = {
    icon:  document.getElementById('icon'),
    title: document.getElementById('title'),
    desc:  document.getElementById('desc'),
    facts: document.getElementById('facts'),
    orderNo: document.getElementById('v-order'),
    amount:  document.getElementById('v-amount'),
    status:  document.getElementById('v-status'),
    actions: document.getElementById('actions')
  };

  // 单号只认我们自己发的格式；不合法的直接当「没有单号」，不去请求
  var RE = /^WAF-[A-HJ-NP-Z2-9]{16}$/;
  var raw = new URLSearchParams(location.search).get('order_no') || '';
  var orderNo = raw.trim().toUpperCase();

  function setIcon(kind, glyph) {
    els.icon.className = 'icon ' + kind;
    els.icon.textContent = glyph;
  }

  function statusText(s) {
    if (s === 'pending')    return '等待支付结果';
    if (s === 'credited')   return '已到账';
    if (s === 'cancelled')  return '已取消';
    // 「异常」必须和 /orders 的状态徽章一字不差：同一个状态两个叫法，用户照着页
    // 上的名字去问客服，客服在订单页上找不到。
    if (s === 'unexpected') return '异常';
    return s || '未知';
  }

  function showFacts(o) {
    els.facts.classList.remove('hidden');
    els.orderNo.textContent = o.orderNo || '—';
    els.amount.textContent = '¥' + Number(o.amountCny || 0).toFixed(2);
    els.status.textContent = statusText(o.status);
  }

  /** 终态渲染：不承诺任何没发生的事 */
  function render(o) {
    showFacts(o);
    if (o.status === 'credited') {
      setIcon('ok', '✓');
      els.title.textContent = '充值已到账';
      els.desc.textContent = '额度已加到你的账号，可以开始使用了。';
      return true;
    }
    if (o.status === 'cancelled') {
      /*
       * ⚠️ 不能写「不会扣款，请重新下单」。
       *
       * 「已取消」是本地状态：用户关掉付款弹窗（右上角 ×）就会把这笔单标成取消，
       * 而那时平台侧的付款可能**刚好已经成功**，入账通知还在重试窗口里没到。
       * 此时怂恿用户「重新下单」，下一单会再付一次钱，两笔都会入账。
       * 同理也不能断言没扣款——我们只是「还没收到到账通知」，不等于没付。
       * 所以这里给的是「稍等会自动补认 + 去哪自助补查」，不是「再来一单」。
       */
      setIcon('bad', '!');
      els.title.textContent = '这笔订单已关闭';
      els.desc.textContent = '如果你已经完成付款，额度通常会在几分钟内自动补到账；'
        + '超过 10 分钟仍未到账，请到订单页点「我已支付」补查一次，不要重复下单付款。';
      return true;
    }
    if (o.status === 'unexpected') {
      // 异常 = 系统没预期的状态，Webhook 可能到了但数据库没收好。钱可能已经扣了，
      // 所以这里**不能说「没扣款」**，只能把单号递出去让人工查。
      setIcon('bad', '!');
      els.title.textContent = '这笔订单状态异常';
      els.desc.textContent = '系统没能自动确认这笔订单的结果，请带上订单号联系客服核对，不要重复付款。';
      return true;
    }
    // pending：还在等 Webhook
    setIcon('wait', '…');
    els.title.textContent = '支付已完成，正在确认到账';
    els.desc.innerHTML = '<span class="spin"></span>正在向支付平台确认，通常几秒内完成，请不要关闭本页。';
    return false;
  }

  function fatal(title, desc) {
    setIcon('bad', '!');
    els.title.textContent = title;
    els.desc.textContent = desc;
    // 停掉轮询：终态之后每 3 秒再打一次既无意义、又会把限流桶打满，
    // 而且覆盖掉已经写好的文案（2026-12-10 实测「一直转圈」的直接原因之一）
    if (timer) { clearInterval(timer); timer = null; }
  }

  if (!RE.test(orderNo)) {
    // 没有单号就一定查不到：直接说清，不进入轮询（不然要空转 2 分钟）
    fatal('没有拿到订单号', '付完款后请回到「我的订单」查看充值记录；如果刚付完款，刷新一下订单列表即可。');
    return;
  }

  var started = Date.now();
  var timer = null;

  function poll() {
    fetch('/api/pay/waffo/orders/' + encodeURIComponent(orderNo), {
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
      cache: 'no-store'
    }).then(function (res) {
      if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search); return null; }
      if (res.status === 404) {
        // 不存在或不是自己的单：不区分，统一话术（不泄露「这单存在但不是你的」）
        fatal('没有找到订单信息', '请到「我的订单」查看充值记录。如果是刚付完款，刷新一下订单列表即可。');
        return null;
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (json) {
      if (!json || !json.order) return;
      var done = render(json.order);
      if (done) { if (timer) clearInterval(timer); return; }
      if (Date.now() - started >= MAX_MS) {
        if (timer) clearInterval(timer);
        setIcon('wait', '…');
        els.title.textContent = '还在确认到账';
        els.desc.textContent = '支付平台确认得比平时久。可以先去做别的，到账后额度会自动加上；也可以到「我的订单」查看。';
      }
    }).catch(function (e) {
      // 网络抖动不打断轮询：下一轮会重试。
      // 但**限流 / 服务端错误**不能一直重试下去——以前全落进这里，用户看到的是
      // 「正在重试确认…（网络有点慢）」，转圈永远不停、还把原因说错了。
      var msg = String((e && e.message) || '');
      if (msg === 'HTTP 429' || /^HTTP 5\d\d$/.test(msg)) {
        fatal('暂时查不到结果', '查询太频繁或服务暂时异常。请稍后到「我的订单」查看——到账后额度会自动加上。');
      } else {
        els.desc.textContent = '正在重试确认…（网络有点慢）';
      }
    });
  }

  poll();
  timer = setInterval(poll, POLL_MS);
  // 页面被切到后台时浏览器会降频 interval，回到前台立刻补一次
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) poll();
  });
})();
});
`;

export default async function PaySuccessPage({
  searchParams,
}: {
  // Next 15：searchParams 是 Promise
  searchParams: Promise<{ order_no?: string }>;
}) {
  const me = await requireUser();
  // 未登录先跳登录：这一页要查「我自己的订单」，没有身份就查不了。
  //
  // ⚠️ `next` 必须**带上原样的查询串**（`?order_no=`），不能只写路径。
  // 2026-12-10 实测：付完款从收银台跳回来时，如果会话恰好没带上（新标签页、
  // cookie 还没同步），会被 307 到 /login；以前这里写死 `next=%2Fpay%2Fsuccess`，
  // 登录完回到的是**没有单号**的这一页——页面拿不到单号就一直在「正在确认」转圈，
  // 直到 2 分钟超时才换文案。钱其实早就入账了，用户却以为卡住了。
  // 登录页的 `safeNext()` 只做「站内路径」校验，查询串会原样保留。
  if (!me) {
    const { order_no } = await searchParams;
    const no = (order_no ?? "").trim();
    const next = no ? `/pay/success?order_no=${encodeURIComponent(no)}` : "/pay/success";
    redirect("/login?next=" + encodeURIComponent(next));
  }
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: css }} />
      <script dangerouslySetInnerHTML={{ __html: script }} />
      <ToastBridge />
      <main>
        <div className="card">
          <div className="icon wait" id="icon">…</div>
          <h1 id="title">正在确认支付结果</h1>
          <p id="desc"><span className="spin"></span>正在向支付平台确认，请不要关闭本页。</p>

          <dl className="hidden" id="facts">
            <dt>订单号</dt><dd id="v-order">—</dd>
            <dt>应付金额</dt><dd><b id="v-amount">—</b></dd>
            <dt>状态</dt><dd id="v-status">—</dd>
          </dl>

          <p className="note">
            到账以支付平台的通知为准，通常几秒内完成。若长时间未到账，
            额度不会丢——请带上订单号联系客服。
          </p>

          <div className="acts" id="actions">
            <a className="btn primary" href="/orders">查看我的订单</a>
            <a className="btn" href="/console">返回控制台</a>
          </div>
        </div>
      </main>
    </>
  );
}
