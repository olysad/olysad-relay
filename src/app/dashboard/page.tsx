/**
 * 用量信息页（/dashboard）。
 *
 * 鉴权：登录会话由 @/lib/auth 管理，未登录直接跳 /login。
 * 页面主体还是「服务端壳 + 内联脚本」的老写法（和 records / pricing 一致），
 * 只把 KeyFilter 这个交互多的部件抽成客户端组件。
 *
 * 密钥筛选：KeyFilter 改地址栏的 ?key_id= 后派发 relay:keyfilter，
 * 这里收到就按新密钥把统计、账单、最近调用全部重新拉一遍；
 * 脚本会把 window.__relayKeyFilterBound 置 true，告诉 KeyFilter「事件有人接」。
 */
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/session";
import { StatsCharts } from "./Charts";
import { KeyFilter, extraCss } from "./KeyFilter";
import { BODY as PAGE_SCRIPT } from "./pageScript";
import { css } from "./styles";

export const metadata: Metadata = { title: "用量信息 · olysad-relay" };
export const dynamic = "force-dynamic";

export default async function Dashboard() {
  const me = await requireUser();
  // 带上 ?next=，登录完回到用量信息页（AuthForm 只认站内路径，安全）
  if (!me) redirect("/login?next=%2Fdashboard");
  // 业务模式：朋友私下把钱给管理员，管理员统一充进共用的上游 key。
  // 所以「充值额 / 余额」是全站共用的账，谁都能看；但**改**这笔账只有管理员能做。
  // 角色在服务端定，页面按角色直接渲染两套结构——普通用户那边根本不存在
  // 按钮和流水列表的 DOM，不靠前端事后隐藏（那样脚本报错、也容易看出别人的记录）。
  const isAdmin = me.role === "admin";
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: css + extraCss }} />
      <DataView isAdmin={isAdmin} />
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
          </div>
        </div>

        {/* 密钥筛选放在周期切换上面：先选看谁的，再选看多久 */}
        <div className="keybar">
          <KeyFilter />
          <div className="tabs">
            <button data-days="1">1 天</button>
            <button data-days="7" className="on">7 天</button>
            <button data-days="30">30 天</button>
          </div>
        </div>

        <section className="bill">
          <div className="billhead">
            <h2>AIHubMix 账单</h2>
            <button id="refresh-bill" className="ghost">刷新</button>
          </div>
          <div className="cards">
            <div className="card"><div className="lbl">已用</div><div className="val" id="used">-</div></div>
            <div className="card"><div className="lbl">充值额</div><div className="val" id="charged">-</div></div>
            <div className="card"><div className="lbl">估算余额</div><div className="val" id="remain">-</div></div>
          </div>
          <p id="billnote" className="note" style={{ display: "none" }}></p>

          {isAdmin ? (
            <>
              <div className="adjust">
                <input id="chg-input" type="number" step="0.01" placeholder="金额（美元）" />
                <button id="chg-add" className="primary">记一笔</button>
                <button id="chg-set" className="ghost">直接调成</button>
              </div>
              <p className="hint">记一笔：正数=充值、负数=扣减；文字记下每次变动，可撤回。</p>

              <div id="ledger"><p className="dim">加载中…</p></div>
            </>
          ) : (
            <p className="hint billowner">充值额与余额由管理员统一维护</p>
          )}
        </section>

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
