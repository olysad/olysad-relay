/**
 * `/chat` 的**纯函数**工具层：SSE 解析、错误分支判定、增量缓冲、模型记忆。
 *
 * 为什么单独拆一个文件、且不放任何 React / DOM 依赖：
 *  - 这几段是最容易写错、也最难靠肉眼验证的部分（跨 chunk 切开的行、`\r\n`、
 *    `[DONE]`、上游改字段名、增量按帧合并、localStorage 里是脏数据），单独放能被直接读、
 *    也能在组件之外被测试（见 `tests/chat-sse.test.ts`）；ChatClient 只负责把它们接到界面上。
 *  - 这个文件和 `api/chat/guard.ts` 是同一个思路：判断归判断，渲染归渲染。
 *
 * ## 2026-12-05 重写（V2）
 *
 * 1. **对话历史不再存浏览器**（TECH-DEBT A3）：键 `relay-chat-history-v1` 的读写代码整个删掉，
 *    只剩一个 `clearLegacyHistory()` 在挂载时清掉老用户浏览器里的残留
 *    （用户 2026-12-05 拍板：旧数据直接丢弃，不迁移、不兜底恢复）。
 *    现在的历史全部走 `/api/me/chats`（见 `api.ts`）。
 * 2. **A4 流式卡顿**：新增 `DeltaBuffer`——把上游一堆 delta 攒起来，一帧（`requestAnimationFrame`）
 *    只交给 React 一次。见 `DeltaBuffer` 的注释。
 * 3. **A6 模型记忆**：新增 `relay-chat-model-v1` 的存取与白名单校验（`loadRememberedModel` 等）。
 *
 * ## 第一阶段范围（2026-12-05 用户明确）
 *
 * **只做纯文本聊天。** 这里没有任何联网 / 图片 / 附件 / 工具调用的字段或分支：
 * 请求体只有 `{ model, messages, chatId }`，`content` 只可能是 `string`，
 * 收到的增量也只取纯文本那一份。
 */

/**
 * 为什么用相对路径而不是 `@/lib/...`：`tests/chat-sse.test.ts` 用
 * `node --experimental-strip-types` 直接跑这个文件，测试的 resolve 钩子只补扩展名、
 * 不认 tsconfig 的 `paths` 别名。相对路径两边都能解析，别名只有 Next 能解析。
 */
import { chatTitleFrom, MESSAGE_MAX_CHARS } from "../../lib/chatLimits";

/* ------------------------------------------------------------------ */
/* 1. 消息                                                             */
/* ------------------------------------------------------------------ */

/**
 * 一条**历史**图片的引用（2026-12-06，R2 落库）。
 *
 * 只描述「服务端 R2 里存着哪个对象」，**不含字节**：库里 `relay_chat_messages.images`
 * 一列就是这么存的（契约 1.1，只有 `key` / `mime` / `bytes` 三个字段）。
 * 界面要显示时走 `GET /api/img/<key>` 让服务端鉴权代理，前端永远拿不到 R2 的地址和凭据。
 *
 * 和 `ChatMessage.images`（data URI）的分工见那个字段的注释。
 */
export interface ImageRef {
  /** 对象 key，形如 `u1/c7/<uuid>.jpg`。**前缀 `u<userId>/` 是服务端的鉴权依据** */
  key: string;
  /** 原始 MIME（`image/jpeg` 等），落库时按它决定扩展名 */
  mime: string;
  /** 实际字节数，用于展示和配额，不参与渲染 */
  bytes: number;
}

/**
 * 一条消息。`role` 与后端 `guard.ts` 的 `ALLOWED_ROLES` 一致。
 *
 * `content` **永远是 string**，不存在联合类型、不存在数组形式。
 * 前端只要能表达字符串，就不可能拼出 `[{type:"image_url"}]` 这种被后端拒掉的形状——
 * 这是类型层面上的保证，不只靠调用处自觉。
 */
export interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
  /**
   * 这条消息带的图片（2026-12-06），**`data:image/...;base64,...` 形式的完整 URI**。
   *
   * 语义是「**这个页面内存里此刻有的字节**」：选图时产生、发出去时原样带上上游、
   * 刷新之前一直留在页面上。所以它只可能出现在「当前页面发过的消息」上。
   *
   * 为什么保留它而不用 key 统一：当前页面刚发的图**已经在内存里**，用它当 `<img src>`
   * 是零网络请求、零等待。改成先上传再回读只会让「刚发的图」变慢，没有任何收益。
   *
   * ⚠️ **刷新 / 从侧边栏重新打开后它是没有的**（`normalizeStoredMessages` 洗的是库里的行，
   * 库里没有 data URI）。那时候图片走下面的 `imageRefs`。
   *
   * 只有用户消息会有；assistant 永远不带。
   */
  images?: string[];
  /**
   * 这条消息的图片引用（2026-12-06，R2 落库之后才有）——**只给历史消息用**。
   *
   * 和 `images` 的区别只在于「字节在哪」：
   *   - `images`：字节在页面内存里（刚发的），`<img src>` 直接用，零请求；
   *   - `imageRefs`：字节在服务端 R2 里（重新打开会话时读回来的），要 `GET /api/img/<key>`。
   *
   * **两者不会同时有值**（契约 1.3）：正常流程下前端自己发过的消息只有 `images`，
   * 从库里读回来的只有 `imageRefs`。万一同时出现，渲染时 `images` 优先——
   * 那份字节已经在手上了，多打一次请求只是白等。
   *
   * 迁移前的旧消息（`images` 为 null）这里就是空的，界面上只剩用户当时打的字——
   * 那些图从来没存过，还原不了。**不再显示「[N 张图片]」占位**（2026-12-06 删）。
   */
  imageRefs?: ImageRef[];
}

/**
 * 旧版 localStorage 历史的键。**已废弃**（TECH-DEBT A3，2026-12-05）。
 *
 * ⚠️ **不要再往这个结构里读写任何东西**。它唯一还留着的作用就是被
 * `clearLegacyHistory()` 删掉——常量留在 `sse.ts` 里，是为了让「清理残留」这件事
 * 和原始键名出现在同一个文件，以后谁 grep 到这个键都能看到「已经废弃、只清不写」。
 */
export const LEGACY_HISTORY_KEY = "relay-chat-history-v1";

/**
 * 用户选过的模型名（A6）。**唯一被允许读写的 localStorage 键**。
 *
 * 只存一个模型名字符串，不存任何对话内容、不存凭据（本来也没有凭据——
 * 会话在 httpOnly Cookie 里，JS 读不到）。
 */
export const MODEL_KEY = "relay-chat-model-v1";

/** 单条消息最多存多少字（和 `chatLimits.MESSAGE_MAX_CHARS` 同一个数，前端先拦一道） */
export const MAX_CONTENT_CHARS = MESSAGE_MAX_CHARS;

/**
 * 清掉旧版历史（A3 的「删残留」一半）。
 *
 * 调用时机：`ChatClient` 挂载时调一次。**不读、不判断、不迁移**——
 * 用户拍板旧数据直接丢弃。读都读不出来（隐私模式里 `localStorage` 一碰就抛）
 * 也不影响页面：清理失败就失败，聊天照常走服务端。
 *
 * 返回 `true` 表示真的删了/本来就没有；`false` 表示环境不允许（存储被禁用）。
 * 返回值只给测试和调试看，界面不依赖它。
 */
export function clearLegacyHistory(storage: Storage | null): boolean {
  if (!storage) return false;
  try {
    storage.removeItem(LEGACY_HISTORY_KEY);
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* 2. 模型记忆（A6）                                                   */
/* ------------------------------------------------------------------ */

/**
 * 读「上次选的模型」，并**校验它仍然在允许发送的名单里**。
 *
 * 三条规则（TECH-DEBT A6 的修法 2）：
 *   1. 存的是非空字符串才认；
 *   2. 必须仍在 `models` 里——管理员改了白名单后，不能让下拉框停在一个
 *      **已经不允许发送**的值上（选中它发出去只会吃 400 `model not allowed`）；
 *   3. 任何一步不满足都返回 `null`，由调用方回退到名单第一个。
 *
 * `models` 为空时**恒返回 null**：没有可选范围，记忆没有意义。
 *
 * 读不出（禁用 / 脏数据 / 抛异常）一律 `null`，绝不让它挡住页面。
 */
export function loadRememberedModel(storage: Storage | null, models: readonly string[]): string | null {
  if (!storage || models.length === 0) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(MODEL_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  const name = raw.trim();
  if (!name) return null;
  // 只认名单里的原样名字（不做大小写/空格归一：白名单是精确匹配，见 modelWhitelist.ts）
  return models.includes(name) ? name : null;
}

/** 记住模型选择。写不进去就算了（配额满 / 隐私模式），绝不因此打断对话 */
export function rememberModel(storage: Storage | null, model: string): void {
  if (!storage) return;
  const name = model.trim();
  if (!name) return;
  try {
    storage.setItem(MODEL_KEY, name);
  } catch {
    /* 存不下就算了；下次挂载会回退到名单第一个 */
  }
}

/* ------------------------------------------------------------------ */
/* 3. 增量缓冲（A4）                                                   */
/* ------------------------------------------------------------------ */

/** 一次「提交」要干的事：把攒好的增量交给回调 */
export interface DeltaBufferHooks {
  /** 一帧内攒下的增量，**一次性**交出来（空串不会调） */
  onCommit: (accumulated: string) => void;
  /** 取当前时间戳（毫秒）。默认 `Date.now`；测试里可注入 */
  now?: () => number;
  /**
   * 用「触发刷新」的定时器实现（生产 = `requestAnimationFrame`）。
   *
   * ⚠️ 这个钩子签名写成抽象形式是为了能在 Node 里测：React 的状态更新批处理
   * 不是「同一事件循环内合并」这么简单，所以**不能靠它兜底**，只能显式合并。
   */
  schedule: (fn: () => void) => number;
  /** 取消一个还没触发的定时器（卸载 / 中途放弃时用） */
  cancel: (handle: number) => void;
}

/**
 * 把上游一串 delta **按帧合并**后再交给 React。
 *
 * ## 为什么需要它（TECH-DEBT A4）
 *
 * 上游 SSE 按 token 推，一个 800 字的回答 ≈ 800 次 `setMessages`。
 * 「React 会把多次更新合成一次渲染」这个假设**不成立**——自动批处理只合并
 * **同一个任务 / 同一个事件处理函数里**的更新，而每个网络 chunk 到达是独立任务，
 * `read()` 的 `await` 之后又是一次全新的微任务，合并不了。于是 800 次 setState
 * ≈ 800 次渲染 + 800 次布局，手机上直接掉帧。
 *
 * 这里的做法：
 *   - `push()` 只往缓冲里拼字符串，**如果没有已排队的帧就排一个**；
 *   - 帧触发时把这段时间攒下的全部拿出来，**只调一次** `onCommit`；
 *   - `flush()` 立刻结算（流结束时用：不能让最后一截等下一帧，否则收尾会拖一帧）；
 *   - 标签页在后台时 rAF 根本不跑，那时 `push()` 发现「距上次结算超过 `STALL_MS`」
 *     就**直接同步结算**一次，避免缓冲在没人消费的情况下无限增长。
 *     一次内容很多的回答（远超 `STALL_MS` 才读完）会因此多结算几次，但那是
 *     「后台标签页」这个本来就不需要流畅的场景，宁可多刷几次也不漏字。
 *
 * 一个细节：`onCommit` 收到的不是「这一帧新增的部分」而是**这段时间攒的全部**，
 * 由调用方自己决定是追加还是替换（ChatClient 里是拼到全文尾部）。
 * 这样即使某一帧被丢、`flush` 提前结算，也不会漏字。
 */
/** rAF 被节流超过这么久没消费，就同步结算一次（见 `DeltaBuffer.STALL_MS`） */
const STALL_STALL_MS = 2000;

export class DeltaBuffer {
  private buf = "";
  /** 已经排队、还没触发的帧句柄（null = 当前没有排队的帧） */
  private handle: number | null = null;
  /** 当前排队的那一帧是什么时候排的（毫秒时间戳）；没有排队的帧时为 null */
  private armedAt: number | null = null;
  private lastCommit = 0;
  private disposed = false;

  private readonly hooks: DeltaBufferHooks;

  /**
   * 显式赋值而不是构造函数参数属性（`private readonly hooks: ...`）：
   * 参数属性是 **TS 独有语法**，`node --experimental-strip-types` 只做类型擦除、
   * 遇到它直接抛 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`——那样这个类就没法在
   * `tests/chat-sse.test.ts` 里跑。测试要能跑，就别用参数属性。
   */
  constructor(hooks: DeltaBufferHooks) {
    this.hooks = hooks;
    this.lastCommit = (hooks.now ?? Date.now)();
  }

  /**
   * 距上次提交超过这么久还没消费，就同步结算（后台标签页 rAF 不跑时的兜底）。
   *
   * ⚠️ 是 `getter` 转发到模块常量，**不是** `static readonly STALL_MS = 2000`：
   * 字段初始化器属于「类字段」，`node --experimental-strip-types` 只做类型擦除时
   * 会把它**静默丢掉**，于是运行期 `DeltaBuffer.STALL_MS` 是 undefined、
   * 兜底判断 `now - armedAt >= undefined` 永远为 false——A4 的兜底就悄悄失效了，
   * 而测试是在 Node 里跑的，必须能看见真值。模块常量没有这个问题。
   */
  static get STALL_MS(): number {
    return STALL_STALL_MS;
  }

  /** 收一段增量。**不返回任何东西**：结算由帧驱动 */
  push(piece: string): void {
    if (this.disposed || !piece) return;
    this.buf += piece;

    const now = (this.hooks.now ?? Date.now)();
    /*
     * ⚠️ 顺序：**先判断停顿，再看有没有排队的帧**。
     *
     * 「有排队的帧」正是停顿的症状（帧排了但迟迟不执行）。如果按
     * 「handle 非空就直接 return」先短路，后台标签页里 rAF 不跑的时候
     * 缓冲会一路堆到整个回答结束才交一次——兜底等于没写。
     * （这个顺序错误是 `tests/chat-sse.test.ts` 的 staleness 用例抓出来的。）
     */
    /*
     * 兜底判断用「**已经排队的这一帧是什么时候排的**」（`armedAt`），
     * 不是「上次提交是什么时候」。
     *
     * 为什么不能用 lastCommit：后台标签页里 rAF 的回调可能在很久之后才**迟到执行**，
     * 它一跑就把 lastCommit 刷新成「刚刚」，于是「这一帧已经卡了 3 秒」这个事实
     * 被抹掉了，缓冲会继续堆到下一次 rAF——恰恰是兜底要救的情况。
     * armedAt 记录的是「这一帧的承诺时间」，迟到执行不会改它。
     *
     * ⚠️ `armedAt = null` 必须在判断**之前**：兜底结算之后要立刻排一个新帧，
     * 而这时 handle 还是 null；如果 armedAt 留在旧值，下一次 push 会立刻
     * 再次判定「卡了」→ 每一段增量都同步结算，帧合并就失效了。
     */
    if (this.armedAt !== null && now - this.armedAt >= STALL_STALL_MS) {
      /*
       * 后台标签页 / rAF 被节流：这一帧指望不上了，**先结算已攒下的**再 return。
       * `armedAt = null` 必须在判断之后、结算之前：后面若还有增量进来，
       * 会因为 handle 仍非空而走不到这里（等 flush 或流结束统一结算）。
       */
      this.armedAt = null;
      this.commit();
      return;
    }
    // 已经有排队的帧：等它执行就够了（这一帧会把缓冲一次全交出去）
    if (this.handle !== null) return;

    this.armedAt = now;
    this.handle = this.hooks.schedule(() => {
      this.handle = null;
      this.armedAt = null;
      this.commit();
    });
  }

  /** 立刻结算缓冲区；没有东西就什么都不做（不会调 `onCommit("")`） */
  flush(): void {
    if (this.disposed) return;
    if (this.handle !== null) {
      this.hooks.cancel(this.handle);
      this.handle = null;
      this.armedAt = null;
    }
    this.commit();
  }

  /** 卸载 / 放弃：丢掉还没结算的增量，之后 `push` 全部无效 */
  dispose(): void {
    if (this.handle !== null) {
      this.hooks.cancel(this.handle);
      this.handle = null;
      this.armedAt = null;
    }
    this.disposed = true;
    this.buf = "";
  }

  /** 缓冲里还有没有没交出去的字（测试与调试用） */
  get pending(): number {
    return this.buf.length;
  }

  private commit(): void {
    const out = this.buf;
    this.buf = "";
    this.lastCommit = (this.hooks.now ?? Date.now)();
    if (out) this.hooks.onCommit(out);
  }
}

/* ------------------------------------------------------------------ */
/* 3.5 匀速播出（打字机效果）                                          */
/* ------------------------------------------------------------------ */

/**
 * 上游 SSE 实际上**不是逐 token 推的**（2026-12-05 用 Playwright 在线上实测）：
 *
 * ```
 * deepseek-v4-flash    → 1 个 chunk，整段一次性到达
 * deepseek-v4.1-flash  → 4 个 chunk，单个最大 17KB
 * kimi-k3              → 4 个 chunk，单个最大 11KB
 * glm-5.3              → 11 个 chunk，单个最大 35KB
 * ```
 *
 * 也就是说**上游 AIHubMix 是把完整回答按块打包发下来的**，不是真逐 token。
 * 前端再怎么合并 setState 也变不出逐字效果——数据本身就是「一坨一坨」的。
 *
 * 所以这一层做的是：**把已经收到的字按固定速度吐出去**，让用户看到连续的、
 * 一个字一个字长出来的效果，而不是一次蹦出一大段。
 *
 * ## 速度怎么定
 *
 * 目标不是「追平上游」，是「看着舒服」：中文阅读速度约 300–500 字/分钟
 * （≈8 字/秒），但流式时用户期待的是「快」。这里取**每帧吐出 `charsPerFrame`**，
 * 默认 3（60fps 下 ≈180 字/秒）。收到 17KB 的情况下几秒钟播完，
 * 看着是连续的，也不会慢到让人等。
 *
 * **自适应**：如果积压越来越多（上游一次给太多），就按积压量加码，
 * 保证不会出现「已经答完了还在慢慢打字」——积压超过 `CATCH_UP_THRESHOLD`
 * 时直接一次吐完剩余。这条是必须的：用户点「停止」或流结束时不能还在假播。
 *
 * ## 为什么和 DeltaBuffer 分开
 *
 * `DeltaBuffer` 解决的是「别让每个 chunk 都 setState」（性能）；
 * 这个解决的是「数据形状是块状的，要摊平」。（观感）。两件事，两个类。
 * 现实中这个类**套在** DeltaBuffer 外面用：DeltaBuffer.onCommit → TypewriterBuffer.push。
 */
export interface TypewriterHooks {
  /** 这一帧应该显示出来的**新曾**文字（空串不会调） */
  onTick: (piece: string) => void;
  /** 每帧吐出多少字。默认 `DEFAULT_CHARS_PER_FRAME` */
  charsPerFrame?: number;
  /** 积压超过这么多字就直接一次吐完（追平） */
  catchUpThreshold?: number;
  /** 取当前时间戳（毫秒）。默认 `Date.now`；测试里可注入 */
  now?: () => number;
  /** 帧调度（生产 = `requestAnimationFrame`） */
  schedule: (fn: () => void) => number;
  cancel: (handle: number) => void;
}

/**
 * 默认每帧吐多少字。
 *
 * 60fps 下 1 字/帧 ≈ 60 字/秒，比中文正常阅读速度（约 8 字/秒）快，
 * 但流式本来就要比阅读快一点，所以这个节奏看着是「连续的、能跟得上」的。
 *
 * 2026-12-05 用户反馈「出字太快了」：原来是 3 字/帧（≈180 字/秒），
 * 眼睛来不及跟，看着像「一下子全出来，只是分了几批」。降到 1。
 */
export const DEFAULT_CHARS_PER_FRAME = 1;

/**
 * 积压超过这么多字就加速吐（**不是**直接一次吐完）。
 *
 * 为什么要有：上游一次可能给 17KB（约 5000 汉字）。如果死守 1 字/帧，
 * 那要 80 多秒才播完——用户早读完了，界面还在慢慢敲。
 * 所以积压越多吐得越快，但**仍然保持逐字效果**（每帧仍然只加一小段）。
 *
 * 200 字：正常的回答（尤其中文）会自然累积到几十字，低于阈值时匀速；
 * 一旦上游一口气灌进来一大段就加速追上，不会让用户干等。
 */
export const DEFAULT_CATCH_UP_THRESHOLD = 200;

/**
 * 积压超过阈值后每帧吐多少字（加速档）。
 *
 * 6 字/帧 ≈ 360 字/秒：追得很快，但因为仍然按帧吐、每帧只加一点，
 * 视觉上还是连续的文字流，不是「啪一下全出来」。
 */
export const CATCH_UP_CHARS_PER_FRAME = 6;

export class TypewriterBuffer {
  /** 还没吐出去的字 */
  private queue = "";
  private handle: number | null = null;
  private disposed = false;
  private readonly hooks: TypewriterHooks;

  constructor(hooks: TypewriterHooks) {
    this.hooks = hooks;
  }

  /** 收到一批新字（来自 DeltaBuffer 的 onCommit） */
  push(text: string): void {
    if (this.disposed || !text) return;
    this.queue += text;

    /*
     * 积压超过阈值 → **加速但不是一次吐完**（2026-12-05 改）。
     *
     * 原来这里是 `emitAll()` 直接全吐，所以上游一发 17KB 就整段蹦出来——
     * 用户看到的「一下子全爆」有一半是这里造成的。
     * 现在改成：仍然逐帧吐，只是每帧多吐几个字（见 `tick()`），
     * 保持打字机观感的同时不会让用户等太久。
     */
    this.arm();
  }

  /** 立刻吐完剩余并停表（流结束 / 点停止时调） */
  flush(): void {
    if (this.disposed) return;
    this.cancelFrame();
    this.emitAll();
  }

  /**
   * 已排队但还没执行的帧回调（内部 tick 用）。
   *
   * ⚠️ 不能只靠 `cancel()` 就认为帧没了：`cancelAnimationFrame` 在浏览器里可靠，
   * 但**取消接口本身可能不生效**（测试替身、某些 polyfill），那时帧还会来。
   * 所以 `tick()` 自己再查一次「队列空不空」——空就什么都不做。
   * 这条是被 `tests/chat-sse.test.ts` 的 flush 用例逼出来的。
   */
  private tickGuard(): boolean {
    return !this.disposed && this.queue.length > 0;
  }

  /** 放弃：还没吐的字全部丢掉（卸载时用，避免 setState 到已卸载组件） */
  dispose(): void {
    this.cancelFrame();
    this.disposed = true;
    this.queue = "";
  }

  /** 还有多少字没吐（测试 / 调试用） */
  get pending(): number {
    return this.queue.length;
  }

  private arm(): void {
    if (this.handle !== null || this.disposed) return;
    this.handle = this.hooks.schedule(() => {
      this.handle = null;
      this.tick();
    });
  }

  private cancelFrame(): void {
    if (this.handle !== null) {
      this.hooks.cancel(this.handle);
      this.handle = null;
    }
  }

  private tick(): void {
    // 见 tickGuard 的注释：不信任「取消一定生效」，队列空就当这一帧作废
    if (!this.tickGuard()) return;

    /*
     * 按积压量选档位：正常匀速，积压多了加速（**始终逐帧、逐字**）。
     *
     * 这里刻意不再「超过阈值一次吐完」：那样上游一大块回来就整段蹦出来，
     * 正是用户反馈的「出字太快 / 一下子全出来」。
     */
    const threshold = this.hooks.catchUpThreshold ?? DEFAULT_CATCH_UP_THRESHOLD;
    const perFrame =
      this.queue.length > threshold
        ? CATCH_UP_CHARS_PER_FRAME
        : (this.hooks.charsPerFrame ?? DEFAULT_CHARS_PER_FRAME);
    const n = Math.min(perFrame, this.queue.length);
    // 按**码点**切，不按 UTF-16 码元切：否则 emoji / 生僻字会被劈成半个，
    // 显示成 �。和 chatLimits 的 chatTitleFrom 用的是同一套处理。
    const chars = Array.from(this.queue);
    const piece = chars.slice(0, n).join("");
    this.queue = chars.slice(n).join("");
    if (piece) this.hooks.onTick(piece);
    // 还有剩余就继续排下一帧
    if (this.queue) this.arm();
  }

  private emitAll(): void {
    if (!this.queue) return;
    const rest = this.queue;
    this.queue = "";
    this.hooks.onTick(rest);
  }
}

/* ------------------------------------------------------------------ */
/* 4. SSE 解析                                                         */
/* ------------------------------------------------------------------ */

/**
 * 一行 `data:` 解析出来的结果。
 *
 *   - `{ kind: "text", text }` —— 有内容增量，追加到气泡里；
 *   - `null` —— 这一行不用管（`[DONE]`、空行、注释、没内容的帧、解析失败的帧）。
 *
 * **解析失败返回 null 而不是抛**：单个坏帧不该让整段回答作废，
 * 上游偶尔会在流里混进一行我们看不懂的东西（新字段、心跳注释）。
 */
export type SSEDelta = { text: string } | null;

/**
 * 从一帧 JSON 里取纯文本增量。
 *
 * 同时认三种形状，**只为「上游换了家」时还能用**，不是为了支持多模态：
 *   1. OpenAI / 兼容层：`choices[0].delta.content`（正常情况就是这个）；
 *   2. Anthropic 风格：`delta.text`（`content_block_delta` 事件）；
 *   3. 少数上游把最后一段放在 `choices[0].text`（补全接口的老形状）。
 *
 * 三处都**只接受 string**：如果 `content` 是数组（多模态），这里直接当没有——
 * 不拼、不降级、不显示占位。本阶段拿到的必须是纯文本。
 */
export function textFromChunk(obj: unknown): string {
  if (typeof obj !== "object" || obj === null) return "";
  const o = obj as Record<string, unknown>;

  const pick = (v: unknown): string => (typeof v === "string" ? v : "");

  // ① OpenAI 系
  const choices = o.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0];
    if (typeof first === "object" && first !== null) {
      const c = first as Record<string, unknown>;
      const delta = c.delta;
      if (typeof delta === "object" && delta !== null) {
        const t = pick((delta as Record<string, unknown>).content);
        if (t) return t;
      }
      // ③ 补全接口的老形状
      const t2 = pick(c.text);
      if (t2) return t2;
    }
  }

  // ② Anthropic 系
  const delta = o.delta;
  if (typeof delta === "object" && delta !== null) {
    const t = pick((delta as Record<string, unknown>).text);
    if (t) return t;
  }

  return "";
}

/**
 * 解析**一行** SSE。行首的 `data:` 之后才是 JSON。
 *
 * 为什么不处理 `event:` / `id:` / `retry:`：我们只需要正文，
 * 而正文只在 `data:` 行里；不处理就少一处会写错的状态机。
 *
 * ⚠️ 2026-12-06：这里的返回值仍然是「正文增量或 null」，**进度帧会被丢掉**。
 * 需要进度的调用方用下面的 `parseSSEFrame`（保留完整信息）。
 * 保持 `parseSSELine` 的旧语义是为了不破坏已有调用点和测试。
 */
export function parseSSELine(line: string): SSEDelta {
  const d = parseSSEFrame(line);
  return d && d.type === "delta" ? { text: d.text } : null;
}

/**
 * 一帧 SSE 的完整解读（2026-12-06）。
 *
 * 服务端在联网搜索时会在正文之前插进度帧：
 * ```
 * data: {"x_relay":{"status":"searching","round":1}}
 * ```
 * 这一帧没有 `choices`，老的 `parseSSELine` 会把它当「无正文」丢掉——
 * 对老调用点是安全的行为，但前端需要它来显示「正在联网搜索中」。
 */
export type SSEFrame =
  | { type: "delta"; text: string }
  | { type: "progress"; status: string; round: number };

/**
 * 解析一行 SSE，返回完整含义（正文增量 / 进度 / null）。
 *
 * `null` 表示这一行不用管：空行、心跳、`[DONE]`、注释、解析失败。
 */
export function parseSSEFrame(line: string): SSEFrame | null {
  // 去掉行尾的 \r（有些上游用 CRLF）
  const s = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (!s.startsWith("data:")) return null;

  const payload = s.slice(5).trim();
  // 空 payload 是心跳（SSE 里 `data:` 单独一行就是发一个空事件），忽略
  if (!payload) return null;
  // 流结束标记
  if (payload === "[DONE]") return null;

  let obj: unknown;
  try {
    obj = JSON.parse(payload);
  } catch {
    return null;
  }

  /*
   * 先看进度帧：它没有 `choices`，如果直接走 textFromChunk 会得到空串，
   * 于是「有没有正文」和「是不是进度」就分不出来了。
   */
  const progress = progressFromChunk(obj);
  if (progress) return progress;

  const text = textFromChunk(obj);
  return text ? { type: "delta", text } : null;
}

/**
 * 从一帧 JSON 里取进度信息（服务端 `x_relay` 字段）。
 *
 * 字段形状见 `api/chat/route.ts` 的 `sseProgressFrame`：
 * `{ x_relay: { status: "searching" | "thinking", round: number } }`。
 *
 * 认不出的形状一律当「不是进度帧」，不让它影响正文解析——
 * 服务端以后换个字段名，最多是**没有进度提示**，不会把回答弄坏。
 */
export function progressFromChunk(obj: unknown): { type: "progress"; status: string; round: number } | null {
  if (typeof obj !== "object" || obj === null) return null;
  const x = (obj as Record<string, unknown>).x_relay;
  if (typeof x !== "object" || x === null) return null;
  const o = x as Record<string, unknown>;
  const status = typeof o.status === "string" ? o.status : "";
  if (!status) return null;
  const round = typeof o.round === "number" && Number.isFinite(o.round) ? o.round : 0;
  return { type: "progress", status, round };
}

/**
 * 把进度状态翻译成给人看的一句话。
 *
 * **文案集中在这里**（不是在组件里），因为服务端加新状态时只需要改这一处，
 * 而且能被测试直接钉住。
 */
export function progressText(status: string, round: number): string {
  switch (status) {
    case "searching":
      return round > 1 ? `正在联网搜索中（第 ${round} 轮）…` : "正在联网搜索中…";
    case "thinking":
      return "正在整理搜索结果…";
    default:
      // 服务端将来加了状态而前端还没跟上：给一句不撒谎的通用文案
      return "正在处理…";
  }
}

/**
 * 按行切分的增量解析器。**跨 chunk 的半行由它保管**，这是手写 SSE 最容易漏的地方：
 * 一个 `data: {...}` 完全可能被 TCP / HTTP chunk 从中间切开，
 * 直接对每个 chunk 按行 split 会丢掉被切开的那一帧。
 *
 * 用法：把读到的每个 chunk 喂给 `push()`，它会回一串增量；
 * 流结束时再调一次 `flush()` 收尾（最后一帧可能没有换行符）。
 */
export class SSELineParser {
  private buf = "";
  /**
   * 进度帧回调（2026-12-06）。
   *
   * 设了它，进度帧会被交出去（`onProgress`），正文照旧从 `push()` 返回值里拿。
   * 不设就什么都不做——**保持旧调用点零改动**，进度是可选能力。
   *
   * ⚠️ 不用构造函数参数属性（`constructor(private readonly onProgress?)`）：
   * `node --experimental-strip-types` 是 strip-only 模式，**不支持那个语法**，
   * 整个测试文件会加载失败（2026-12-06 踩过）。必须显式声明字段再赋值。
   */
  private readonly onProgress?: (status: string, round: number) => void;

  constructor(onProgress?: (status: string, round: number) => void) {
    this.onProgress = onProgress;
  }

  /** 喂一段文本，回来这次的增量（可能 0 到多段） */
  push(chunk: string): string[] {
    this.buf += chunk;
    const out: string[] = [];

    // 统一按 \n 切；\r 在 parseSSEFrame 里去掉。
    // 最后一个元素是「还没收到换行的半行」，留到下次。
    const lines = this.buf.split("\n");
    this.buf = lines.pop() ?? "";

    for (const line of lines) {
      this.takeLine(line, out);
    }
    return out;
  }

  /** 流结束：把缓冲区里最后半行也处理掉 */
  flush(): string[] {
    const rest = this.buf;
    this.buf = "";
    const out: string[] = [];
    if (rest.trim()) this.takeLine(rest, out);
    return out;
  }

  /**
   * 处理一行：正文进 `out`，进度走回调。
   *
   * 抽出来是为了让 `push()` 和 `flush()` 走**完全同一条**解析路径——
   * 以前两处各写一遍 `parseSSELine`，加进度后如果只改一处，
   * 最后一帧（没有换行）的进度就会丢。
   */
  private takeLine(line: string, out: string[]): void {
    const frame = parseSSEFrame(line);
    if (!frame) return;
    if (frame.type === "delta") {
      out.push(frame.text);
    } else {
      this.onProgress?.(frame.status, frame.round);
    }
  }
}

/* ------------------------------------------------------------------ */
/* 5. 错误分支                                                         */
/* ------------------------------------------------------------------ */

/** 接口约定的错误体：`{ error: 稳定标识, detail: 给用户看的中文 }` */
export interface ApiErrorBody {
  error?: string;
  detail?: string;
}

/**
 * 一次失败的判定结果。
 *
 *   - `kind: "login"` —— 401，跳登录页，不提示；
 *   - `kind: "quota"` —— 402，额度用完。**`text` 照抄响应里的 `detail`**，
 *     下面再补一个去 `/orders` 的入口（`needOrders`）；
 *   - `kind: "closed"` —— 503，网页对话未开放（名单为空 / 上游密钥没配）；
 *   - `kind: "error"` —— 其它，`text` 是可以直接显示的一句话。
 */
export type ChatFailure =
  | { kind: "login" }
  | { kind: "quota"; text: string; needOrders: true }
  | { kind: "closed"; text: string }
  | { kind: "error"; text: string };

/**
 * 把「状态码 + 错误体」翻译成一句话。
 *
 * 对照表（后端 `api/chat/route.ts` + `guard.ts` + `forward.ts`）：
 *
 *   | 状态 | error                       | 给用户的话                       |
 *   |------|-----------------------------|----------------------------------|
 *   | 401  | （未登录）                  | 跳 /login                        |
 *   | 403  | （请求来源不被接受）        | 请求来源异常，请刷新页面重试     |
 *   | 400  | model not allowed           | 该模型不在试点范围内             |
 *   | 400  | unsupported content         | 当前只支持纯文本输入             |
 *   | 400  | unsupported feature         | 当前不支持联网搜索等功能         |
 *   | 400  | unsupported role            | 消息格式异常（内部 bug）         |
 *   | 400  | invalid body/model/messages | 请求格式异常                     |
 *   | 402  | usage limit exceeded 等     | **照抄 detail** + 去充值         |
 *   | 429  | too many requests           | 照抄 detail（带剩余秒数）        |
 *   | 503  | （白名单为空 / 上游未配）   | 网页对话暂未开放                 |
 *
 * 402 **不写死文案**：`forward.ts` 里 402 有三种（没分配额度 / 已用完 / 额度状态读不到），
 * 各自把金额都算进 `detail` 里了，前端抄一遍只会抄歪，所以直接显示后端那句。
 * 只有后端没给 `detail` 时才退回一句兜底。
 */
export function describeFailure(status: number, body: ApiErrorBody | null): ChatFailure {
  if (status === 401) return { kind: "login" };

  const code = typeof body?.error === "string" ? body.error : "";
  const detail = typeof body?.detail === "string" ? body.detail.trim() : "";

  if (status === 403) {
    return { kind: "error", text: "请求来源异常，请刷新页面重试" };
  }

  if (status === 402) {
    return {
      kind: "quota",
      // 照抄后端：那句话里带着已用 / 限额的具体金额
      text: detail || "额度用完了，去充值后自动恢复",
      needOrders: true,
    };
  }

  if (status === 503) {
    return { kind: "closed", text: detail || "网页对话暂未开放" };
  }

  if (code === "model not allowed") {
    return { kind: "error", text: "该模型不在试点范围内" };
  }
  /*
   * 2026-12-06 更新：图片和联网都已经开了，这两句老文案会**对用户说谎**。
   *
   * 现在 `unsupported content` 只会在**图片形状 / 格式 / 张数 / 体积**不合格时出现
   * （guard.ts 的 checkContent），所以文案要说清是图片的问题；
   * `unsupported feature` 只会在**调用方自带 tools / search 字段**时出现
   * （联网走的是服务端注入，前端不该带这些字段），属于请求被篡改。
   *
   * 后端的 `detail` 里已经有更具体的中文（例如「单张图片不能超过 4 MB」），
   * **优先照抄 detail**，这里的文字只做兜底。
   */
  if (code === "unsupported content") {
    return { kind: "error", text: detail || "图片格式不支持，请换一张（支持 PNG / JPEG / WebP / GIF，单张不超过 4 MB）" };
  }
  if (code === "unsupported feature") {
    return { kind: "error", text: detail || "请求里有不被接受的字段，请刷新页面后重试" };
  }
  if (code === "unsupported role") {
    return { kind: "error", text: "消息格式异常" };
  }
  if (code === "invalid body" || code === "invalid model" || code === "invalid messages") {
    return { kind: "error", text: "请求格式异常" };
  }

  // 429 限流：带上后端算好的「N 秒后再试」
  if (status === 429) {
    return { kind: "error", text: detail || "请求太频繁，稍后再试" };
  }

  // 剩下的（500 / 502 / 上游自己回的错误）：后端给了中文就用它的，
  // 没有就报状态码，别让用户对着一片空白发呆。
  return { kind: "error", text: detail || `请求失败（HTTP ${status}）` };
}

/**
 * 非流式 JSON 响应里取正文。
 *
 * 正常情况是 OpenAI 的 `choices[0].message.content`；顺带认 Anthropic 的
 * `content: [{type:"text", text}]`。**只接受 string**，数组一律不拼。
 * 取不到就返回空串，由调用方判断「回答是空的」。
 */
export function textFromCompletionJson(obj: unknown): string {
  if (typeof obj !== "object" || obj === null) return "";
  const o = obj as Record<string, unknown>;

  const choices = o.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0];
    if (typeof first === "object" && first !== null) {
      const msg = (first as Record<string, unknown>).message;
      if (typeof msg === "object" && msg !== null) {
        const c = (msg as Record<string, unknown>).content;
        if (typeof c === "string") return c;
      }
      const t = (first as Record<string, unknown>).text;
      if (typeof t === "string") return t;
    }
  }

  const content = o.content;
  if (Array.isArray(content)) {
    let out = "";
    for (const block of content) {
      if (typeof block === "object" && block !== null) {
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string") out += b.text;
      }
    }
    return out;
  }

  return "";
}

/* ------------------------------------------------------------------ */
/* 6. 会话存储的辅助（契约 3.x）                                       */
/* ------------------------------------------------------------------ */

/**
 * 解析响应头 `x-chat-id`（契约 3.5）。
 *
 * 规则：
 *   - 缺头 / 空串 → `null`（= **这一轮没存上**，前端据此提示「刷新后会消失」）；
 *   - 不是正整数 → `null`（同理当没存上，但别把脏字符串塞进状态里）；
 *   - `> Number.MAX_SAFE_INTEGER` → `null`（bigserial 不会到这个量级，
 *     真到了说明这个头不可信）。
 *
 * ⚠️ 这个值**只当 id 用**，绝不拼进 DOM 文本或 HTML。
 */
export function parseChatIdHeader(raw: string | null | undefined): number | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

/**
 * 解析响应头 `x-chat-truncated`：被裁掉的历史条数。
 *
 * 缺头 / 空串 / 不是数字 → `0`（契约：`0` 或省略 = 没裁）。
 * 负数同样归 0；超大的数字原样返回（界面只显示「N 条」，不做运算）。
 */
export function parseTruncatedHeader(raw: string | null | undefined): number {
  if (typeof raw !== "string") return 0;
  const s = raw.trim();
  if (!/^\d+$/.test(s)) return 0;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/**
 * 把库里读回来的消息（`GET /api/me/chats/[id]`）洗成前端认识的形状。
 *
 * 只认 `user` / `assistant` 两种角色：
 *   - **`system` 不显示**：它是拼给上游的人格 / 规则，不是用户和 AI 的对话；
 *   - `content` 必须是 string，其它（数组、null、对象）一律丢——
 *     发给上游时 `guard.ts` 会因为类型不对直接 400，留在界面上只会变成一个空气泡；
 *   - 空内容的条目也丢（历史上失败轮次可能留下过空 assistant）。
 *
 * 不做条数截断：**显示的是全部历史，发给上游的才是裁过的**。
 * 裁多少由服务端按 `chatLimits` 决定，并通过 `x-chat-truncated` 告诉前端。
 *
 * ## 图片（2026-12-06，R2）
 *
 * 库里每行现在可能带 `images`（契约 1.1 的形状：`[{key,mime,bytes}]`，老数据是 null）。
 * 这里把它洗成 `ChatMessage.imageRefs`——**不能原样透传成 `images`**：那个字段的语义是
 * data URI（见 `ChatMessage.images`），把 key 混进去等于让 `<img src="u1/c7/x.jpg">`
 * 去请求一个相对路径，页面上只会是一张裂图。
 *
 * 洗的规则是**宁可少显示，也不能让不可信数据拼进 URL**：
 *   - `key` 必须是非空字符串（它是 `/api/img/` 后面那一段，脏值就是拿脏数据拼路径）；
 *   - `mime` / `bytes` 类型不对时给安全默认值（`""` / `0`）而不是丢掉整张图：
 *     这两个字段只用于展示，拿不到不影响显示，没必要为此少一张图。
 */
export function normalizeStoredMessages(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatMessage[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const m = item as Record<string, unknown>;
    const role = m.role;
    const content = m.content;
    if (role !== "user" && role !== "assistant") continue;
    if (typeof content !== "string" || content === "") continue;
    const msg: ChatMessage = { role, content };
    // 图片只可能挂在用户消息上（契约 1.3）；assistant 行即使带着也一律忽略
    if (role === "user") {
      const refs = normalizeImageRefs(m.images);
      if (refs.length > 0) msg.imageRefs = refs;
    }
    out.push(msg);
  }
  return out;
}

/**
 * 把库里的 `images` 列洗成 `ImageRef[]`。
 *
 * 不是数组 / 全都不合法 → 空数组（调用方据此决定 `imageRefs` 挂不挂），
 * **不抛异常**：一条脏数据不该让整个会话打不开。
 *
 * 单个坏项**逐项丢**：4 张图里坏 1 张，剩下 3 张照显示——
 * 这和契约第四节「取回历史图失败跳过那张」是同一个口径。
 */
function normalizeImageRefs(raw: unknown): ImageRef[] {
  if (!Array.isArray(raw)) return [];
  const out: ImageRef[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const o = item as Record<string, unknown>;
    if (typeof o.key !== "string" || o.key.trim() === "") continue;
    out.push({
      key: o.key,
      mime: typeof o.mime === "string" ? o.mime : "",
      bytes: typeof o.bytes === "number" && Number.isFinite(o.bytes) && o.bytes > 0 ? o.bytes : 0,
    });
  }
  return out;
}

/**
 * 给一条消息拍「这一轮上下文」快照，用来算发出的 payload。
 *
 * 为什么单独一个函数：**发出去的消息列表必须和界面上显示的有确定的对应关系**，
 * 中间不能夹着空气泡（正在流式的最后一条）、也不能夹着被丢弃的错误占位。
 * 调用方传入「用户那句 + 之前完整的对话」时，这里只做清洗和长度上限，
 * 不做裁剪（裁剪是服务端 `trimHistory` 的事，前端不能自己裁——
 * 前端裁了就没法告诉用户「被裁了 N 条」）。
 *
 * ## ⚠️ 前端**不发** system（2026-12-05 定）
 *
 * 默认 system prompt 由**服务端 `/api/chat` 注入**（常量在 `src/lib/chatLimits.ts`，
 * 注入顺序在 `trimHistory` 之前，`sent_payload` 里也会包含它）。前端这里
 * **主动剔掉所有 system**，理由有三：
 *   1. 双份：前端塞一条、服务端再判断「已经有了就不加」——看着没问题，
 *      但两处的文案一旦不同步，线上行为就会随「谁先到」而变；
 *   2. 不可信：system 是「AI 的人格 / 规则」，必须由服务端决定，不能让浏览器端拼；
 *   3. 界面上用户也从来看不到 system（`normalizeStoredMessages` 同样把它滤掉）。
 *
 * 单条超过 `MAX_CONTENT_CHARS` 的**保留**（那是用户真发出去的东西，
 * 截了会让这一轮的上下文和账单对不上；长度在输入框那里先拦）。
 *
 * ## 历史图片（2026-12-06 更正）
 *
 * 历史消息上的两种图片字段**都原样带出去**，但**只有 `images` 会被拼成真的
 * `image_url` 块**（在 `api.ts` 的 sendMessage 里做）：
 *
 *   - `images`（data URI）：**只在「同一个页面会话」里成立**。用户上一轮在**当前页面**
 *     发了图、紧接着追问「这张图里还有什么」时，上游必须还能看到那张图，
 *     否则会答非所问——这一半是这里保住的。
 *   - `imageRefs`（R2 key）：**刷新 / 从侧边栏重新打开之后**，页面手里的历史只有 key，
 *     没有字节。前端**不自己去取**（那等于把「取哪张、取几张」的上下文逻辑搬到浏览器），
 *     只管把 key 带给服务端，由 `/api/chat` 在 `forward()` 之前从 R2 取回、重新拼成
 *     `image_url`（契约 3.3 第 4 条）。
 *
 * ⚠️ **以前这里写着「历史里的图片要一起带上」——那句只在当前页面内存里成立**：
 * 重新打开后 `images` 早被 `normalizeStoredMessages` 洗成 `imageRefs` 了
 * （库里根本没有 data URI）。看着像全量带上、实际一张都没带，正是
 * 「追问历史图片模型一问三不知」的根因（TECH-DEBT H0）。
 */
export function buildOutgoing(history: ChatMessage[], text: string): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of history) {
    if (m.role === "system") continue;
    if (typeof m.content !== "string" || m.content === "") continue;
    const item: ChatMessage = { role: m.role, content: m.content };
    if (m.role === "user") {
      /*
       * 「只发一张图不写字」是合法用法：后端 `userTextForDb()` 会写一个空格
       * （2026-12-06 起不再写「[N 张图片]」，那行字已经不在界面上显示了）。
       * 所以这里的 `content` 不会是空串。
       * 真遇到空串（老数据 / 脏数据）时上面的 `continue` 会把整条消息连同图一起丢掉——
       * 那条路径现在走不到了，保留判断是因为「空 content」本身仍然不合法。
       */
      // images 优先（契约 1.3「万一同时有值，images 优先」）
      if (m.images && m.images.length > 0) item.images = m.images;
      else if (m.imageRefs && m.imageRefs.length > 0) item.imageRefs = m.imageRefs;
    }
    out.push(item);
  }
  out.push({ role: "user", content: text });
  return out;
}

/**
 * 侧边栏列表项的标题：库里可能没有标题（`title` 为 null / 空串）。
 *
 * 兜底**不自己截字符**，而是走 `chatLimits.chatTitleFrom`（同一套宽度规则，
 * 免得侧边栏里一个标题长得能撑破一行）。
 */
export function displayTitle(title: unknown, fallback = "新对话"): string {
  if (typeof title !== "string") return fallback;
  const t = title.trim();
  if (!t) return fallback;
  return chatTitleFrom(t);
}
