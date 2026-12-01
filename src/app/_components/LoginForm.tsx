"use client";

import { useEffect, useRef, useState } from "react";
import { DEFAULT_NEXT, USER_RE, safeNext, type SessionUser } from "./session";

/**
 * 登录表单。**只做登录**——公开注册已经关掉了（见 /register 页面的说明），
 * 账号由管理员开通，所以这里没有任何注册分支，也没有提交到 /api/auth/register 的代码。
 *
 * 接口（relay-core 定稿）：
 *  - POST /api/auth/login {username, password} → {ok:true, user}
 *  - 错误体统一 {error, detail?}：401 用户名或密码不对 / 400 参数错 / 503 未配 Supabase。
 *
 * 不在这里存任何令牌：会话是 httpOnly Cookie，JS 读不到也用不着读。
 * 成功后用整页跳转（不是 router.push），让服务端按新 Cookie 重新渲染目标页。
 */
interface Props {
  /** 服务端已知的登录用户；有就当「已登录」处理，直接给入口 */
  user: SessionUser | null;
  /** 地址栏 ?next= 带过来的落地页，登录后回这里 */
  next?: string;
}

export function LoginForm({ user, next }: Props) {
  const fallback = DEFAULT_NEXT;
  const target = safeNext(next) || fallback;

  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState("");
  const userRef = useRef<HTMLInputElement | null>(null);

  // 有地址栏给的提示就先显示（比如「登录已过期，请重新登录」）
  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get("msg");
    if (q === "expired") setNotice("登录状态已过期，请重新登录");
    else if (q === "logout") setNotice("已经退出登录");
  }, []);

  /* 已经登录的人打开登录页：不要让他再填一遍 */
  if (user) {
    return (
      <div className="auth-signed">
        当前已登录：<b>{user.username}</b>
        <div className="auth-actions" style={{ marginTop: 12 }}>
          <a className="sh-sbtn primary" href={target}>进入{DEFAULT_NEXT === target ? "控制台" : "目标页"}</a>
          <a className="sh-sbtn" href="/">回首页</a>
        </div>
      </div>
    );
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    setNotice("");

    const name = username.trim();
    // 先在本地把明显不对的挡掉，少一次往返，提示也更具体
    if (!USER_RE.test(name)) {
      setErr("账号要 3–32 位，只能用字母、数字、下划线 _ 和横线 -");
      userRef.current?.focus();
      return;
    }
    if (!password) {
      setErr("请输入密码");
      return;
    }

    setBusy(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: name, password }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok) {
        window.location.href = target;
        return;
      }
      setErr(message(res.status, data?.error, data?.detail));
    } catch {
      setErr("网络错误，请检查网络后重试");
    }
    setBusy(false);
  }

  return (
    <form onSubmit={submit} noValidate>
      <h1>登录</h1>
      <p className="sub">用管理员开通的账号登录，进控制台看用量、管理密钥</p>

      {notice && <p className="auth-err warn" role="status">{notice}</p>}

      <label className="auth-field">
        <span className="lbl">账号</span>
        <input
          ref={userRef}
          className="auth-input"
          type="text"
          name="username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder="3–32 位字母、数字、_ 或 -"
          autoComplete="username"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          inputMode="text"
          disabled={busy}
          // 手机上自动聚焦会顶起键盘、把布局顶乱，这里不自动聚焦
        />
      </label>

      <label className="auth-field">
        <span className="lbl">密码</span>
        <span style={{ position: "relative", display: "block" }}>
          <input
            className="auth-input"
            type={showPw ? "text" : "password"}
            name="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="输入密码"
            autoComplete="current-password"
            style={{ paddingRight: 68 }}
            disabled={busy}
          />
          <button
            type="button"
            onClick={() => setShowPw((v) => !v)}
            aria-label={showPw ? "隐藏密码" : "显示密码"}
            style={{
              position: "absolute",
              right: 4,
              top: "50%",
              transform: "translateY(-50%)",
              minWidth: 56,
              minHeight: 38,
              border: 0,
              borderRadius: 8,
              background: "transparent",
              color: "#57606a",
              font: "inherit",
              fontSize: 13,
              cursor: "pointer",
            }}
          >
            {showPw ? "隐藏" : "显示"}
          </button>
        </span>
      </label>

      <p className="auth-err" role="alert" aria-live="polite">{err}</p>

      <button className="auth-submit" type="submit" disabled={busy}>
        {busy ? "登录中…" : "登录"}
      </button>

      {/*
        没有「去注册」链接了：公开注册已关闭。
        这里只留一句纯文字说明，告诉用户账号从哪儿来，不产生任何可点入口。
      */}
      <p className="auth-alt">还没有账号？请联系管理员开通</p>
    </form>
  );
}

/** 把后端的状态码 + 中文 error 翻译成一句人话；后端给的 error 文案优先 */
function message(status: number, error: unknown, detail: unknown): string {
  const e = typeof error === "string" ? error.trim() : "";
  // 后端已经写了中文就直接用，别覆盖成「未知错误」
  if (e && /[\u4e00-\u9fa5]/.test(e)) return e;
  switch (status) {
    case 400:
      return "账号或密码格式不对：账号 3–32 位（字母、数字、_、-）";
    case 401:
      // 「账号被停用」和「密码错」在这里返回的是同一条 401，
      // 所以这句文案对两种情况都适用——**不能写成「你被封了」**，
      // 那样等于告诉外人这个用户名存在且被封。
      // 补一句「或账号已停用」，是让真被封的人知道该去找管理员，
      // 而不是反复试密码；对密码打错的人也无害。
      return "用户名或密码不对（如果账号已被停用，请联系管理员）";
    case 429:
      return "操作太频繁，过一会儿再试";
    case 503:
      return "服务端还没配置好数据库（Supabase），暂时不能登录";
    default:
      return e || `请求失败（HTTP ${status}）${typeof detail === "string" && detail ? `：${detail}` : ""}`;
  }
}
