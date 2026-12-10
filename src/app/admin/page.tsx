/**
 * 管理员设置页（/admin）。
 *
 * 只有 role=admin 能进：非管理员给出明确的「没有权限」提示，不假装 404
 * （免得他找半天）。未登录直接跳 /login。
 *
 * 上游密钥安全约定：
 *  - 页面永远拿不到明文，只能看到后端给的预览掩码（如 sk-ZV…E1F9）。
 *  - 表单里填的是「新的」密钥；留空 = 不修改，提交空串 = 清除（由后端的空串语义决定，
 *    这里对「清除」单独做了二次确认，避免误触）。
 *  - 保存成功后直接用 POST 返回的 settings 刷新页面状态，不额外重查。
 *
 * 上游账单（第一块，2026-12 从 /dashboard 搬过来）：
 *  - 已用 / 充值额 / 估算余额三张卡 + 「记一笔 / 直接调成」+ 充值流水。
 *  - 这块只对管理员存在：普通用户的 /dashboard 已经不再请求账单。
 *  - 打开或点「刷新」会真的去问一次上游，顺带把「待定」金额按差值结掉
 *    （没配单价的调用只有这一步能结算，见 meter.ts 文件头）。
 *
 * 用户管理（后半页）：
 *  - 密码不可逆，所有接口都不返回明文，管理员也无从查看，忘记密码只能「重置成新密码」。
 *  - 「随机生成」是纯前端分支：只把生成的密码填进输入框，不发任何请求；
 *    必须再点「保存」才会真正提交。生成出来的密码会顺带复制到剪贴板，方便转给对方。
 *  - 最后一个管理员不能被删除或被降级（后端也会再拦一次）。
 */
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/session";
import { WEB_SEARCH_DAILY_LIMIT as WS_DAILY_LIMIT } from "@/lib/webSearch";
import { css } from "../dashboard/styles";
import { formCss } from "../_components/styles";
import { BODY as ADMIN_SCRIPT } from "./pageScript";
import { AdminBoot } from "./AdminBoot";
import ToastBridge from "../_components/ToastBridge";

export const metadata: Metadata = { title: "管理员设置 · olysad-relay" };
export const dynamic = "force-dynamic";

export default async function AdminPage() {
  const me = await requireUser();
  if (!me) redirect("/login?next=%2Fadmin");

  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: css + formCss + adminCss }} />
      {/*
        提示统一走顶部 toast（toastify-js，见 _components/ToastBridge.tsx）。
        以前这里是文档流里的一条 #tip 提示条：用户滚到页面中下部时看不见，
        弹窗（#pw-modal / #limit-modal，z-index 1100）上的反馈更是直接被遮罩盖住。
        现在 ToastBridge 在客户端把 window.__relayToast 挂好，页面脚本统一调它，
        页面里不再保留 #tip 节点和 .tip 样式。
      */}
      <ToastBridge />
      {me.role === "admin" ? <AdminView username={me.username} /> : <NoPermission />}
    </>
  );
}

/** 非管理员：说明清楚 + 回用量信息 */
function NoPermission() {
  return (
    <main>
      <div className="head">
        <div>
          <h1>没有权限</h1>
          <p className="sub">管理员设置页只对管理员账号开放。</p>
        </div>
        <div className="acts">
          <a className="ghost" href="/dashboard">← 返回用量信息</a>
        </div>
      </div>
      <section>
        <p className="dim" style={{ margin: 0 }}>
          需要配置上游密钥的话，请找管理员账号操作。
        </p>
      </section>
    </main>
  );
}

/* ---------------- 管理员视图 ---------------- */

const script = ADMIN_SCRIPT;

function AdminView({ username }: { username: string }) {
  return (
    <>
      <main>
        <div className="head">
          <div>
            <h1>管理员设置</h1>
            {/* 这里原来有个 status 的 id，和「模型单价明细」里的状态位撞了：
                脚本里 7 处 $('status') 本该写单价明细的状态，实际全写到这个段落上，
                把「当前账号：xxx」覆盖成「加载中…」。行内文案不需要 id，删掉。 */}
            <p className="sub">
              当前账号：{username} · 管理员
            </p>
          </div>
          <div className="acts">
            <a className="ghost" href="/dashboard">← 返回用量信息</a>
          </div>
        </div>

        {/*
          板块 Tab（2026-12 加）。
          为什么做 Tab 而不是分页面：管理功能全塞在一页会很长，但拆成多个路由
          就等于多开几个「只有管理员能进」的入口，攻击面反而变大。
          这里用纯前端切换（隐藏 / 显示 DOM），URL 不变、不新增路由，
          刷新后靠 location.hash 停在原板块。

          Tab 的显隐由脚本按 data-tab / data-panel 配对控制，见 pageScript.ts 的 initTabs。
          **没被选中的面板只是 display:none，DOM 还在**——所以面板里别放敏感明文，
          密钥之类一律走后端打码，这条本来就已经是这个页面的规矩。
        */}
        <nav id="adm-tabs" className="tabs" aria-label="管理板块">
          <button type="button" className="tab active" data-tab="bill">上游账单</button>
          <button type="button" className="tab" data-tab="pricing">模型单价</button>
          <button type="button" className="tab" data-tab="billing">收费管理</button>
          <button type="button" className="tab" data-tab="site">网站设置</button>
          <button type="button" className="tab" data-tab="users">用户管理</button>
          <button type="button" className="tab" data-tab="audit">审计</button>
        </nav>

        {/*
          这里原来有一条 <p id="tip">，提示统一改成顶部 toast 后删掉了。
          页面脚本里 tip(msg, type) 保留同名函数、只换了实现（见 pageScript.ts）。
        */}

        <div className="panel active" data-panel="bill">
        <section className="bill">
          <div className="billhead">
            <h2>上游账单</h2>
            <button id="bill-refresh" className="ghost" type="button">刷新</button>
          </div>
          <div className="cards">
            <div className="card"><div className="lbl">已用</div><div className="val" id="used">-</div></div>
            <div className="card"><div className="lbl">充值额</div><div className="val" id="charged">-</div></div>
            <div className="card"><div className="lbl">估算余额</div><div className="val" id="remain">-</div></div>
          </div>
          <p id="billnote" className="note" style={{ display: "none" }}></p>

          <div className="frm">
            <input id="chg-input" className="frm-input w-md" type="number" step="0.01" placeholder="金额（美元）" />
            <div className="frm-actions">
              <button id="chg-add" className="primary" type="button">记一笔</button>
              <button id="chg-set" className="ghost" type="button">直接调成</button>
            </div>
          </div>
          <p className="hint">记一笔：正数=充值、负数=扣减；每条变动都留记录，可以撤回。</p>

          <div id="ledger"><p className="dim">加载中…</p></div>
        </section>
        </div>

        {/*
          ===== 收费管理 =====
          2026-12 新建。目前只放两样：数据源地址 + 刷新按钮。
          「收费倍率」「充值服务费」等还没定方案，先留空位，不要在这里加半成品。

          刷新是「预览」不是「同步」：点了只抓数据源、算差异、显示出来，
          **一行都不写库**。要真正写入得在预览结果里再点一次「应用」。
          这是故意的——价格直接关钱，抓错一次自动写库，用户调一晚上你亏一晚上。
          实现见 lib/priceSync.ts 文件头。
        */}
        {/*
          ===== 模型单价 =====
          2026-12 从「收费管理」拆出来单独一个 Tab：
          单价明细是一张几百行的表，塞在收费管理里会把下面的计算器压到看不见。
          拆的原则是「数据源 + 刷新 + 明细」本来就是同一条链路（抓 → 比 → 写进这张表），
          自然归在一起；收费管理只剩「跟钱有关的服务费计算」。
        */}
        <div className="panel" data-panel="pricing">
          <section>
            <div className="billhead">
              <h2>费率来源与刷新</h2>
            </div>

            <p className="note">
              AIHubMix 的 <code>/v1/models</code> 不返回价格，所以库里的单价是从下面这个
              数据源页面抓的。<b>刷新</b>只抓下来跟库里对比给你看，不会直接改数据；
              要真正写入，得在结果里再点「应用」。
            </p>

            <div className="frm">
              <input
                id="f-src"
                className="frm-input frm-mono"
                type="url"
                spellCheck={false}
                autoComplete="off"
                placeholder="数据源地址（https://…）"
              />
              <div className="frm-actions">
                <button id="save-src" className="primary" type="button">保存地址</button>
              </div>
            </div>
            <p className="note" id="src-note"></p>

            <div className="frm">
              <div className="frm-actions">
                <button id="sync-refresh" className="primary" type="button">刷新费率</button>
              </div>
              <span className="dim" id="sync-meta"></span>
            </div>

            <div id="sync-out"></div>
          </section>

          {/*
            ===== 单价的明细：新增 / 修改 / 删除 + 全站缺价清单 =====
            这块是从 /dashboard/pricing 整个搬过来的（2026-12 合并进收费管理）。
            搬家的理由：「刷新费率」刷出来的差异要落到的就是这张表，
            补缺的清单也是同一件事，分开两个页面纯属来回跳。
            原来的 /dashboard/pricing 页面已删除——普通用户本来就不该看到全站缺价清单
            （别人在用什么模型 + 调用次数，能反推业务量）。

            id 保持原样（f-model / btn-save / list / search ...），
            下面 pageScript.ts 里的脚本直接用，跟原来一份代码。
            ⚠️ 这些 id 必须和「费率来源」那块错开，否则脚本互相覆盖：
               那边是 f-src / sync-refresh，这边是 f-model / f-prompt / search。
          */}
          <section>
            <div className="billhead">
              <h2>模型单价明细</h2>
              <span className="dim" id="status"></span>
            </div>

<section id="form">
          <div className="billhead">
            <h2 id="form-title">新增单价</h2>
            <span className="badge badge-new" id="form-badge">新增</span>
          </div>

          <div className="frm">
            <input id="f-model" className="frm-input" type="text" placeholder="模型名，如 claude-haiku-5-5" />
            <input id="f-prompt" className="frm-input w-sm" type="text" inputMode="decimal" placeholder="输入价 $/百万" />
            <input id="f-completion" className="frm-input w-sm" type="text" inputMode="decimal" placeholder="输出价 $/百万" />
          </div>
          <div className="frm">
            <input id="f-note" className="frm-input" type="text" placeholder="备注（可选）" />
          </div>
          <div className="frm">
            <div className="frm-actions">
              <button id="btn-save" className="primary" disabled>新增</button>
              <button id="btn-cancel" className="ghost" style={{ display: "none" }}>取消修改</button>
            </div>
          </div>

          <p className="note">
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
          </section>

        </div>

        <div className="panel" data-panel="billing">
          {/*
            ===== 服务费计算器 =====
            **充值链路就是按这张阶梯算服务费的**：/orders 让用户输入目标本金（美元），
            服务端用 lib/serviceFee.ts 的分段累进阶梯算出服务费，
            总美元（本金 + 服务费）× 下单时汇率 = 应付人民币。
            这个面板是同一套规则的实时试算，用来核对「用户充 $10 该收多少服务费 / 总美元」；
            人民币应付金额在 /orders 的报价里看（× 汇率）。

            阶梯可以完全自定义（加档 / 删档 / 改费率），存在 relay_settings，
            **保存后立刻影响 /orders 的报价**（报价接口和订单快照都用它）。
          */}
          <section>
            <div className="billhead">
              <h2>服务费计算器</h2>
            </div>
            <p className="note">
              填用户想到账的本金（美元），按下面的阶梯算服务费。
              <b>分段累进</b>：每一段各算各的再累加，金额越大、超出部分的费率越低。
              <b>/orders 充值用的就是这张阶梯</b>：报价、订单快照都按它算，
              应付人民币 =（本金 + 服务费）× 下单时汇率。
              这里的数字供核对，实际以报价接口返回为准。
            </p>

            <div className="frm">
              <label htmlFor="fee-amount">目标本金</label>
              <input
                id="fee-amount"
                className="frm-input w-md"
                type="number"
                min="0"
                step="0.01"
                inputMode="decimal"
                placeholder="本金（美元）"
              />
              <span id="fee-warn" className="err" style={{ margin: 0 }}></span>
            </div>

            <div id="fee-result" className="feesum">
              <p className="dim" style={{ margin: 0 }}>输入金额后自动计算</p>
            </div>

            <div className="billhead" style={{ marginTop: 22 }}>
              <h3 style={{ margin: 0, fontSize: 14 }}>服务费阶梯</h3>
              <span id="fee-tiers-count" className="dim"></span>
            </div>
            <p className="note">
              每档是「从某个金额开始，按每 10 美元收多少」计费。第一档必须从 0 开始。
              想回到「每满 10 收 1」的一刀切，删到只剩一档 [0, 1] 即可。
              默认三档：0 起 10%、$10 起 8%、$30 起 5%。<b>保存后 /orders 的报价立刻按新阶梯算。</b>
            </p>

            {/* 每档一行由脚本渲染（renderFeeTiers），容器和输入框用的也是 .frm / .frm-input */}
            <div id="fee-tiers"><p className="dim">加载中…</p></div>

            <div className="frm">
              <div className="frm-actions">
                <button id="fee-add-tier" className="ghost" type="button">+ 加一档</button>
                <button id="fee-save-tiers" className="primary" type="button">保存阶梯</button>
                <button id="fee-reset-tiers" className="ghost" type="button">恢复默认</button>
              </div>
            </div>
            <p className="err" id="fee-tier-err"></p>
          </section>

          {/*
            ===== 爱发电充值 =====
            V1 充值通道的凭据。跟上游密钥一样：**全部存 relay_settings、不读环境变量**，
            token 加密落库（见 lib/settings.ts 的 SECRET_KEYS），后台只回打码预览。
            配好之后用户侧 /orders 才能下单；没配齐时下单接口按「未配置」拒绝。
            id 统一用 af- 前缀，避免跟上面服务费计算器的 fee-* 撞。
          */}
          <section>
            <div className="billhead">
              <h2>爱发电充值</h2>
            </div>
            <p className="note">
              用户在 <code>/orders</code> 选金额后跳爱发电付款，回来点「我已支付」，服务端再查单入账。
              凭据<b>存数据库、加密保存，不读环境变量</b>：在这里填一次就生效，改凭据不用重新部署。
              <b>启用开关关掉后</b>充值入口不再对外开单（已生成的订单仍可查单）。
            </p>

            <div className="staterow">
              <span className="slbl">当前状态</span>
              <span id="af-state"><span className="dim">加载中…</span></span>
            </div>

            <div className="frm">
              <label htmlFor="af-uid">创作者 user_id</label>
              <input
                id="af-uid"
                className="frm-input frm-mono"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="爱发电创作者 user_id"
              />
            </div>

            <div className="frm">
              <label htmlFor="af-token">API Token</label>
              <input
                id="af-token"
                className="frm-input frm-mono"
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                placeholder="留空 = 不修改"
              />
            </div>

            {/* 开关自己一行：它是「一行配置」而不是「按钮」，别塞进 .frm-actions 里跟按钮抢宽度 */}
            <div className="frm">
              <label className="frm-check">
                <input id="af-enabled" type="checkbox" />
                <span>启用爱发电充值</span>
              </label>
            </div>

            <div className="frm">
              <div className="frm-actions">
                <button id="af-save" className="primary" type="button">保存</button>
                <button id="af-test" className="ghost" type="button">测试连接</button>
                <button id="af-clear-token" className="ghost danger" type="button">清除 Token</button>
              </div>
            </div>

            {/* 这条是「操作后会发生什么」的状态提示（不是说明正文），保持 .hint 的小字号 */}
            <p className="hint" id="af-note">
              user_id 明码回显，<b>清空后保存会二次确认</b>（清空等于关闭充值入口）；
              Token 只显示打码，输入框留空表示<b>不修改</b>，要清掉点「清除 Token」。
              配置没加载成功时「保存」不可用——避免把库里已有配置覆盖成空。
              保存会记一条审计（只记字段名）。
            </p>
            <p className="err" id="af-err"></p>
          </section>

          {/*
            ===== Waffo 收款（2026-12-10 加界面）=====

            这里放的是「用户能不能从 Waffo 下单」这条线。它和「网站设置 → Waffo 验签公钥」
            是**两件不同的事**，别混：
              - 那边管「Waffo 付完款，通知能不能收到」（webhook 验签）；
              - 这边管「用户能不能在 /orders 上选到 Waffo 并下单」（出站 API 凭据）。

            ## 两个开关，不是一个三选一（这点最容易做错）

            曾经想过做成一个 `off / test / prod` 的三态，那是错的：
            它把「给用户看哪条充值路径」和「Waffo 用哪套密钥」压成了一维，
            于是「切到 test 联调」会顺手把**正在收真钱的爱发电一起关掉**。现在是两个：
              - `waffo_channel_mode`（渠道）：只走爱发电 / 只走 Waffo / 两条都给；
              - `waffo_environment`（环境）：Waffo 用 test 还是 prod 那套密钥。
            两者正交：`只走 Waffo + test` 和 `两条都给 + prod` 都是合法组合。

            ## 默认值就是「什么都没变」

            渠道默认 `afdian`、环境默认 `test`。两项的非法值 / 缺失也都落到这两个默认值
            （fail-closed，见 lib/settings.ts 的 parseWaffoChannelMode / parseWaffoEnvironment）——
            配置写坏了要退回「只有爱发电 + 测试环境」，绝不能因为坏值就放开收真钱。

            ## 私钥必须是 textarea

            跟上面的验签公钥同一个理由：PEM 天然多行，单行 `<input>` 粘贴时会把换行
            压成空格（2026-12-10 真踩过，见 docs/ledger/PITFALLS.md）。
            私钥在这里虽然服务端会用 privateKeyPem 规范化，但**别让用户的内容
            先被控件改坏、再靠后端猜回来**。

            id 统一用 wc- 前缀（waffo channel），避免和网站设置里 wf-* 那组撞。
          */}
          <section>
            <div className="billhead">
              <h2>Waffo 收款</h2>
            </div>
            <p className="note">
              <code>/orders</code> 页上<b>只有一个「去付款」按钮</b>，用户点它走哪条由<b>渠道开关</b>决定——
              走爱发电还是跳 Waffo 收银台。用户不需要知道，也不会有两个入口同时出现。
              Waffo 那条线用哪套密钥和商品，由<b>运行环境</b>决定。两个开关互相独立：
              切环境<b>不会</b>改渠道，切渠道也<b>不会</b>换密钥。
              凭据全部<b>存数据库</b>，两把私钥<b>加密保存</b>，后台只显示打码。
            </p>

            {/* 状态行：两个开关的生效值 + 两套凭据各自配齐没有。由脚本渲染 */}
            <div className="staterow">
              <span className="slbl">当前状态</span>
              <span id="wc-state"><span className="dim">加载中…</span></span>
            </div>

            {/* ---- 开关一：渠道 ---- */}
            <div className="frm">
              <label htmlFor="wc-mode">充值渠道</label>
              <select id="wc-mode" className="frm-input">
                <option value="afdian">爱发电（默认）— 用户点「去付款」走爱发电</option>
                <option value="waffo">Waffo — 用户点「去付款」跳 Waffo 收银台</option>
              </select>
            </div>

            {/* ---- 开关二：环境 ---- */}
            <div className="frm">
              <label htmlFor="wc-env">Waffo 运行环境</label>
              <select id="wc-env" className="frm-input">
                <option value="test">test — 测试环境，不真扣钱（默认）</option>
                <option value="prod">prod — 生产环境，收真钱</option>
              </select>
            </div>

            {/*
              环境这一栏的醒目提示：红色、单独一行，**不能省**。
              切到 prod 不是「改个配置」——它是真的开始扣用户的钱，
              而且这个页面上一眼看不出来（下拉框总共就两格）。
              切换时脚本还会再弹一次确认（见 pageScript.ts 的 saveWaffoChannel）。
            */}
            <p className="note" style={{ color: "#b42318" }}>
              <b>⚠️ 把环境切到 prod 就是开始收真钱</b>：用户下单会真的被扣款，
              每一笔都进 Waffo 生产环境。切之前请确认 prod 那套商品 ID 和私钥配好了、
              并且已经点过下面的「测试连接」。切错了要把环境切回 test，
              但<b>已经付掉的钱不会自己退</b>——退款在 Waffo 后台操作。
            </p>

            <div className="frm">
              <div className="frm-actions">
                <button id="wc-save-switch" className="primary" type="button">保存开关</button>
              </div>
            </div>

            {/* ---- 凭据 ---- */}
            <div className="frm">
              <label htmlFor="wc-merchant">商户号 merchant_id</label>
              <input
                id="wc-merchant"
                className="frm-input frm-mono"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="MER_…（两个环境相同）"
              />
            </div>

            <div className="frm">
              <label htmlFor="wc-store">店铺号 store_id</label>
              <input
                id="wc-store"
                className="frm-input frm-mono"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="STO_…（两个环境相同）"
              />
            </div>

            <div className="frm">
              <label htmlFor="wc-product-test">商品 ID · Test 环境</label>
              <input
                id="wc-product-test"
                className="frm-input frm-mono"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="PROD_…（测试环境的那个商品）"
              />
            </div>

            <div className="frm">
              <label htmlFor="wc-product-prod">商品 ID · Production 环境</label>
              <input
                id="wc-product-prod"
                className="frm-input frm-mono"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="PROD_…（生产环境的那个商品，别和 Test 混）"
              />
            </div>

            {/*
              两把私钥：**textarea**，理由见本块开头的说明（单行 input 会压平 PEM）。
              回车留给换行（多行 PEM 唯一的输入形态），键盘保存走 Ctrl / ⌘ + Enter。
              内容永远不回显，框里一直是空的：留空 = 不修改。
            */}
            <div className="frm">
              <label htmlFor="wc-key-test">API 私钥 · Test 环境</label>
              <textarea
                id="wc-key-test"
                className="frm-input frm-mono"
                rows={5}
                autoComplete="off"
                spellCheck={false}
                placeholder="粘贴 Test 环境的 API 私钥（-----BEGIN PRIVATE KEY-----…）"
              />
            </div>

            <div className="frm">
              <label htmlFor="wc-key-prod">API 私钥 · Production 环境</label>
              <textarea
                id="wc-key-prod"
                className="frm-input frm-mono"
                rows={5}
                autoComplete="off"
                spellCheck={false}
                placeholder="粘贴 Production 环境的 API 私钥（-----BEGIN PRIVATE KEY-----…）"
              />
            </div>

            <div className="frm">
              <div className="frm-actions">
                <button id="wc-save-cred" className="primary" type="button">保存凭据</button>
                <button id="wc-test" className="ghost" type="button">测试连接</button>
                <button id="wc-clear-key-test" className="ghost danger" type="button">清除 Test 私钥</button>
                <button id="wc-clear-key-prod" className="ghost danger" type="button">清除 Prod 私钥</button>
              </div>
            </div>

            {/*
              ===== 补录入账（2026-12-10 加，E1）=====

              为什么要有这个按钮：Webhook 收到 order.completed 时，如果本地订单行还没落库，
              事件会被标成 awaiting_order 并**回 200**（对方认为送达，不会再推）。
              这类事件只能靠补账重新走一遍入账，否则就是「用户付了钱、额度没加」永久挂着。

              它和上面的「测试连接」完全不是一回事：
                - 测试连接：只读探测，不碰数据库、不动钱；
                - 补录：**会真的改订单状态、会真的加额度**（test 订单不加），并且写审计。

              范围固定有上限（后端默认 50、最多 200 条一次），积压多就多点几次，
              别指望点一下清空全表——那是后台批处理该干的事，不该塞进一个按钮的请求里。
            */}
            <p className="note">
              <b>补录入账</b>：把因为「订单还没落库」而被搁置的 Waffo 付款事件重新入一次账。
              那些事件当时按设计回了 200（对方不会再重推），<b>只有点这个按钮才会补</b>。
              它会<b>真的改订单状态并加额度</b>（test 订单只改状态，不加真额度），
              每次最多扫 50 条，点一次不够就隔一会儿再点第二下。
            </p>

            <div className="frm">
              <div className="frm-actions">
                <button id="wc-reconcile" className="ghost" type="button">补录入账（扫描等待中的事件）</button>
              </div>
            </div>

            {/*
              「测试连接」的边界必须写清楚：它只验本地能力（凭据齐不齐、私钥能不能解析、
              能不能算出签名），**不发请求、不建会话、不花钱**。不写清楚，管理员会以为
              通过 = 一定能收款，然后在第一笔真实订单上才发现 Waffo 侧不认这把钥匙。
            */}
            <p className="hint" id="wc-note">
              两个开关要分别保存（切到 prod 会二次确认）。
              凭据保存后立即生效；<b>两把私钥只显示打码</b>，输入框留空 = 不修改，要清掉点「清除」。
              <b>「测试连接」分两层验</b>：先验本地（凭据是否齐全、私钥能否解析、能否算出签名），
              再用这把私钥签名打一次 Waffo 的<b>只读查询</b>，由 Waffo 回答「认不认这把钥匙」。
              它<b>不建会话、不建订单、不产生任何费用</b>。
              但通过只代表签名被接受，<b>不等于一定能收款</b>——商品配置、环境、风控都还可能在后面拦。
              配置没加载成功时按钮不可用——避免把库里已有配置覆盖成空。
              补录入账不依赖这张表单，但它在同一块里，配置没读到时也一并置灰——
              免得有人以为「补录按钮点不动是补录坏了」。
            </p>
            <p className="hint">
              <b>切环境不是立刻全站生效</b>：开关走 60 秒内存缓存，保存后<b>本服务立刻生效</b>，
              但多实例部署下其余实例最坏要等一分钟。这段时间里切到 prod 可能出现
              「用户付了真钱、订单却按 test 记」的对不上。<b>切完请等满一分钟再开始收款。</b>
            </p>
            <p className="err" id="wc-err"></p>
          </section>
        </div>

        {/*
          ===== 网站设置 =====
          2026-12-10 分组：这里原本七块配置一字排开（上游密钥 / 图片存储 / 告警邮件 /
          Waffo 公钥 / 可信 IP / 联网搜索 / 模型白名单 / 请求头），手机上要划好几屏，
          改一个配置得先找半天。

          现在按「多久动一次」拆成两组子 Tab，而不是按功能类型拆：
            - 常用：配一次就不动的身份与渠道凭据（密钥 / 存储 / 邮件 / Waffo / 可信 IP）
            - 高级：平时不看、出问题才来的（联网搜索 / 模型白名单 / 请求头）

          子 Tab 只是**显隐**，不改变任何数据的加载方式——所有 section 仍在同一个
          data-panel="site" 里，init 时一次加载完，切子 Tab 是纯前端切换。
          每个 section 用 data-sgroup 标记归属，切换逻辑见 pageScript 的 showSiteGroup()。
        */}
        <div className="panel" data-panel="site">
        {/* 子 Tab 导航：按钮上的 data-sgroup 与各 section 的 data-sgroup 一一对应 */}
        <div className="subtabs" id="site-subtabs">
          <button type="button" className="subtab active" data-sgroup="common">常用配置</button>
          <button type="button" className="subtab" data-sgroup="advanced">高级 / 排障</button>
        </div>

        <section data-sgroup="common">
          <div className="billhead">
            <h2>待办：拒付 / 争议</h2>
            <button id="payback-refresh" className="ghost" type="button">刷新</button>
          </div>

          <p className="note">
            拒付（chargeback）和争议（dispute）都有<b>响应时限</b>：拒付逾期不响应直接判输，
            还要额外扣一笔拒付费；争议的时限是监管层面的。
            <b>收到信之后忘了处理</b>是最常见的翻车方式，所以这里单独列出来——
            它不依赖邮件通道，信没收到也看得见。
          </p>

          {/* 清单由脚本渲染（renderPayback）：空 / 加载中 / 出错都在这里面 */}
          <div id="payback-list"><p className="dim">加载中…</p></div>
        </section>

        <section data-sgroup="common">
          <div className="billhead">
            <h2>上游密钥</h2>
          </div>

          <div className="staterow">
            <span className="slbl">当前状态</span>
            <span id="cur-key">
              <span className="dim">加载中…</span>
            </span>
          </div>
          <p className="note" id="cur-key-at"></p>

          <div className="frm">
            <input
              id="f-key"
              className="frm-input frm-mono"
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              placeholder="粘贴新的上游密钥（sk-…）"
            />
            <div className="frm-actions">
              <button id="save-key" className="primary" type="button">保存</button>
              <button id="clear-key" className="ghost danger" type="button">清除</button>
            </div>
          </div>
          <p className="note">
            这里填的是<b>新的</b>密钥，覆盖旧的；已保存的密钥加密存在数据库里，
            页面上只能看到掩码（前几位…后几位），任何时候都不显示明文。
            改完立即生效，上游用量和账单金额会按新密钥重新查。
          </p>
        </section>

        {/* ===== 图片存储（Cloudflare R2，2026-12-06 加界面）=====
            网页对话的图片字节落在 R2（见 src/lib/r2.ts 文件头）。这个键组原先只有接口、
            没有界面，2026-12-06 补上。

            数据在 GET /api/admin/settings 的 settings.r2（+ 顶层 r2_missing = 还差哪几项）：
              configured   四项必填齐了没有（fail-closed，跟运行时同一个判定）
              secret       只有 { configured }，**连打码预览都没有**——R2 的 secret 只有 32 个随机字符，
                           露头尾就是在帮着缩小尝试空间（见 lib/settings.ts 的 r2SettingsView）
              source.X     "panel" | "env" | "none"，env 表示那一项是环境变量兜底

            交互约定（跟「上游密钥」「请求头」保持一致）：
              - 四项明文完整回显；**只提交改动过的字段**（空表单提交会把整份配置抹掉）；
              - secret 输入框永远留空 = 不修改，清掉要显式点「清除 secret」；
              - 配齐了才算开启，缺一项就整体关闭（页面上列出缺的项，而不是只说「未配置」）；
              - 「测试连接」走独立端点 POST /api/admin/r2/test（服务端跑 headBucket）：
                只读、不花钱，所以配完随手点没关系。 */}
        <section data-sgroup="common">
          <div className="billhead">
            <h2>图片存储（Cloudflare R2）</h2>
          </div>

          <p className="note">
            网页对话里的图片字节存在这里：<b>四项必填</b>（account_id / bucket / access key /
            secret key）齐了才启用，<b>缺一项就整体关闭</b>——半配的状态会变成「看起来配好了、
            其实一直 403」，比明确没配更难查。关闭时对话里的历史图只显示
            「[N 张图片]」，重新配好之后旧图还在。
          </p>

          <div className="staterow">
            <span className="slbl">当前状态</span>
            <span id="r2-state">
              <span className="dim">加载中…</span>
            </span>
          </div>

          {/* 四项明文：加载时预填生效值；endpoint 留空 = 按 account_id 自动拼默认域名 */}
          <div className="frm">
            <label htmlFor="r2-account-id">account id</label>
            <input
              id="r2-account-id"
              className="frm-input frm-mono"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="32 位十六进制，Cloudflare 控制台右侧可见"
            />
          </div>

          <div className="frm">
            <label htmlFor="r2-bucket">bucket</label>
            <input
              id="r2-bucket"
              className="frm-input frm-mono"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="桶名，全小写，如 relay-images"
            />
          </div>

          <div className="frm">
            <label htmlFor="r2-endpoint">endpoint</label>
            <input
              id="r2-endpoint"
              className="frm-input frm-mono"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="留空 = 自动拼 https://<account_id>.r2.cloudflarestorage.com"
            />
          </div>

          <div className="frm">
            <label htmlFor="r2-access-key">access key</label>
            <input
              id="r2-access-key"
              className="frm-input frm-mono"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="R2 API Token 的 Access Key ID"
            />
          </div>

          {/* secret：只显示「已配置」，输入框永远留空。清除走单独的按钮 + 二次确认 */}
          <div className="frm">
            <label htmlFor="r2-secret">secret key</label>
            <input
              id="r2-secret"
              className="frm-input frm-mono"
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              placeholder="留空 = 不修改"
            />
          </div>

          <div className="frm">
            <div className="frm-actions">
              <button id="r2-save" className="primary" type="button">保存</button>
              <button id="r2-test" className="ghost" type="button">测试连接</button>
              <button id="r2-clear-secret" className="ghost danger" type="button">清除 secret</button>
            </div>
          </div>

          {/* 测试结果留在页面上（toast 会消失，管理员可能想对着看）：由脚本写入 */}
          <p className="hint" id="r2-test-result"></p>

          {/* 环境变量兜底提示：由脚本按 source.env 决定显隐 */}
          <p className="hint" id="r2-env-note" style={{ display: "none" }}></p>

          <p className="note">
            已保存的 <b>secret key 只显示「已配置」</b>，<b>任何时候都不回显</b>明文或打码
            （R2 的 secret 只有 32 个随机字符，露头尾就有助于猜）；要换就填新的，要禁用就点「清除 secret」。
            四项明文留空保存<b>不会</b>清除——脚本只提交改动过的字段。
            「测试连接」会用当前生效的配置请求一次 bucket（只读，不花钱），
            失败时提示去服务端日志里看 <code>[r2]</code> 开头的 HTTP 状态码。
            保存会记一条审计（只记字段名，不记值）。
          </p>
        </section>

        {/* ===== 告警邮件（2026-12-10，拒付提醒）=====
            用途：Waffo 推来 chargeback.* / dispute.* 时给运营者发一封提醒信。
            这些事件有时限（拒付 deadline 逾期判输并加收拒付费、争议 respondBy 是监管时限），
            而时限现在只躺在 credit_note 字符串里没人看——发信是让它出现在人眼前的最快办法。

            数据在 GET /api/admin/settings 的 settings.mail；密码只回打码预览。
            「测试发信」走独立端点 POST /api/admin/mail/test：它**真的发一封**出去，
            这是验证 Vercel 能不能连 SMTP 的唯一手段（本机能发不代表线上能发）。
            渲染与提交见 pageScript.ts 的 renderMail() / 绑定逻辑。 */}
        <section data-sgroup="common">
          <div className="billhead">
            <h2>告警邮件</h2>
            <span id="mail-state" className="dim"></span>
          </div>

          <p className="note">
            拒付 / 争议事件会发一封提醒信到这里。<b>不配也不影响收款</b>，只是来了拒付没人知道。
            阿里企业邮箱的主机是 <code>smtp.mxhichina.com</code>——
            填成 <code>smtp.aliyun.com</code> 会一直认证失败（那个是个人邮箱的地址，不认企业账号）。
            密码填<b>登录密码</b>，阿里企业邮箱没有「授权码」这回事。
          </p>

          {/* 配置表单沿用 styles.ts 的 formCss 约定（.frm 一行 / .frm-input / .frm-actions）。
              这里曾经自造过 .grid2 / .field / .acts 这几个**样式表里根本不存在**的 class，
              结果输入框是浏览器默认样子、按钮没对齐——加表单前先确认 class 在 formCss 里有定义。 */}
          <div className="frm">
            <label htmlFor="mail-host">SMTP 主机</label>
            <input
              id="mail-host"
              className="frm-input frm-mono"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="smtp.mxhichina.com"
            />
          </div>

          <div className="frm">
            <label htmlFor="mail-port">端口</label>
            <input
              id="mail-port"
              className="frm-input w-sm"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              placeholder="465"
            />
            <span className="dim">只支持 465（SSL）</span>
          </div>

          <div className="frm">
            <label htmlFor="mail-user">登录名</label>
            <input
              id="mail-user"
              className="frm-input frm-mono"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="note@example.com"
            />
          </div>

          <div className="frm">
            <label htmlFor="mail-pass">密码</label>
            <input
              id="mail-pass"
              className="frm-input frm-mono"
              type="password"
              autoComplete="new-password"
              placeholder="留空 = 不修改"
            />
          </div>

          <div className="frm">
            <label htmlFor="mail-from">发件人</label>
            <input
              id="mail-from"
              className="frm-input frm-mono"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="留空 = 用登录名"
            />
          </div>

          <div className="frm">
            <label htmlFor="mail-to">收件人</label>
            <input
              id="mail-to"
              className="frm-input frm-mono"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="you@example.com，多个用逗号分隔"
            />
          </div>

          <div className="frm">
            <div className="frm-actions">
              <button id="mail-save" className="primary" type="button">保存</button>
              <button id="mail-test" className="ghost" type="button">发送测试邮件</button>
            </div>
          </div>

          <p className="hint" id="mail-test-result"></p>

          <p className="note">
            密码只显示「已配置」，<b>不会回显</b>。要换就填新的，留空表示不改。
            「发送测试邮件」<b>会真的发一封信出去</b>（限 5 次/分钟），
            收到就说明通道可用——这也是验证线上能不能发信的唯一办法。
            保存和测试都会记审计（测试只记成功与否和收件人数）。
          </p>
        </section>

        {/* ===== Waffo 验签公钥（2026-12-10 加界面）=====
            Waffo 的 webhook 用平台公钥签，本站验签。这个键组原先**只有接口、
            没有界面**（管理员只能手打 curl），拆成两把之后补上表单。

            数据在 GET /api/admin/settings 的 settings.waffo.webhook_keys：
              test / prod / legacy  **三个布尔，没有别的**——公钥连同打码预览都不返回
              （见 lib/settings.ts 的 SettingsSummary.waffo 注释）

            两把公钥跟「上游密钥」那种单值块的结构差别：它俩是**平行的两份**，
            各自一个输入框一个按钮，不合并成一个表单——一次只动一把，
            填错哪把一眼看得出来。旧单键遗留不单独给按钮（见下方说明：这里没有清除入口）。
            渲染见 pageScript.ts 的 renderWaffoKeys()。 */}
        <section data-sgroup="common">
          <div className="billhead">
            <h2>Waffo 验签公钥</h2>
          </div>

          <p className="note">
            Waffo 的付款通知（webhook）带平台签名，本站拿公钥验过才认。Waffo 的
            <b>Test 和 Production 是两套平台级公钥</b>——所有店铺各自共用一把，
            测试环境的推送签不开正式环境的事件，反过来也一样。所以这里要<b>分别粘两把</b>，
            每把对应一个环境。
          </p>

          {/* 三行状态（Test / Prod / 旧单键遗留）由脚本渲染；Prod 没配那行会带警示色 */}
          <div id="wf-state">
            <p className="note"><span className="dim">加载中…</span></p>
          </div>

          <div className="frm">
            <label htmlFor="wf-test">Test 环境公钥</label>
            {/*
              必须是 textarea，不能是 input：PEM 天然多行，而单行 input 粘贴时会
              把中间的换行变成空格，把结构压平（2026-12-10 真踩过，见 PITFALLS）。
              服务端 normalizePem 现在能从压平的形态还原，但**这里才是根治**——
              别让用户的内容在先被改坏、再靠后端猜回来。
              用 .frm-input 的样式但显式给行数，读屏和键盘都能正常多行编辑。
            */}
            <textarea
              id="wf-test"
              className="frm-input frm-mono"
              rows={5}
              autoComplete="off"
              spellCheck={false}
              placeholder="粘贴 Test 环境的公钥（-----BEGIN PUBLIC KEY-----…）"
            />
            <div className="frm-actions">
              <button id="wf-test-save" className="primary" type="button">保存 Test 公钥</button>
              <button id="wf-test-clear" className="ghost danger" type="button">清除</button>
            </div>
          </div>

          <div className="frm">
            <label htmlFor="wf-prod">Production 环境公钥</label>
            {/* 同 Test：多行内容必须用 textarea，见上方注释 */}
            <textarea
              id="wf-prod"
              className="frm-input frm-mono"
              rows={5}
              autoComplete="off"
              spellCheck={false}
              placeholder="粘贴 Production 环境的公钥（-----BEGIN PUBLIC KEY-----…）"
            />
            <div className="frm-actions">
              <button id="wf-prod-save" className="primary" type="button">保存 Production 公钥</button>
              <button id="wf-prod-clear" className="ghost danger" type="button">清除</button>
            </div>
          </div>

          {/* 状态提示（不是说明正文），保持 .hint 的小字号；内容由脚本按状态填充 */}
          <p className="hint" id="wf-note"></p>

          <p className="note">
            已保存的公钥<b>只显示「已配置 / 未配置」</b>，<b>任何时候都不回显内容</b>
            （连打码预览都没有）。公钥本身不是秘密——它只能验签、伪造不了请求，
            私钥始终在 Waffo 后台；但这里不回显也没必要，这个页面只回答「还缺哪一把」。
            想核对填进去的到底是哪把，去数据库看 <code>relay_settings</code> 表。
          </p>
          <p className="note">
            输入框<b>留空 = 不修改</b>（Ctrl / ⌘ + 回车也是保存）；粘进来的内容会当场校验：
            <b>私钥、证书、整份 .pem 文件都会被拒</b>，只收唯一一段
            <code>-----BEGIN PUBLIC KEY----- … -----END PUBLIC KEY-----</code>。
            想换就直接粘新的覆盖旧的（这一格会一直留空，是因为内容不回显）；
            <b>要清掉某一把用旁边的「清除」</b>（会二次确认）——输入框留空不是清除，
            是「不修改」。保存和清除都会记一条审计（只记字段名，不记公钥内容）。
          </p>
        </section>

        {/*
          ===== 可信客户端 IP（2026-12-04 加界面）=====
          背景：前置 Cloudflare 后 X-Forwarded-For 首段变成 CF 节点 IP，登录 IP 限流和
          审计来源 IP 一起失真（见 docs/ledger/PITFALLS.md）。取哪个头由 ip_trust_mode 声明，
          不再由代码猜；cloudflare 模式下还要用 origin_verify_key 校验「请求真的过了 CF」。

          这两个键**原先只有接口、没有界面**（README 里教管理员用 curl 手打 POST），
          2026-12-04 补上表单。交互刻意跟上面的「上游密钥」和下面的「请求头」保持一致：
            - 已保存的值只显示状态 / 打码，输入框默认留空；
            - 输入框留空 = 不修改，要清掉得点「清除」（二次确认）；
            - 保存后立刻用接口返回刷新状态，不用重查。

          ⚠️ 两项必须一起配：只选 cloudflare 不配密钥 = 无法区分真假 CF 头，
          会按「密钥没配 → 退回 XFF 首段」= CF 节点 IP = 原来的 bug 原样回来（静默）。
        */}
        <section data-sgroup="common">
          <div className="billhead">
            <h2>可信客户端 IP</h2>
          </div>
          <p className="note">
            站点前面挂了 CDN（比如 Cloudflare）时，真正的访客 IP 要按 CDN 注入的头取，
            否则登录限流和审计里的来源 IP 都会记成 CDN 节点地址。这里声明「信哪个头」：
            <b>不配 = 不取 IP</b>（IP 限流退化成只按用户名）。
          </p>

          <div className="staterow">
            <span className="slbl">当前状态</span>
            <span id="ip-trust-state">
              <span className="dim">加载中…</span>
            </span>
          </div>

          <div className="frm">
            <label htmlFor="f-ip-mode">取 IP 模式</label>
            <select id="f-ip-mode" className="frm-input frm-select" defaultValue="">
              {/* 空值 = 库里没配过（不主动改），选中具体项才提交 */}
              <option value="">（未配置）</option>
              <option value="cloudflare">cloudflare（前置 Cloudflare）</option>
              <option value="vercel">vercel（信 X-Forwarded-For 首段）</option>
              <option value="direct">direct（直接连，取对端地址）</option>
              <option value="none">none（不取，关闭 IP 桶）</option>
            </select>
            <div className="frm-actions">
              <button id="save-ip-mode" className="primary" type="button">保存模式</button>
            </div>
          </div>

          <div className="frm">
            <label htmlFor="f-origin-key">CF 共享密钥</label>
            <input
              id="f-origin-key"
              className="frm-input frm-mono"
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              placeholder="留空 = 不修改"
            />
            <div className="frm-actions">
              <button id="save-origin-key" className="primary" type="button">保存密钥</button>
              <button id="clear-origin-key" className="ghost danger" type="button">清除</button>
            </div>
          </div>

          <p className="note">
            选 <code>cloudflare</code> 时，还要在 CF 控制台用 Transform Rules 注入一个
            <code>X-Relay-Origin-Key</code> 头，值填这里配的密钥；只有两者一致才认
            <code>CF-Connecting-IP</code>。密钥加密存库，页面只显示「已配置 / 未配置」，
            <b>任何时候都不回显明文或打码</b>（泄露一点就够伪造 CF 头）。
          </p>
          <p className="hint" id="ip-trust-note"></p>
          <p className="err" id="ip-trust-err"></p>
        </section>

        {/*
          ===== 网页对话模型白名单（2026-12-05 加界面）=====
          背景见 src/lib/modelWhitelist.ts：网页入口只放行管理员配过的一批模型
          （查不到单价的模型在限额上等于免费，这是成本闸门）。
          这个键**原先只有接口、没有界面**，管理员只能手打 curl POST，2026-12-05 补上。

          数据在 GET /api/admin/settings 的**顶层** `web_models`（不在 settings 里）：
            models      当前生效的名单（configured=false 时就是代码内置的试点默认名单）
            configured  库里配过没有——**不能**用它判断「开没开」，没配过时对话是开着的
            defaults    代码里的试点默认名单（只读）

          ⚠️ 刻意**没有**「清空」按钮：`web_models: []` 会被后端 400 拒
          （清空 = 删配置 = 回退默认名单 = 对话重新打开，跟「关掉」正好相反）。
          「恢复默认」也不是删配置，而是把 defaults 填进文本框再保存——语义等价、不用手打接口。
        */}
        <section data-sgroup="advanced">
          <div className="billhead">
            <h2>联网搜索</h2>
          </div>
          <p className="note">
            网页对话的「联网搜索」靠它：用户在 <code>/chat</code> 里打开联网后，
            <b>服务端</b>用这里配的 Key 调 DeepSeek Search（每 1000 次成功请求 5 元，
            失败 / 无结果不计费）。工具调用和搜索全在服务器执行，前端拿不到 Key。
          </p>
          <p className="note">
            ⚠️ <b>这笔钱是站长自己承担</b>，不进用户额度。所以有硬性每日上限
            （每人每 24 小时 <b>{WS_DAILY_LIMIT}</b> 次，见 <code>webSearch.ts</code> 的
            <code>WEB_SEARCH_DAILY_LIMIT</code>）。<b>没配 Key 时</b>，用户点联网会明确看到
            「暂未开放」，不会静默搜不到。
          </p>

          <div className="staterow">
            <span className="slbl">当前状态</span>
            <span id="ws-state"><span className="dim">加载中…</span></span>
          </div>

          <div className="frm">
            <label htmlFor="ws-key">API Key</label>
            <input
              id="ws-key"
              className="frm-input frm-mono"
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              placeholder="留空 = 不修改"
            />
          </div>

          <div className="frm">
            <div className="frm-actions">
              <button id="ws-save" className="primary" type="button">保存</button>
              <button id="ws-clear" className="ghost danger" type="button">清除 Key</button>
            </div>
          </div>

          {/* 状态提示（不是说明正文），保持 .hint 的小字号 */}
          <p className="hint" id="ws-note">
            Key <b>加密存库</b>，后台只回打码预览，明文永不返回。
            <b>清除后</b>网页对话的联网入口会回 503，用户看到「暂未开放」。
          </p>
        </section>

        <section data-sgroup="advanced">
          <div className="billhead">
            <h2>网页对话模型白名单</h2>
          </div>
          <p className="note">
            网页对话是<b>成本闸门</b>：只有名单里的模型能在网页里用，其余一律拒绝。
            没在单价表里配过价的模型在限额上等于免费，放进来就是白嫖通道——
            所以<b>只加已经确认有报价的模型</b>。
          </p>

          <div className="staterow">
            <span className="slbl">当前状态</span>
            <span id="web-models-state">
              <span className="dim">加载中…</span>
            </span>
          </div>

          <div className="staterow">
            <span className="slbl">生效名单</span>
            <span id="web-models-chips">
              <span className="dim">加载中…</span>
            </span>
          </div>

          {/* 由脚本渲染：正在吃默认名单时列出 defaults，否则给保存规则的说明 */}
          <p className="hint" id="web-models-note"></p>

          <textarea
            id="web-models-input"
            className="frm-input frm-mono frm-full"
            rows={8}
            spellCheck={false}
            placeholder={"一行一个模型名，例如：\ndeepseek-v4-flash\nglm-5.3"}
          />

          <div className="frm">
            <div className="frm-actions">
              <button id="save-web-models" className="primary" type="button">保存名单</button>
              <button id="reset-web-models" className="ghost" type="button">填入默认名单</button>
            </div>
          </div>

          <p className="note">
            一行一个，<b>空白行会被忽略、重复的自动去掉</b>，大小写原样保留（精确匹配，不支持通配符）。
            保存是<b>整份覆盖</b>，最多 50 个。文本框留空<b>不能</b>保存——
            「清空」在接口那边等于「恢复默认」，不是「关掉」；
            真要停掉网页对话，请在名单里留一个不可能命中的名字（比如 <code>__disabled__</code>）。
            「填入默认名单」只会填进文本框，还要点「保存」才生效。
          </p>
          <p className="err" id="web-models-err"></p>
        </section>

        <section data-sgroup="advanced">
          <div className="billhead">
            <h2>请求头</h2>
            <span id="hdr-count" className="hdr-count"></span>
          </div>
          <p className="note">
            这里配的请求头会<b>加进所有发往上游的请求</b>（转发对话、查账单、查模型列表都一样），
            不按路径区分。上游要求额外鉴权头时填这里；不需要就留空。
          </p>

          {/* 行由脚本渲染（renderHeaders）：每行「名字 + 值 + 删除」，容器和输入框用的也是 .frm / .frm-input */}
          <div id="hdr-list"><p className="dim">加载中…</p></div>

          <div className="frm">
            <div className="frm-actions">
              <button id="hdr-add" className="ghost" type="button">+ 新增一条</button>
              <button id="save-hdr" className="primary" type="button">保存</button>
              <button id="clear-hdr" className="ghost danger" type="button">全部清除</button>
            </div>
          </div>
          <p className="note">
            已保存的值只会显示掩码（前几位…后几位），页面上看不到明文。
            想保留某条旧值，把那一行<b>原样留着别动</b>即可；改了哪行就整行重填。
            改名、改值都直接保存，点「保存」后立即生效。
          </p>
        </section>
        </div>

        <div className="panel" data-panel="users">
        <section>
          <div className="billhead">
            <h2>用户管理</h2>
          </div>

          {/* 限额总览：改限额前先看还有多少钱能分（后端会硬拦超额分配） */}
          <div id="quota-summary" className="qsum"><span className="dim">加载中…</span></div>

          <p className="note">
            给朋友新建账号。密码只保存不可逆的哈希，<b>任何人都查不回来</b>——
            忘记密码只能在这里「重置成新密码」。创建后请把账号和密码发给对方，让对方自己留存。
          </p>

          <p className="note">
            表格里的「已用 / 限额」是这个人<b>名下所有密钥合计</b>的累计花费。
            点某行的「限额」可以给他设一个月度上限：超了会暂停他的服务，不删任何数据，
            把限额调高或取消就立刻恢复。
          </p>

          <div className="newuser">
            <div className="frm">
              <input
                id="nu-name"
                className="frm-input"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="用户名（3-32 位字母数字 _ -）"
              />
              <input
                id="nu-pw"
                className="frm-input frm-mono"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="密码（至少 8 位）"
              />
              {/* 「随机生成」是密码框自己的辅助按钮，紧贴它、不跟主按钮抢宽度 */}
              <div className="frm-actions">
                <button id="nu-rand" className="ghost" type="button" title="只填进输入框，不会提交">
                  随机生成
                </button>
              </div>
            </div>
            <div className="frm">
              <select id="nu-role" className="frm-input frm-select w-sm" aria-label="角色">
                <option value="user">普通用户</option>
                <option value="admin">管理员</option>
              </select>
              {/* 建号时就把额度定下来：没有「不限」了，留空 = 0 = 一律拦 */}
              <input
                id="nu-limit"
                className="frm-input w-sm"
                type="number"
                min="0"
                step="0.01"
                autoComplete="off"
                spellCheck={false}
                placeholder="额度 $（留空 = 0）"
              />
              <div className="frm-actions">
                <button id="nu-create" className="primary" type="button">保存</button>
              </div>
            </div>
            <p className="note" style={{ margin: "2px 0 0" }}>
              「随机生成」只是把密码填进上面的框，不会创建账号；你可以改掉它、也可以再点一次重新生成。
              满意后再点右边「保存」，账号才会真正建出来。
              <b>额度留空 = $0</b>：账号能建出来、能登录，但所有调用都会被拒绝，之后在下面点「限额」再分配。
            </p>
          </div>

          {/* 用户搜索：紧贴要被筛的那份列表（2026-12-01 从标题行挪下来）。
              之前放在「用户管理」标题旁边，下面还隔着限额总览、两段说明和新账号表单，
              用户会以为它在筛上面那些东西。现在它和列表之间只隔这一行，管的就是下面这份。
              样式和交互复用 /dashboard/pricing 的 .searchwrap/.search/.searchcount：
              按用户名大小写不敏感的前缀 / 中缀 / 后缀匹配，边打字边筛，不发请求。 */}
          <div className="usearchbar">
            <div className="searchwrap">
              <input
                id="usearch"
                className="search"
                type="search"
                placeholder="搜索用户名"
                autoComplete="off"
                aria-label="按用户名搜索账号"
              />
              <span className="searchcount" id="usearchcount"></span>
            </div>
          </div>

          {/* data-me 给脚本用：列表里给自己加「（你）」标记，防止误删自己 */}
          <div id="users" data-me={username}><p className="dim">加载中…</p></div>
        </section>
        </div>

        {/*
          ===== 审计日志（2026-12-02 加）=====
          只读板块：记录管理员操作和登录相关动作，页面上没有任何修改入口。
          数据来自 GET /api/admin/audit（按时间倒序，offset 分页，每次 50 条）。
          动作下拉的选项由 pageScript.ts 按中文映射表填充（映射只维护那一份），
          这里只放第一项「全部动作」。detail 由后端保证不含密码/密钥。
        */}
        <div className="panel" data-panel="audit">
        <section>
          <div className="billhead">
            <h2>审计日志</h2>
          </div>
          <p className="note">
            只读、不可修改；记录管理员与登录相关操作。
          </p>

          <div className="frm">
            <select id="audit-action" className="frm-input frm-select w-md" aria-label="按动作筛选">
              <option value="">全部动作</option>
            </select>
            <div className="frm-actions">
              <button id="audit-refresh" className="ghost" type="button">刷新</button>
            </div>
            <span className="dim" id="audit-count"></span>
          </div>

          <div id="audit-list"><p className="dim">加载中…</p></div>

          <div className="frm" style={{ marginTop: 12 }}>
            <div className="frm-actions">
              <button id="audit-more" className="ghost" type="button" style={{ display: "none" }}>加载更多</button>
            </div>
          </div>
        </section>
        </div>

        {/*
          重置密码弹窗：同样是「随机生成只填框、保存才提交」。
          放页面上隐藏，点按钮再显示，比每次用 prompt() 更好看也更好用。
        */}
        <div id="pw-modal" className="pwmask" style={{ display: "none" }} data-close="1">
          <div className="pwbox">
            <h3>
              重置密码：<span id="pw-who" className="mono"></span>
            </h3>
            <p className="note" style={{ margin: "0 0 10px" }}>
              旧密码无法找回，只能设一个新的。保存后旧密码立即失效。
            </p>
            <div className="frm">
              <input id="pw-new" className="frm-input frm-mono" type="text" autoComplete="off" spellCheck={false} placeholder="新密码（至少 8 位）" />
              <div className="frm-actions">
                <button id="pw-rand" className="ghost" type="button">随机生成</button>
              </div>
            </div>
            <p id="pw-err" className="err" style={{ minHeight: 18 }}></p>
            <div className="pwacts">
              <button id="pw-cancel" className="ghost" type="button">取消</button>
              <button id="pw-save" className="primary" type="button">保存新密码</button>
            </div>
          </div>
        </div>

        {/*
          限额弹窗：给某个账号设累计花费上限（美元）。
          同样是「放在页面上隐藏、点按钮再显示」的做法，跟 #pw-modal 一个套路。
          已用金额只读展示（它是统计出来的，不是可填的字段），只有限额能改：
            - 填正数 = 设成这个额度；
            - 留空 = 0（不给用），保存前会二次确认。
          2026-12-01 起没有「不限」这一档：留空以前是「取消限额 = 不限」，现在是「停用」。
        */}
        <div id="limit-modal" className="pwmask" style={{ display: "none" }} data-close="1">
          <div className="pwbox">
            <h3>
              限额：<span id="limit-who" className="mono"></span>
            </h3>
            <p className="note">
              统计的是这个人<b>名下所有密钥</b>的累计总花费（美元）。累计花费一旦超过限额，
              就会<b>暂停对他名下密钥的服务</b>（接口返回 402「额度已用完」），已经花掉的钱照常记账。
              为了不把正在跑的一笔请求拦腰截断，<b>允许最后一笔请求超额</b>——
              所以实际花费会比限额多出最多一笔的量。把限额调高即可立即恢复。
              <b>没有「不限」这一档</b>：留空保存 = 设成 $0，也就是这个人调不动了。
            </p>
            <div className="limrow">
              <span className="limlbl">当前已用</span>
              <span id="limit-spent" className="mono">-</span>
            </div>
            <div className="limrow">
              <span className="limlbl">当前限额</span>
              <span id="limit-cur" className="mono">-</span>
            </div>
            <label className="limlbl limlbl2" htmlFor="limit-input">新的限额（美元，留空 = 0，即不给用）</label>
            <input
              id="limit-input"
              className="frm-input frm-mono frm-full"
              type="number"
              min="0"
              step="0.01"
              autoComplete="off"
              spellCheck={false}
              placeholder="如 5（留空 = 0，不给用）"
            />
            <p id="limit-err" className="err" style={{ minHeight: 18 }}></p>
            {/* 弹窗里的按钮组沿用 .pwacts（靠右排），不套 .frm-actions 的平分规则：
                弹窗只有 400px 宽，两个按钮平分刚好，不然跟左对齐的字段对不上 */}
            <div className="pwacts">
              <button id="limit-cancel" className="ghost" type="button">取消</button>
              <button id="limit-save" className="primary" type="button">保存限额</button>
            </div>
          </div>
        </div>
      </main>
      {/*
        页面脚本：**不能**直接写成 <script dangerouslySetInnerHTML>，
        也不能用 next/script（两条路都被水合搞死，见下面 AdminBoot 的注释）。

        做法：SSR 时把代码放进 `type="text/plain"` 的哑标签——浏览器不会执行它，
        React 也有一个真实节点可以对上，水合不报 #418；
        再由客户端组件 AdminBoot 把它取出来、用 <script> 插入、last-of-type 检查防重复。
      */}
      <script
        id="admin-page-src"
        type="text/plain"
        suppressHydrationWarning
        dangerouslySetInnerHTML={{ __html: script }}
      />
      <AdminBoot />
    </>
  );
}

/**
 * 管理页专用样式。
 *
 * ⚠️ 这里**只放管理页独有**的东西。表单一行（`.frm` / `.frm-input` / `.frm-actions`）
 * 和窄屏换行规则已经抽到 `_components/styles.ts` 的 `formCss`，跟 `css` 一起注入，
 * 本文件不许再写输入框宽度、也不许再写 520px 的表单媒体查询——那正是以前
 * `.adjust` / `.tierrow` / `.hdr-row` 三套样式互相打架、手机上互相挤压的根源。
 *
 * 基础按钮 `.primary` / `.ghost` 沿用 `dashboard/styles.ts` 的 `css`（import 进来的那份），
 * 这里只补管理页需要的变体（`.ghost.danger`、disabled 态）。
 */
const adminCss = `
/* ---- 板块 Tab ---- */
.tabs { display: flex; gap: 4px; margin: 0 0 18px; border-bottom: 1px solid #d8dee4; flex-wrap: wrap; }
.tabs .tab { appearance: none; background: none; border: none; border-bottom: 2px solid transparent;
             padding: 9px 14px; font-size: 13.5px; color: #656d76; cursor: pointer; font-weight: 500;
             margin-bottom: -1px; border-radius: 6px 6px 0 0; }
.tabs .tab:hover { color: #1f2328; background: #f6f8fa; }
.tabs .tab.active { color: #0969da; border-bottom-color: #0969da; font-weight: 600; }
.tabs .tab:focus-visible { outline: 2px solid #4a7dff; outline-offset: -2px; }
/* 面板：未选中的整块藏起来（DOM 仍在，脚本绑定的监听不会丢） */
.panel { display: none; }
/* ---- 网站设置的子 Tab（2026-12-10）----
 * 比主 Tab 低一级：更小的字、更浅的底、不占大块留白。
 * 刻意**不用下划线**而是用胶囊底 —— 主 Tab 用的是下划线，两级都用下划线会分不清层级。
 * 分组靠 section 上的 data-sgroup 标记，切换逻辑在 pageScript 的 showSiteGroup()。 */
.subtabs { display: flex; gap: 6px; margin: 0 0 16px; flex-wrap: wrap; }
.subtabs .subtab { appearance: none; border: 1px solid #d8dee4; background: #fff;
                   border-radius: 999px; padding: 5px 14px; font-size: 12.5px;
                   color: #656d76; cursor: pointer; font-weight: 500; }
.subtabs .subtab:hover { background: #f6f8fa; color: #1f2328; }
.subtabs .subtab.active { background: #1f2328; border-color: #1f2328; color: #fff; }
.subtabs .subtab:focus-visible { outline: 2px solid #4a7dff; outline-offset: 2px; }
/* 子分组隐藏：用属性选择器，不另加 class，切分组时脚本只改这一个属性值 */
[data-panel="site"] section[data-sgroup]:not([data-sgroup-active]) { display: none; }
/* ---- 待办：拒付 / 争议（2026-12-10）----
 * 一条一行，紧急度用**左侧色条 + 底色**表达：红=已逾期，黄=24h 内，灰=无时限。
 * 色条比整块红底更克制——整块红会让「有几条逾期」这件事淹没在红色里。 */
.pb-sum { font-size: 12.5px; color: #57606a; margin: 0 0 10px; }
.pb-sum b { color: #1f2328; }
.pb-sum .pb-danger { color: #cf222e; }
.pb-sum .pb-warn { color: #9a6700; }
.pb-row { border: 1px solid #e1e4e8; border-left: 3px solid #d8dee4; border-radius: 6px;
          padding: 10px 12px; margin-bottom: 8px; background: #fff; }
.pb-row.pb-overdue { border-left-color: #cf222e; background: #fff7f7; }
.pb-row.pb-soon { border-left-color: #d4a72c; background: #fffdf5; }
.pb-row.pb-unknown { border-left-color: #afb8c1; }
.pb-top { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; }
.pb-no { font-family: ui-monospace, Menlo, monospace; font-size: 13px; font-weight: 600; }
.pb-amt { font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; flex: none; }
.pb-sub { font-size: 11.5px; color: #8b949e; margin-top: 3px; }
.pb-env { display: inline-block; margin-left: 6px; padding: 0 5px; border-radius: 3px;
          background: #f6f8fa; border: 1px solid #e1e4e8; font-size: 10.5px; color: #656d76; }
.pb-due { margin-top: 6px; font-size: 12px; color: #57606a; display: flex;
          align-items: center; gap: 6px; flex-wrap: wrap; }
.pb-badge { font-size: 11px; font-weight: 600; border-radius: 999px; padding: 1px 8px; flex: none; }
.pb-overdue { background: #ffe0dd; color: #a40e26; }
.pb-soon { background: #fff1c9; color: #7a5b00; }
.pb-normal { background: #eef6ee; color: #1a7f37; }
.pb-unknown { background: #f0f1f3; color: #656d76; }
/* 空态 / 加载中 / 出错共用：居中灰字，不占太多高度 */
.empty { color: #8b949e; text-align: center; padding: 26px 0; font-size: 13px; margin: 0; }
.panel.active { display: block; }
/* ---- 收费管理 ---- */
/* 数据源地址在 JSX 里已经加了 .frm-mono（等宽），这里不再单独写一套字体 */
.syncbox { border: 1px solid #d8dee4; border-radius: 8px; padding: 14px 16px; margin-top: 14px; background: #fff; }
.syncbox.warn { border-color: #f0c46b; background: #fffdf5; }
.syncbox.bad { border-color: #f5c2c0; background: #fff7f7; }
.syncbox h3 { margin: 0 0 10px; font-size: 14px; }
.syncstat { display: flex; gap: 18px; flex-wrap: wrap; font-size: 13px; margin-bottom: 12px; }
.syncstat b { font-variant-numeric: tabular-nums; }
.chgtable { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.chgtable th, .chgtable td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #eaeef2; }
.chgtable th { color: #656d76; font-weight: 600; font-size: 11.5px; }
.chgtable .mono { font-family: ui-monospace, Menlo, monospace; }
.chgtable .ratio-up { color: #cf222e; font-weight: 600; }
.chgtable .ratio-down { color: #1a7f37; font-weight: 600; }
.chgtable .ratio-same { color: #8b949e; }
.chipmodel { font-family: ui-monospace, Menlo, monospace; font-size: 12px; background: #f6f8fa;
             border: 1px solid #e1e4e8; border-radius: 5px; padding: 2px 7px; margin: 0 6px 6px 0;
             display: inline-block; }
/* ---- 服务费计算器 ---- */
.feesum { border: 1px solid #d8dee4; border-radius: 8px; padding: 14px 16px; background: #fbfcfd;
          margin: 12px 0 4px; }
.feesum .big { font-size: 22px; font-weight: 600; font-variant-numeric: tabular-nums; }
.feesum .row { display: flex; gap: 24px; flex-wrap: wrap; margin-bottom: 10px; align-items: baseline; }
.feesum .row .item { min-width: 110px; }
.feesum .row .lbl2 { font-size: 11.5px; color: #656d76; margin-bottom: 2px; }
.feesum .brk { font-size: 12px; color: #656d76; border-top: 1px dashed #d8dee4; padding-top: 8px; margin-top: 8px; }
.feesum .brk code { font-family: ui-monospace, Menlo, monospace; }
/* 服务费阶梯的每一行：容器 .frm + 输入框 .frm-input w-sm + 删除按钮，
   样式全在 _components/styles.ts 的 formCss 里，这里只剩一件事——
   把删除按钮推到行尾。行不是 .frm-actions（它和输入框同级），所以单独给按钮加边距。 */
.tierdel { margin-left: auto; }
.staterow { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 6px; }
.staterow .slbl { font-size: 12px; color: #656d76; flex: none; }
.badge.ok-badge { background: #e6f6ea; color: #1a7f37; border: 1px solid #b7e1c0; font-size: 11.5px;
                  padding: 2px 10px; border-radius: 999px; font-weight: 600; }
.badge.off-badge { background: #f3f4f6; color: #656d76; border: 1px solid #d8dee4; font-size: 11.5px;
                   padding: 2px 10px; border-radius: 999px; font-weight: 600; }
.masked { font-family: ui-monospace, Menlo, monospace; font-size: 12.5px; background: #f6f8fa;
          border: 1px solid #e1e4e8; border-radius: 5px; padding: 1px 7px; color: #1f2328; }
/* .hint.at 已随「上游密钥的绑定时间」那一行改走 .note 一起删掉 */

/* ---- 说明正文（2026-12-06）----
 * 为什么单独一个类：以前所有段落都套 .hint（12px 灰字），那是「提示语」和
 * 「配置说明」共用一个壳，结果说明正文比表单标签还小，手机上更难读。
 * 现在拆开：.hint 只留给一句说完的状态提示；成段的说明用 .note（13px、深一档灰、行高 1.6）。
 * 字号沿用 13px 是为了和输入框 / 按钮同一档，不再是「一页里第四种字号」。
 */
.note { color: #57606a; font-size: 13px; line-height: 1.6; margin: 0 0 12px; }
/* 表单里的开关（复选框 + 文字）：整行一条，点哪儿都能勾上 */
.frm-check { display: inline-flex; align-items: center; gap: 8px; cursor: pointer;
             font-size: 13px; color: #57606a; }
.frm-check input { width: 16px; height: 16px; margin: 0; flex: none; }
/* 提示统一走顶部 toast（toastify-js，见 _components/ToastBridge.tsx），
   .tip 的文档流样式已随 #tip 节点一起删掉，别再加回来。 */
.ghost.danger { color: #cf222e; border-color: #f5c2c0; }
.ghost.danger:hover { background: #fff5f5; }
.primary:disabled, .ghost:disabled { opacity: .5; cursor: default; }
/* ---- 请求头列表 ---- */
.hdr-count { font-size: 12px; color: #656d76; margin-left: auto; }
/* 行的容器和输入框用的是 .frm / .frm-input（见 formCss），这里只补「这一行特有」的几个小件：
   头名是短标签、头的值是整段，所以两框一样宽没法看——值的框用 .frm-grow 吃掉剩余宽度。
   窄屏由 formCss 里那条 520px 规则统一处理（整行铺满），这里不再写媒体查询。 */
.frm-input.frm-grow { flex: 1 1 260px; }
.frm .hdr-tag { font-size: 11px; color: #8b949e; flex: none; }
.frm .hdr-del { flex: none; margin-left: auto; }
/* ---- 窄屏阈值（2026-12-01）----
 * 卡片和表格的切换阈值是 640px（跟 dashboard/styles.ts 的 .wide-only 一致）。
 * 表单在 520px 以下的换行规则**不在这里**：已经收进 _components/styles.ts 的
 * formCss，一次写好、所有面板共用。这里只管「用户列表用表格还是卡片」这一件事。
 */
@media (max-width: 640px) {
  #users .wide-only { display: none; }
  #users .mlist { display: block; }
}
/* ---- 用户管理：新建账号表单 ---- */
.newuser { margin: 0 0 16px; padding: 12px 14px; background: #fafbfc; border: 1px dashed #d8dee4; border-radius: 8px; }
/* 下拉框和输入框同一套外观（.frm-input 已经给了边框 / 高度 / 圆角 / 聚焦态），
   这里只补 select 自己的两点：右边给下拉箭头留位置、鼠标手势。
   以前 .admin-select 是独立一套（34px 高、自带边框），比输入框矮 2px，
   并排时上下沿对不齐——这是「看着不统一」最明显的一处。 */
.frm-select { padding-right: 28px; cursor: pointer; appearance: auto; }
/* 表格里的操作按钮排一行，窄屏换行 */
/* ---- 用户列表：专门的表格样式，比通用 table 精致一点 ---- */
#users { background: #fff; border: 1px solid #e1e4e8; border-radius: 10px;
         overflow: hidden; box-shadow: 0 1px 2px rgba(27,31,36,.04); }
/* 搜索条：只属于下面那份用户列表，所以贴着 #users 放 */
.usearchbar { margin: 0 0 10px; }
.usearchbar .searchwrap { width: 100%; }
.usearchbar .search { max-width: none; flex: 1 1 auto; height: 38px; }
.usearchbar .searchcount { flex: none; }
/* 卡片模式下给列表方框留内圈 padding（2026-12-01 补）：
   表格有自己的单元格 padding，但卡片是直接铺在 #users 里的，
   不加这层卡片就贴着方框四边，看着像被裁掉一截。
   只给左右和上下留白，卡片之间的分隔线仍然是通栏的——所以上下用 padding 而不是 gap。 */
@media (max-width: 640px) {
  #users { padding: 6px 14px; }
}
#users table { font-size: 13px; }
#users th { background: #f6f8fa; font-size: 11.5px; font-weight: 600; color: #57606a;
            text-transform: uppercase; letter-spacing: .04em; padding: 9px 14px;
            border-bottom: 1px solid #e1e4e8; white-space: nowrap; }
#users td { padding: 11px 14px; border-bottom: 1px solid #f0f2f4; vertical-align: middle; }
#users tr:last-child td { border-bottom: 0; }
#users tbody tr:hover td, #users tr:hover td { background: #fafbfc; }
/* 用户名：等宽更好对齐，自己那一行加个浅色底 */
.uname-cell { font-weight: 600; color: #1f2328; }
.uacts { white-space: nowrap; }
.uacts .link, .uacts .del { font-size: 12px; }
/* 「限额」是这页最常用的操作，做成小实心按钮，跟文字链接拉开主次 */
.uacts .limbtn { display: inline-flex; align-items: center; height: 26px; padding: 0 11px;
                 border: 1px solid #d8dee4; border-radius: 6px; background: #fff;
                 color: #1f2328; font-size: 12px; font-weight: 500; cursor: pointer;
                 margin-right: 6px; transition: background .12s, border-color .12s; }
.uacts .limbtn:hover { background: #f6f8fa; border-color: #c9d1d9; }
.uacts .limbtn.overlim { background: #fff0ef; border-color: #f5c2c0; color: #cf222e; }
.uacts .limbtn.overlim:hover { background: #ffe9e7; }
/* 危险操作和普通操作之间留点距离，避免误点 */
.uacts .del { margin-left: 4px; }
/* 限额按钮：蓝色 link 统一样式，超限时换成红一点的「限额」提醒管理员 */
.uacts .link.overlim { color: #cf222e; font-weight: 600; }
.rolepill { display: inline-block; font-size: 11.5px; border-radius: 999px; padding: 1px 9px; font-weight: 600; }
.rolepill.admin { background: #fff4e5; color: #9a6700; border: 1px solid #f5d9a8; }
.rolepill.user { background: #f3f4f6; color: #57606a; border: 1px solid #d8dee4; }
.me-tag { font-size: 11px; color: #8b949e; margin-left: 6px; }

/* ---- 封禁（2026-12-02） ----
 * 被封的账号要一眼看出来，不用点开、也不用读状态文字：
 *   - .ban-tag 名字后面的红标，最直接
 *   - 整行 / 整卡淡显，和正常账号分开
 * 「封禁」按钮用 .warn（橙）而不是 .del（红）：删除是毁灭性的、封禁可逆，
 * 两者视觉上必须分开，否则手滑点错代价很大。
 */
.ban-tag {
  display: inline-block; margin-left: 6px;
  font-size: 11px; font-weight: 600; border-radius: 999px;
  padding: 1px 8px; background: #ffebe9; color: #cf222e;
  border: 1px solid #f5c2c0; flex: none;
}
/* 被封的整行：淡显，但按钮保持清晰可点（不能跟着变淡，否则解封都看不清） */
#users tr.banned .uname-cell,
#users tr.banned td.dim,
#users tr.banned td.ulim { opacity: .55; }
.mcard.banned { background: #fffafa; }
.mcard.banned .mname { color: #8b949e; text-decoration: line-through; }
/* 封禁按钮：可逆操作，橙色警示而不是红色 */
.uacts .link.warn, .macts .link.warn { color: #9a6700; font-weight: 600; }
.uacts .link.warn:hover, .macts .link.warn:hover { color: #7d5200; }
/* 已封禁的账号没有可用的密钥，密钥数也跟着淡一点，避免误以为还能调 */
tr.banned .uname-cell { color: #8b949e; }

/* ---- 窄屏用户卡片（2026-12-01 重做） ----
 * 以前是「一行一个账号、额度挤在 meta 那一行」，手机上会挤成一团：
 * 金额和进度条跟「密钥 1 把 · 2026/12/1 · 已用」混在同一行折行，
 * 40px 高的小进度条看不出来是条，超限两个字还把人逼到第二行。
 * 现在改成真正的卡片：第 1 行 用户名 + 角色，第 2 行 用量信息，
 * 第 3 行 额度（数字 + 通栏进度条），第 4 行 操作。每块都占满一行，不再抢位置。
 */
.mlist { display: none; }
.mcard { padding: 12px 2px 14px; border-bottom: 1px solid #f0f2f4; }
.mcard:last-child { border-bottom: 0; }
.mhead { display: flex; align-items: center; gap: 8px; min-width: 0; }
.mname { font-size: 15px; font-weight: 600; color: #1f2328; overflow: hidden;
         text-overflow: ellipsis; white-space: nowrap; }
.mhead .rolepill { flex: none; }
.me-badge { flex: none; font-size: 11px; color: #8b949e; }
.mmeta { margin-top: 3px; font-size: 12px; color: #8b949e; line-height: 1.4; }
.mquo { margin-top: 8px; }
/* 用量数字：已用 / 限额，字大一点好扫，超限整行标红 */
.mqn { display: flex; align-items: baseline; gap: 5px; font-variant-numeric: tabular-nums; }
.mqsp { font-family: ui-monospace, Menlo, monospace; font-size: 14px; font-weight: 600; color: #1f2328; }
.mqsep { color: #d0d7de; font-size: 12px; }
.mqlim { font-family: ui-monospace, Menlo, monospace; font-size: 13px; color: #656d76; }
.mqtip { margin-left: auto; font-size: 11px; font-weight: 600; color: #cf222e; flex: none; }
.mquo.over .mqsp, .mquo.over .mqlim { color: #cf222e; }
/* 通栏进度条：比表格里那根 46px 的内联条清楚得多 */
.mbar { height: 6px; margin-top: 6px; border-radius: 999px; background: #eef0f2; overflow: hidden; }
.mbar > i { display: block; height: 100%; border-radius: 999px; background: #2da44e; }
.mbar > i.warn { background: #d4a72c; }
.mbar > i.over { background: #cf222e; }
/* 零额度：不画条，给一句「还没分配额度」，比画一条满格红条准确 */
.mzero { margin-top: 6px; font-size: 12px; color: #cf222e; }
.macts { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; align-items: center; }
.macts .limbtn { display: inline-flex; align-items: center; height: 32px; padding: 0 14px;
                 border: 1px solid #d8dee4; border-radius: 8px; background: #fff;
                 color: #1f2328; font-size: 13px; font-weight: 500; cursor: pointer; }
.macts .limbtn.overlim { background: #fff0ef; border-color: #f5c2c0; color: #cf222e; }
.macts .link, .macts .del { font-size: 13px; padding: 6px 2px; }
.macts .del { margin-left: auto; }

/* ---- 限额总览 ---- */
.qsum { display: flex; flex-wrap: wrap; gap: 8px 18px; align-items: baseline; font-size: 12.5px;
        color: #57606a; margin: 0 0 10px; padding: 8px 12px; background: #fafbfc;
        border: 1px solid #e1e4e8; border-radius: 8px; }
.qsum b { color: #1f2328; font-variant-numeric: tabular-nums; }
.qsum .over { color: #cf222e; }

/* ---- 审计日志（2026-12-02）----
 * 表格复用 .chgtable 的样式，这里只补两点：
 * 窄屏横向滚动（6 列在手机上放不下），时间列不折行。 */
#audit-list { overflow-x: auto; }
#audit-list .chgtable td { vertical-align: top; }
#audit-list .chgtable td:first-child { white-space: nowrap; }

/* ---- 重置密码弹窗 ---- */
.pwmask { position: fixed; inset: 0; z-index: 1100; background: rgba(15,23,42,.38);
          display: flex; align-items: center; justify-content: center; padding: 16px; }
.pwbox { background: #fff; border-radius: 12px; padding: 18px 20px; width: 100%; max-width: 420px;
         box-shadow: 0 12px 40px rgba(15,23,42,.22); }
.pwbox h3 { font-size: 15px; margin: 0 0 10px; }
/* 弹窗里的表单也用 .frm：外壳只有 420px，不加 .frm 的话输入框会被按钮挤没 */
.pwbox .frm { margin-bottom: 0; }
/* 弹窗底部两个按钮：靠右排、不平分（.frm-actions 在窄屏下会平分，弹窗里不需要，
   平分反而让「取消」这种次要按钮和主按钮一样大）。 */
.pwacts { display: flex; justify-content: flex-end; gap: 8px; margin-top: 8px; }

/* ---- 限额弹窗（复用 .pwmask/.pwbox 外壳，只补里面几行） ---- */
.limrow { display: flex; align-items: baseline; justify-content: space-between; gap: 10px;
          padding: 6px 0; border-bottom: 1px dashed #eaeef2; font-size: 13px; }
.limrow .limlbl { color: #656d76; flex: none; }
.limlbl2 { display: block; margin: 12px 0 6px; font-size: 12px; color: #656d76; }
/* 表格里的「已用 / 限额」一列：窄，不折行；超限整格标红 */
/* 额度单元格：数字一行 + 进度条一行 */
.uq { min-width: 132px; }
.uqn { display: flex; align-items: baseline; gap: 4px; white-space: nowrap;
       font-variant-numeric: tabular-nums; line-height: 1.3; }
.uqsp { font-family: ui-monospace, Menlo, monospace; font-size: 12.5px; color: #1f2328; font-weight: 600; }
.uqsep { color: #d0d7de; font-size: 11px; }
.uqlim { font-family: ui-monospace, Menlo, monospace; font-size: 12px; color: #656d76; }
.uqinf { font-size: 12px; color: #8b949e; }
.uqtip { font-size: 10.5px; color: #cf222e; font-weight: 600; margin-left: 2px; }
.uqbar { height: 4px; border-radius: 2px; background: #eef0f2; margin-top: 4px; overflow: hidden; }
.uqfill { display: block; height: 100%; border-radius: 2px; background: #2da44e;
          transition: width .2s ease; }
.uqfill.warn { background: #d4a72c; }
.uqfill.over { background: #cf222e; }
/* 那组 .umeta/.uqbar 的内联条规则已经随旧的 .recent-list 卡片一起删掉了：
   窄屏现在走 .mcard + .mbar（见上面「窄屏用户卡片」），表格里才用 .uq。 */
/* ---- 窄屏（≤520px）：只剩「弹窗改成底部抽屉」这一件事 ----
 * 表单的换行、输入框铺满、按钮平分**都不在这里**，统一在 formCss 里写一次。
 * 以前这里有 4 条「.adjust input 加 !important 强行铺满」之类的补丁，
 * 各面板各补一份、还带 !important，跟 .tierrow / .hdr-row 那两套互相打架——
 * 手机上「输入框被压成一条、按钮文字折行」就是它们合起来造成的。
 */
@media (max-width: 520px) {
  .pwmask { align-items: flex-end; padding: 0; }
  .pwbox { max-width: none; border-radius: 14px 14px 0 0; padding: 18px 16px calc(18px + env(safe-area-inset-bottom, 0)); }
  /* 弹窗底部按钮在手机上平分整行，拇指够得着（这是 .pwacts 不是 .frm-actions，单独写） */
  .pwacts .primary, .pwacts .ghost { flex: 1; min-height: 40px; }
  .newuser { padding: 10px; }
  /* 阶梯行的删除按钮在手机上回到行尾，但别拉满整行（它不是主操作） */
  .tierdel { margin-left: auto; }
}
`;
