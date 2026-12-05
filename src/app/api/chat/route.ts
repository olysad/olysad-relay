import { NextRequest } from "next/server";
import { after } from "next/server";
import { jsonError, serverError } from "@/lib/apiAuth";
import { injectDefaultSystemPrompt, trimHistory } from "@/lib/chatLimits";
import { createChat, saveTurn } from "@/lib/chatStore";
import { forward } from "@/lib/forward";
import { getWebModelWhitelist } from "@/lib/modelWhitelist";
import { requireUser } from "@/lib/session";
import type { ChatRole } from "@/lib/chatStore";
import { checkOrigin, chatSegs, validateChatBody } from "./guard";

// 跟 /[...path] 一样：Vercel Hobby 上限 5 分钟。流式对话可能聊很久，
// 不声明就会用默认超时（10 秒级），长回答直接断流。
export const maxDuration = 300;
export const dynamic = "force-dynamic";

/**
 * 站内网页对话的**适配层**。
 *
 * 只做四件小事：**认证（Cookie 会话）→ 查白名单 → 校验并裁剪 body → 把请求交给
 * `forward()` 转发，并把这一轮写进服务端会话**。真正的转发、限流、额度闸门、
 * 计费、记账、SSE 嗅探全在 `src/lib/forward.ts` 里，这里是**第二个入口**，
 * 和 `/v1/*`（认 `sk-oly-*` 密钥）共用同一份实现。
 *
 * ```
 * 浏览器 POST /api/chat { model, messages, stream, chatId? }
 *    → CSRF（Origin 必须本站）
 *    → requireUser()          未登录 401
 *    → getWebModelWhitelist() 空 = 503
 *    → 体积闸门 / validateChatBody()  纯文本 / 反多模态 / 反联网 / chatId 形状
 *    → injectDefaultSystemPrompt()  没给 system 就插一条默认的（前端不拼）
 *    → trimHistory()          超预算从最老的裁（system 不动）
 *    → forward({segs:写死, keyId:null, userId}, req, {rateKey, allowedModels})
 *    → 响应原样透传（含 SSE）+ 两个响应头：x-chat-id / x-chat-truncated
 *    → after()：把这一轮（user + assistant）写进 relay_chats / relay_chat_messages
 * ```
 *
 * ## 它**绝对不做**的事
 *
 * 1. **不生成任何 key。** 身份就是会话里的 userId，`keyId` 恒为 `null`
 *    （记账里 `key_id = null` 就是「网页版」，见 docs/CHAT-UI.md）。
 * 2. **不走 HTTP。** `forward()` 是普通函数调用，没有「后端 fetch 自己的域名」
 *    那一环，也就没有 Host 匹配、超时、多实例一致性这些问题。
 * 3. **不解析成功响应。** 流式 SSE 原样透传——`teeForUsage` 已经在 `forward()` 里
 *    嗅探 usage 了，这里再包一层只会破坏流。
 *
 * ## 这一版的两个新增（2026-12-05，docs/CHAT-V2-CONTRACT.md 3.5）
 *
 * - **会话落库**：历史从浏览器 localStorage 搬到服务端（`relay_chats`）。
 *   用户拍板「旧历史直接丢弃」，所以**不做迁移**。
 * - **上下文裁剪**：每轮全量重发，超了 `MAX_HISTORY_MESSAGES` / `MAX_HISTORY_CHARS`
 *   就从**最老的**开始裁，`system` 永远保留。**裁了要告诉前端**
 *   （响应头 `x-chat-truncated`），否则用户会以为 AI 失忆。
 *
 * ## 第一阶段范围（2026-12-05 用户明确）
 *
 * **只做纯文本聊天**：不联网搜索、不图片 / 多模态。
 * 这些请求在**入口直接 400 拒绝**，不透传给上游让它自己报错——
 * 上游报错之前 `forward()` 会先记一笔调用（读库 + 写库），
 * 而联网还会带来额外上游计费和不可控延迟，试点期成本必须可控。
 * 完整拒绝清单见 `./guard.ts`。
 */

/** 只收 POST。其余方法一律 405（含 GET：这个口子不提供任何读取能力） */
function methodNotAllowed(): Response {
  return new Response(JSON.stringify({ error: "method not allowed", detail: "只支持 POST" }), {
    status: 405,
    headers: { "content-type": "application/json", allow: "POST" },
  });
}

/* ------------------------------------------------------------------ */
/* 落库辅助                                                            */
/* ------------------------------------------------------------------ */

/**
 * 从一条 assistant 消息里读出纯文本。
 *
 * 非流式时响应体是完整 JSON，直接从 `choices[0].message.content` 取；
 * 流式时前端自己拼 SSE，服务端**不解析流**（那会把 `teeForUsage` 的活干重一遍，
 * 而且流已经原样送给浏览器了）。
 *
 * 取不到就返回空串——这一轮 assistant 消息存成空串，用户看到的是界面上那段回答
 * （从流里拼的），只是服务端这一份是空的。**不为了补全去劫持流**：
 * 一旦在服务端重读流，`teeForUsage` 的 usage 嗅探就可能拿不到数据，
 * 那会直接影响计费。
 */
function assistantTextFromJson(obj: unknown): string {
  if (typeof obj !== "object" || obj === null) return "";
  const choices = (obj as Record<string, unknown>).choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0];
    if (typeof first === "object" && first !== null) {
      const msg = (first as Record<string, unknown>).message;
      if (typeof msg === "object" && msg !== null) {
        const c = (msg as Record<string, unknown>).content;
        if (typeof c === "string") return c;
      }
    }
  }
  return "";
}

/** 判断响应是不是 SSE 流 */
function isEventStream(res: Response): boolean {
  return (res.headers.get("content-type") ?? "").includes("text/event-stream");
}

/**
 * 准备「发送时快照」：**真正发给上游的那份上下文**，而不是用户这一句。
 *
 * 需求原文（CHAT-V2-CONTRACT / TECH-DEBT A3 细节 1）：出账单纠纷、复现 bug 全靠它。
 * 注意它和 `content` 不一定一样：system prompt、裁剪、模型替换都会让两者不同。
 *
 * 存的是裁剪后的 `messages` + 模型名 + stream 标记：**照着它重放，就能还原
 * 这一次上游收到的语义**（字节级不一定一致，因为 forward 还会注入
 * `stream_options.include_usage`，那部分不在快照职责内）。
 */
function snapshotOf(model: string, messages: unknown[]): Record<string, unknown> {
  return { model, messages, stream: true, note: "发送时快照（已裁剪）" };
}

export async function POST(req: NextRequest): Promise<Response> {
  // ── ① CSRF：同源校验 ──────────────────────────────────────────────
  //
  // **必须排在鉴权之前**：跨站页面诱导浏览器发来的请求根本不该走到「查会话」那一步
  // （那是一次验签 + 一次回库查用户）。先挡掉，省一次库，也少一处日志噪音。
  const origin = checkOrigin(req.headers);
  if (!origin.ok) {
    // 原因只进服务端日志（排查用），响应里不回——不告诉探测者「你差哪一个头」。
    // 回 403「请求来源不被接受」而不是 401：这不是登录问题。
    console.warn("[chat] CSRF 拒绝:", origin.reason);
    return jsonError(403, "请求来源不被接受", "只能从本站页面发起对话请求");
  }

  // ── ② 认人：Cookie 会话 ──────────────────────────────────────────
  //
  // 用 requireUser()（session.ts:60）而不是 requireApiUser(req)：
  // 前者走 `cookies()`，后者从 req 的 Cookie 头手工解析（apiAuth.ts:85）。
  // 注意 requireUser 内部有「查库失败退回签名」的降级（session.ts:69-75）。
  // 那个降级**可以接受**：这里要的只是「这个人是谁」，
  // 真正能花钱的闸门（额度 / 上游密钥 / 记账）都在 forward() 里，
  // 每一个都会回库，不会因为降级而漏算钱。
  const user = await requireUser();
  if (!user) return jsonError(401, "未登录", "请先登录再使用网页对话");

  // ── ③ 模型白名单（成本闸门）──────────────────────────────────────
  //
  // `getWebModelWhitelist()` 的语义（modelWhitelist.ts:143）：
  //   - 库里**没配过** → 回退到代码里的试点默认名单（**非空**，18 个模型）；
  //   - 库里**配成空数组** → `[]`（主动关闭）；
  //   - **读库失败** → `[]`（fail-closed，不拿默认名单顶上）。
  //
  // 所以「返回 `[]`」的含义是「现在不能开」，而不是「没配就不限制」。
  // 这里把它当成**总开关**：空名单 → 503，连 body 都不读。
  //
  // 503 的文案刻意**不写「请联系管理员」**（用户 2026-12-05 定的）：
  // 普通用户看到那句会真的去问，而管理员未必知道自己在 /admin 里关了什么。
  let whitelist: string[];
  try {
    whitelist = await getWebModelWhitelist();
  } catch (e) {
    // getWebModelWhitelist 自己已经兜了读库异常并回 []，这里只是防御性兜底：
    // 万一以后它改成会抛，绝不能让它冒成 500（500 会让人去查错方向）。
    return serverError("读取模型名单失败", e);
  }
  if (!Array.isArray(whitelist) || whitelist.length === 0) {
    return jsonError(503, "网页对话暂未开放");
  }

  // ── ④ 请求体校验（纯文本 / 反多模态 / 反联网 / chatId）─────────────
  //
  // **必须在 forward() 之前**：forward 一旦被调用就会查限流、查额度、查上游密钥，
  // 而多模态 / 联网请求是「本阶段不支持」而不是「这次失败」，
  // 不该占用任何一次库查询，也不该在记账里留下任何痕迹。
  //
  // **体积闸门必须在这里先判一次**（2026-12-05，对抗复核抓到的线上挂风险）。
  //
  // 为什么不靠 forward() 里那个 30MB 闸门：`forward()` 的闸门在它自己读 body 时
  // 才生效，位置在「白名单 / 额度」之后。而这个入口为了校验 `content` 必须提前把
  // body 读成 JSON——`clone().json()` 会**先把整条流读满内存**，819MB 的 body
  // 在走到 forward 的闸门之前就已经全部进来了，外加 clone 的 tee 缓冲还会翻倍。
  // 结果是网页入口绕过了 forward 里那道「防撑爆 Vercel 内存」的防线。
  //
  // 这里判完，forward 的闸门仍然保留（API 入口还要用），两边都挡不冲突。
  const CHAT_MAX_BODY_BYTES = 30 * 1024 * 1024;
  const declaredLen = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLen) && declaredLen > CHAT_MAX_BODY_BYTES) {
    return jsonError(413, "request body too large", "请求体不能超过 30 MB");
  }

  // 这里读的是**克隆出来**的请求体，不是 `req` 自己的 body。
  //
  // ⚠️ 这个 clone 是必须的，不是保险措施：`forward()` 内部会 `await req.arrayBuffer()`
  // 把 body 原样读出来转发，而一个 Request 的 body 流**只能读一次**。
  // 直接 `await req.json()` 会先把流读空，接着 forward 里读到的就是
  // `TypeError: Body is unusable: Body has already been read`（实测踩到）。
  // `req.clone()` 会 tee 出两条独立的流，校验用一条，转发用另一条，互不影响。
  //
  // 注意 clone **必须在向前读之前**做，而且只做一次。
  let raw: unknown;
  try {
    raw = await req.clone().json();
  } catch {
    return jsonError(400, "invalid body", "请求体必须是合法的 JSON");
  }

  const checked = validateChatBody(raw);
  if (!checked.ok) {
    return jsonError(checked.status, checked.error, checked.detail);
  }

  // ── ⑤ 上下文裁剪（E2 的「部分修」：条数 + 字符两个上限）────────────
  //
  // 网页版**每轮全量重发历史**（后端无状态），所以不加预算的话：
  // 聊得越长越贵越慢，最后会被上游直接拒掉。这里从**最老的**开始裁，
  // `system` 永远保留（那是「AI 的人格 / 规则」，裁掉了行为会突变）。
  //
  // 裁了就**必须告诉前端**（响应头 `x-chat-truncated`），否则用户会以为 AI 失忆。
  //
  // 为什么放在 `forward()` 之前而不是 inside：forward 是两条入口共用的核心，
  // **搬家 ≠ 重写**——页面层的预算规则不该塞进 API 入口。以后要做真正的
  // token 预算（E2 全量修），也是改这里 + chatLimits.ts，不动 forward。
  // **先注入默认 system，再裁剪**（顺序不能反，见 chatLimits 的
  // `injectDefaultSystemPrompt` 注释）：`trimHistory` 的规则是「system 无条件保留
  // 且排在最前」，先注入再裁，system 自然被保住；反过来会让 `sent_payload`
  // 里的快照和真正发出去的顺序对不上。
  //
  // 注入**只在一条 system 都没有时**发生：前端自己给了 system 就用前端的，
  // 不静默覆盖。默认文案是**服务端的唯一来源**，前端不拼（见 guard.ts 的
  // 「messages 里 role 只允许 user / assistant / system」——前端拼 system 也能过，
  // 但那样文案就散在两处了）。
  const withSystem = injectDefaultSystemPrompt((checked.body.messages as unknown[]).slice());
  const trimmed = trimHistory(withSystem);
  const droppedCount = trimmed.dropped;

  // 传给 forward 的请求体：用裁剪后的 messages **替换原值**。
  //
  // ⚠️ 这里**必须**改一份新的 Request，不能就地改 body——`req` 已经读过一次（clone 的
  // 是克隆体），原 `req` 的 body 流还在，改它不安全。做法是：新建一个 Request，
  // body 用新的 JSON（裁剪后的 messages），其余（method / headers / url）沿用原请求。
  // 注意 `chatId` 我们自己用，**会原样留在 body 里转发给上游**（与「只校验、不改造」
  // 一致：上游多半忽略未知字段，删掉反而让人排查不到）。
  // ⚠️ **`content-length` 必须删掉**（2026-12-05 自查抓到）。
  //
  // 裁剪改变了 body 的真实长度：原来的头是用户那条完整请求的长度，现在 body 短了。
  // 原样带过去会有两个后果：
  //   1. `forward()` 里那道体积闸门用的是 `content-length`——**裁剪后本该能过的大请求
  //      仍然会被判 413**，等于白裁；
  //   2. Node 的 fetch 看到 `content-length` 与实际 body 不一致，可能直接抛错或
  //      让上游读请求体超时。
  //
  // 删掉之后由 fetch 按实际 body 重新算（不传 `content-length` 就是让它自己算），
  // 代价是变成分块传输——对上游完全合法，也更诚实。
  const forwardHeaders = new Headers(req.headers);
  forwardHeaders.delete("content-length");

  const outBody = { ...(checked.body as Record<string, unknown>), messages: trimmed.messages };
  const forwardReq = new Request(req.url, {
    method: req.method,
    headers: forwardHeaders,
    body: JSON.stringify(outBody),
    // @ts-expect-error Node 的 fetch 要求 half duplex 才能带 body 流；标准类型里没有这个字段
    duplex: "half",
  });

  // ── ⑥ 交给转发核心 ───────────────────────────────────────────────
  //
  // `segs` **写死**（guard.ts 的 chatSegs()）：前端传什么都影响不了打哪个上游接口。
  // `keyId: null`：网页版不属于任何一把密钥（记账 key_id = null 即「网页版」）。
  // `userId`：计费归属与限额求和的**唯一依据**。
  //
  // `rateKey` 必须传 `relay:user:<id>`：不传的话 `keyId` 恒为 null，
  // 所有网页用户会挤进同一个 `relay:global` 桶（300 次/分钟全站共享），互相限流。
  //
  // `allowedModels`：不在名单 → 400 `model not allowed`，不转发、不记账。
  //
  // 响应（含 SSE 流）**原样返回**，不包装、不改形状、不重算 usage。
  // 唯一的额外信息是**响应头**（见 ⑥.5）——流本身一个字节都不动。
  const res = await forward(
    { segs: chatSegs(), keyId: null, userId: user.id },
    forwardReq,
    {
      rateKey: `relay:user:${user.id}`,
      allowedModels: whitelist,
      /*
       * 流式时把回答正文交出来（`SSEUsage.text`，forward 的嗅探侧顺手收集的）。
       * 不交出正文的话，落库的 assistant 消息只能是空串——2026-12-05 第一版
       * 就是这么干的，结果库里每条 AI 回复长度都是 0，对话历史等于废掉。
       *
       * 这里在 forward 的 after() 里、记账之后被调用；`savedChatId` 是上面
       * 同步建会话时拿到的（流式时它一定已经确定，否则上面会把它置 null 并跳过落库）。
       */
      onStreamText: (text) => {
        const chatId = savedChatId;
        if (chatId == null) return; // 这一轮没会话可写
        // 流结束 ≠ 2xx：中途被掐断 / 上游报错时也写进去，但只写已经收到的部分。
        // 这样用户看到的历史和当时界面上的一致。
        return persistTurn(chatId, text);
      },
    },
  );

  // ── ⑦ 落库：这一轮写进服务端会话 ──────────────────────────────────
  //
  // 放 `after()` 里：**绝不能因为存库慢 / 失败而拖慢或搞挂回答**。
  // 写库失败的后果是「这一轮没存上」，前端靠「响应有没有 `x-chat-id`」知道。
  //
  // 存什么：
  //   - user 消息：`content` 是用户这一轮**最后一条** user 消息的原文；
  //     `sent_payload` 是**发送时快照**（裁剪后的完整上下文 + 模型）；
  //   - assistant 消息：**这一轮的回答正文**。流式和非流式走两条不同的路
  //     （见下面 `streamed` 的分支），但都必须是真的正文。
  //
  // ⚠️ **曾经这里流式一律存空串**（2026-12-05 第一版），理由是「服务端不解析流」。
  // 上线实测发现后果很严重：库里 user 消息都在、assistant 全是长度 0，
  // 对话历史点开只见自己说的话、AI 的回复全没了——等于把历史废掉。
  // 现在改成从 `forward` 的嗅探侧顺手取正文（`opts.onStreamText`），
  // 不再需要单独 tee 一条流。
  //
  // ⚠️ 只有 **2xx** 才落库。4xx / 5xx 时这一轮没有产生回答，存进去会出现
  // 「用户说了一句、AI 一片空白」的坏数据；用户重发即可。
  const ok = res.ok;
  const lastUser = trimmed.messages
    .slice()
    .reverse()
    .find((m) => (m as { role?: string }).role === "user") as
    | { role: ChatRole; content: string }
    | undefined;

  const streamed = isEventStream(res);

  /*
   * 非流式：正文在响应体里，**读 clone** 取。
   * 绝不能读 `res.body` 本身——那会把响应吸干，浏览器那边就什么都收不到了
   * （PITFALLS 里有同一条：body 只能读一次）。
   *
   * 流式：`null`，正文由下面传给 forward 的 `onStreamText` 在流结束时交出。
   * 两条路最终都写进同一个 `assistantMessage.content`。
   */
  let assistantText: string | null = null;
  if (ok && lastUser && !streamed) {
    try {
      assistantText = assistantTextFromJson(await res.clone().json());
    } catch {
      assistantText = "";
    }
  }

  // 这一轮要落库的内容。`null` = 不落库（非 2xx，或者这一轮没有 user 消息）。
  const userIdMessage = lastUser
    ? {
        content: lastUser.content,
        sentPayload: snapshotOf(checked.model, trimmed.messages),
      }
    : null;

  // 这一轮实际落库的会话 id。`null` = 没存上（前端据此显示「这轮没存上」）。
  let savedChatId: number | null = checked.chatId;

  /** 把这一轮（user + assistant）写进库。两条路共用，避免各写一份。 */
  const persistTurn = async (chatId: number, answer: string) => {
    if (!userIdMessage) return;
    try {
      await saveTurn(user.id, {
        chatId,
        turn: { userIdMessage, assistantMessage: { content: answer } },
      });
    } catch (e) {
      console.error("[chat] 保存对话轮次失败:", (e as Error).message);
    }
  };

  if (ok && userIdMessage) {
    // `after()` 的语义：响应（含流）结束后再跑，Vercel 不会提前掐。
    //
    // **为什么「新建会话」是同步等待的**：`x-chat-id` 要在响应头里带出去，
    // 所以建库必须发生在返回响应之前（一次 insert，几十毫秒）。
    // 它只在「新会话第一轮」发生，而且**只建空会话**——
    // 消息要等回答出来才写（流式时正文在流结束才拿得到）。
    if (savedChatId == null) {
      try {
        const created = await createChat(user.id, checked.model);
        savedChatId = created.id;
      } catch (e) {
        savedChatId = null;
        console.error("[chat] 新建会话失败（这一轮不落库）:", (e as Error).message);
      }
    }

    if (savedChatId != null && !streamed) {
      // 非流式：正文已经在手上，整个落库放 after()，不占首字节时间
      const chatId = savedChatId;
      const answer = assistantText ?? "";
      after(() => persistTurn(chatId, answer));
    }
    // 流式：不在这里落库。正文要等流结束才拿得到，
    // 由传给 forward 的 `onStreamText` 在 after() 里交出并写库（见下面 forward 调用）。
  }

  // ── ⑥.5 加响应头（流原样不动）────────────────────────────────────
  //
  // ⚠️ 绝不能用 `res.clone()` 再包一层：那样两个 Response 各持一半流，
  // 谁先被 GC 谁的流就断。正确做法是 `new Response(res.body, {...})`——
  // **转发同一个 body 引用**，只是换了个带额外头的 Response 壳。
  //
  // 只在「这一轮真的存了」时才带 `x-chat-id`；否则前端没法区分
  // 「存上了」和「静默失败」。
  const outHeaders = new Headers(res.headers);
  if (savedChatId != null) outHeaders.set("x-chat-id", String(savedChatId));
  // 裁剪了多少条：**只有当 x-chat-id 存在时才告诉前端**？不——裁了就要说，
  // 和存没存上无关（用户该知道上下文被裁了，否则会以为 AI 失忆）。
  if (droppedCount > 0) outHeaders.set("x-chat-truncated", String(droppedCount));

  return new Response(res.body, { status: res.status, headers: outHeaders });
}

/** 405：这个口子只收 POST */
export const GET = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
export const HEAD = methodNotAllowed;
export const OPTIONS = methodNotAllowed;
