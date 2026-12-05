"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionUser } from "./session";
import { fetchChats, type ChatSummary } from "../chat/api";
import { displayTitle } from "../chat/sse";
import { chatCss } from "../chat/styles";

/**
 * 左上角「菜单」按钮 + 从左侧滑出的抽屉。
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
 *
 * ## 2026-12-05：「最近的对话」分组（网页对话 V2 的多会话入口）
 *
 * 多会话**不另起一个页面内侧边栏**，就长在这个抽屉里、「对话」那一条下面。
 * 理由：抽屉本身就是「选去哪」的容器，再塞一层页面内侧边栏就是抽屉套抽屉，
 * 手机上只有一层可滑，手指分不清划哪个。桌面端（≥ 900px）抽屉固定展开，
 * 会话列表自然就在左边——**同一份 DOM，只切样式**。
 *
 * 三条硬技术要求：
 *  1. **只在打开抽屉时才拉 `/api/me/chats`**，且只在 `/chat` 页面拉；
 *     其它页面（/dashboard、/console）用户看不到这个分组，不该为它付一次请求。
 *     拉到之后缓存在组件里，这次会话里再打开抽屉不重拉（切页不重拉，
 *     因为 SiteMenu 在根布局里、切页不会卸载它）。
 *  2. **删除是硬删**（用户 2026-12-05 拍板：无回收站、无转储），所以二次确认：
 *     第一次点「删除」变成「删除后无法恢复，确定？」，第二次才真的删，
 *     4 秒不动或点别处就收回。
 *  3. 会话操作只在 `/chat` 上有意义：其它页面**不显示删除键**，
 *     点一条会话 = 跳 `/chat?chat=<id>`（新会话 = `/chat?new=1`）。
 */

interface Props {
  user: SessionUser | null;
}

/** 抽屉里最多显示多少条会话（和 `GET /api/me/chats` 的 200 条上限是两回事，这里是显示上限） */
const SIDEBAR_LIMIT = 20;
/** 两次点击之间的确认窗口 */
const CONFIRM_MS = 4000;

/** 列表项上显示的时间：`14:05`（今天）/ `昨天` / `12-05`。解析不了就不显示 */
function shortTime(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  const yesterday = new Date(now.getTime() - 24 * 3600 * 1000);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return "昨天";
  }
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 从地址栏读「当前聊天是哪个」：`?chat=12` → 12；没有 / 不合法 → null */
function readActiveChatId(search: string): number | null {
  try {
    const v = new URLSearchParams(search).get("chat");
    if (!v) return null;
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function SiteMenu({ user }: Props) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [path, setPath] = useState("");
  // 是否已经在浏览器里跑起来。首屏（SSR + 首次水合）必须两端渲染一致，
  // 所以 authHref 在 mounted 之前一律返回不带参数的地址。
  const [mounted, setMounted] = useState(false);
  const [err, setErr] = useState("");

  /* ---- 「最近的对话」分组 ---- */
  /** 用户手动折叠过吗；null = 跟随「是否在 /chat」（在就展开） */
  const [chatOpenOverride, setChatOpenOverride] = useState<boolean | null>(null);
  /** 会话列表缓存。`null` = 还没拉过 */
  const [chats, setChats] = useState<ChatSummary[] | null>(null);
  const [chatsBusy, setChartsBusy] = useState(false);
  const [chatsErr, setChatsErr] = useState("");
  /** 当前会话 id（只在 /chat 上从地址栏读） */
  const [activeChat, setActiveChat] = useState<number | null>(null);
  /** 正在二次确认的那条会话 id */
  const [pendingDelete, setPendingDelete] = useState<number | null>(null);

  const btnRef = useRef<HTMLButtonElement | null>(null);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** 当前是不是对话页（`/chat` 或它的子路径） */
  const onChatPage = path === "/chat" || path.startsWith("/chat/");

  // 当前路径只给「高亮哪一项」用；首屏渲染时拿不到，挂载后再取，避免水合不一致
  useEffect(() => {
    setPath(window.location.pathname);
    setActiveChat(readActiveChatId(window.location.search));
    setMounted(true);
  }, []);

  const close = useCallback(() => setOpen(false), []);

  /* ---- 面板打开期间：锁滚动 + Esc 关闭 ---- */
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

  /* ---- 拉会话列表：只在「抽屉打开 + 在 /chat + 还没拉过」时拉一次 ---- */
  useEffect(() => {
    if (!open || !onChatPage || !user) return;
    // 已经拉过就不重拉（组件挂在根布局上，切页不会卸载它，缓存一直有效）
    if (chats !== null) return;

    let live = true;
    setChartsBusy(true);
    setChatsErr("");
    void (async () => {
      try {
        const list = await fetchChats();
        if (live) setChats(list);
      } catch (e) {
        // 401 不在这里跳登录页：菜单本身是站点外壳的一部分，
        // 真的掉登录了会在页面 / 接口那边被拦，那里有标准的跳转。
        // 这里只显示「读不到」，给一个重试入口，不要假装「没有对话」。
        if (live) setChatsErr(e instanceof Error ? e.message : "读取对话列表失败");
      } finally {
        if (live) setChartsBusy(false);
      }
    })();
    return () => {
      live = false;
    };
  }, [open, onChatPage, user, chats]);

  /* ---- 对话页发来「列表 / 标题变了」：让缓存失效，下次打开抽屉重新拉 ---- */
  useEffect(() => {
    if (!user) return;
    const onChanged = (e: Event) => {
      const d = (e as CustomEvent<{ chatId?: number | null; title?: string }>).detail;
      if (!d) return;
      if (typeof d.chatId === "number") setActiveChat(d.chatId);
      // `title` 给了就地改那一条（发送第一句时最常见）：抽屉**正开着**的话，
      // 用户眼睛就在上面，不能把列表变空让他看「加载中」。
      // 没给 title（列表排序 / 未知变化）时整份置空，下次打开抽屉重新拉——
      // 就地改一条容易漏（比如新会话根本不在列表里、顺序也变了）。
      if (typeof d.title === "string" && d.title) {
        const t = d.title;
        setChats((prev) => (prev ? prev.map((c) => (c.id === d.chatId ? { ...c, title: t } : c)) : prev));
        return;
      }
      setChats(null);
    };
    window.addEventListener("relay:chat-changed", onChanged);
    return () => window.removeEventListener("relay:chat-changed", onChanged);
  }, [user]);

  /* ---- 关抽屉 / 切页时把确认态收起 ---- */
  useEffect(() => {
    if (!open && pendingDelete !== null) {
      setPendingDelete(null);
      if (confirmTimer.current) {
        clearTimeout(confirmTimer.current);
        confirmTimer.current = null;
      }
    }
  }, [open, pendingDelete]);

  /* ---- 卸载时清计时器 ---- */
  useEffect(() => {
    return () => {
      if (confirmTimer.current) clearTimeout(confirmTimer.current);
    };
  }, []);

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

  /* ------------------------------------------------------------------ */
  /* 会话操作                                                            */
  /* ------------------------------------------------------------------ */

  /** 新建对话：纯导航，**不在这里 POST**，拿到 id 再跳要多一次往返、还可能留下空会话 */
  const newChat = () => {
    // 已经在 /chat 上就走客户端事件（ChatClient 会清出空态），否则整页跳过去
    if (onChatPage) {
      window.dispatchEvent(new CustomEvent("relay:chat-new"));
      setOpen(false);
    } else {
      window.location.href = "/chat?new=1";
    }
  };

  /** 打开某条会话 */
  const openChatInList = (id: number) => {
    // 已经在 /chat 上：发事件让 ChatClient 就地切换（不重载页面）
    if (onChatPage) {
      window.dispatchEvent(new CustomEvent("relay:chat-select", { detail: { id } }));
      setActiveChat(id);
      setOpen(false);
    } else {
      window.location.href = `/chat?chat=${encodeURIComponent(String(id))}`;
    }
  };

  /** 点删除键：第一次只进入确认态，第二次才真的删 */
  const requestDelete = (c: ChatSummary) => {
    if (pendingDelete === c.id) {
      void doDelete(c.id);
      return;
    }
    setPendingDelete(c.id);
    if (confirmTimer.current) clearTimeout(confirmTimer.current);
    confirmTimer.current = setTimeout(() => {
      confirmTimer.current = null;
      setPendingDelete(null);
    }, CONFIRM_MS);
  };

  /**
   * **硬删**（无回收站、无转储）。
   *
   * 用动态 import 是为了**不给每个页面都打包**会话接口的代码：
   * 只有真点了删除才会加载 `deleteChat`。静态 import 的话 `/dashboard`、
   * `/console` 这些页面的首包也会带上它。
   *
   * ## `relay:chat-deleted` 无条件发（2026-12-05 对抗复核后改）
   *
   * 以前这里有个 `activeChat === id` 守卫，只在「删的正好是抽屉以为的当前会话」时才派发。
   * 那个判断**不可靠**：`activeChat` 是抽屉自己的 state，只在挂载时从地址栏读一次
   * （见 `readActiveChatId`），之后仅靠 `relay:chat-changed` 更新——通过
   * `/chat?chat=N` 直接打开、或在别处切了会话时它可能已经过时。过时的后果是
   * **删除当前会话却没人通知 ChatClient**：界面继续显示已删内容，用户接着发消息
   * 会带一个已不存在的 `chatId`，后端 `saveTurn` 抛「会话不存在」→ 这一轮静默不落库。
   *
   * 现在改成：**只要删成功就发**，事件只表示「这个 id 没了」。
   * 「删的是不是当前会话」由唯一的知情人判断——ChatClient 用 `chatIdRef` 自己比对
   * （见 `ChatClient` 的 `onDeleted`），抽屉不再有第二份「谁是当前」的真相。
   */
  const doDelete = async (id: number) => {
    setPendingDelete(null);
    if (confirmTimer.current) {
      clearTimeout(confirmTimer.current);
      confirmTimer.current = null;
    }
    try {
      const { deleteChat, ChatNotFoundError } = await import("../chat/api");
      try {
        await deleteChat(id);
      } catch (e) {
        // 404 = 已经不存在了（删第二次），按成功处理，本地状态照样清掉
        if (!(e instanceof ChatNotFoundError)) throw e;
      }
      setChats((prev) => (prev ? prev.filter((c) => c.id !== id) : prev));

      // 无条件通知：是不是当前会话由监听者自己判断（理由见上面那段）
      window.dispatchEvent(new CustomEvent("relay:chat-deleted", { detail: { id } }));
      // 抽屉自己这边只收尾「删的正好是显示中的那条」的界面状态
      if (activeChat === id) {
        setActiveChat(null);
        if (onChatPage) setOpen(false);
      }
    } catch (e) {
      setChatsErr(e instanceof Error ? e.message : "删除失败，请稍后重试");
    }
  };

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

  /** 「最近的对话」是否展开：用户手动开过/关过就听用户的，否则在 /chat 上默认展开 */
  const chatGroupOpen = chatOpenOverride ?? onChatPage;
  /** 列表最多显示 20 条（后端最多给 200） */
  const shownChats = chats ? chats.slice(0, SIDEBAR_LIMIT) : null;
  /**
   * 「还有更多」的提示。**不报具体条数，只说还有更早的**（2026-12-05 对抗复核后改）。
   *
   * 原来显示 `chats.length - SIDEBAR_LIMIT`，但 `GET /api/me/chats` 本身就最多给
   * `chatStore.LIST_LIMIT`（200）条，而且**响应里没有「是否还有更多」的字段**
   * （契约 3.1 只有 `chats`）。所以用户真有 230 条时，这里会说「还有 180 条」，
   * 实际是 210 条 —— 数字必然低报，报了反而是错的。
   *
   * 修法选「不报数」而不是「加 has_more」：后者要改契约 + 后端查询 + 前端三个地方，
   * 而这个提示的唯一作用是告诉用户「侧边栏不是全部」；20 条对用户来说已经翻不到底了，
   * 说「还有更多」足够，也不会有对不上账的数字。
   */
  const hasMoreChats = !!chats && chats.length > SIDEBAR_LIMIT;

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
      {/*
        会话列表的样式跟着对话页那份 `chatCss`（`sh-chat-*` 类名）。
        **为什么不写进 `_components/styles.ts` 的 `shellCss`**：那份是站点外壳，
        每个页面都会注入，而里面绝大部分是对话相关的东西；把会话列表的样式
        和对话页放在同一个文件里，只有渲染 SiteMenu 的页面才会拿到。
        它是普通 <style> 元素，同一份字符串在页面上出现两次也不报错
        （规则完全一样，谁覆盖谁都一样），所以对话页自己也注入一次没问题。
      */}
      <style dangerouslySetInnerHTML={{ __html: chatCss }} />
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
            而侧边栏是抽屉，越靠上越够得着。
            仍然是纯文本框，没有任何联网 / 图片相关的入口（见 src/app/chat/page.tsx 文件头）；
            2026-12-05 起对话历史存在服务端，支持多会话与删除，入口就在这一条下面。
          */}
          <a href="/chat" aria-current={isActive("/chat") ? "page" : undefined}>
            <ChatIcon />
            <span className="txt">对话</span>
            <span className="meta">网页</span>
          </a>

          {/* ───── 「最近的对话」分组：挂在「对话」这一条下面 ───── */}
          {user && (
            <div className="chat-panel">
              <button
                type="button"
                className="chat-head"
                aria-expanded={chatGroupOpen}
                aria-controls="chat-list"
                onClick={() => setChatOpenOverride(!chatGroupOpen)}
              >
                <CaretIcon open={chatGroupOpen} />
                <span className="txt">最近的对话</span>
              </button>

              {chatGroupOpen && (
                <div id="chat-list" className="chat-list">
                  {chatsBusy && <p className="chat-hint">加载中…</p>}
                  {!chatsBusy && chatsErr && (
                    <div className="chat-err">
                      <p role="alert">{chatsErr}</p>
                      <button
                        type="button"
                        className="chat-retry"
                        onClick={() => setChats(null)}
                      >
                        重新加载
                      </button>
                    </div>
                  )}
                  {!chatsBusy && !chatsErr && shownChats && shownChats.length === 0 && (
                    <p className="chat-hint">还没有对话。</p>
                  )}
                  {shownChats?.map((c) => {
                    const active = activeChat === c.id;
                    const confirming = pendingDelete === c.id;
                    return (
                      <div
                        key={c.id}
                        className={"chat-item" + (active ? " active" : "") + (confirming ? " confirming" : "")}
                      >
                        <a
                          href={`/chat?chat=${encodeURIComponent(String(c.id))}`}
                          aria-current={active ? "page" : undefined}
                          className="chat-link"
                          onClick={(e) => {
                            // 已经在 /chat 上就地切换，别整页重载（会闪一下、丢失正在输入的内容）
                            if (onChatPage) {
                              e.preventDefault();
                              openChatInList(c.id);
                            }
                          }}
                          title={c.title || "新对话"}
                        >
                          <span className="chat-title">{displayTitle(c.title)}</span>
                          <span className="chat-time">{shortTime(c.updated_at ?? c.created_at)}</span>
                        </a>
                        {confirming ? (
                          <button
                            type="button"
                            className="chat-del sure"
                            onClick={() => void requestDelete(c)}
                            title="再点一次就真的删掉，无法恢复"
                          >
                            删除后无法恢复，确定？
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="chat-del"
                            onClick={() => void requestDelete(c)}
                            aria-label={`删除对话「${displayTitle(c.title)}」`}
                            title="删除这个对话（永久删除）"
                          >
                            <TrashIcon />
                          </button>
                        )}
                      </div>
                    );
                  })}
                  {hasMoreChats && (
                    <p className="chat-hint">还有更早的对话，在对话页里翻。</p>
                  )}

                  <button type="button" className="chat-new" onClick={newChat}>
                    <PlusIcon />
                    <span>新建对话</span>
                  </button>
                </div>
              )}
            </div>
          )}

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

/** 分组折叠三角：展开时朝下，收起时朝右 */
function CaretIcon({ open }: { open: boolean }) {
  return (
    <svg {...box} width={16} height={16} style={{ transform: open ? "rotate(90deg)" : "none", transition: "transform .15s ease" }}>
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg {...box} width={16} height={16}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg {...box} width={15} height={15}>
      <path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13" />
    </svg>
  );
}
