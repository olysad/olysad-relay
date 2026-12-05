"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchModels,
  fetchQuota,
  sendMessage,
  UnauthorizedError,
  type QuotaInfo,
} from "./api";
import {
  clearHistory,
  loadHistory,
  saveHistory,
  type ChatFailure,
  type ChatMessage,
} from "./sse";

/**
 * `/chat` 的交互主体。
 *
 * ## 第一阶段范围（2026-12-05 用户明确，**明确排除而不是「先不做」**）
 *
 * **只有纯文本。** 页面里就三样东西：模型下拉、消息列表、输入框 + 发送键。
 * 没有联网开关、没有搜索结果 / 引用来源、没有图片上传 / 拖拽 / 粘贴、没有附件、
 * 没有语音、没有会话列表侧边栏，也没有任何占位按钮或「功能开发中」字样。
 * 对接的接口也不支持这些（`api/chat/guard.ts` 见到 `tools` / `search` 等字段直接 400）。
 *
 * ## 数据流
 *
 * ```
 * 挂载 → GET /api/me/models（同时 GET /api/me/quota）
 *          ├─ models 为空 / open=false → 整页显示「网页对话暂未开放」，不再渲染输入框
 *          └─ 否则默认选第一个模型，从 localStorage 恢复历史
 * 发送 → 用户那句进列表 → POST /api/chat（全量 messages）→ 流式追加到 assistant 气泡
 * 结束 → 存 localStorage、刷新额度
 * ```
 *
 * ## 为什么是「全量重发」
 *
 * 后端是无状态转发（`forward()` 把 body 原样交给上游），没有会话概念。
 * 所以每次把**至今所有消息**（含历史）一起发过去——这也是后端
 * `validateChatBody` 期待的「非空 messages 数组」。
 */

/** 发送失败时挂在 assistant 气泡里的东西：一句话 + 可选的 /orders 入口 */
interface ErrorNote {
  text: string;
  /** 402：额度用完，给一个去充值的入口 */
  needOrders?: boolean;
  /** 503：对话被关掉了，除了提示没有别的动作 */
  closed?: boolean;
}

interface Props {
  /** 服务端已经确认的登录用户名，只用来显示在提示里，不参与请求 */
  username: string;
}

type Phase = "loading" | "closed" | "ready" | "failed";

export default function ChatClient({ username }: Props) {
  /* ---- 页面级状态 ---- */
  const [phase, setPhase] = useState<Phase>("loading");
  const [phaseErr, setPhaseErr] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState("");
  const [quota, setQuota] = useState<QuotaInfo | null>(null);

  /* ---- 对话状态 ---- */
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  /** 当前这条 assistant 气泡的错误说明（成功时是 null） */
  const [note, setError] = useState<ErrorNote | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const modelRef = useRef<HTMLSelectElement | null>(null);
  /** 当前请求的取消器。点「停止」或卸载时用它 */
  const abortRef = useRef<AbortController | null>(null);
  /** 要不要自动滚到底：用户往上翻着看历史时不再把他拽回来 */
  const stickRef = useRef(true);

  /* ------------------------------------------------------------------ */
  /* ① 首屏：模型清单 + 额度                                             */
  /* ------------------------------------------------------------------ */

  const loadModels = useCallback(async () => {
    setPhase("loading");
    setPhaseErr("");
    try {
      const info = await fetchModels();
      if (!info.open) {
        // 后端 `{ models: [], open: false }`：对话没开放。**不渲染输入框**
        setModels([]);
        setPhase("closed");
        return;
      }
      setModels(info.models);
      // 默认选第一个：名单顺序就是管理员排的顺序（/api/me/models 文件头说明）
      setModel((prev) => (prev && info.models.includes(prev) ? prev : info.models[0]!));
      setPhase("ready");
    } catch (e) {
      if (e instanceof UnauthorizedError) {
        toLogin();
        return;
      }
      setPhaseErr(e instanceof Error ? e.message : "加载失败");
      setPhase("failed");
    }
  }, []);

  const loadQuota = useCallback(async () => {
    try {
      setQuota(await fetchQuota());
    } catch {
      // 额度读不到（含「统计未启用」的 503）就不显示那一条，绝不挡住聊天
      setQuota(null);
    }
  }, []);

  useEffect(() => {
    void loadModels();
    void loadQuota();
  }, [loadModels, loadQuota]);

  /* ---- 历史：挂载后从 localStorage 恢复（只在浏览器里读，避免水合不一致） ---- */
  useEffect(() => {
    const list = loadHistory(safeStorage());
    if (list.length > 0) {
      setMessages(list);
      stickRef.current = true;
    }
  }, []);

  /* ---- 卸载时掐掉在飞的请求，免得 setState 到已卸载的组件上 ---- */
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  /* ------------------------------------------------------------------ */
  /* ② 滚动：新内容进来自动贴底（除非用户正在往上翻）                    */
  /* ------------------------------------------------------------------ */

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // 离底 80px 以内就算「贴底」。留一点余量，手指抖一下不算翻走
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }, []);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth && !prefersReducedMotion() ? "smooth" : "auto",
    });
  }, []);

  // 消息变了（含流式追加）：贴底状态就滚下去
  useEffect(() => {
    if (stickRef.current) scrollToBottom();
  }, [messages, scrollToBottom]);

  /* ------------------------------------------------------------------ */
  /* ③ 输入框高度：跟着内容长，最多 6 行                                 */
  /* ------------------------------------------------------------------ */

  const resizeInput = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    // 先归零再读 scrollHeight，否则删除内容时高度收不回去
    el.style.height = "auto";
    const max = 168; // 与 styles.ts 的 max-height 对齐（约 6 行）
    el.style.height = Math.min(el.scrollHeight, max) + "px";
  }, []);

  useEffect(() => {
    resizeInput();
  }, [input, resizeInput]);

  /* ------------------------------------------------------------------ */
  /* ④ 发送                                                              */
  /* ------------------------------------------------------------------ */

  const persist = useCallback((list: ChatMessage[]) => {
    saveHistory(safeStorage(), list);
  }, []);

  const canSend = phase === "ready" && !busy && input.trim() !== "" && model !== "";

  const submit = useCallback(async () => {
    if (!canSend) return;

    const text = input.trim();
    if (!text) return;

    // 这一刻的完整上下文：历史 + 这次用户说的。**全量重发**
    const outgoing: ChatMessage[] = [...messages, { role: "user", content: text }];

    setMessages([...outgoing, { role: "assistant", content: "" }]);
    setInput("");
    setError(null);
    setBusy(true);
    stickRef.current = true;

    const ctl = new AbortController();
    abortRef.current = ctl;

    /** 把最后一个（assistant）气泡的内容替换成 `full` */
    const patchLast = (full: string) => {
      setMessages((prev) => {
        if (prev.length === 0) return prev;
        const next = prev.slice();
        const last = next[next.length - 1]!;
        if (last.role !== "assistant") return prev;
        next[next.length - 1] = { role: "assistant", content: full };
        return next;
      });
    };

    let streamed = "";
    let failed: ChatFailure | null = null;

    try {
      const result = await sendMessage({
        model,
        messages: outgoing,
        signal: ctl.signal,
        onDelta: (piece) => {
          // 逐字追加：这里是流式渲染的关键，每收到一段就 setState 一次，
          // React 会把多次更新合成一次渲染，手机上也不会掉帧
          streamed += piece;
          patchLast(streamed);
        },
      });

      if (!result.ok) {
        failed = result.failure;
      }
    } catch (e) {
      // 只有 AbortError 会走到这里（点「停止」）
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        failed = { kind: "error", text: e instanceof Error ? e.message : "请求失败" };
      }
    } finally {
      abortRef.current = null;
      setBusy(false);
    }

    /* ---------- 收尾：成功 / 失败 / 中断 三条路 ---------- */

    // 用户点了「停止」：已收到的部分当正常结果存下来，不加红色错误提示
    // （是他自己停的，不是出错）。一个字都没收到就不留空气泡，并说明没发出去。
    const stopped = ctl.signal.aborted;

    if (stopped) {
      if (streamed) {
        const kept: ChatMessage[] = [...outgoing, { role: "assistant", content: streamed }];
        setMessages(kept);
        persist(kept);
      } else {
        setMessages(outgoing);
        persist(outgoing);
        setError({ text: "已停止，这条没有发出去", needOrders: false, closed: false });
      }
      void loadQuota();
      return;
    }

    if (failed) {
      const f = failed;
      if (f.kind === "login") {
        // 401：会话过期，去登录页（带 next 回到这里）
        toLogin();
        return;
      }
      if (f.kind === "closed") {
        // 503：中途被管理员关了名单。把空气泡收掉、保留用户那句（他没说错什么），
        // 整页换成「未开放」说明，输入框一起收走
        setMessages(outgoing);
        persist(outgoing);
        setError(null);
        setPhase("closed");
        return;
      }
      // 已经有部分内容：保留它，错误提示挂在气泡下面，不把回答清空
      // 一点没有：把空气泡换成错误提示
      if (!streamed) patchLast("");
      setError({
        text: f.text,
        needOrders: f.kind === "quota",
        closed: false,
      });
      persist(outgoing);
      void loadQuota();
      return;
    }

    // 成功：落盘完整对话
    const done: ChatMessage[] = [...outgoing];
    const finalText = streamed;
    if (finalText) done.push({ role: "assistant", content: finalText });
    else done.pop(); // 空回答：不把空 assistant 留在历史里
    setMessages(finalText ? done : outgoing);
    persist(finalText ? done : outgoing);

    // 花掉的钱要立刻反映到额度条上
    void loadQuota();
  }, [canSend, input, messages, model, persist, loadQuota]);

  /** 停止生成：掐掉请求。已收到的部分由 sendMessage 当作正常结果返回 */
  const stop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  /* ---- 清空：第一阶段就是「单个对话线，清空即重开」 ---- */
  const clearAll = useCallback(() => {
    if (busy) return;
    clearHistory(safeStorage());
    setMessages([]);
    setError(null);
    setInput("");
    stickRef.current = true;
    inputRef.current?.focus();
  }, [busy]);

  /* ---- 键盘：Enter 发送，Shift+Enter 换行 ---- */
  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // 输入法正在组字（中文 / 日文）：这时候的 Enter 是「选词」，不能当发送。
      // 手机上的回车键本来就换行居多，优先保住这个行为。
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;

      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void submit();
      }
    },
    [submit],
  );

  /* ------------------------------------------------------------------ */
  /* 渲染                                                                */
  /* ------------------------------------------------------------------ */

  const totalChars = useMemo(
    () => messages.reduce((n, m) => n + m.content.length, 0),
    [messages],
  );

  /* ---- 首屏加载中 ---- */
  if (phase === "loading") {
    return (
      <div className="ch-page">
        <div className="ch-center">
          <p className="ch-spin">加载中…</p>
        </div>
      </div>
    );
  }

  /* ---- 对话未开放：不渲染输入框 ---- */
  if (phase === "closed") {
    return (
      <div className="ch-page">
        <div className="ch-center">
          <h1>网页对话暂未开放</h1>
          <p>
            管理员暂时没有为网页对话开通任何模型。想继续用可以到控制台创建密钥，
            用 API 方式访问。
          </p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "center" }}>
            {/* 名单可能是刚被关掉的，也可能刚被打开——给个不刷新页面的重试入口 */}
            <button type="button" className="ch-act2" onClick={() => void loadModels()}>
              重新检查
            </button>
            <a className="ch-act2" href="/console">去控制台</a>
            <a className="ch-act2" href="/dashboard">看用量</a>
          </div>
        </div>
      </div>
    );
  }

  /* ---- 模型清单读不出来（网络 / 500）：给重试，不是死路 ---- */
  if (phase === "failed") {
    return (
      <div className="ch-page">
        <div className="ch-center">
          <h1>模型清单加载失败</h1>
          <p>{phaseErr || "请稍后重试"}</p>
          <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
            <button type="button" className="ch-act2" onClick={() => void loadModels()}>
              重新加载
            </button>
          </div>
        </div>
      </div>
    );
  }

  const empty = messages.length === 0;

  return (
    <div className="ch-page">
      {/* ───── 顶部条：模型下拉 + 额度 ───── */}
      <div className="ch-top">
        <div className="ch-model">
          <label htmlFor="ch-model">模型</label>
          <select
            id="ch-model"
            ref={modelRef}
            className="ch-select"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            disabled={busy || models.length === 0}
          >
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </div>

        {/* 常驻「已用 / 限额」。读不到（含统计未启用）就整块不显示，不显示假数据 */}
        {quota && <QuotaBar quota={quota} />}
      </div>

      {quota?.over && (
        <div className="ch-notice" role="status">
          额度已经用完，发送会失败。
          <a href="/orders" style={{ color: "#7a5b00", marginLeft: 6 }}>去充值 →</a>
        </div>
      )}

      {/* ───── 消息区 ───── */}
      <div className="ch-scroll" ref={scrollRef} onScroll={onScroll}>
        {empty ? (
          <div className="ch-center" style={{ padding: "24px 6px" }}>
            <h1 style={{ fontSize: 17 }}>和 {username} 开始对话</h1>
            <p>纯文本对话。Enter 发送，Shift + Enter 换行。</p>
          </div>
        ) : (
          messages.map((m, i) => {
            const isLast = i === messages.length - 1;
            const isAssistant = m.role === "assistant";
            // 正在生成的最后一条：显示光标
            const streaming = busy && isLast && isAssistant;
            // 失败且没有内容：气泡里显示错误；有内容就只在下面加一句
            const errHere = isLast && isAssistant ? note : null;
            const showErrorBubble = Boolean(errHere) && !m.content;

            return (
              <div
                key={i}
                className={
                  "ch-msg " +
                  (isAssistant ? "assistant" : "user") +
                  (showErrorBubble ? " error" : "")
                }
              >
                {showErrorBubble && errHere ? (
                  <div className="ch-bubble" role="alert">
                    {errHere.text}
                    {errHere.needOrders && <OrdersLink />}
                  </div>
                ) : (
                  <>
                    {m.content && (
                      <div className="ch-bubble">
                        {m.content}
                        {streaming && <span className="ch-caret" aria-hidden />}
                      </div>
                    )}
                    {/* 有内容但出错（比如中途断流）：内容保留，下面补一句 */}
                    {errHere && m.content && (
                      <div
                        className="ch-bubble"
                        role="alert"
                        style={{ marginTop: 6, fontSize: 13.5 }}
                      >
                        {errHere.text}
                        {errHere.needOrders && <OrdersLink />}
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })
        )}

        {/* 发出去还没收到第一个字：显示一个空气泡 + 光标，让人知道在跑 */}
        {busy && messages[messages.length - 1]?.content === "" && (
          <div className="ch-msg assistant" aria-hidden>
            <div className="ch-bubble">
              <span className="ch-caret" />
            </div>
          </div>
        )}
      </div>

      {/* ───── 输入区 ───── */}
      <div className="ch-composer">
        <div className="ch-row">
          <textarea
            ref={inputRef}
            className="ch-input"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={busy ? "正在回答…" : "说点什么…"}
            rows={1}
            aria-label="消息内容"
            enterKeyHint="send"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
          />
          {busy ? (
            <button
              type="button"
              className="ch-send stop"
              onClick={stop}
              aria-label="停止生成"
              title="停止生成"
            >
              <StopIcon />
            </button>
          ) : (
            <button
              type="button"
              className="ch-send"
              onClick={() => void submit()}
              disabled={!canSend}
              aria-label="发送"
              title="发送（Enter）"
            >
              <SendIcon />
            </button>
          )}
        </div>

        <div className="ch-foot">
          <span className="ch-tip">
            {busy ? "正在生成，点右侧停止" : "Enter 发送 · Shift+Enter 换行"}
            {!busy && totalChars > 0 ? ` · 本对话 ${messages.length} 条` : ""}
          </span>
          <button
            type="button"
            className="ch-clear"
            onClick={clearAll}
            disabled={busy || messages.length === 0}
            title="清空这段对话，重新开始"
          >
            清空
          </button>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 小块                                                                */
/* ------------------------------------------------------------------ */

/** 402 专用：「去充值」入口。上面那句解释完全来自后端的 detail，这里只给出路 */
function OrdersLink() {
  return (
    <div>
      <a className="ch-orderlink" href="/orders">
        去充值
      </a>
    </div>
  );
}

/**
 * 额度条：`已用 $x / 限额 $y` + 进度条。
 *
 * `percent` 为 null（限额为 0）时不画进度条——没有分母，画出来只会误导。
 */
function QuotaBar({ quota }: { quota: QuotaInfo }) {
  const { limit, spent, percent, over } = quota;
  return (
    <div className={"ch-quota" + (over ? " over" : "")}>
      <span className="ch-qtext">
        已用 ${spent.toFixed(2)} / 限额 ${limit.toFixed(2)}
        {over ? " · 已用完" : ""}
      </span>
      {percent !== null && (
        <div className="ch-qbar" aria-hidden>
          <div className="ch-qfill" style={{ width: `${percent}%` }} />
        </div>
      )}
    </div>
  );
}

/* ---------------- 工具 ---------------- */

/** 401 一律跳登录页，并把回来后的落点带上 */
function toLogin() {
  const here = "/chat";
  window.location.href = "/login?next=" + encodeURIComponent(here);
}

/**
 * 拿 localStorage。**可能直接抛**（Safari 隐私模式 / 被禁用的第三方上下文），
 * 也可能返回 null（服务端渲染阶段没有 window）。两个都当「没有存储」处理——
 * 聊天照常能用，只是不记历史。
 */
function safeStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/* ---------------- 图标：内联 SVG，和 SiteMenu 一样不引图标库 ---------------- */

const box = {
  width: 20,
  height: 20,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.9,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

function SendIcon() {
  return (
    <svg {...box}>
      <path d="M12 19V5M5 12l7-7 7 7" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg {...box}>
      <rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" stroke="none" />
    </svg>
  );
}
