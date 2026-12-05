/**
 * `/api/chat` 的**纯函数闸门**：CSRF（同源校验）+ 请求体校验。
 *
 * ## 为什么单独拆一个文件
 *
 * 这两个东西是整个网页对话入口**唯一新增的安全面**（Cookie 鉴权 + 用户可控 JSON），
 * 但它们又完全不需要 Next / 数据库 / 网络——只吃 headers 和一个已经解析好的 JSON。
 * 放在 `route.ts` 里就没法纯 Node 直接测（`route.ts` 顶层 import 了 `next/server`、
 * `forward()`、`session`，一 import 就牵扯整条链）。
 *
 * 所以：`route.ts` 只做「取 → 判 → 转发」，判断本身全在这里，`tests/api-chat-guard.test.ts`
 * 逐个分支钉住。**改这里的任何一条拒绝规则，都必须同时加测试。**
 *
 * ## 第一阶段范围（2026-12-05 用户明确）
 *
 * **只做纯文本聊天。不做联网搜索、不做图片 / 多模态。**
 *
 * 关键约定：**主动拒绝，不透传给上游让它自己报错。**
 * 「透传给上游」看起来省事，实际上是三个问题：
 *   1. 上游的错误文案对普通用户不友好（`invalid content type` 之类）；
 *   2. 这类请求在**上游报错之前**就已经进了 `forward()` 的记账路径，
 *      等于用户每试一次就多一条调用记录、多一次读库；
 *   3. 联网工具会带来**额外上游计费和不可控延迟**，试点期成本必须可控。
 *
 * ## 依赖方向
 *
 * 本文件**只依赖 node 内置**（其实是零依赖）。不要 import `next/server`、
 * 不要 import `@/lib/*` 里任何碰库的模块——它要能被测试直接 import。
 */

/* ------------------------------------------------------------------ */
/* 1. CSRF：同源校验                                                   */
/* ------------------------------------------------------------------ */

/** 一次同源校验的结果。`ok:false` 一律 403，`reason` 只进日志 / 测试，不回给前端 */
export type OriginCheck =
  | { ok: true; via: "origin" | "referer" | "sec-fetch-site" }
  | { ok: false; reason: string };

/** 只取需要的几个头，避免把 `Headers` 的具体实现绑进来（测试也好造） */
export type HeaderSource = {
  get(name: string): string | null;
};

/**
 * 请求自己的「本站」host 是什么。
 *
 * **只认 `host`，不认 `x-forwarded-host`**（2026-12-05 对抗复核后改）。
 *
 * 为什么改（P1-3）：原来写的是 `x-forwarded-host` 优先，理由是「前置代理改写过
 * Host 时 x-forwarded-host 才是浏览器地址栏里的那个」。但那带来了一个隐患——
 * `Origin` 的 host 要和 `self` 相等才放行，**让 `self` 变得可控就等于让这一道失效**。
 * 复核实测：当前**不可利用**（跨站的 `Origin` 由浏览器写死，要让 `x-forwarded-host`
 * 匹配上就得让它等于 Origin 里的域名，而设自定义头会触发 CORS 预检、`/api/chat`
 * 又没有任何 CORS 响应头，预检失败、真请求发不出去）；但这只是**恰好**被
 * 「没有 CORS 头」保住的——哪天有人给 `/api/chat` 加上 CORS（比如做第三方嵌入），
 * 立刻变成可绕过的 CSRF。
 *
 * 改用 `host` 的理由：
 *   1. 浏览器发起同源请求时 `Host` 就是地址栏域名，`Origin` 也由浏览器按它生成，
 *      两者天然一致——这正是我们要判的东西；
 *   2. `Host` 是**受保护头**，浏览器页面里的脚本改不了它；
 *   3. Vercel 会把 `Host` 设成用户访问的真实域名，`clientIp.ts` 的「可信 IP」
 *      那套才需要处理 CF 注入，**host 没有这个问题**。
 *
 * 如果将来真的出现「前置代理改写了 Host」的部署（当前没有），
 * 正确的做法是照 `clientIp.ts` 那样：**只在 `x-relay-origin-key` 与库里
 * `origin_verify_key` 一致时才信 `x-forwarded-host`**——而不是无条件优先。
 *
 * **不用绝对 URL 里的 host 兜底**：在 Route Handler 里 `req.url` 的 host
 * 未必等于浏览器访问的 host，拿它比会误判。
 */
export function requestHost(headers: HeaderSource): string {
  const raw = headers.get("host") ?? "";
  return raw.split(",")[0]!.trim().toLowerCase();
}

/** 从 `Origin` / `Referer` 里取 host。取不出来（格式不对 / `null` / 空串）返回 null */
function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  const s = url.trim();
  // `Origin: null`（sandbox iframe / file: 页面）明确取不出 host —— 当成「没有」
  if (!s || s === "null") return null;
  try {
    const host = new URL(s).host.trim().toLowerCase();
    return host || null;
  } catch {
    return null;
  }
}

/**
 * CSRF 第一道：**校验 Origin（退到 Referer，再退到 Sec-Fetch-Site），必须是本站**。
 *
 * 为什么必要：`/api/chat` 的鉴权是 Cookie，而会话 Cookie 是 `SameSite=Lax`
 * （`src/lib/auth.ts:201`，序列化在 `:213`）。Lax 只挡跨站的 POST，
 * **挡不住同站子域、浏览器插件、以及被注入的页面**，所以 Origin 校验仍然必做。
 *
 * 三道按顺序，**任一条能判定就按它判，判定不了才往下走**：
 *
 *   1. `Origin`：有值就必须 host 完全相同——连协议都不再放宽（不比 http/https，
 *      只比 host，因为本地调试 / 前置代理改写协议的情况很常见，而
 *      「协议对不对」对 CSRF 没有意义：攻击者控不了 Host）。
 *      `Origin: null` 视为**判定不了**（浏览器从沙箱 iframe 发出来就是这个），
 *      继续看 Referer，而不是直接放行。
 *   2. `Referer`：同上，比 host。
 *   3. `Sec-Fetch-Site: same-origin` / `none`（`none` = 地址栏直接输入，同样是本站发起）。
 *      `cross-site` / `same-site` 一律拒——`same-site` 正是 Lax 挡不住的子域攻击。
 *
 * **三者都没有 → 403（fail-closed）**：
 * 正常浏览器发任何 POST 都会带 `Origin`（跨源）或 `Referer`（同源 GET 才可能没有）；
 * 三者全无说明它根本不是浏览器。而 `/api/chat` **只服务站内页面**——
 * 非浏览器客户端应该走 `/v1/*` + `sk-oly-*` 密钥那条正式 API 通道，
 * 不该从这个「免密钥」的口子进来（它没有密钥，也就没有可以吊销的东西）。
 *
 * 没有新增环境变量（比如 `SITE_URL`）：拿请求自己的 Host 比对，
 * 天然适配自定义域名、预览域名、本地调试，也不会多一个「忘配就全站不能聊天」的坑。
 *
 * ⚠️ 已知边界：同时伪造 `Host` / `x-forwarded-host` 的请求能通过这一道。
 * 但能伪造 Host 的只有前置代理，普通浏览器页面伪造不了（`Host` 是受保护头）。
 * 这一道要挡的是**浏览器被别的站诱导发请求**，不是「攻击者自己写脚本」——
 * 后者本来就得先拿到会话 Cookie（HttpOnly，脚本读不到）。
 */
export function checkOrigin(headers: HeaderSource): OriginCheck {
  const self = requestHost(headers);
  if (!self) return { ok: false, reason: "无法确定本站 host（缺 Host / x-forwarded-host）" };

  const originHost = hostOf(headers.get("origin"));
  if (originHost) {
    return originHost === self
      ? { ok: true, via: "origin" }
      : { ok: false, reason: `Origin 不是本站：${originHost} ≠ ${self}` };
  }

  const refererHost = hostOf(headers.get("referer"));
  if (refererHost) {
    return refererHost === self
      ? { ok: true, via: "referer" }
      : { ok: false, reason: `Referer 不是本站：${refererHost} ≠ ${self}` };
  }

  const sfs = (headers.get("sec-fetch-site") ?? "").trim().toLowerCase();
  if (sfs) {
    // same-origin：同源页面发起；none：地址栏 / 书签直接打开（用户主动）
    return sfs === "same-origin" || sfs === "none"
      ? { ok: true, via: "sec-fetch-site" }
      : { ok: false, reason: `Sec-Fetch-Site 不是同源：${sfs}` };
  }

  return {
    ok: false,
    reason: "Origin / Referer / Sec-Fetch-Site 三者都没有（非浏览器客户端，应走 /v1 + 密钥）",
  };
}

/* ------------------------------------------------------------------ */
/* 2. 请求体校验（纯文本专用）                                          */
/* ------------------------------------------------------------------ */

/**
 * 校验失败的结果。`status` 让 `route.ts` 直接用，不再二次判断；
 * `error` 是稳定标识（前端可以按它做逻辑），`detail` 是给用户看的中文。
 */
export interface ChatBodyError {
  ok: false;
  status: 400;
  error: string;
  detail: string;
}

export type ChatBodyCheck =
  | {
      ok: true;
      body: Record<string, unknown>;
      model: string;
      /**
       * 这一轮要落进哪个会话（2026-12-05 新增，`docs/CHAT-V2-CONTRACT.md` 3.5）。
       *
       *   - `null`：请求体没带 `chatId`（或带了 null）→ **新建一个会话**
       *     （第一轮就是这种：前端还没有 id 可用，要靠响应头 `x-chat-id` 拿回来）；
       *   - 正整数：追加到这个会话。**这里不做归属校验**——
       *     「这个会话是不是这个人的」由 `chatStore` 用 `user_id` 在查询里判
       *     （见 chatStore.ts 文件头铁律 1）。guard 只负责形状。
       *   - 形状不对（0 / 负数 / 小数 / 字符串 / 布尔）→ 走 `ChatBodyError` 400，
       *     不在这里静默当成 null：静默会让「前端传错了 id」表现成
       *     「凭空多出一个新会话」，用户会以为历史丢了。
       */
      chatId: number | null;
    }
  | ChatBodyError;

/** 第一阶段允许的角色。`tool` / `function` 说明前端在发工具调用，本阶段不支持 */
export const ALLOWED_ROLES = ["user", "assistant", "system"] as const;

/**
 * 顶层**出现就拒**的字段：第一阶段不做联网搜索。
 *
 * 为什么是「出现就拒」而不是「值为真才拒」：
 * `tools: []` / `search: false` 看起来无害，但只要以后有人加了「看这个字段就开功能」
 * 的 code path，这些「空值」就是现成的绕过口子。宁可严格：
 * **字段在场 = 前端以为这里有这个功能 = 拒绝**，让前端尽早发现不对劲。
 *
 * 用 `in` 而不是 `body[k] !== undefined`：JSON 里 `"tools": undefined`
 * 不可能出现（`JSON.parse` 会报错），但 `"tools": null` 会出现，
 * `in` 对 `null` 也返回 true，正好是我们要的「在场即拒」。
 */
export const FORBIDDEN_TOP_LEVEL_FIELDS = [
  "tools",
  "search",
  "web_search",
  "enable_search",
  "extra_body",
] as const;

function fail(error: string, detail: string): ChatBodyError {
  return { ok: false, status: 400, error, detail };
}

/**
 * 校验 `/api/chat` 的请求体。**纯文本专用**。
 *
 * 规则（顺序有意义，先粗后细，第一条命中的就是回给前端的错误）：
 *
 *   1. 必须是 JSON **对象**（数组 / null / 字符串都不行）。
 *   2. **联网相关字段出现即拒**（`tools` / `search` / `web_search` /
 *      `enable_search` / `extra_body`）→ 400 `unsupported feature`。
 *      **放在 model / messages 之前判**：前端发了联网字段时，
 *      第一句该听到的是「本阶段不支持联网」，而不是「你的 model 写错了」。
 *   3. `model` 必须是非空字符串 → 400 `invalid model`。
 *      （「在不在白名单」由 `forward()` 的 `allowedModels` 判，这里只管形状。）
 *   4. `messages` 必须是非空数组 → 400 `invalid messages`。
 *   5. 每条消息必须是对象；`role` 只允许 `user` / `assistant` / `system`
 *      → 400 `unsupported role`。
 *   6. **每条消息的 `content` 必须是 string** → 否则 400 `unsupported content`
 *      `{"detail":"当前只支持纯文本输入"}`。
 *      数组一律拒——`[{type:"image_url",...}]`、`[{type:"input_image",...}]`、
 *      `[{type:"image",...}]`、`[{type:"text",...}]` 全是数组，这一条**一网打尽**；
 *      对象（Anthropic 风格的 content block）也拒。
 *      空串**放行**（「这一轮只发了张图、没写字」是前端自己的事，上游会处理；
 *      这里拦的是形状不是内容）。
 *   7. 其它字段（`temperature` / `stream` / `max_tokens` / `top_p` …）**原样放行**，
 *      不校验、不删除、不改名。本函数**只读不写**，返回的 `body` 就是传进来的那个对象，
 *      `route.ts` 原样转发——连 `stream_options` 都由 `forward()` 去注入，
 *      这里绝不掺和（那是计费正确性的一部分，见 forward.ts）。
 *
 * 为什么 `messages` 里也要看 `role`：第一阶段没有工具调用，
 * 出现 `tool` / `function` 说明前端在发不该发的东西（或者上游换成了别的协议），
 * 这两种情况都该在入口拦掉，而不是让上游回一个用户看不懂的错。
 */
export function validateChatBody(input: unknown): ChatBodyCheck {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return fail("invalid body", "请求体必须是一个 JSON 对象");
  }
  const body = input as Record<string, unknown>;

  // 2. 联网字段：出现即拒（见 FORBIDDEN_TOP_LEVEL_FIELDS 的注释）
  for (const field of FORBIDDEN_TOP_LEVEL_FIELDS) {
    if (field in body) {
      return fail(
        "unsupported feature",
        `当前只支持纯文本对话，不支持联网搜索或工具调用（请求里的 ${field} 字段）`,
      );
    }
  }

  // 3. model
  const model = body.model;
  if (typeof model !== "string" || !model.trim()) {
    return fail("invalid model", "model 必须是非空字符串");
  }

  // 4. messages
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return fail("invalid messages", "messages 必须是非空数组");
  }

  for (let i = 0; i < messages.length; i++) {
    const m: unknown = messages[i];
    if (typeof m !== "object" || m === null || Array.isArray(m)) {
      return fail("invalid messages", `messages[${i}] 必须是一个对象`);
    }
    const msg = m as Record<string, unknown>;

    // 5. role
    const role = msg.role;
    if (typeof role !== "string" || !(ALLOWED_ROLES as readonly string[]).includes(role)) {
      return fail(
        "unsupported role",
        `messages[${i}].role 只允许 ${ALLOWED_ROLES.join(" / ")}，收到 ${JSON.stringify(role)}`,
      );
    }

    // 6. content 必须是纯文本
    //
    // 注意用 `typeof !== "string"` 而不是「是数组才拒」：对象 / 数字 / null / 缺失
    // 同样拒。缺失（`content` 是 undefined）也走这条——一条既没有 role 之外内容、
    // 又没有 content 的消息，上游也解释不出什么，不如在入口说清楚。
    if (typeof msg.content !== "string") {
      return fail("unsupported content", "当前只支持纯文本输入");
    }
  }

  // ── 7. chatId（2026-12-05 新增）──────────────────────────────────
  //
  // 这是**本项目自己的字段**，不属于上游协议。在这里只做**形状**校验：
  //   - 缺失 / null → null（= 新建会话，第一轮就是这种）
  //   - 正整数 → 原样
  //   - 其它（0 / 负数 / 小数 / 字符串 / 布尔 / 对象）→ 400 `invalid chatId`
  //
  // **不做归属校验**：这个会话是不是这个人的，由 `chatStore` 用 `user_id`
  // 当查询条件去判（chatStore.ts 文件头铁律 1）。guard 是纯函数，不碰库。
  //
  // 为什么形状不对不静默当 null：那会让「前端传错 id」表现成「凭空开了个新会话」，
  // 用户以为历史丢了，而且没有任何报错。
  let chatId: number | null = null;
  const rawChatId = body.chatId;
  if (rawChatId !== undefined && rawChatId !== null) {
    if (typeof rawChatId !== "number" || !Number.isInteger(rawChatId) || rawChatId <= 0) {
      return fail(
        "invalid chatId",
        `chatId 必须是正整数或省略，收到 ${JSON.stringify(rawChatId)}`,
      );
    }
    chatId = rawChatId;
  }

  return { ok: true, body, model: model.trim(), chatId };
}

/**
 * 这次请求要打的上游路径段。
 *
 * **写死**，不接受前端决定——这是安全边界（见 docs/CHAT-UI.md 的「路径写死」一节）。
 * 导出成常量只为让测试能断言「前端传了 path 也不会被用上」。
 *
 * 冻结成 `as const` 后 `forward()` 拿到的是可读数组的浅拷贝，
 * 免得哪天有人在这里 push 东西污染全局。
 */
export const CHAT_SEGS: readonly string[] = ["v1", "chat", "completions"];

/** 给 forward() 的路径：每次新建数组，调用方改不坏常量 */
export function chatSegs(): string[] {
  return [...CHAT_SEGS];
}
