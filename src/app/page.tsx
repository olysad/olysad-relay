import HomeActions from "./_components/HomeActions";
import { currentUser } from "./_components/session.server";

export const metadata = { title: "olysad-relay" };
// 首页要显示「你现在登录的是谁」，得读会话
export const dynamic = "force-dynamic";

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

export default async function Home() {
  const user = await currentUser();

  return (
    <main style={pageStyle}>
      <h1 style={{ fontSize: 24, marginBottom: 8 }}>olysad-relay</h1>
      <p style={{ color: "#666", marginTop: 0 }}>AI 模型反向代理 · 带用量统计</p>

      {/*
        原来的「当前 token：xxxx••••xx」删掉了。
        上线后 RELAY_TOKEN 环境变量会被去掉，页面不该再暗示「token 是一串要抄下来的东西」：
        调用方现在用的是自己在控制台建的 sk-oly-* 密钥，界面引导到这里就行。
      */}
      <h2 style={{ fontSize: 17, marginTop: 32 }}>开始使用</h2>
      {user ? (
        <>
          <p style={{ marginTop: 0, color: "#57606a" }}>
            当前登录：<b style={{ color: "#1f2328" }}>{user.username}</b>
            {user.role === "admin" ? "（管理员）" : ""}
          </p>
          <p style={ctaRowStyle}>
            <a href="/console" style={primaryBtnStyle}>去控制台</a>
            <a href="/dashboard" style={secBtnStyle}>看用量信息</a>
          </p>
        </>
      ) : (
        <>
          <p style={{ marginTop: 0, color: "#57606a" }}>
            本服务不开放自助注册，账号由管理员开通。
            登录后在控制台建一把自己的 API 密钥，就能开始调用。
          </p>
          <p style={ctaRowStyle}>
            <a href="/login" style={primaryBtnStyle}>去登录</a>
          </p>
          <p style={{ margin: "10px 0 0", fontSize: 13, color: "#8b949e" }}>
            还没有账号？请联系管理员开通。
          </p>
        </>
      )}

      <h2 style={{ fontSize: 17, marginTop: 32 }}>调用方式</h2>
      {/*
        示例里的地址必须是**本站**，绝不能拼 RELAY_TARGET：
        上游地址属于服务端配置，谁都不该从首页看到（2026-12-01 发现首页一直在显示上游域名）。
        这里写死成自己的域名，不读任何环境变量，换上游也不会漏。
      */}
      <pre style={boxStyle}>
{`curl https://olysad-relay.site/v1/chat/completions \\
  -H "Authorization: Bearer sk-oly-你的密钥" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"...","messages":[...]}'`}
      </pre>
      <p style={{ color: "#57606a", fontSize: 13, marginTop: 10, marginBottom: 0 }}>
        密钥放在标准的 <code>Authorization: Bearer</code> 头里，
        OpenAI 兼容客户端直接填 apiKey 就行。本站的上游密钥由服务端统一配置，
        永远不会借用调用方的密钥。
      </p>

      <h2 style={{ fontSize: 17, marginTop: 32 }}>自检</h2>
      {/* 首页只保留「测试连通性」+ 跳控制台；超链接塞进服务端组件里，
          按钮里的脚本挪到 HomeActions（客户端组件），不再用 document 拼字符串 */}
      <HomeActions target={user ? "/console" : "/dashboard"} targetLabel={user ? "控制台" : "用量信息"} />

      <p style={{ color: "#888", fontSize: 13, marginTop: 32, marginBottom: 4 }}>
        最后更新：{buildStamp() || "未知"}
      </p>
      <p style={{ color: "#a5adb6", fontSize: 12, marginTop: 0 }}>
        界面与在线统计由本站提供，不显示任何服务端密钥。
      </p>
    </main>
  );
}

const pageStyle: React.CSSProperties = {
  // 手机上左右留 16px，桌面上居中限宽 720；配合全局 box-sizing 不会横向溢出
  maxWidth: 720,
  margin: "0 auto",
  padding: "clamp(24px, 6vw, 48px) clamp(16px, 4vw, 20px) 48px",
  lineHeight: 1.7,
};

const ctaRowStyle: React.CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 10,
  margin: "14px 0 0",
};

// 手机上拇指点得准：高 44px、字 15px
const primaryBtnStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  minHeight: 44,
  padding: "0 18px",
  borderRadius: 10,
  background: "#1f2328",
  color: "#fff",
  fontSize: 15,
  fontWeight: 500,
  textDecoration: "none",
};

const secBtnStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  minHeight: 44,
  padding: "0 18px",
  borderRadius: 10,
  background: "#fff",
  border: "1px solid #d8dee4",
  color: "#1f2328",
  fontSize: 15,
  fontWeight: 500,
  textDecoration: "none",
};

const boxStyle: React.CSSProperties = {
  background: "#f6f8fa",
  border: "1px solid #e1e4e8",
  borderRadius: 6,
  padding: "14px 16px",
  fontSize: 12.5,
  overflowX: "auto",
  whiteSpace: "pre-wrap",
  wordBreak: "break-all",
  margin: 0,
};
