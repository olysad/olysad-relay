import { RELAY_TARGET, RELAY_TOKEN } from "@/lib/config";

export const metadata = { title: "olysad-relay" };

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
      <p>
        <a href="/api/ping">/api/ping</a> · <a href="/dashboard">/dashboard</a>
      </p>

      <p style={{ color: "#888", fontSize: 13, marginTop: 32 }}>
        当前 token：{masked}
      </p>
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
