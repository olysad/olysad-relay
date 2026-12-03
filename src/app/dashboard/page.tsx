/**
 * 用量信息页（/dashboard）。
 *
 * 鉴权：登录会话由 @/lib/auth 管理，未登录直接跳 /login。
 * 页面主体还是「服务端壳 + 内联脚本」的老写法（和 records / pricing 一致），
 * 只把 KeyFilter 这个交互多的部件抽成客户端组件。
 *
 * 密钥筛选：KeyFilter 改地址栏的 ?key_id= 后派发 relay:keyfilter，
 * 这里收到就按新密钥把统计和最近调用全部重新拉一遍；
 * 脚本会把 window.__relayKeyFilterBound 置 true，告诉 KeyFilter「事件有人接」。
 *
 * 顶部账单区（2026-12 **归一化**，所有人一样）：
 *  - 不管是管理员还是普通用户，`/dashboard` 顶部都只显示**自己的额度**
 *    （限额 / 已用 / 余额 + 进度条），数据来自 /api/me/quota。
 *  - **上游全站账单只在 /admin 看**（管理员面板的「上游账单」Tab）。
 *    以前这里对管理员还会渲染一块全站账单（调 /api/billing），现在删了：
 *    角色的差别不该体现在「能在哪儿看到别人的钱」上，而是「能进哪个页面」。
 *    好处是 dashboard 页面上**根本不存在**能请求全站账单的代码，
 *    攻击面比「接口鉴权拦住」更干脆。
 *  - 所以 DataView 不再收 isAdmin：这个页面已经没有按角色分叉的任何渲染逻辑。
 */
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/session";
import { StatsCharts } from "./Charts";
import { KeyFilter } from "./KeyFilter";
import { extraCss } from "./keyfilterCss";
import { BODY as PAGE_SCRIPT } from "./pageScript";
import ToastBridge from "../_components/ToastBridge";
import { css, quotaCss } from "./styles";

export const metadata: Metadata = { title: "用量信息 · olysad-relay" };
export const dynamic = "force-dynamic";

export default async function Dashboard() {
  const me = await requireUser();
  // 带上 ?next=，登录完回到用量信息页（AuthForm 只认站内路径，安全）
  if (!me) redirect("/login?next=%2Fdashboard");

  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: css + quotaCss + extraCss }} />
      <DataView />
    </>
  );
}

/* ---------------- 数据 ---------------- */

const dataScript = PAGE_SCRIPT;

function DataView() {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: dataScript }} />
      {/* 提示统一走顶部 toast：脚本里的失败提示由它挂到 window.__relayToast */}
      <ToastBridge />
      <main>
        <div className="head">
          <div>
            <h1>用量信息</h1>
            <p className="sub" id="status">加载中…</p>
          </div>
          <div className="acts">
            <a className="ghost" href="/dashboard/calls">调用记录</a>
            {/*
              这里**不放**「全站账单 →」链接（2026-12 去掉）：手机上右上角本来就挤，
              多这一个会把「模型单价」「刷新」挤成一团。
              管理员去 /admin 的路径够短，不缺这一个入口——页面顶部导航和侧边栏都有。
            */}
            {/* 「刷新」整页重拉统计、最近调用和自己的额度；全站账单在 /admin，这里没有 */}
            <button id="refresh" className="ghost" type="button">刷新</button>
          </div>
        </div>

        {/*
          额度：所有人都一样。
          上游全站账单（充值流水、记一笔、撤回）**只在 /admin**，
          这里一块都不渲染——不是藏起来，是 React 根本不输出那些 DOM。
        */}
        <SelfQuota />

        {/* 密钥筛选放在周期切换上面：先选看谁的，再选看多久 */}
        <div className="keybar">
          <KeyFilter />
          <div className="tabs">
            <button data-days="1">1 天</button>
            <button data-days="7" className="on">7 天</button>
            <button data-days="30">30 天</button>
          </div>
        </div>

        {/*
          统计加载失败横幅：由脚本填内容（原因 + 下一步），成功后自动隐藏。
          放在数据区顶部而不是只改 #status：#status 是标题下的一行小字，容易被忽略，
          失败后卡片还会停在「-」，用户会以为页面一直在加载。
        */}
        <div id="load-error" className="err" hidden></div>

        <div className="cards">
          <div className="card"><div className="lbl">调用次数</div><div className="val" id="calls">-</div></div>
          <div className="card"><div className="lbl">输入 tokens</div><div className="val" id="ptok">-</div></div>
          <div className="card"><div className="lbl">输出 tokens</div><div className="val" id="ctok">-</div></div>
          <div className="card"><div className="lbl">平均耗时</div><div className="val" id="dur">-</div></div>
          <div className="card"><div className="lbl" id="cost-lbl">最近 7 天花费（估算）</div><div className="val" id="cost">-</div></div>
          <div className="card"><div className="lbl">失败次数</div><div className="val" id="errs">-</div></div>
        </div>

        <section>
          <h2>每日调用</h2>
          <StatsCharts kind="daily" />
        </section>

        <section>
          <h2>按模型</h2>
          <StatsCharts kind="model" />
        </section>

        <section>
          <h2>最近调用</h2>
          <div id="recent"><p className="dim">加载中…</p></div>
          <div className="more">
            <a className="ghost" href="/dashboard/calls">⋯ 查看全部记录</a>
          </div>
        </section>
      </main>
    </>
  );
}


/**
 * 自己的额度。数据由脚本从 /api/me/quota 拉。
 * 没有「不限」这一档：限额是 0 时进度条不显示（percent 为 null），
 * 提示行会说明「还没分配额度」。
 *
 * 2026-12 归一化之后，管理员看到的也是这块（管理员自己也可能被设了限额）。
 * 原来的 AdminBill（上游全站账单）已经从本文件删掉，改由 /admin 的账单 Tab 承担。
 */
function SelfQuota() {
  return (
    <section className="bill quota">
      <div className="billhead">
        <h2>我的额度</h2>
      </div>
      <div className="cards">
        <div className="card"><div className="lbl">限额</div><div className="val" id="quota-limit">-</div></div>
        <div className="card"><div className="lbl">已用</div><div className="val" id="quota-spent">-</div></div>
        <div className="card"><div className="lbl">余额</div><div className="val" id="quota-remain">-</div></div>
      </div>

      {/* 进度条：一条轨道 + 一层填充，宽度由脚本按 percent 设 */}
      <div id="quota-bar-wrap" className="qbar" style={{ display: "none" }}>
        <div id="quota-bar" className="qbar-fill" style={{ width: "0%" }}></div>
      </div>

      <p id="quota-note" className="hint">累计口径：本账号所有密钥加起来花掉的金额，不按天清零。</p>
    </section>
  );
}
