"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChatNotFoundError,
  UnauthorizedError,
  fetchChat,
  fetchModels,
  fetchQuota,
  sendMessage,
  type ChatSummary,
  type QuotaInfo,
} from "./api";
import {
  DeltaBuffer,
  TypewriterBuffer,
  buildOutgoing,
  clearLegacyHistory,
  loadRememberedModel,
  rememberModel,
  type ChatFailure,
  type ChatMessage,
  type ImageRef,
} from "./sse";
import { Markdown } from "./Markdown";
import { IMAGE_ACCEPT, IMAGE_MAX_PER_MESSAGE, fileToDataUri, historyImageUrl } from "./images";
import { MESSAGE_MAX_CHARS } from "../../lib/chatLimits";

/**
 * `/chat` 的交互主体（2026-12-05 V2 重写）。
 *
 * ## 这一版是什么
 *
 * 纯文本对话（**明确排除**联网搜索 / 图片 / 附件 / 语音，后端 guard 见到即 400），
 * 外加三件之前欠的体验：**Markdown 渲染（E1）、删除（E3）、多会话（E3）**；
 * 历史从 localStorage 换到**服务端**（A3）；模型选择被记住（A6）；
 * 流式渲染改成**每帧最多一次**（A4）。
 *
 * ## 多会话的入口**不在这页里**
 *
 * 会话列表在**站点抽屉**（`_components/SiteMenu.tsx`，「对话」下面那个「最近的对话」分组）。
 * 这页**不渲染内部侧边栏**，顶部只留「菜单键 + 会话标题 + 模型下拉 + 额度」。
 * 抽屉里选一条会话 = 改地址栏的 `?chat=<id>` 并发一个客户端事件，这页监听事件就地切换
 * （整页跳转会丢掉正在输入的内容，也会让流式状态全丢）。
 *
 * 地址栏是**唯一真源**：
 *   - `/chat?chat=12` —— 打开 12 号会话；
 *   - `/chat?new=1`   —— 新建对话（空态；第一条消息发出去后靠响应头 `x-chat-id` 换真 id）；
 *   - `/chat`         —— 打开最近的会话（没有就空态）。
 * 切换会话后都会 `history.replaceState` 把地址对齐，刷新页面能回到同一段对话。
 *
 * ## 数据流
 *
 * ```
 * 挂载 → 清旧 localStorage 残留 → 读地址栏 ?chat=? / ?new=?
 *        → GET /api/me/models (+quota) → GET /api/me/chats（只为了拿标题 / 最近一条）
 *          ├─ models 为空 / open=false → 整页显示「网页对话暂未开放」，不渲染输入框
 *          ├─ ?chat=N → GET /api/me/chats/N 打开它
 *          ├─ ?new=1  → 空态
 *          └─ 都没有   → 有会话就打开第一条，没有就空态
 * 发送 → 用户那句进列表 → POST /api/chat { model, messages, chatId? } → SSE 增量按帧合并
 *        ├─ 响应头 x-chat-id：第一轮靠它把「还没落库的新对话」换成真 id
 *        │  （没有这个头 = 这一轮没存上，提示但不断对话）
 *        └─ 响应头 x-chat-truncated > 0：被裁掉了 N 条历史（提示）
 * 结束 → 刷新额度；通知抽屉「列表变了」（`relay:chat-changed`）
 * ```
 *
 * ## 为什么「messages」还是发「界面上这段对话 + 用户这一句」
 *
 * 契约 3.5 写的是「仍必须是完整的『这一轮』消息」，而 `api/chat/route.ts` 会按 `chatId`
 * 拿到服务端存的历史、用 `trimHistory` 裁过再发上游。前端发「界面上这段对话 + 用户这一句」
 * 有两个好处：① 第一轮没有 `chatId` 时上下文就在这份里；
 * ② 用户看到的和发出去的永远一致（不会出现「界面显示 10 轮、实际只发 8 轮」而毫无提示）。
 * 裁多少由服务端决定并回报，前端**不自己裁**——自己裁了就没法告诉用户裁了多少。
 *
 * ## A4：流式为什么现在不卡了
 *
 * 以前 `onDelta` 里每个 token 都 `setMessages` 一次（TECH-DEBT A4 原文那句
 * 「React 会把多次更新合成一次渲染」的注释是**错的**，已删）。现在：
 *   1. `DeltaBuffer` 把增量按 `requestAnimationFrame` 攒一帧，一帧只 `setState` 一次；
 *   2. 消息气泡 `MessageBubble` 是 `memo` 的，props 没变就不重渲染——
 *      流式时只有最后那一条在变，前面的历史一动不动；
 *   3. 滚动也用 rAF 合并（见 `requestScroll`），不再每个 chunk 强制读一次 `scrollHeight`。
 */

/* ------------------------------------------------------------------ */
/* 常量与事件                                                          */
/* ------------------------------------------------------------------ */

/** 一次发送的结果提示。成功也可能有提示（这一轮没存上 / 历史被裁了） */
interface SendNotice {
  kind: "info" | "warn";
  text: string;
}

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

/**
 * 把这一轮的响应头告警排成提示列表（纯函数，顺序即优先级）。
 *
 * 顶部只有**一条**提示的位置（`setNotice(warnings[0])`），所以这里的顺序就是
 * 「同时出问题时先说哪一句」：
 *   1. **历史被裁**：影响模型这一轮看到什么，最需要用户知道；
 *   2. **这一轮没存上**：影响刷新后还在不在；
 *   3. **这一轮的图没存上**：同样的「刷新后没了」，但只波及图片。
 *
 * 为什么图和「没存上」是两条而不是合并：它们**独立发生**——图上传失败时这一轮
 * 照样落库（契约第四节：不能让体验问题换功能问题），用户会看到消息在、图不见。
 * 说清楚是哪一样丢了，比笼统一句「没存上」更接近事实。
 */
function collectWarnings(w: {
  truncated: number;
  notSaved: boolean;
  imagesDegraded: boolean;
}): SendNotice[] {
  const out: SendNotice[] = [];
  if (w.truncated > 0) {
    out.push({
      kind: "warn",
      text: `前面的对话被裁掉了 ${w.truncated} 条，模型只看到了最近的部分`,
    });
  }
  if (w.notSaved) {
    out.push({ kind: "warn", text: "这一轮没存上，刷新后会消失（回答本身不受影响）" });
  }
  if (w.imagesDegraded) {
    out.push({ kind: "warn", text: "这一轮的图没存上，刷新后会看不到（聊天本身不受影响）" });
  }
  return out;
}

/**
 * 正在流式的那一条。
 *
 * **单独存、不进 `messages` 数组**：流式内容每帧变一次，而 `messages` 是
 * 「已经定型的历史」。混在一起的话，每帧都要重建整个消息数组的引用，
 * 前面几百条气泡的 `memo` 也会因为「数组变了」而被误判——A4 的收益就没了。
 */
interface Live {
  /** 已经收到的回答全文 */
  text: string;
  /**
   * 进度提示（2026-12-06）：联网搜索时显示「正在联网搜索中…」。
   *
   * 有值时气泡里显示它 + 转圈，**正文一到就清掉**（见 onDelta 那一行）。
   * 它和 `text` 互斥地占着气泡：搜索阶段 text 是空的，所以不会打架。
   */
  progress?: string;
}

/**
 * 把地址栏对齐到当前会话（`null` = 清掉 `?chat`）。**只换 URL，不导航、不重载**。
 *
 * 两个 `replaceState` 的分工：
 *   - `goNew()` 写 `/chat?new=1` —— 明确表示「这是还没落库的新对话」；
 *   - 打开 / 落库之后用 `replaceUrl(id)` / `replaceUrl(null)`。
 * 刷新页面要能回到同一段对话，所以每次切换都必须把地址写对。
 */
function replaceUrl(chatId: number | null) {
  if (typeof window === "undefined") return;
  const next = chatId === null ? "/chat" : `/chat?chat=${encodeURIComponent(String(chatId))}`;
  const cur = window.location.pathname + window.location.search;
  if (cur === next) return;
  window.history.replaceState(null, "", next);
}

/** 新建对话时把地址记成 `?new=1`（刷新也还是新建态） */
function goNew() {
  if (typeof window === "undefined") return;
  const cur = window.location.pathname + window.location.search;
  if (cur === "/chat?new=1") return;
  window.history.replaceState(null, "", "/chat?new=1");
}

/**
 * 站点抽屉 → 对话页 的三个客户端事件（`window.dispatchEvent`）。
 *
 * 为什么用事件而不是 props / context：抽屉在根布局里、对话页是它的兄弟节点，
 * 中间没有可以传递 props 的地方；而页面路由（App Router）也没有「同一页内换参数」的
 * 客户端切换接口。事件是这里最薄的一层胶水，`detail` 只放一个数字 id。
 */
const EVT_NEW = "relay:chat-new";
const EVT_SELECT = "relay:chat-select";
const EVT_DELETED = "relay:chat-deleted";
/** 对话页 → 抽屉：列表 / 标题变了（发送完成、新建、删除都会发） */
const EVT_CHANGED = "relay:chat-changed";

/** 从地址栏读当前参数。服务端渲染阶段没有 window，返回「没有参数」 */
function readUrlChat(): { chatId: number | null; fresh: boolean } {
  if (typeof window === "undefined") return { chatId: null, fresh: false };
  try {
    const q = new URLSearchParams(window.location.search);
    const raw = q.get("chat");
    let chatId: number | null = null;
    if (raw) {
      const n = Number(raw);
      if (Number.isSafeInteger(n) && n > 0) chatId = n;
    }
    return { chatId, fresh: q.get("new") === "1" };
  } catch {
    return { chatId: null, fresh: false };
  }
}

/** 通知抽屉「列表 / 标题变了」。抽屉自己决定要不要重新拉 */
function emitChatChanged(detail: { chatId: number | null; title?: string }) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(EVT_CHANGED, { detail }));
}

export default function ChatClient({ username }: Props) {
  /* ---- 页面级状态 ---- */
  const [phase, setPhase] = useState<Phase>("loading");
  const [phaseErr, setPhaseErr] = useState("");
  const [models, setModels] = useState<string[]>([]);
  /**
   * 当前模型。**初值是空串**，只有在模型清单加载完、并校验过白名单之后才会填上
   * （A6：`phase === "loading"` 时下拉框不渲染默认值，避免「先闪一下 DeepSeek」）。
   */
  const [model, setModel] = useState("");
  const [quota, setQuota] = useState<QuotaInfo | null>(null);
  /**
   * 「+」面板开着没有。
   *
   * 输入区底下那行现在是**一个圆形「+」+ 一个模型胶囊**（参考用户给的样式图）：
   * 「+」展开一个吸底面板，里面放两个新功能入口和模型清单。
   * 不用原生 `<select>` 是因为**手机上的 select 强制系统样式**，做不出图里那种
   * 圆角胶囊 + 去边框的外观（iOS 尤其明显）。
   */
  const [sheetOpen, setSheetOpen] = useState(false);

  /**
   * 这一轮要不要联网搜索（2026-12-06）。
   *
   * **只是一个开关**：点了之后发出去的请求带 `webSearch: true`，
   * 工具定义、实际搜索、结果拼接全在服务端（`/api/chat` + `webSearch.ts`）。
   * 前端拿不到搜索源的任何信息，也不保存任何搜索凭据。
   *
   * 服务端有每人每 24 小时 `WEB_SEARCH_DAILY_LIMIT` 次的上限，
   * 超额回 429，错误文案由后端给、前端照抄。
   */
  const [webSearch, setWebSearch] = useState(false);

  /* ---- 会话状态 ---- */
  /** 当前会话 id。`null` = 还没有落库的新对话（第一轮发出去后靠 `x-chat-id` 补） */
  const [chatId, setChatId] = useState<number | null>(null);
  const [chatTitle, setChatTitle] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [live, setLive] = useState<Live | null>(null);
  const [opening, setOpening] = useState(false);
  const [input, setInput] = useState("");
  /**
   * 这一轮待发送的图片（2026-12-06），存的是已经处理好、可以直接发的 data URI。
   *
   * 为什么不在发送那一刻才处理：压缩是异步且可能要重编码的，放在点击「发送」时做
   * 会让用户多等好几百毫秒，而且失败时那一轮已经开始了。选完立刻处理，
   * 用户看到缩略图就已经知道「这张能发」。
   */
  const [pendingImages, setPendingImages] = useState<string[]>([]);
  /** 选图正在处理（压缩中），用来禁用按钮防止连点 */
  const [pickingImage, setPickingImage] = useState(false);
  /** 选图失败的原因，显示在输入区上方，下一次选图 / 发送时清掉 */
  const [imageError, setImageError] = useState<string | null>(null);
  /** 隐藏的 <input type="file">：按钮点它，系统相册 / 拍照面板由浏览器弹 */
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  /** 这一轮的提示（裁掉了 / 没存上 / 删除结果）。下一轮开始时清掉 */
  const [notice, setNotice] = useState<SendNotice | null>(null);
  /** 当前这条 assistant 气泡的错误说明（成功时是 null） */
  const [note, setError] = useState<ErrorNote | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  /** 当前请求的取消器。点「停止」或卸载时用它 */
  const abortRef = useRef<AbortController | null>(null);
  /** 打开会话的取消器（切走时作废上一次的加载） */
  const openAbortRef = useRef<AbortController | null>(null);
  /** 要不要自动滚到底：用户往上翻着看历史时不再把他拽回来 */
  const stickRef = useRef(true);
  /** 已排队的滚动帧句柄（A4：滚动也按帧合并） */
  const scrollFrameRef = useRef<number | null>(null);
  /** 正在流式那一轮的增量缓冲 */
  const deltaRef = useRef<DeltaBuffer | null>(null);
  /**
   * 当前会话的 id 镜像。事件回调里拿不到最新的 state（闭包是旧的），
   * 用 ref 读——它只用来发请求 / 判断归属，不用于渲染。
   */
  const chatIdRef = useRef<number | null>(null);
  /** 「打开会话」时用于丢弃过期响应：每次请求 +1，回来时不是最新就丢 */
  const openSeqRef = useRef(0);
  /** 编辑器里是不是已经有内容（防止抽屉事件把用户正在打的一段话冲掉） */
  const inputDirtyRef = useRef(false);

  useEffect(() => {
    chatIdRef.current = chatId;
  }, [chatId]);

  useEffect(() => {
    inputDirtyRef.current = input !== "";
  }, [input]);

  /* ------------------------------------------------------------------ */
  /* ① 首屏：清残留 → 模型清单（含 A6 记忆）→ 额度 → 打开会话            */
  /* ------------------------------------------------------------------ */

  const toLogin = useCallback(() => {
    window.location.href = "/login?next=" + encodeURIComponent("/chat");
  }, []);

  const loadModels = useCallback(async () => {
    setPhase("loading");
    setPhaseErr("");
    try {
      const info = await fetchModels();
      if (!info.open) {
        // 后端 `{ models: [], open: false }`：对话没开放。**不渲染输入框**
        setModels([]);
        setModel("");
        setPhase("closed");
        return;
      }
      setModels(info.models);
      /*
       * A6：先读「上次选的模型」，**校验仍在白名单里**才用，否则回退名单第一个。
       * 名单顺序就是管理员排的顺序（`/api/me/models` 文件头说明）。
       * 这里不用 `setModel(prev => ...)`：`prev` 在刷新后必然是空串，
       * 用 `prev` 兜底等于每次刷新都回退默认——那正是 A6 的症状本身。
       */
      const remembered = loadRememberedModel(safeStorage(), info.models);
      setModel(remembered ?? info.models[0]!);
      setPhase("ready");
    } catch (e) {
      if (e instanceof UnauthorizedError) {
        toLogin();
        return;
      }
      setPhaseErr(e instanceof Error ? e.message : "加载失败");
      setPhase("failed");
    }
  }, [toLogin]);

  const loadQuota = useCallback(async () => {
    try {
      setQuota(await fetchQuota());
    } catch {
      // 额度读不到（含「统计未启用」的 503）就不显示那一条，绝不挡住聊天
      setQuota(null);
    }
  }, []);

  /**
   * 滚到底。**按帧合并**：流式时一帧内可能触发好几次请求，
   * 只需要最后那次位置（`scrollHeight` 每帧只会更大）。
   *
   * 之所以用 rAF 而不是在每个 delta 里同步调：`scrollTo` 之后浏览器要重新布局，
   * 一帧内做十几次等于强制同步布局十几次，那正是 A4 里「放大器第 2 条」。
   *
   * 滚的是 `scrollerRef`（消息条）而不是 `scrollRef`（滚动容器）：消息条要能撑满，
   * 否则「内容不满一屏」时空态说明会贴在顶部而不是居中（见 styles.ts）。
   */
  const requestScroll = useCallback((smooth = false) => {
    if (scrollFrameRef.current !== null) return; // 这一帧已经排过了
    const run = () => {
      scrollFrameRef.current = null;
      const el = scrollerRef.current;
      if (!el) return;
      el.scrollTo({
        top: el.scrollHeight,
        // 流式途中不要 smooth：每帧都发起平滑滚动会互相打断，反而抖得厉害
        behavior: smooth && !prefersReducedMotion() ? "smooth" : "auto",
      });
    };
    if (typeof requestAnimationFrame === "function") {
      scrollFrameRef.current = requestAnimationFrame(run);
    } else {
      run();
    }
  }, []);

  /** 清出一个空态（新建对话 / 删掉当前会话后的状态） */
  const resetToBlank = useCallback(() => {
    openAbortRef.current?.abort();
    openSeqRef.current++;
    chatIdRef.current = null;
    setChatId(null);
    setChatTitle("");
    setMessages([]);
    setError(null);
    setNotice(null);
    setInput("");
    setOpening(false);
    stickRef.current = true;
  }, []);

  /**
   * 打开一个会话（读它的全部消息）。切走后回来的响应会被丢弃。
   *
   * `userInitiated`：是不是用户主动切过去的（抽屉里点了一条 / 地址栏带 id）。
   * 用户主动切过去时**不等用户再确认**——他就是要看那段对话；
   * 只有「正在输入内容」时会话切换会冲掉草稿，那时由调用方先问一句。
   */
  const openChat = useCallback(
    async (id: number) => {
      openAbortRef.current?.abort();
      const ctl = new AbortController();
      openAbortRef.current = ctl;
      const seq = ++openSeqRef.current;

      setOpening(true);
      setError(null);
      setNotice(null);
      try {
        const detail = await fetchChat(id, ctl.signal);
        if (seq !== openSeqRef.current) return; // 已经切到别的会话 / 组件卸载
        chatIdRef.current = detail.id;
        setChatId(detail.id);
        setChatTitle(detail.title);
        setMessages(detail.messages);
        setInput("");
        stickRef.current = true;
        replaceUrl(detail.id);
        requestScroll(false);
      } catch (e) {
        if (seq !== openSeqRef.current) return;
        if (e instanceof UnauthorizedError) {
          toLogin();
          return;
        }
        if (e instanceof ChatNotFoundError) {
          // 不存在 / 不是我的 / 已经删了——契约里这三者同一个 404，不区分。
          // 回到空态，别让用户对着一页错误发呆（地址栏也清掉，刷新不会再来一次 404）
          resetToBlank();
          replaceUrl(null);
          setNotice({ kind: "info", text: "那个对话不存在或已被删除。" });
          return;
        }
        setError({ text: e instanceof Error ? e.message : "读取会话失败" });
      } finally {
        if (seq === openSeqRef.current) setOpening(false);
      }
    },
    [resetToBlank, requestScroll, toLogin],
  );

  /* ---- 挂载：清残留、拉模型 / 额度、按地址栏打开会话 ---- */
  useEffect(() => {
    /* ---- A3：把旧版 localStorage 历史清掉（用户拍板：直接丢弃，不迁移） ---- */
    clearLegacyHistory(safeStorage());

    void loadModels();
    void loadQuota();

    void (async () => {
      const { chatId: urlId, fresh } = readUrlChat();

      // ?new=1：用户明确要一个新对话，什么都不打开
      if (fresh) return;

      // ?chat=N：直接开这一条（404 由 openChat 自己处理成空态）
      if (urlId !== null) {
        await openChat(urlId);
        return;
      }

      // 没有参数：开最近那个会话（列表第一条）；拿不到列表就停在空态，
      // **不要在这里报错**——会话列表的读取失败由抽屉负责显示和重试
      try {
        const list = await fetchChatsForStart();
        if (list.length > 0) await openChat(list[0]!.id);
      } catch (e) {
        if (e instanceof UnauthorizedError) toLogin();
        /* 其它错误静默：用户还能直接发第一句 */
      }
    })();
    // 只在挂载时跑一次：这几个函数都是稳定的 useCallback，不会变
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---- 卸载时掐掉在飞的请求，免得 setState 到已卸载的组件上 ---- */
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      openAbortRef.current?.abort();
      deltaRef.current?.dispose();
      if (scrollFrameRef.current !== null) cancelAnimationFrame(scrollFrameRef.current);
    };
  }, []);

  /* ---- 消息 / 流式内容变了：贴底状态就滚下去（实际滚动由 rAF 合并） ---- */
  useEffect(() => {
    if (stickRef.current) requestScroll();
  }, [messages, live, requestScroll]);

  /* ------------------------------------------------------------------ */
  /* ② 滚动 / 输入框高度                                                  */
  /* ------------------------------------------------------------------ */

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // 离底 80px 以内就算「贴底」。留一点余量，手指抖一下不算翻走
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }, []);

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
  /* ③ 模型选择（A6 记忆）                                                */
  /* ------------------------------------------------------------------ */

  /**
   * 选图 → 压缩 → 放进待发列表（2026-12-06）。
   *
   * 三件事都在这里做完，用户点「发送」时就不用再等：
   *   1. 逐个文件转成 data URI（`images.ts`，超 4MB 会自动压缩）；
   *   2. 超过每条上限的**直接不进列表**，并告诉用户被跳过了几张；
   *   3. 任何一个文件失败都**不中断整批**——能发几张先发几张，失败原因合并成一句提示。
   *
   * 为什么失败不中断：用户一次选了 3 张，其中 1 张是损坏的，不该让另外 2 张也白选。
   */
  const onPickImages = useCallback(async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setImageError(null);
    setPickingImage(true);
    try {
      const picked: string[] = [];
      const errors: string[] = [];
      for (const file of Array.from(files)) {
        // 到上限就停，剩下的明确告诉用户「没选上」，而不是悄悄丢掉
        if (pendingImages.length + picked.length >= IMAGE_MAX_PER_MESSAGE) {
          errors.push(`一条消息最多 ${IMAGE_MAX_PER_MESSAGE} 张图，多出的部分没有添加`);
          break;
        }
        const r = await fileToDataUri(file);
        if (r.ok) picked.push(r.dataUri);
        else errors.push(r.message);
      }
      if (picked.length > 0) setPendingImages((prev) => [...prev, ...picked]);
      if (errors.length > 0) setImageError([...new Set(errors)].join("；"));
    } finally {
      setPickingImage(false);
    }
  }, [pendingImages.length]);

  const onPickModel = useCallback((next: string) => {
    setModel(next);
    // 记住它。写不进去就算了（隐私模式），不影响本次对话
    rememberModel(safeStorage(), next);
  }, []);

  /**
   * 「+」面板的三个关闭条件：点面板外面 / 按 Esc / 开始生成。
   *
   * 放在一个 effect 里而不是给每个地方挂 onClick：点外面要判断「点的是不是面板内部」，
   * 挂在 document 上是唯一不会漏的做法（点消息区、点顶栏、点空白都算外面）。
   *
   * 用 `pointerdown` 而不是 `click`：手机上 click 有 300ms 延迟感，
   * 而且面板可能在 click 之前被别的事件改掉。
   */
  useEffect(() => {
    if (!sheetOpen) return;
    const onDown = (e: PointerEvent) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest("#ch-sheet") || el?.closest(".ch-plus")) return;
      setSheetOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSheetOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [sheetOpen]);

  /*
   * 开始生成就把面板收起来：那一轮请求正带着某个模型名在飞，
   * 面板留在下面只会挡住回答，而且里面的模型项在 busy 时本来就不能点。
   */
  useEffect(() => {
    if (busy) setSheetOpen(false);
  }, [busy]);

  /* ------------------------------------------------------------------ */
  /* ④ 发送                                                              */
  /* ------------------------------------------------------------------ */

  /** 用户这一句能不能发出去。注意 `model === ""` 在 loading 阶段为真，天然把发送也挡住 */
  /*
   * 能发送的条件：有文字**或**有图片（2026-12-06）。
   * 「只发一张图不写字」是合法用法——后端对空文本的图片消息是放行的。
   */
  const canSend =
    phase === "ready" && !busy && !opening && (input.trim() !== "" || pendingImages.length > 0) && model !== "";

  const submit = useCallback(async () => {
    if (!canSend) return;

    const text = input.trim();
    // 单条上限（和 `chatLimits.MESSAGE_MAX_CHARS` 同一个数）：超了直说，不要发出一个会被上游拒的请求
    if (text.length > MESSAGE_MAX_CHARS) {
      setError({ text: `单条消息最多 ${MESSAGE_MAX_CHARS.toLocaleString()} 字，请分几条发` });
      return;
    }

    /*
     * 这一刻的上下文：界面上已有的对话 + 这次用户说的。
     *
     * 本轮新选的图挂在**最后那条 user 消息**上，历史里已有的图由
     * `buildOutgoing` 自己从 messages 里带出来（追问「这张图里还有什么」时要用）。
     */
    const outgoing = buildOutgoing(messages, text);
    if (pendingImages.length > 0) {
      outgoing[outgoing.length - 1] = {
        ...outgoing[outgoing.length - 1]!,
        images: pendingImages,
      };
    }
    // 当前会话 id（第一轮可能是 null：那就省略 chatId，让后端新建）
    const sendingChatId = chatIdRef.current;
    // 这一轮是不是这段对话的第一句（决定标题要不要立刻更新）
    const isFirstRound = messages.length === 0;
    const modelAtSend = model;

    // 界面：用户那句追加进去（带图，气泡里要显示出来），流式回答单独放在 `live`
    setMessages([
      ...messages,
      { role: "user", content: text, ...(pendingImages.length > 0 ? { images: pendingImages } : {}) },
    ]);
    setPendingImages([]);
    setImageError(null);
    /*
     * 发送瞬间的占位提示（2026-12-06 晚改，第二版）。
     *
     * ## 为什么不是一上来就说「正在联网搜索中」
     *
     * ⚠️ **开了联网开关 ≠ 真的会搜。**
     *
     * 开关只是允许模型用搜索工具（`webSearch: true`），但模型完全可能判断
     * 「这个问题不需要查」而直接作答——它没发起 tool call，服务端就没搜。
     * 如果这时界面上写着「正在联网搜索中…」，**是在撒谎**：用户会以为
     * 答案基于今天的搜索结果，而实际上模型凭的是训练数据。
     *
     * 第一版就是这样，被指出后改掉了（2026-12-06）。
     *
     * ## 那动效怎么办
     *
     * 分两段，**每段都只说真话**：
     *   1. 点发送（且开了联网）→ 「正在处理…」：这句无论搜不搜都成立；
     *   2. 真的收到服务端的 `searching` 进度帧 → 才换成「正在联网搜索中…」。
     *
     * 没开联网时不预置任何文案：普通问答首字很快，闪一下反而像卡顿。
     *
     * ## ⚠️ 已知局限：第 2 段在真实环境里通常看不到
     *
     * 服务端的搜索循环是**同步 `await`** 的，所以那些 `searching` 帧只能
     * **攒齐后随正文一起发**（见 `api/chat/route.ts` 的 `progressFrames`）。
     * 浏览器收到时搜索早就结束了，第 2 段来不及上屏。
     *
     * 也就是说：**用户实际看到的几乎总是「正在处理…」一直到出字。**
     * 这不算坏——它真实、不误导。但「正在联网搜索中」这个更具体的提示
     * 需要服务端改成边搜边推才有意义，属于后续工作（用户 2026-12-06
     * 决定先保留「正在处理」这一版）。
     *
     * 正文一到就清掉（见下面的 onDelta）。
     */
    /*
     * **只在开了联网时才预置占位**：普通问答首字通常几百毫秒就到了，
     * 先闪一下「正在处理…」再被正文顶掉，反而像卡了一下。
     * 没开联网时保持原来的空光标，那是这一页一直以来的样子。
     */
    setLive({ text: "", ...(webSearch ? { progress: "正在处理…" } : {}) });
    setInput("");
    setError(null);
    setNotice(null);
    setBusy(true);
    stickRef.current = true;

    const ctl = new AbortController();
    abortRef.current = ctl;

    /*
     * A4 的核心：增量先进 `DeltaBuffer`，一帧只 setState 一次。
     * 每个 chunk 到达都是一次独立的 `reader.read()` 微任务，
     * React 的自动批处理**管不到**它——所以必须在这里显式合并。
     */
    const buffer = new DeltaBuffer({
      schedule: (fn) =>
        typeof requestAnimationFrame === "function"
          ? requestAnimationFrame(fn)
          : (setTimeout(fn, 16) as unknown as number),
      cancel: (h) =>
        typeof cancelAnimationFrame === "function" ? cancelAnimationFrame(h) : clearTimeout(h),
      onCommit: (piece) => {
        /*
         * ⚠️ 不要直接 setLive（2026-12-05 线上实测后改的）。
         *
         * 实测发现上游**不是逐 token 推**的：deepseek-v4-flash 整段一行发完，
         * deepseek-v4.1-flash 单块 17KB，glm-5.3 单块 35KB。
         * 直接接到界面上就是「憋一会儿，蹦一大段」——用户反馈的正是这个。
         *
         * 所以交给 TypewriterBuffer 摊平：它把已收到的字按每帧 3 个吐出来，
         * 积压超过 200 字就直接追平（不能让用户等一个已经答完的回答）。
         */
        typewriter.push(piece);
      },
    });
    deltaRef.current = buffer;

    // 匀速播出：DeltaBuffer 合帧之后，再摊平成「一个字一个字」的效果
    const typewriter = new TypewriterBuffer({
      schedule: (fn) =>
        typeof requestAnimationFrame === "function"
          ? requestAnimationFrame(fn)
          : (setTimeout(fn, 16) as unknown as number),
      cancel: (h) =>
        typeof cancelAnimationFrame === "function" ? cancelAnimationFrame(h) : clearTimeout(h),
      onTick: (piece) => {
        // 用函数式更新：拿到的一定是最新的 state，不会因为闭包旧值丢字
        setLive((prev) => {
          if (!prev) return prev;
          return { text: prev.text + piece };
        });
      },
    });

    let streamed = "";
    let failed: ChatFailure | null = null;
    let landedChatId: number | null = null;
    let truncated = 0;
    let notSaved = false;
    let imagesDegraded = false;

    try {
      const result = await sendMessage({
        model: modelAtSend,
        messages: outgoing,
        // 第一轮省略（契约 3.5）：后端会新建会话，新 id 从响应头拿
        chatId: sendingChatId,
        // 联网开关：工具与搜索全在服务端执行，这里只是一个布尔开关
        webSearch,
        signal: ctl.signal,
        /*
         * 进度帧（2026-12-06）：联网搜索时服务端会先推进度，再给正文。
         *
         * 直接把文案写进 `live.progress`，气泡里就显示「正在联网搜索中…」+ 转圈。
         * 正文一来就清掉（见下面 onDelta）。
         */
        onProgress: (text) => {
          setLive((prev) => {
            if (!prev) return { text: "", progress: text };
            /*
             * **已经出字了就不再显示进度**（2026-12-06 晚加的保护）。
             *
             * 联网可能有多个搜索轮次，如果第二轮之后又来了进度帧，
             * 而正文已经吐出一部分，这时把「正在搜索」盖上去会让用户
             * 以为回答被打断了。正文一旦开始，进度就永远不再回来。
             */
            if (prev.text) return prev;
            return { ...prev, progress: text };
          });
        },
        onDelta: (piece) => {
          streamed += piece;
          // 第一段正文到达 → 进度提示让位（否则「正在搜索」会和答案叠在一起）
          setLive((prev) => (prev?.progress ? { ...prev, progress: undefined } : prev));
          buffer.push(piece);
        },
      });

      // 先把缓冲里剩下的交出去（收尾不能拖一帧），再处理失败。
      // typewriter 也要 flush：流结束不能还在假播。
      buffer.flush();
      typewriter.flush();
      landedChatId = result.chatId;
      truncated = result.warnings.truncated;
      notSaved = result.warnings.notSaved;
      imagesDegraded = result.warnings.imagesDegraded;
      if (!result.ok) failed = result.failure;
    } catch (e) {
      // 只有 AbortError 会走到这里（点「停止」）
      buffer.flush();
      typewriter.flush();
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        failed = { kind: "error", text: e instanceof Error ? e.message : "请求失败" };
      }
    } finally {
      buffer.dispose();
      typewriter.dispose();
      if (deltaRef.current === buffer) deltaRef.current = null;
      abortRef.current = null;
      setBusy(false);
    }

    /* ---------- 收尾：这一轮落库的会话 id ---------- */

    // 第一轮（sendingChatId 为 null）时，响应头里的 id 就是真 id：
    // 把它记下来、占住地址栏，并通知抽屉刷新列表（新会话要出现在「最近的对话」里）
    if (landedChatId !== null && sendingChatId === null) {
      chatIdRef.current = landedChatId;
      setChatId(landedChatId);
      if (isFirstRound) setChatTitle(text);
      replaceUrl(landedChatId);
    }

    const warnings = collectWarnings({ truncated, notSaved, imagesDegraded });

    /** 有会话落库了就叫抽屉刷新一下（标题 / 排序 / 新会话都变了） */
    const notify = (title?: string) => {
      const id = landedChatId ?? sendingChatId;
      // ⚠️ 这里的守卫必须留着：以后有人在 `notify()` 里加副作用时，没有 id 就会对着
      // 一个不存在的会话刷新（第一轮失败、一个会话都没落库时 landedChatId /
      // sendingChatId 都是 null）。要加新副作用之前先把这条条件想清楚。
      if (id !== null) emitChatChanged({ chatId: id, ...(title ? { title } : {}) });
    };

    /* ---------- 成功 / 失败 / 中断 三条路 ---------- */

    // 用户点了「停止」：已收到的部分当正常结果留下来，不加红色错误提示
    // （是他自己停的，不是出错）。一个字都没收到就把气泡收掉，并说明没发出去。
    const stopped = ctl.signal.aborted;

    if (stopped) {
      if (streamed) {
        setMessages((prev) => [...prev, { role: "assistant", content: streamed }]);
        setLive(null);
      } else {
        setLive(null);
        setError({ text: "已停止，这条没有回出来", needOrders: false, closed: false });
      }
      setNotice(warnings[0] ?? null);
      void loadQuota();
      notify(isFirstRound ? text : undefined);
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
        // 503：中途被管理员关了名单。把流式气泡收掉、保留用户那句（他没说错什么），
        // 整页换成「未开放」说明，输入框一起收走
        setLive(null);
        setError(null);
        setPhase("closed");
        return;
      }
      // 已经有部分内容：保留它，错误提示挂在气泡下面，不把回答清空
      // 一点没有：流式气泡里直接显示错误
      if (streamed) {
        setMessages((prev) => [...prev, { role: "assistant", content: streamed }]);
      }
      setLive(null);
      setError({ text: f.text, needOrders: f.kind === "quota", closed: false });
      setNotice(warnings[0] ?? null);
      void loadQuota();
      notify();
      return;
    }

    // 成功：把流式气泡转成正式消息
    if (streamed) {
      setMessages((prev) => [...prev, { role: "assistant", content: streamed }]);
      setError(null);
    } else {
      // 空回答（理论上 sendMessage 已经拦成 failure，这里兜底）：不留空气泡
      setError({ text: "回答为空，请重试" });
    }
    setLive(null);
    setNotice(warnings[0] ?? null);

    // 花掉的钱要立刻反映到额度条上；抽屉里的标题 / 排序也变了
    void loadQuota();
    notify(isFirstRound ? text : undefined);
  }, [canSend, input, messages, model, loadQuota, toLogin]);

  /** 停止生成：掐掉请求。已收到的部分由 sendMessage 当作正常结果返回 */
  const stop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  /* ------------------------------------------------------------------ */
  /* ⑤ 来自站点抽屉的事件：新建 / 选中 / 已删除                           */
  /* ------------------------------------------------------------------ */

  /**
   * 新建对话（抽屉点「＋ 新建对话」，或地址栏 `?new=1`）。
   *
   * **不在这里 `POST /api/me/chats`**：那要多一次往返，而且用户可能只是点开看看、
   * 一条不聊——那样库里会堆一串空会话。第一句发出去时由 `/api/chat` 自动建，
   * 新 id 走响应头 `x-chat-id` 回来。地址栏记成 `?new=1`，刷新也还是新建态。
   */
  const startNew = useCallback(() => {
    // 正在生成时不能切走：请求还在飞，切走之后回来的回答会落到别的会话上
    if (busy) return;
    resetToBlank();
    goNew();
    inputRef.current?.focus();
  }, [busy, resetToBlank]);

  useEffect(() => {
    const onNew = () => startNew();
    const onSelect = (e: Event) => {
      const id = (e as CustomEvent<{ id?: unknown }>).detail?.id;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return;
      if (busy) return;
      if (id === chatIdRef.current) return;
      void openChat(id);
    };
    const onDeleted = (e: Event) => {
      const id = (e as CustomEvent<{ id?: unknown }>).detail?.id;
      if (typeof id !== "number" || id !== chatIdRef.current) return;
      // 当前这段对话被删了：清成空态（内容已经不存在，留在原地只会看到一个空壳）
      resetToBlank();
      replaceUrl(null);
      setNotice({ kind: "info", text: "对话已永久删除。" });
    };
    window.addEventListener(EVT_NEW, onNew);
    window.addEventListener(EVT_SELECT, onSelect);
    window.addEventListener(EVT_DELETED, onDeleted);
    return () => {
      window.removeEventListener(EVT_NEW, onNew);
      window.removeEventListener(EVT_SELECT, onSelect);
      window.removeEventListener(EVT_DELETED, onDeleted);
    };
  }, [busy, openChat, resetToBlank, startNew]);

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

  /** 消息列表渲染用的小对象：只把真正会变的字段传下去，便于 `memo` 生效 */
  const rendered = useMemo(
    () =>
      messages.map((m) => ({
        role: m.role,
        content: m.content,
        images: m.images,
        imageRefs: m.imageRefs,
      })),
    [messages],
  );

  /* ---- 首屏加载中：下拉框**不能**先渲染默认值（A6） ---- */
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

  const empty = rendered.length === 0 && live === null;

  return (
    <div className="ch-page">
      {/*
        ───── 顶部条：**只放会话标题** ─────
        模型下拉挪到输入区下面（用户 2026-12-05 要求：手机上拇指出现在屏幕下半部分，
        顶部的东西够不着）；会话列表在站点抽屉里。顶部条保持一行，
        别把「标题」和「模型」两种信息挤在一起。
      */}
      <div className="ch-top">
        {/* 会话标题：一眼看出「我在哪段对话里」。没有标题（空态）就是「新对话」 */}
        <h2 className="ch-head-title" title={chatTitle || undefined}>
          {opening ? "打开中…" : chatTitle && chatTitle !== "新对话" ? chatTitle : "新对话"}
        </h2>
        <span className="ch-head-hint">对话列表在左上角菜单</span>
      </div>

      {quota?.over && (
        <div className="ch-notice" role="status">
          额度已经用完，发送会失败。
          <a href="/orders" style={{ color: "#7a5b00", marginLeft: 6 }}>去充值 →</a>
        </div>
      )}

      {/* 这一轮的提示：历史被裁了 / 没存上 / 删除结果。不打断对话，只在顶部说一句 */}
      {notice && (
        <div className={"ch-notice " + notice.kind} role="status">
          {notice.text}
          <button
            type="button"
            className="ch-dismiss"
            onClick={() => setNotice(null)}
            aria-label="关闭提示"
          >
            ×
          </button>
        </div>
      )}

      {/* ───── 消息区 ───── */}
      <div className="ch-scroll" ref={scrollRef} onScroll={onScroll}>
        <div className="ch-scroll-inner" ref={scrollerRef}>
          {opening && <p className="ch-loading">正在打开对话…</p>}

          {empty && (
            <div className="ch-center" style={{ padding: "24px 6px" }}>
              <h1 style={{ fontSize: 17 }}>和 {username} 开始对话</h1>
              <p>发一句话就开始了。Enter 发送，Shift + Enter 换行。</p>
            </div>
          )}

          {rendered.map((m, i) => {
            const isAssistant = m.role === "assistant";
            const isLast = i === rendered.length - 1;
            // 只有「最后一条 assistant 且没在流式」才可能挂这一轮的收尾错误
            const errHere = !live && isLast && isAssistant ? note : null;
            return (
              <MessageBubble
                key={i}
                role={m.role}
                content={m.content}
                images={m.images}
                imageRefs={m.imageRefs}
                note={errHere}
                streaming={false}
              />
            );
          })}

          {/* 正在流式的那一条：数据单独放，只有它每帧重渲染 */}
          {live && (
            <MessageBubble
              key="live"
              role="assistant"
              content={live.text}
              note={note}
              streaming
              progress={live.progress}
            />
          )}
        </div>
      </div>

      {/* ───── 输入区：模型选择 + 额度在输入框**下面**（拇指够得着的地方） ───── */}
      <div className="ch-composer">
        {/*
          隐藏的文件选择器 + 待发图片预览条（2026-12-06）。
          预览条在输入框**上方**：用户发之前要能看清自己选了哪几张，
          放在下面会被键盘挡住。
        */}
        <input
          ref={imageInputRef}
          type="file"
          accept={IMAGE_ACCEPT}
          multiple
          hidden
          onChange={(e) => {
            void onPickImages(e.target.files);
            // 清空 value：否则连续选同一张图不会触发 change
            e.target.value = "";
          }}
        />

        {(pendingImages.length > 0 || imageError) && (
          <div className="ch-attach">
            {pendingImages.map((src, i) => (
              <div className="ch-thumb" key={i}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={src} alt={`待发送图片 ${i + 1}`} />
                <button
                  type="button"
                  className="ch-thumb-x"
                  onClick={() => setPendingImages((prev) => prev.filter((_, j) => j !== i))}
                  aria-label={`移除第 ${i + 1} 张图片`}
                  title="移除"
                >
                  ×
                </button>
              </div>
            ))}
            {imageError && <span className="ch-attach-err">{imageError}</span>}
          </div>
        )}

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

        {/*
          底栏第一行：模型下拉。
          手机拇指自然落在屏幕下三分之一，模型这种「换一次就该立刻够到」的控件放这里；
          顶部的下拉在单手拿手机时几乎点不到。
          `busy` 时禁用：一轮请求正带着某个模型名在飞，中途换了会让「显示的和实际用的」
          对不上（那正是 A6 当初的一半症状）。
        */}
        {/*
          底栏：**圆形「+」+ 模型胶囊**（用户 2026-12-06 给的样式图）。
          原来是「模型」二字 + 整行铺满的原生下拉框，太占高度。
          现在两个都是紧凑的小控件，剩下的空间留给提示语和「新建」。
          「+」在左边负责「加东西」（图片 / 联网 / 换模型），模型胶囊在右边
          显示当前模型，点它直接开模型清单。
        */}
        <div className="ch-bar">
          <button
            type="button"
            className={"ch-plus" + (sheetOpen ? " on" : "")}
            onClick={() => setSheetOpen((v) => !v)}
            disabled={models.length === 0}
            aria-label="更多功能"
            aria-expanded={sheetOpen}
            aria-controls="ch-sheet"
            title="上传图片 / 联网搜索 / 换模型"
          >
            <PlusIcon open={sheetOpen} />
          </button>

          <button
            type="button"
            className="ch-chip"
            onClick={() => setSheetOpen(true)}
            disabled={busy || models.length === 0}
            title={`这一轮用哪个模型回答（当前 ${model || "未选"}）`}
            aria-haspopup="dialog"
            aria-expanded={sheetOpen}
          >
            {/*
              首屏 `loading` 时 models 为空、这里根本不会被渲染（整页是「加载中…」），
              所以「选择模型…」只是兜底，正常不会出现（A6：不能先闪默认值）。
              显示的是**短名**，但发出去的永远是原始 model 值。
            */}
            <span className="ch-chip-name">{model ? shortModelLabel(model) : "选择模型…"}</span>
            {thinkingLabel(model) && (
              <span className="ch-chip-tag">{thinkingLabel(model) === "thinking" ? "思考" : "不思考"}</span>
            )}
            <ChevronIcon />
          </button>
        </div>

        {/* 底栏第二行：额度（独立一行，不和上面那一行挤）+ 操作提示 */}
        <div className="ch-foot">
          {/* 常驻「已用 / 限额」。读不到（含统计未启用）就整块不显示，不显示假数据 */}
          {quota ? <QuotaBar quota={quota} /> : <span className="ch-tip" />}
          <span className="ch-tip ch-dotsep">
            {busy ? "正在生成，点右侧停止" : "Enter 发送 · Shift+Enter 换行"}
            {!busy && rendered.length > 0 ? ` · 本对话 ${countRounds(rendered)} 轮` : ""}
          </span>
          <button
            type="button"
            className="ch-clear"
            onClick={startNew}
            disabled={busy}
            title="开一个新对话（不删除当前这段）"
          >
            新建
          </button>
        </div>

        {/*
          「+」展开的吸底面板：两个新功能入口 + 模型清单。
          放在 `.ch-composer` **里面**（不是 portal / 固定定位的遮罩）：
          面板贴着输入区往上长，键盘弹出时不会飘到键盘底下，
          也不需要处理「滚动锁body」这类事情。点外面 / Esc 由 effect 关掉。
        */}
        {sheetOpen && (
          <div className="ch-sheet" id="ch-sheet" role="dialog" aria-label="对话选项">
            {/* ── 两个新功能：先占位，后端还没开 ── */}
            <div className="ch-sheet-sec">
              <span className="ch-sheet-title">功能</span>
              <div className="ch-sheet-acts">
                {/*
                  ⚠️ 「上传图片」后端**已支持**（2026-12-06），但前端选图 / 压缩 / 预览那一套
                  还没做，所以按钮先保持 disabled。要开的话：
                  1) 这里换成 file input + 压缩到 4MB 内 + 转 base64；
                  2) 发送时把这一轮 content 换成 `[{type:"text"},{type:"image_url"}]`；
                  3) 历史消息渲染要处理带图的 user 消息。
                  后端校验（格式 / 单张 4MB / 每条 4 张 / 本次 6 张）已经就位，不用动。
                */}
                <button
                  type="button"
                  className={"ch-feat" + (pendingImages.length > 0 ? " on" : "")}
                  onClick={() => imageInputRef.current?.click()}
                  disabled={busy || pickingImage}
                  title={
                    pendingImages.length > 0
                      ? `已选 ${pendingImages.length} 张，可以继续添加`
                      : "从相册选图或拍照"
                  }
                >
                  <ImageIcon />
                  <span>{pickingImage ? "处理中…" : "上传图片"}</span>
                  <em>
                    {pendingImages.length > 0
                      ? `${pendingImages.length}/${IMAGE_MAX_PER_MESSAGE}`
                      : "添加"}
                  </em>
                </button>
                {/*
                  联网：**已接通**。点一下切换这一轮是否带 `webSearch`，
                  实际展示成「开 / 关」两态，别让它看起来像一次性按钮。
                */}
                <button
                  type="button"
                  className={"ch-feat" + (webSearch ? " on" : "")}
                  onClick={() => setWebSearch((v) => !v)}
                  aria-pressed={webSearch}
                  title={
                    webSearch
                      ? "这一轮会联网搜索，再点一下关闭"
                      : "这一轮要不要联网搜索（有每日次数上限）"
                  }
                >
                  <GlobeIcon />
                  <span>联网搜索</span>
                  <em>{webSearch ? "已开" : "关"}</em>
                </button>
              </div>
            </div>

            {/* ── 模型清单 ── */}
            <div className="ch-sheet-sec">
              <span className="ch-sheet-title">模型</span>
              <div className="ch-sheet-models" role="radiogroup" aria-label="选择模型">
                {models.map((m) => {
                  const active = m === model;
                  const tag = thinkingLabel(m);
                  return (
                    <button
                      key={m}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={"ch-mitem" + (active ? " on" : "")}
                      // busy 时不让换：那一轮请求正带着某个模型名在飞（A6）
                      disabled={busy}
                      onClick={() => {
                        onPickModel(m);
                        setSheetOpen(false);
                      }}
                      title={m}
                    >
                      <span className="ch-mitem-name">{shortModelLabel(m)}</span>
                      {tag && (
                        <span className="ch-mitem-tag">{tag === "thinking" ? "思考" : "不思考"}</span>
                      )}
                      {active && <CheckIcon />}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 小块                                                                */
/* ------------------------------------------------------------------ */

/**
 * 启动时拿一次会话列表，只为了「打开最近的那条」。
 *
 * 走动态 import：这段代码只在页面挂载那一瞬间用一次，没必要进首包——
 * 抽屉里也有一份同样的逻辑，两处都不该为一个首屏请求把整个 api 模块拖进主包。
 * （实际上 `api.ts` 里还有发送逻辑，体积不便宜。）
 */
async function fetchChatsForStart(): Promise<ChatSummary[]> {
  const { fetchChats } = await import("./api");
  return fetchChats();
}

/**
 * 把上游模型名压成**胶囊里显示的短名**（用户 2026-12-06 给的样式参考）。
 *
 * 目标是把 `deepseek-v4.1-flash` 显示成 `V4.1 Flash`——图里那种
 * 「V4.1 Flash 不思考」的写法，省得胶囊里塞一长串带厂商前缀的技术名。
 *
 * 规则（**只影响显示，绝不影响发出去的 model 值**）：
 *   1. 去掉末尾的**思考档后缀**（`-thinking` / `-think` / `-reasoning`），
 *      这类模型的上游名字就是那个后缀本身，显示时单列成标签更清楚；
 *   2. 按 `-` / `_` 切段，**首段如果是厂商名就吃掉**（deepseek / claude / gpt / glm …）；
 *   3. 剩下的段每段首字母大写，其余原样——`v4.1` → `V4.1`、`flash` → `Flash`；
 *   4. 拼不上（切完是空的）就**原样返回**，绝不显示空白胶囊。
 *
 * ⚠️ 这里**不做任何反向映射**：`onPickModel` 拿到的永远是原始 `m`，
 * 显示名只是文案。以前有人把「显示的和实际发的不一致」做成过事故（TECH-DEBT A6）。
 */
function shortModelLabel(name: string): string {
  const raw = name.trim();
  if (!raw) return name;
  const parts = raw.split(/[-_/]+/).filter(Boolean);
  if (parts.length <= 1) return raw;
  const VENDOR_STRIP = new Set([
    "deepseek", "claude", "anthropic", "openai", "gpt", "gemini", "google",
    "kimi", "moonshot", "glm", "zhipu", "minimax", "qwen", "ernie", "llama", "meta",
  ]);
  const rest = VENDOR_STRIP.has(parts[0]!.toLowerCase()) ? parts.slice(1) : parts;
  if (rest.length === 0) return raw;
  const shown = rest
    .map((p) => (p.length ? p[0]!.toUpperCase() + p.slice(1) : p))
    .join(" ");
  return shown || raw;
}

/** 模型名末尾的思考档后缀：胶囊里单独显示成一个小标签，不和名字混在一起 */
function thinkingLabel(name: string): string | null {
  const m = /[-_](thinking|think|reasoning)$/i.exec(name.trim());
  return m ? m[1]!.toLowerCase() : null;
}

/** 「本对话 N 轮」：一轮 = 一条用户消息 */
function countRounds(list: { role: string }[]): number {
  let n = 0;
  for (const m of list) if (m.role === "user") n++;
  return n;
}

/**
 * 一条消息气泡。**`memo` 是 A4 的一半**。
 *
 * 流式时只有最后一条的 `content` 在变；前面几百条 props 完全不变，
 * memo 命中后连 Markdown 都不会重解析。比较函数只看四个业务字段，
 * 其余（索引、样式对象）一概不参与。
 */
interface BubbleProps {
  role: ChatMessage["role"];
  content: string;
  /**
   * 用户消息的图片，**data URI 形式**（当前页面刚发的那些）。
   * 有值就渲染它，零网络请求（见 `ChatMessage.images`）。
   */
  images?: string[];
  /**
   * 历史消息的图片引用（R2 key，`ChatMessage.imageRefs`）。
   * **只有在 `images` 为空时才用**：它是「重新打开会话后手上唯一有的东西」，
   * 每张要 `GET /api/img/<key>` 才看得到。
   */
  imageRefs?: ImageRef[];
  /** 这一条要显示的错误（只在最后一条 assistant 上可能出现） */
  note: ErrorNote | null;
  /** 是不是「正在生成」的那一条（显示光标） */
  streaming: boolean;
  /**
   * 进度提示（2026-12-06）：联网搜索中 / 整理中。
   * 只在「还没吐出一个字」时显示，和 streaming 光标是同一段生命周期的不同阶段。
   */
  progress?: string;
}

function MessageBubbleImpl({
  role,
  content,
  note,
  streaming,
  images,
  imageRefs,
  progress,
}: BubbleProps) {
  const isAssistant = role === "assistant";
  // 失败且没有内容：气泡里直接显示错误；有内容就只在下面加一句
  const showErrorBubble = Boolean(note) && !content;
  /*
   * memo 比较通过后才会走到这里；但流式期间这条气泡也可能因为父级重新渲染
   * 而重算（`note` / `progress` 变了）。数组重算本身很便宜，这里缓存是为了
   * 让 `<img>` 的 props 引用稳定——否则 React 每次都要重新 diff 一遍图片节点。
   */
  const bubbleImages = useMemo(() => bubbleImageItems(images, imageRefs), [images, imageRefs]);

  return (
    <div
      className={"ch-msg " + (isAssistant ? "assistant" : "user") + (showErrorBubble ? " error" : "")}
    >
      {showErrorBubble && note ? (
        <div className="ch-bubble" role="alert">
          {note.text}
          {note.needOrders && <OrdersLink />}
        </div>
      ) : (
        <>
          {/*
            用户消息的图片（2026-12-06）。**两条渲染路径，`images` 优先**：

            ① `images`（data URI）：**当前页面刚发的图**。字节已经在内存里，
               直接当 `src`，零网络请求、零等待；也不需要对象 URL，
               也就没有「URL 什么时候 revoke」这类泄漏点。

            ② `imageRefs`（R2 key，契约 1.3）：**刷新 / 重新打开会话后的历史图**。
               这时页面手里只有 key，必须走服务端代理 `/api/img/<key>`
               （服务端校验 key 前缀属于当前用户；前端永远拿不到 R2 地址和凭据）。

               ⚠️ **用浏览器原生的 `loading="lazy"`，不要自己写预取队列 / 并发池**：
               一条几千条的老会话可能有几百张图，全量开始下载会拖慢页面、
               白烧用户流量和后端出口。`lazy` 的行为就是「快滚到哪加载哪」，
               浏览器自己按网络状况定优先级，比手写调度器更懂怎么排。
               配上 `/api/img` 的 `cache-control: immutable`，同一张图滚回来 /
               次日再打开都是直接命中浏览器缓存，**第二次不再请求**。

            `alt` 写成「第 N 张图片」而不是空串——读屏用户也要知道这里有图。
          */}
          {bubbleImages.length > 0 && (
            <div className="ch-bubble-imgs">
              {bubbleImages.map((img, i) => (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  key={img.key}
                  src={img.src}
                  alt={`图片 ${i + 1}`}
                  className="ch-bubble-img"
                  loading={img.lazy ? "lazy" : undefined}
                  decoding="async"
                />
              ))}
            </div>
          )}
          {content && (
            <div className="ch-bubble">
              {/* 只渲染 assistant 的 Markdown；用户输入保持纯文本（E1 第 4 个坑） */}
              {isAssistant ? (
                // streaming 传给 Markdown：流式中把「已定型部分」和「正在长的最后一块」
                // 分开渲染，避免每帧重解析整段（见 Markdown.tsx 的「流式拆段」注释）
                <Markdown source={content} streaming={streaming} />
              ) : (
                <div className="ch-plaintext">{content}</div>
              )}
              {streaming && <span className="ch-caret" aria-hidden />}
            </div>
          )}
          {/*
            发出去还没收到第一个字：显示一个空气泡。

            2026-12-06 改：有进度提示时显示**那句提示** + 呼吸圆点，
            没有时就还是那个光标——两者是同一段「还没出字」的不同说法。

            ⚠️ 提示文案分两类，都来自 `live.progress`：
              - 「正在处理…」（前端预置，开了联网才有）
              - 「正在联网搜索中…」/「正在联网搜索中（第 N 轮）…」
                （**只有服务端真的发来 searching 帧才出现**）
            第二类绝不能在收到帧之前出现——开了联网不代表一定会搜，
            提前说这句话就是骗人。
          */}
          {streaming && !content && (
            <div className="ch-bubble" aria-label={progress ? progress : "正在回答"}>
              {progress ? (
                <span className="ch-progress" role="status">
                  <span className="ch-progress-dot" aria-hidden />
                  {progress}
                </span>
              ) : (
                <span className="ch-caret" />
              )}
            </div>
          )}
          {/* 有内容但出错（比如中途断流）：内容保留，下面补一句 */}
          {note && content && (
            <div className="ch-bubble" role="alert" style={{ marginTop: 6, fontSize: 13.5 }}>
              {note.text}
              {note.needOrders && <OrdersLink />}
            </div>
          )}
        </>
      )}
    </div>
  );
}

const MessageBubble = memo(
  MessageBubbleImpl,
  (a, b) =>
    a.role === b.role &&
    a.content === b.content &&
    a.streaming === b.streaming &&
    a.progress === b.progress &&
    a.note?.text === b.note?.text &&
    a.note?.needOrders === b.note?.needOrders &&
    /*
     * images 也要比（2026-12-06）。漏了它 = 带图的消息永远停在旧图
     * 或一直不显示——memo 会认为 props 没变。数组内容浅比即可：
     * data URI 是不可变字符串，同一张图永远同一个值。
     *
     * imageRefs 同理（R2 历史图）：漏了它，重新打开另一个会话时如果新会话
     * 某条消息的 content 恰好和旧的相同，`memo` 会认为「没变」——
     * 表现出来的就是显示**上一个会话的图**。比 key 就够（key 全局唯一）。
     */
    sameImages(a.images, b.images) &&
    sameImageRefs(a.imageRefs, b.imageRefs),
);

/**
 * 两个引用数组是不是同一批：**按 key 比**（key 全局唯一，`mime` / `bytes` 变了不影响显示）。
 * 都空也算相同。
 *
 * 注意这里**不做 `a ?? []`**：每次新建一个空数组只是浪费，
 * 而且掩盖了「undefined 和空数组在语义上等价」这件事——两者都表示没有图。
 */
function sameImageRefs(a?: ImageRef[], b?: ImageRef[]): boolean {
  if (a === b) return true;
  const x = a ?? [];
  const y = b ?? [];
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i]!.key !== y[i]!.key) return false;
  return true;
}

/** 气泡里要画的一张图：`src` + 要不要懒加载 + 稳定的 key */
interface BubbleImage {
  /** 直接给 `<img src>`：data URI 或 `/api/img/...` 代理地址 */
  src: string;
  /**
   * 是不是历史图（走网络）。`images`（内存里的 data URI）**不用懒加载**：
   * 它们已经在内存里，`loading="lazy"` 只会让它们晚一帧出现，白白闪一下空白。
   */
  lazy: boolean;
  /** React key：data URI 太长，历史图用 key，两种都不能用下标（换图时会错位重绘） */
  key: string;
}

/**
 * 把两种图片字段合成一份渲染清单。**`images` 优先**（契约 1.3）：
 * 字节已经在手上时，再按 key 去打一次网络请求只是让图变慢。
 *
 * assistant 消息不渲染图片（`guard.ts` 的保证：模型回复没有图），
 * 但这里不做 role 判断——调用方只给 user 传，函数保持纯粹、只看数据。
 */
function bubbleImageItems(images?: string[], imageRefs?: ImageRef[]): BubbleImage[] {
  if (images && images.length > 0) {
    /*
     * data URI 当 key 是安全的：它是不可变字符串，同一张图永远同一个值。
     * 不用下标做 key——删掉中间一张时，下标会让后面每张的 key 整体前移，
     * React 会把「图 A 的节点」复用成「图 B」，动图会重头播。
     */
    return images.map((src) => ({ src, lazy: false, key: src }));
  }
  if (imageRefs && imageRefs.length > 0) {
    return imageRefs.map((ref, i) => ({
      src: historyImageUrl(ref.key),
      lazy: true,
      key: `r${i}:${ref.key}`,
    }));
  }
  return [];
}

/** 两个图片数组是不是同一批（都空也算相同） */
function sameImages(a?: string[], b?: string[]): boolean {
  const x = a ?? [];
  const y = b ?? [];
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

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

/**
 * 拿 localStorage。**可能直接抛**（Safari 隐私模式 / 被禁用的第三方上下文），
 * 也可能返回 null（服务端渲染阶段没有 window）。两个都当「没有存储」处理——
 * 聊天照常能用，只是不记模型选择。
 *
 * 注意：**对话历史已经不再走 localStorage**（A3），这里只服务 A6 的一个模型名。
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

/** 「+」。面板展开时转成「×」——同一个按钮，开与关都长得对得上（不换 DOM，免得焦点丢） */
function PlusIcon({ open }: { open: boolean }) {
  return (
    <svg
      {...box}
      style={{ transform: open ? "rotate(45deg)" : "none", transition: "transform .16s ease" }}
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

/** 胶囊右侧的下拉箭头：暗示「点这里能换」 */
function ChevronIcon() {
  return (
    <svg {...box} width={14} height={14} viewBox="0 0 24 24" strokeWidth={2.1}>
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

/** 清单里当前选中那一项的勾 */
function CheckIcon() {
  return (
    <svg {...box} width={16} height={16} viewBox="0 0 24 24" strokeWidth={2.2}>
      <path d="M20 6L9 17l-5-5" />
    </svg>
  );
}

/** 「上传图片」占位图标：方框 + 山 + 太阳 */
function ImageIcon() {
  return (
    <svg {...box}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <circle cx="8.5" cy="9.5" r="1.6" />
      <path d="M21 15l-4.5-4.5L7 20" />
    </svg>
  );
}

/** 「联网搜索」占位图标：地球 */
function GlobeIcon() {
  return (
    <svg {...box}>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3c2.5 2.6 2.5 15.4 0 18M12 3c-2.5 2.6-2.5 15.4 0 18" />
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
