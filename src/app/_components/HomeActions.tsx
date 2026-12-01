"use client";

import { useState } from "react";

/**
 * 首页「自检」那一排按钮。
 *
 * 以前这一段是服务端组件里塞一坨 <script> + document.getElementById 拼出来的，
 * 挪成客户端组件之后：不用等到 DOMContentLoaded、不用管 id、卸载时也不会留下监听。
 * 逻辑没变：打一次 /api/ping，把上游地址和统计开关显示出来。
 */
export default function HomeActions({
  target,
  targetLabel,
}: {
  /** 右侧那个入口去哪：已登录去控制台，没登录去用量信息（会被拦到登录页） */
  target: string;
  targetLabel: string;
}) {
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<{ ok: boolean | null; text: string }>({
    ok: null,
    text: "",
  });

  async function ping() {
    setBusy(true);
    setState({ ok: null, text: "检测中…" });
    try {
      const res = await fetch("/api/ping", { cache: "no-store" });
      const j = await res.json().catch(() => null);
      if (res.ok && j?.ok) {
        setState({ ok: true, text: `OK · 上游 ${j.target} · 统计 ${j.stats}` });
      } else {
        setState({ ok: false, text: `异常 · HTTP ${res.status}` });
      }
    } catch (e) {
      setState({ ok: false, text: "请求失败：" + (e instanceof Error ? e.message : String(e)) });
    }
    setBusy(false);
  }

  const color = state.ok === true ? "#1a7f37" : state.ok === false ? "#cf222e" : "#656d76";

  return (
    <div>
      <p style={{ display: "flex", alignItems: "center", gap: 10, margin: 0, flexWrap: "wrap" }}>
        <button type="button" onClick={ping} disabled={busy} style={{ ...btnStyle, opacity: busy ? 0.6 : 1 }}>
          测试连通性
        </button>
        <a href={target} style={btnStyle}>
          {targetLabel}
        </a>
      </p>
      <span aria-live="polite" style={{ fontSize: 13, color, display: "block", marginTop: 8 }}>
        {state.text}
      </span>
    </div>
  );
}

// 跟首页其它次级按钮统一；44px 高，手机上好点
const btnStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  minHeight: 44,
  padding: "0 14px",
  border: "1px solid #d8dee4",
  background: "#fff",
  borderRadius: 10,
  fontSize: 14,
  cursor: "pointer",
  color: "#57606a",
  textDecoration: "none",
};
