"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionUser } from "./session";

/**
 * 左上角「菜单」按钮 + 从左侧滑出的侧边栏。
 *
 * 交互约定：
 *  - 点菜单按钮（或顶栏右侧的账号小标）打开；点遮罩、按 Esc、点关闭按钮都会关；
 *  - 打开后焦点移进抽屉并锁在抽屉里（Tab 不会跑到背后的页面上），关闭后焦点还给菜单按钮；
 *  - 抽屉打开期间锁住页面滚动，手机上下滑只会滑抽屉本身；
 *  - 选中当前页的菜单项带 aria-current，左边一条竖线；
 *  - 桌面端遮罩淡一点、抽屉宽 300px，手机端宽 min(280px, 88vw)。
 *
 * 登录状态来自服务端传入的 user（SiteShell 已经问过会话）。
 * 这里不在浏览器里再查一遍 /api/me：多一次请求，首屏还会闪一下「未登录」。
 * 退出登录调 POST /api/auth/logout 之后整页刷新——会话 Cookie 一变，
 * 服务端渲染的菜单、以及 /dashboard、/console 里各自的未登录判断就都跟着重算了。
 */
export function SiteMenu({ user }: { user: SessionUser | null }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [path, setPath] = useState("");
  // 是否已经在浏览器里跑起来。首屏（SSR + 首次水合）必须两端渲染一致，
  // 所以 authHref 在 mounted 之前一律返回不带参数的地址。
  const [mounted, setMounted] = useState(false);
  const [err, setErr] = useState("");

  const btnRef = useRef<HTMLButtonElement | null>(null);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  // 当前路径只给「高亮哪一项」用；首屏渲染时拿不到，挂载后再取，避免水合不一致
  useEffect(() => {
    setPath(window.location.pathname);
    setMounted(true);
  }, []);

  const close = useCallback(() => setOpen(false), []);

  /* ---- 打开期间：锁滚动 + Esc 关闭 ---- */
  useEffect(() => {
    if (!open) return;
    // 锁 body 而不是 html：html 一旦变成滚动容器，fixed 的抽屉 / 顶栏可能会跟着页面滚。
    // 记下原值，关抽屉时原样还原，别把页面自己的样式改坏。
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  /* ---- 焦点管理：打开时移进抽屉，关闭时还给菜单按钮 ---- */
  useEffect(() => {
    if (open) {
      // 等滑出动画起步再聚焦，Safari 里立刻聚焦会被吞掉
      const t = window.setTimeout(() => closeRef.current?.focus(), 60);
      return () => window.clearTimeout(t);
    }
    // 第一次挂载（open=false）不抢焦点
    if (document.activeElement && drawerRef.current?.contains(document.activeElement)) {
      btnRef.current?.focus();
    }
  }, [open]);

  /* ---- 抽屉内 Tab 循环 ---- */
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Tab" || !drawerRef.current) return;
    const items = Array.from(
      drawerRef.current.querySelectorAll<HTMLElement>('a[href], button:not([disabled])'),
    ).filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  async function logout() {
    setBusy(true);
    setErr("");
    try {
      const res = await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
      });
      if (!res.ok) {
        setErr("退出失败，请稍后再试");
        setBusy(false);
        return;
      }
      // 整页刷新：让服务端重新判断登录态（菜单、各页面里的重定向都跟着变）
      window.location.href = "/";
    } catch {
      setErr("网络错误，稍后再试");
      setBusy(false);
    }
  }

  const isActive = (href: string) => path === href || path.startsWith(href + "/");

  /**
   * 登录链接带上「登完回哪」。
   * 在 /dashboard?key_id=3 这种页面上点「去登录」，登完应该回到这页（还带着筛选），
   * 而不是一律被扔去 /console。地址在浏览器里取；首屏先给不带 next 的地址，
   * mounted 之后再换成带 next 的，保证服务端和浏览器首次渲染完全一致（不触发水合警告）。
   */
  const authHref = (to: string) => {
    if (!mounted) return to;
    const here = window.location.pathname + window.location.search;
    // 首页 / 登录页本身不当作「回哪」：从这两处进登录，登完依旧去默认页
    if (here === "/" || here.startsWith(to)) return to;
    return to + "?next=" + encodeURIComponent(here);
  };
  const avatar = user ? user.username.slice(0, 1) : "?";

  return (
    <>
      <header className="sh-topbar">
        <button
          ref={btnRef}
          type="button"
          className="sh-menubtn"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls="sh-drawer"
          onClick={() => setOpen(true)}
        >
          <MenuIcon />
          <span className="label">菜单</span>
        </button>
        <div className="sh-topspacer" />
        <button
          type="button"
          className="sh-userchip"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls="sh-drawer"
          aria-label={user ? `当前账号 ${user.username}，打开侧边栏` : "未登录，打开侧边栏"}
          onClick={() => setOpen(true)}
        >
          <span className={"sh-dot" + (user ? " on" : "")} aria-hidden />
          <span className="name">{user ? user.username : "未登录"}</span>
        </button>
      </header>

      {/* 遮罩：手机端盖住整个页面，点哪儿都关 */}
      <div
        className={"sh-scrim" + (open ? " open" : "")}
        onClick={close}
        aria-hidden="true"
      />

      {/* 抽屉。aria-modal 告诉读屏软件：这之外的页面内容先别念 */}
      <div
        id="sh-drawer"
        ref={drawerRef}
        className={"sh-drawer" + (open ? " open" : "")}
        role="dialog"
        aria-modal="true"
        aria-label="站点菜单"
        aria-hidden={!open}
        onKeyDown={onKeyDown}
        onClick={(e) => {
          // 点链接就关抽屉：同一页里点「控制台」不该还留着一层抽屉
          const a = (e.target as HTMLElement).closest("a");
          if (a) setOpen(false);
        }}
      >
        <div className="sh-dhead">
          <span className="sh-dtitle">olysad-relay</span>
          <button
            ref={closeRef}
            type="button"
            className="sh-close"
            aria-label="关闭菜单"
            onClick={close}
          >
            <CloseIcon />
          </button>
        </div>

        <nav className="sh-nav" aria-label="主导航">
          {/* 首页放第一位：侧边栏是侧滑抽屉，在控制台 / 管理页里想回首页，
              以前只能点左上角那个站名（不是链接）或者退浏览器，很难找。
              aria-current 让它和其它页一样有「当前页」标记。 */}
          <a href="/" aria-current={path === "/" ? "page" : undefined} aria-label="回到首页">
            <HomeIcon />
            <span className="txt">首页</span>
          </a>
          {/*
            「对话」放在「用量信息」前面：这是登录后最常打开的页面，
            而侧边栏是抽屉，越靠上越够得着。第一阶段它只有纯文本框，
            没有任何联网 / 图片相关的入口（见 src/app/chat/page.tsx 文件头）。
          */}
          <a href="/chat" aria-current={isActive("/chat") ? "page" : undefined}>
            <ChatIcon />
            <span className="txt">对话</span>
            <span className="meta">网页</span>
          </a>
          <a href="/dashboard" aria-current={isActive("/dashboard") ? "page" : undefined}>
            <ChartIcon />
            <span className="txt">用量信息</span>
            <span className="meta">统计</span>
          </a>
          <a href="/console" aria-current={isActive("/console") ? "page" : undefined}>
            <KeyIcon />
            <span className="txt">控制台</span>
            <span className="meta">密钥</span>
          </a>
          {/* 充值订单放在控制台之后：都是账号自己的东西，登录后才会用到 */}
          <a href="/orders" aria-current={isActive("/orders") ? "page" : undefined}>
            <ReceiptIcon />
            <span className="txt">我的订单</span>
            <span className="meta">充值</span>
          </a>
        </nav>

        {user && (
          <>
            <div className="sh-sep" />
            <nav className="sh-nav" aria-label="账号">
              {user.role === "admin" && (
                <a href="/admin" aria-current={isActive("/admin") ? "page" : undefined}>
                  <GearIcon />
                  <span className="txt">管理员设置</span>
                  <span className="meta">admin</span>
                </a>
              )}
            </nav>
          </>
        )}

        <div className="sh-foot">
          {user ? (
            <>
              <div className="sh-account">
                <span className="sh-avatar" aria-hidden>{avatar}</span>
                <span className="sh-acct-txt">
                  <span className="sh-acct-name">{user.username}</span>
                  <span className="sh-acct-role">
                    {user.role === "admin" ? "管理员" : "普通用户"} · 已登录
                  </span>
                </span>
              </div>
              {err && (
                <p role="alert" style={{ color: "#cf222e", fontSize: 12.5, margin: "0 0 8px" }}>
                  {err}
                </p>
              )}
              <button
                type="button"
                className="sh-sbtn danger"
                onClick={logout}
                disabled={busy}
              >
                <LogoutIcon />
                {busy ? "正在退出…" : "退出登录"}
              </button>
            </>
          ) : (
            <>
              <div className="sh-account">
                <span className="sh-avatar" aria-hidden>?</span>
                <span className="sh-acct-txt">
                  <span className="sh-acct-name">未登录</span>
                  <span className="sh-acct-role">登录后才能看用量、管理密钥</span>
                </span>
              </div>
              <a className="sh-sbtn primary" href={authHref("/login")}>
                <LoginIcon />
                去登录
              </a>
              {/* 公开注册已关闭：这里只说明账号从哪来，不给任何指向 /register 的入口 */}
              <p className="sh-noreg">还没有账号？请联系管理员开通</p>
            </>
          )}
        </div>
      </div>
    </>
  );
}

/* ---------------- 图标：内联 SVG，不引图标库，省一个依赖 ---------------- */

const box = {
  width: 20,
  height: 20,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

function MenuIcon() {
  return (
    <svg {...box}>
      <path d="M4 7h16M4 12h16M4 17h16" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg {...box}>
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

function HomeIcon() {
  return (
    <svg {...box}>
      <path d="M3 10.5L12 3l9 7.5M5.5 9.5V20h13V9.5" />
      <path d="M9.5 20v-6h5v6" />
    </svg>
  );
}

function ChartIcon() {
  return (
    <svg {...box}>
      <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />
    </svg>
  );
}

/**
 * 「对话」：一个带小尾巴的对话气泡。
 * 和「用量信息」的柱状图、「控制台」的钥匙一眼能分开，不靠颜色区分。
 */
function ChatIcon() {
  return (
    <svg {...box}>
      <path d="M21 12a8 8 0 01-8 8H8l-4 3v-4.5A8 8 0 0113 4a8 8 0 018 8z" />
      <path d="M9 11h8M9 15h5" />
    </svg>
  );
}

function KeyIcon() {
  return (
    <svg {...box}>
      <circle cx="8" cy="15" r="4" />
      <path d="M10.8 12.2L20 3M16 7l2.5 2.5M13.5 9.5L16 12" />
    </svg>
  );
}

/** 「我的订单」用一张小票（充值流水），和密钥、图表区分开 */
function ReceiptIcon() {
  return (
    <svg {...box}>
      <path d="M6 3h12v18l-3-2-3 2-3-2-3 2V3z" />
      <path d="M9 8h6M9 12h6M9 16h3" />
    </svg>
  );
}

function GearIcon() {
  return (
    <svg {...box}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 00.3 1.9l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-2.9 1.2V21a2 2 0 11-4 0v-.1A1.7 1.7 0 007 19.4a1.7 1.7 0 00-1.9.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00-1.2-2.9H1a2 2 0 110-4h.1A1.7 1.7 0 002.6 7a1.7 1.7 0 00-.3-1.9l-.1-.1a2 2 0 112.8-2.8l.1.1A1.7 1.7 0 007 2.6h.1A1.7 1.7 0 008 1V1a2 2 0 114 0v.1A1.7 1.7 0 0015 2.6a1.7 1.7 0 001.9-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00.3 1.9v.1A1.7 1.7 0 0021 8h.1a2 2 0 110 4H21a1.7 1.7 0 00-1.6 1z" />
    </svg>
  );
}

function LogoutIcon() {
  return (
    <svg {...box} width={18} height={18}>
      <path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9" />
    </svg>
  );
}

function LoginIcon() {
  return (
    <svg {...box} width={18} height={18}>
      <path d="M15 3h4a2 2 0 012 2v14a2 2 0 01-2 2h-4M10 17l5-5-5-5M15 12H3" />
    </svg>
  );
}
