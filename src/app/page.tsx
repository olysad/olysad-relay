import { RELAY_TARGET, RELAY_TOKEN } from "@/lib/config";

export const metadata = { title: "olysad-relay" };

/** 构建时间（next.config.ts 里在构建时注入），用来确认「线上是不是这次的新版本」 */
function buildStamp(): string {
  const raw = process.env.NEXT_PUBLIC_BUILD_TIME;
  const d = raw ? new Date(raw) : null;
  if (!d || Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  // 固定按北京时间显示，服务器时区是 UTC 也不会错位
  const cn = new Date(d.getTime() + 8 * 3600_000);
  return `${cn.getUTCFullYear()}-${pad(cn.getUTCMonth() + 1)}-${pad(cn.getUTCDate())} ${pad(cn.getUTCHours())}:${pad(cn.getUTCMinutes())}`;
}

export default function Home() {
  const masked = RELAY_TOKEN
    ? RELAY_TOKEN.slice(0, 4) + "••••" + RELAY_TOKEN.slice(-2)
    : "(未设置)";

  return (
    <main style={{ maxWidth: 720, margin: "0 auto", padding: "48px 20px", lineHeight: 1.7 }}>
      <h1 style={{ fontSize: 24, marginBottom: 8 }}>olysad-relay</h1>
      <p style={{ color: "#666", marginTop: 0 }}>AIHubMix 反向代理 · 带用量统计</p>

      <h2 style={{ fontSize: 17, marginTop: 32 }}>调用方式</h2>
      <pre style={boxStyle}>
{`# token 写在 header（推荐）
curl ${RELAY_TARGET}/v1/chat/completions \\
  -H "x-relay-token: <RELAY_TOKEN>" \\
  -H "Authorization: Bearer sk-xxx" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"...","messages":[...]}'

# 或 token 写在路径第一段
curl ${RELAY_TARGET}/<RELAY_TOKEN>/v1/chat/completions ...`}
      </pre>

      <h2 style={{ fontSize: 17, marginTop: 32 }}>自检</h2>
      <div>
        <p style={{ display: "flex", alignItems: "center", gap: 10, margin: 0 }}>
          <button id="ping-btn" style={pingBtnStyle}>测试连通性</button>
          <a href="/dashboard" style={pingBtnStyle}>面板</a>
        </p>
        <span id="ping-out" style={{ fontSize: 13, color: "#656d76", display: "block", marginTop: 8 }}></span>
      </div>

      <p style={{ color: "#888", fontSize: 13, marginTop: 32 }}>
        当前 token：{masked}
      </p>
      <p style={{ color: "#888", fontSize: 13, marginTop: 4 }}>
        最后更新：{buildStamp() || "未知"}
      </p>

      <script
        dangerouslySetInnerHTML={{
          __html: `
document.addEventListener('DOMContentLoaded', () => {
  const btn = document.getElementById('ping-btn');
  const out = document.getElementById('ping-out');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    out.style.color = '#656d76';
    out.textContent = '检测中…';
    try {
      const res = await fetch('/api/ping', { cache: 'no-store' });
      const j = await res.json();
      if (res.ok && j.ok) {
        out.style.color = '#1a7f37';
        out.textContent = 'OK · 上游 ' + j.target + ' · 统计 ' + j.stats;
      } else {
        out.style.color = '#cf222e';
        out.textContent = '异常 · HTTP ' + res.status;
      }
    } catch (e) {
      out.style.color = '#cf222e';
      out.textContent = '请求失败：' + e.message;
    }
    btn.disabled = false;
  });
});
`,
        }}
      />
    </main>
  );
}

const boxStyle: React.CSSProperties = {
  background: "#f6f8fa",
  border: "1px solid #e1e4e8",
  borderRadius: 6,
  padding: "14px 16px",
  fontSize: 12.5,
  overflowX: "auto",
  whiteSpace: "pre-wrap",
  wordBreak: "break-all",
};

const pingBtnStyle: React.CSSProperties = {
  border: "1px solid #d8dee4",
  background: "#fff",
  borderRadius: 6,
  padding: "5px 12px",
  fontSize: 13,
  cursor: "pointer",
  color: "#57606a",
  textDecoration: "none",
};
