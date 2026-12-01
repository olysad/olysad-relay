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
 * 顶部账单区（2026-12 加回来，但两种角色看到的东西不一样）：
 *  - 管理员：AIHubMix **全站账单**（已用 / 充值额 / 估算余额 + 充值流水 + 记一笔 / 直接调成 / 撤回），
 *    结构和逻辑从 /admin 复制过来（不 import），因为它调的是 /api/billing，而那个接口只对管理员开放；
 *  - 普通用户：**自己的额度**（限额 / 已用 / 余额 + 进度条），数据来自 /api/me/quota。
 * 两套结构在服务端就分开渲染：普通用户的页面里根本不会出现充值流水和调整按钮的 DOM，
 * 也不会替他去请求 /api/billing（那个接口对普通用户是 403）。
 */
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/session";
import { StatsCharts } from "./Charts";
import { KeyFilter, extraCss } from "./KeyFilter";
import { BODY as PAGE_SCRIPT } from "./pageScript";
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
      <DataView isAdmin={me.role === "admin"} />
    </>
  );
}

/* ---------------- 数据 ---------------- */

const dataScript = PAGE_SCRIPT;

function DataView({ isAdmin }: { isAdmin: boolean }) {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: dataScript }} />
      <main>
        <div className="head">
          <div>
            <h1>用量信息</h1>
            <p className="sub" id="status">加载中…</p>
          </div>
          <div className="acts">
            <a className="ghost" href="/dashboard/calls">调用记录</a>
            <a className="ghost" href="/dashboard/pricing">模型单价</a>
            {/* 「刷新」整页重拉统计、最近调用和自己的额度；全站账单的刷新在账单区自己那个按钮上 */}
            <button id="refresh" className="ghost" type="button">刷新</button>
          </div>
        </div>

        {/* 账单 / 额度：两套结构只渲染其中一套，见文件头 */}
        {isAdmin ? <AdminBill /> : <SelfQuota />}

        {/* 密钥筛选放在周期切换上面：先选看谁的，再选看多久 */}
        <div className="keybar">
          <KeyFilter />
          <div className="tabs">
            <button data-days="1">1 天</button>
            <button data-days="7" className="on">7 天</button>
            <button data-days="30">30 天</button>
          </div>
        </div>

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
 * 管理员：AIHubMix 全站账单。
 *
 * HTML 结构和 /admin 里那一块保持一致（同一个接口 /api/billing，同样的写法），
 * 但 id 全部加 bill- 前缀：dashboard 页面上还有别的 id，不能重名。
 * 逻辑在 pageScript.ts 里对应 buildBilling / loadBilling / adjustBilling。
 */
function AdminBill() {
  return (
    <section className="bill">
      <div className="billhead">
        <h2>AIHubMix 账单（全站）</h2>
        <button id="bill-refresh" className="ghost" type="button">刷新</button>
      </div>
      <div className="cards">
        <div className="card"><div className="lbl">已用</div><div className="val" id="bill-used">-</div></div>
        <div className="card"><div className="lbl">充值额</div><div className="val" id="bill-charged">-</div></div>
        <div className="card"><div className="lbl">估算余额</div><div className="val" id="bill-remain">-</div></div>
      </div>
      <p id="billnote" className="note" style={{ display: "none" }}></p>

      <div className="adjust">
        <input id="bill-input" type="number" step="0.01" placeholder="金额（美元）" />
        <button id="bill-add" className="primary" type="button">记一笔</button>
        <button id="bill-set" className="ghost" type="button">直接调成</button>
      </div>
      <p className="hint">记一笔：正数=充值、负数=扣减；每条变动都留记录，可以撤回。</p>

      <div id="bill-ledger"><p className="dim">加载中…</p></div>
    </section>
  );
}

/**
 * 普通用户：自己的额度。数据由脚本从 /api/me/quota 拉，
 * 限额为 null 时显示「不限」、余额「—」、进度条不显示（整块 display:none）。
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
