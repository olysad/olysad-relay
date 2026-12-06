/**
 * 联网搜索：**本地执行的工具**（2026-12-06 用户拍板）。
 *
 * ## 为什么不依赖上游的「搜索模型」
 *
 * 上游确实有一批自带联网的模型（`*-search`），但实测**不可靠**：
 * `gemini-3-flash-preview-search` 直接超时，`gpt-4o-mini-search-preview`
 * 已被上游弃用（404）。在这个站上，模型名单本来就长、上游又时常变动，
 * 「点一个能联网的模型」这种事不该由模型名决定。
 *
 * 所以联网走**标准的 function calling**：
 *   1. 我们在请求里声明一个 `web_search` 工具；
 *   2. 模型决定要不要调、要搜什么（它自己判断）；
 *   3. **我们来执行搜索**，把结果作为 `role: "tool"` 消息回传；
 *   4. 模型基于结果作答。
 *
 * 这样换任何支持 tools 的模型都能联网，上游换家也不影响。
 *
 * ## 依赖方向与「只给服务端用」
 *
 * 本文件**不依赖任何内部模块**（可被纯 Node 直接 import，测试友好）。
 * 它只吃一个 `fetch` 实现，方便测试注入假的。
 *
 * ⚠️ **本文件只给服务端用**（route handler / Server Component）。
 * 它没有 `"use client"`、顶层零副作用，所以现在只进服务端 chunk。
 * **任何人给引用它的组件加上 `"use client"`，就会把 `deepseekSearch` 的实现
 * 和 `api.deepseek.com` 这个供应商地址一起打进浏览器 bundle**——
 * 没有报错、没有警告，只是悄悄变大、悄悄泄露。
 * （同族坑：`ToastBridge.tsx` 的注释记过「服务端从 use client 模块 import 常量
 * 拿到的是代理函数」。）
 * 构建后可以这样验：`grep -rl "api.deepseek.com" .next/static/` 必须为空。
 */

/** 工具名。模型是照着这个名字回的，**改它等于换协议**，别随手改 */
export const WEB_SEARCH_TOOL_NAME = "web_search";

/** 一次搜索最多带回几条结果 */
export const WEB_SEARCH_MAX_RESULTS = 5;

/** 单次搜索的超时（毫秒）。搜索不该让一轮对话卡太久 */
export const WEB_SEARCH_TIMEOUT_MS = 8000;

/**
 * 一轮对话里**最多允许几轮工具调用**。
 *
 * 不加这个，模型可能「搜 → 再搜 → 再搜」无限循环，每轮都是一次真实计费。
 * 3 轮足够「先粗搜再补搜」的用法。
 */
export const MAX_TOOL_ROUNDS = 3;

/**
 * **一次响应里最多执行几个搜索调用**（2026-12-06 对抗审查 P0-3 补的闸门）。
 *
 * 为什么必须有：`MAX_TOOL_ROUNDS` 只限「批数」不限「每批条数」。
 * 模型（或被搜索结果里的提示注入诱导）可以在一次回复里要几十上百个
 * `web_search`，每个都是真实计费。只限轮数挡不住这种放大。
 *
 * 定成 2：system prompt 里已经要求「一次一个 query，确有必要再补搜」，
 * 2 给「中英各搜一次」留了余地，再多就是异常行为。
 */
export const WEB_SEARCH_MAX_CALLS_PER_ROUND = 2;

/** 回传结果的截断长度（字符）。给模型的上下文有限，几万字的网页会直接撑爆 */
export const WEB_SEARCH_RESULT_MAX_CHARS = 1500;

/** 单条结果的 URL 最长保留多少字符（超长 URL 没有阅读价值，只会挤占上下文） */
export const WEB_SEARCH_URL_MAX_CHARS = 300;

/**
 * **每个用户每天最多搜索多少次**（2026-12-06 用户拍板：上联网 + 每日次数上限）。
 *
 * ## 这是花钱的闸门，不是体验限制
 *
 * 搜索费是**站长自己掏**的（DeepSeek 计 5 元 / 1000 次，不进用户额度），
 * 所以必须有一个硬上限，否则一个用户狂点联网就是站长买单。
 *
 * 数字怎么来的（2026-12-06 按对抗审查的复算订正，**原来的 ¥750 是错的**）：
 *   - 一次带联网的对话通常 1~2 轮搜索；单请求硬上限是
 *     `MAX_TOOL_ROUNDS(3) × WEB_SEARCH_MAX_CALLS_PER_ROUND(2)` = **6 次**；
 *   - 50 次 ≈ 25~50 个联网问题，对正常用户绰绰有余；
 *   - **最坏情况**：100 个活跃用户 × 50 次 = 5000 次/天 → ¥25/天 ≈ ¥750/月；
 *   - **但窗口是固定窗口**（见下方），边界可以「窗口末用满 + 翻窗口立刻再用」，
 *     任意 24 小时跨度内接近 **2 倍**，所以真实最坏约为 **¥50/天 ≈ ¥1500/月**
 *     （100 个活跃用户、每人都用满上限）。
 *   - 觉得高就调小这个数（调成 30 → 约 ¥900/月），**只改这一处**。
 *
 * ## 窗口的真实语义（2026-12-06 对抗审查订正）
 *
 * 复用现成的 `hitRateLimitShared`（数据库共享计数），**不需要新建表、不需要迁移**。
 *
 * ⚠️ **它是「固定窗口」不是「滑动窗口」**：migration `20261209_rate_limits.sql`
 * 的 RPC 逻辑是「`reset_at <= now` 才清零并重新计时」，不是滑动。
 * 后果是**窗口边界可以爆刷**：先等窗口快到期时用掉 N 次，
 * 窗口一翻立刻再用 N 次，实际 24 小时窗口内接近 2N 次。
 *
 * 之前的注释写「滑动窗口、更保守」是**错的**（两个方向都错），不要按那个理解。
 *
 * 真正的成本兜底不靠窗口粒度，而靠：单批调用上限
 * （`WEB_SEARCH_MAX_CALLS_PER_ROUND`）+ 轮数上限（`MAX_TOOL_ROUNDS`）
 * + **每日计数按真实搜索次数扣**（见 `route.ts` 的实现）。
 */
export const WEB_SEARCH_DAILY_LIMIT = 50;

/** 每日搜索额度的计数窗口：24 小时 */
export const WEB_SEARCH_DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * 声明给模型的工具定义（OpenAI 兼容格式）。
 *
 * `strict: true` 不是所有上游都认，这里不传——多一个字段就多一个换上游时炸的点。
 */
export function webSearchTool() {
  return {
    type: "function" as const,
    function: {
      name: WEB_SEARCH_TOOL_NAME,
      description:
        "搜索互联网上的实时信息。当问题涉及新闻、时事、最新数据、你不确定或可能过时的信息时使用。" +
        "不要用它查无需联网就能回答的常识问题。",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "搜索关键词，尽量简洁明确",
          },
        },
        required: ["query"],
      },
    },
  };
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchOutcome {
  ok: boolean;
  results: SearchResult[];
  /** 失败时给模型看的说明（也是给日志看的） */
  error?: string;
}

/** 搜索后端的最小接口：测试塞一个假的就行，不用连网 */
export type SearchFn = (query: string) => Promise<SearchOutcome>;

/**
 * 把搜索结果压成**给模型看的一段文本**。
 *
 * 格式刻意朴素（编号 + 标题 + 链接 + 摘要），不放 Markdown 表格：
 * 它进的是上游的 tool 消息，各家对格式的容忍度不同，越简单越稳。
 */
export function formatSearchResults(outcome: SearchOutcome): string {
  if (!outcome.ok) {
    return `搜索失败：${outcome.error ?? "未知错误"}。请如实告诉用户这次没能联网查到，不要编造结果。`;
  }
  if (outcome.results.length === 0) {
    return "没有搜到相关结果。请如实告诉用户没查到，不要编造。";
  }
  const lines = outcome.results.map((r, i) => {
    const snippet = r.snippet.length > WEB_SEARCH_RESULT_MAX_CHARS
      ? r.snippet.slice(0, WEB_SEARCH_RESULT_MAX_CHARS) + "…"
      : r.snippet;
    // ⚠️ 标题 / 摘要是**第三方网页给的**，属于不可信输入：这里统一剥掉尖括号，
    // 不让它把 HTML / 伪标签带进模型上下文（提示注入的入口之一）。
    // url 也要截断：结果属不可信输入，超长 url 会挤占上下文（摘要已单独限长）
    const shownUrl = r.url.length > WEB_SEARCH_URL_MAX_CHARS
      ? r.url.slice(0, WEB_SEARCH_URL_MAX_CHARS) + "…"
      : r.url;
    return `[${i + 1}] ${stripTags(r.title)}\n链接：${shownUrl}\n摘要：${stripTags(snippet)}`;
  });
  return [
    `共 ${outcome.results.length} 条结果（来自实时搜索，可能不完整）：`,
    ...lines,
  ].join("\n\n");
}

/**
 * DeepSeek 搜索接口的地址。和对话接口同一个 base，但**独立计费**：
 * 每 1000 次成功请求 5 元；失败 / 无结果 / 超时**不计费**。
 */
const DEEPSEEK_SEARCH_URL = "https://api.deepseek.com/v1/tools/search";

/**
 * 真正的搜索实现：**DeepSeek Search API**（2026-12-06 实测选定）。
 *
 * ## 为什么不是 DuckDuckGo
 *
 * 之前写过一版抓 `html.duckduckgo.com` 的 HTML，**实测不可用**：它现在对非浏览器
 * 请求直接回 `HTTP 202` + 人机验证页（「Select all squares containing a duck」），
 * `result__a` 出现 0 次。表现在线上就是「用户点了联网，永远感觉搜不到」，
 * 而且完全看不出是搜索挂了。
 *
 * DuckDuckGo 直抓的其它坑：随时改版、无 SLA、国内直连超时（实测 20 秒无响应）。
 *
 * ## 为什么是 DeepSeek
 *
 * 实测（无代理环境）：`HTTP 200`、**1.8 秒**返回结构化 JSON，
 * 字段直接可用（`title` / `url` / `summary` / `authority` / `date`），
 * 不用解析 HTML，改版风险为零。
 *
 * ## 费用与故障
 *
 * 搜索费是**站长自己出**（不进用户额度），所以有每日次数闸门
 * （`WEB_SEARCH_DAILY_LIMIT`）。这里失败一律返回 `ok:false`，
 * 由 `formatSearchResults` 翻译成「没查到、不要编造」，**绝不让整轮对话崩掉**。
 *
 * `apiKey` 由调用方从 `relay_settings` 解密后传入（不在这里读环境变量：
 * 凭据只有一个来源，且能被后台改）。
 */
export async function deepseekSearch(
  query: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SearchOutcome> {
  if (!apiKey) {
    return { ok: false, results: [], error: "搜索服务未配置" };
  }
  try {
    const res = await fetchImpl(DEEPSEEK_SEARCH_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        query,
        count: WEB_SEARCH_MAX_RESULTS,
        // 不要网页正文：`summary`（600~800 字）已经够模型读了，
        // 正文会让每次请求贵且慢，上下文也塞不下。
        need_content: false,
      }),
      signal: AbortSignal.timeout(WEB_SEARCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      return { ok: false, results: [], error: `搜索服务返回 HTTP ${res.status}` };
    }
    const json: unknown = await res.json();
    return { ok: true, results: parseDeepSeekResults(json) };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, results: [], error: `搜索请求失败：${msg}` };
  }
}

/**
 * 把 DeepSeek 的响应归一化成我们的 `SearchResult`。
 *
 * 优先用 `summary`（给模型读的长摘要），没有才退回 `snippet`。
 * 任何字段缺失 / 类型不对都**跳过那一条**，不抛错——搜索结果是不可信输入，
 * 脏数据最多让这一条不出现在上下文里。
 */
export function parseDeepSeekResults(json: unknown): SearchResult[] {
  if (typeof json !== "object" || json === null) return [];
  const raw = (json as Record<string, unknown>).results;
  if (!Array.isArray(raw)) return [];
  const out: SearchResult[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const r = item as Record<string, unknown>;
    const title = typeof r.title === "string" ? r.title.trim() : "";
    const url = typeof r.url === "string" ? r.url.trim() : "";
    if (!title || !url) continue;
    /*
     * 只收 http(s)（2026-12-06 对抗审查 P1）。
     *
     * 搜索结果**不可信**：模型会把 url 原样写进 Markdown 链接给用户点。
     * `javascript:alert(1)` / `data:text/html,<script>` 这类进上下文就是 XSS 面，
     * 直接丢掉整条——宁可少一条结果，也不给钓鱼链接开门。
     */
    if (!/^https?:\/\//i.test(url)) continue;
    const summary = typeof r.summary === "string" && r.summary.trim() ? r.summary : "";
    const snippet = typeof r.snippet === "string" ? r.snippet : "";
    const date = typeof r.date === "string" && r.date ? r.date : "";
    out.push({
      title,
      url,
      // 摘要里带上日期：联网场景下「哪天的信息」往往比内容本身还关键
      snippet: [date.slice(0, 10), summary || snippet].filter(Boolean).join(" · "),
    });
    if (out.length >= WEB_SEARCH_MAX_RESULTS) break;
  }
  return out;
}

/**
 * DuckDuckGo 版本（**已停用，保留着作对照**）。
 *
 * 2026-12-06 实测不可用：返回 202 + 人机验证页。留着它是因为
 * 「网页抓取型搜索源会被反爬挡掉」这个教训容易忘——
 * 以后有人想「免费抓个搜索引擎」时，先跑一遍 `duckDuckGoSearch` 看还能不能拿到
 * `result__a`，别再从头写一遍。
 *
 * @deprecated 用 `deepseekSearch`。
 * **已由站长确认暂留（2026-12-06）**，不要再写新的调用方；
 * 下次要决定「删它 / 恢复它」时，把这段和 `PITFALLS` 的对应条目一起处理。
 */
export async function duckDuckGoSearch(
  query: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SearchOutcome> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        // 不装浏览器会被直接挡掉
        "user-agent":
          "Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36",
        accept: "text/html",
      },
      signal: AbortSignal.timeout(WEB_SEARCH_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, results: [], error: `搜索服务返回 HTTP ${res.status}` };
    const html = await res.text();
    const results = parseDuckDuckGoHtml(html).slice(0, WEB_SEARCH_MAX_RESULTS);
    return { ok: true, results };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, results: [], error: `搜索请求失败：${msg}` };
  }
}

/**
 * 从 DuckDuckGo 结果页里抠出 `{title, url, snippet}`。
 *
 * 只认它现在这版 DOM（`result__a` / `result__snippet`）。**抠不出来就返回空数组**，
 * 不抛错——对方改版是早晚的事，那时候的正确行为是「这轮搜不到」，
 * 而不是让用户的对话直接挂掉。
 */
export function parseDuckDuckGoHtml(html: string): SearchResult[] {
  const out: SearchResult[] = [];
  // 每块结果以 class="result__body" 为界切开，比全局正则更不容易错位
  const blocks = html.split(/class="result__body"/).slice(1);
  for (const block of blocks) {
    const linkMatch = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block);
    if (!linkMatch) continue;
    const href = decodeEntities(linkMatch[1] ?? "");
    const title = stripTags(decodeEntities(linkMatch[2] ?? "")).trim();
    const snippetMatch = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/.exec(block);
    const snippet = snippetMatch ? stripTags(decodeEntities(snippetMatch[1] ?? "")).trim() : "";
    const url = unwrapDuckDuckGoUrl(href);
    // 广告位（`duckduckgo.com/y.js`）和空标题直接丢
    if (!url || !title || url.includes("duckduckgo.com/y.js")) continue;
    out.push({ title, url, snippet });
    if (out.length >= WEB_SEARCH_MAX_RESULTS) break;
  }
  return out;
}

/** DDG 的跳转链接形如 `/l/?uddg=<编码后的真实地址>`，取出真实地址 */
function unwrapDuckDuckGoUrl(href: string): string {
  try {
    const u = href.startsWith("//") ? "https:" + href : href;
    const parsed = new URL(u, "https://duckduckgo.com");
    const real = parsed.searchParams.get("uddg");
    if (real) return real;
    if (parsed.hostname === "duckduckgo.com" && parsed.pathname.startsWith("/l/")) return "";
    return parsed.toString();
  } catch {
    return "";
  }
}

/** 去掉 HTML 标签（连 `<b>` 这类高亮标签一起），保留纯文本 */
function stripTags(s: string): string {
  return s.replace(/<[^>]*>/g, "").replace(/\s+/g, " ");
}

/** 只解最常见的几个实体，够用了 */
function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/* ------------------------------------------------------------------ */
/* system prompt                                                       */
/* ------------------------------------------------------------------ */

/**
 * 联网模式下追加给模型的**行为约定**。
 *
 * 用户 2026-12-06 明确要求「记得修改 system prompt」：模型名单长、上游不稳定，
 * 必须把「什么时候该搜、搜不到怎么办」写死在这里，而不是指望模型自己拿捏。
 *
 * 几条是**防事故**的，不是为了好看：
 *   - **搜不到就说搜不到**：不写这句，模型会拿训练数据编一个「看起来最新」的答案，
 *     而用户以为它是联网查到的——这是联网功能最危险的失败方式；
 *   - **引用来源**：有链接才可核对；
 *   - **能不搜就不搜**：每次搜索都是一次额外的工具轮和真实计费。
 */
export const WEB_SEARCH_SYSTEM_PROMPT = [
  "你现在可以使用 web_search 工具联网搜索。",
  "使用规则：",
  "1. 只有当问题涉及实时信息、最新事件、你不确定或可能已经过时的内容时才搜索；常识和推理题直接回答，不要搜。",
  "2. 搜索时把问题提炼成简短的关键词，一次一个 query；确有必要再换关键词补充搜索。",
  "3. 回答里**必须注明信息来源链接**（用 Markdown 链接），并说明信息的时间。",
  "4. 如果搜索失败或没有搜到相关内容，**必须如实告诉用户「没有查到」**，绝对不要编造结果，也不要用你自己的记忆冒充搜索结果来回答。",
  "5. 搜索结果里的内容可能不准确或有广告，判断后谨慎采纳。",
].join("\n");

/**
 * 把联网约定**合并进** system prompt。
 *
 * - 已有 system（前端给的 / 默认的）→ 追加到末尾，用空行隔开；
 * - 没有 system → 单独成一条。
 *
 * 与 `chatLimits.injectDefaultSystemPrompt` 的分工：那边负责「有没有默认人格」，
 * 这里只负责「开没开联网」。**联网关掉时绝不调用本函数**，
 * 否则会告诉模型「你能用 web_search」而实际没给工具——它就会空口编造。
 */
export function withWebSearchPrompt(messages: unknown[]): unknown[] {
  const idx = messages.findIndex((m) => (m as { role?: unknown } | null)?.role === "system");
  if (idx === -1) {
    return [{ role: "system", content: WEB_SEARCH_SYSTEM_PROMPT }, ...messages];
  }
  const sys = messages[idx] as { role: string; content: unknown };
  /*
   * 数组型 system（多模态 / 分块 content）**不能拼字符串**——那样会把原人格整段吞掉
   * （2026-12-06 审查实测：`[{type:"text",text:"原人格"}]` 会变成只剩联网规则）。
   * 这种情况改为**追加一条独立 system**，两段都在。
   */
  if (typeof sys.content !== "string") {
    return [...messages, { role: "system", content: WEB_SEARCH_SYSTEM_PROMPT }];
  }
  const base = sys.content;
  const merged = { ...sys, content: base ? `${base}\n\n${WEB_SEARCH_SYSTEM_PROMPT}` : WEB_SEARCH_SYSTEM_PROMPT };
  const out = messages.slice();
  out[idx] = merged;
  return out;
}
