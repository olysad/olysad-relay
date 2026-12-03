import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/session";
import { KeyFilter } from "../KeyFilter";
import { extraCss } from "../keyfilterCss";
import { BODY as PAGE_SCRIPT } from "./PageScript";
import ToastBridge from "../../_components/ToastBridge";
import { css } from "../styles";

export const metadata: Metadata = { title: "调用记录 · olysad-relay" };
export const dynamic = "force-dynamic";

export default async function CallsPage() {
  const me = await requireUser();
  if (!me) redirect("/login?next=%2Fdashboard/calls");
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: css + extraCss }} />
      <CallsView />
    </>
  );
}

const script = PAGE_SCRIPT;

function CallsView() {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: script }} />
      {/* 提示统一走顶部 toast：脚本里的失败提示由它挂到 window.__relayToast */}
      <ToastBridge />
      <main>
        <div className="head">
          <div>
            <h1>调用记录</h1>
            <p className="sub" id="status">加载中…</p>
          </div>
          <div className="acts">
            <button id="refresh" className="ghost">刷新</button>
            <a className="ghost" href="/dashboard">← 返回用量信息</a>
          </div>
        </div>

        <section>
          <div className="filters">
            <KeyFilter />
            <select data-filter="path" aria-label="按路径筛选">
              <option value="all">全部路径</option>
              <option value="chat">只看对话</option>
              <option value="aux">只看辅助</option>
            </select>
            <select data-filter="status" aria-label="按状态筛选">
              <option value="all">全部状态</option>
              <option value="failed">只看失败</option>
            </select>
          </div>

          <div className="pager">
            <button className="pnav" data-step="-1" aria-label="上一页">‹</button>
            <div className="pjump">
              <input className="jump" type="text" inputMode="numeric" autoComplete="off" aria-label="跳转到第几页，共几页" />
              <span className="jump-label" aria-hidden="true">…</span>
            </div>
            <button className="pnav" data-step="1" aria-label="下一页">›</button>
          </div>

          <div id="list"><p className="dim">加载中…</p></div>

          <div className="pager bottom">
            <button className="pnav" data-step="-1" aria-label="上一页">‹</button>
            <div className="pjump">
              <input className="jump" type="text" inputMode="numeric" autoComplete="off" aria-label="跳转到第几页，共几页" />
              <span className="jump-label" aria-hidden="true">…</span>
            </div>
            <button className="pnav" data-step="1" aria-label="下一页">›</button>
          </div>
        </section>
      </main>
    </>
  );
}
