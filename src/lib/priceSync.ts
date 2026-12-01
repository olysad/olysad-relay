import { adminClient } from "./supabase";
import { statsEnabled } from "./config";
import { fetchAllPrices } from "./pricing";

/**
 * 模型单价的「刷新」：从数据源页面抓一份价格，跟库里对比，报差异。
 *
 * 为什么需要它：AIHubMix 官方 /v1/models **不返回价格**，库里那 535 条是人工从
 * llm24.net 抄的（README「模型单价」一节记过）。上游隔一阵就调价——实测就发现
 * gemini-4-argon / carbon 翻倍、hydrogen 涨 10%——人工抄根本跟不上，抄漏了就是
 * 按旧低价扣钱，亏的是自己。
 *
 * 设计原则（都是拿风险换的，别随手改）：
 *
 *  1. **这是「预览」，不是「同步」**。本文件只负责「抓 + 比 + 报」，**一行数据库都不写**。
 *     写库在 app/api/admin/pricing/sync 里，而且必须管理员显式点「应用」才发生。
 *     价格直接关钱，自动写库意味着上游页面一改版就能把全表价格写成 0。
 *
 *  2. **抓失败绝不返回半份数据**。解析不到足够多的模型（< MIN_PARSED）一律当失败，
 *     因为那几乎一定是对方页面改版了，而不是「上游把模型全下架了」。
 *
 *  3. **数据源地址是管理员可配的，所以必须防 SSRF**。服务端会去 fetch 这个地址，
 *     配成 http://127.0.0.1:5432 就等于让人拿服务器当跳板探内网。
 *     见 checkSourceUrl。
 *
 *  4. **解析器只认这一种页面结构**（llm24 的 <tr class="table-row">），
 *     换数据源就等于要换解析器。这不是通用爬虫，别当通用爬虫用。
 */

/* ---------------- 数据源地址校验（防 SSRF） ---------------- */

/**
 * 校验数据源地址。返回值：
 *   { ok: true }   能用
 *   { ok: false }  不能用（附原因，直接给管理员看）
 *
 * 规则（故意收得很紧，宁可误伤）：
 *   - 必须 https（不许 http、file、gopher 之类）
 *   - 不许带用户名密码（https://user:pass@host 这种）
 *   - 主机名不能是 localhost / *.local / *.internal
 *   - **不能是 IP 字面量**——私有段（10/172.16/192.168/169.254/127/::1…）直接拒绝；
 *     公网 IP 也拒绝，因为正规矩源都是域名。这样就绕开了「IP 字面量 DNS  rebinding」那套麻烦。
 *     域名解析到内网的情况在 fetch 那一步还有一层（见 assertPublicHost）。
 */
export function checkSourceUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const s = raw.trim();
  if (!s) return { ok: false, error: "地址不能为空" };
  if (s.length > 2048) return { ok: false, error: "地址太长" };

  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, error: "不是合法的 URL" };
  }
  if (u.protocol !== "https:") return { ok: false, error: "只支持 https:// 开头的地址" };
  if (u.username || u.password) return { ok: false, error: "地址里不能带用户名或密码" };

  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return { ok: false, error: "缺少主机名" };

  // IP 字面量：一律拒绝（正规矩源都是域名）。同时挡住十进制/十六进制那些花写法——
  // 它们会被 URL 解析成 IP，走到下面「全是数字和点」的判断里。
  if (isIpLiteral(host)) {
    return { ok: false, error: "不能直接填 IP 地址，请填域名" };
  }
  if (host === "localhost" || host.endsWith(".localhost")) {
    return { ok: false, error: "不能填 localhost" };
  }
  if (/\.(local|internal|localdomain|home\.arpa)$/.test(host)) {
    return { ok: false, error: "不能填内网域名" };
  }
  // 至少得有个点，挡掉 "intranet" 这种裸主机名
  if (!host.includes(".")) return { ok: false, error: "主机名不合法" };

  return { ok: true, url: u.toString() };
}

function isIpLiteral(host: string): boolean {
  if (host.includes(":")) return true; // IPv6
  // 纯数字 + 点：包括 127.0.0.1 和 2130706433 这类十进制写法
  if (/^[\d.]+$/.test(host)) return true;
  // 0x7f000001 这种十六进制
  if (/^0x[0-9a-f]+$/i.test(host)) return true;
  return false;
}

/**
 * 把主机名解析一遍，确认不是私有 / 保留地址。
 *
 * 为什么还要这一步：checkSourceUrl 只挡了「直接填 IP」，但域名可以解析到 127.0.0.1
 * （攻击者自己的域名指向内网）。Node 的 fetch 自己会解析，我们拦不住它，
 * 所以先用 dns.lookup 看一眼，解析到私网就拒绝。
 *
 * 局限（诚实说明）：解析一次再 fetch 一次，理论上中间可以改 DNS（rebinding），
 * 但这个风险对「只有管理员能触发」的功能来说可以接受——真正的威胁模型是
 * 「管理员手滑填错地址」，而不是「管理员要攻击自己的服务器」。
 */
async function assertPublicHost(hostname: string): Promise<{ ok: true } | { ok: false; error: string }> {
  // 动态 import：这个模块也会被页面组件 import，别让 node:dns 进客户端包
  const dns = await import("node:dns/promises");
  let addrs: { address: string }[];
  try {
    addrs = await dns.lookup(hostname, { all: true });
  } catch (e) {
    return { ok: false, error: `域名解析失败：${(e as Error).message}` };
  }
  if (!addrs.length) return { ok: false, error: "域名解析不到地址" };
  for (const a of addrs) {
    if (isPrivateAddress(a.address)) {
      return { ok: false, error: `域名解析到了内网地址（${a.address}），拒绝访问` };
    }
  }
  return { ok: true };
}

function isPrivateAddress(ip: string): boolean {
  // IPv4
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // 链路本地（云厂商元数据 169.254.169.254）
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // 运营商级 NAT
    if (a >= 224) return true; // 组播 / 保留
    return false;
  }
  // IPv6：只拦明显的本地地址
  const v6 = ip.toLowerCase();
  if (v6 === "::1" || v6 === "::") return true;
  if (v6.startsWith("fe80") || v6.startsWith("fc") || v6.startsWith("fd")) return true;
  if (v6.startsWith("::ffff:")) return isPrivateAddress(v6.slice(7));
  return false;
}

/* ---------------- 抓取 ---------------- */

/** 抓取超时（毫秒）。对方挂了不能把管理页吊死 */
const FETCH_TIMEOUT_MS = 20_000;
/** 响应体大小上限，防止拉一个巨大的文件把内存吃满 */
const MAX_BYTES = 10 * 1024 * 1024;
/** 解析出的模型数低于这个值，判定「页面结构变了」，整次刷新失败 */
const MIN_PARSED = 50;

export interface UpstreamPrice {
  prompt: number;
  completion: number;
}

export type FetchResult =
  | { ok: true; url: string; prices: Map<string, UpstreamPrice>; bytes: number; ms: number }
  | { ok: false; url: string; error: string };

/**
 * 抓一份价格。只做「取 + 解析」，不碰数据库。
 * 任何失败都返回 { ok: false }，调用方负责报错，绝不要拿半份数据去覆盖。
 */
export async function fetchUpstreamPrices(rawUrl: string): Promise<FetchResult> {
  const checked = checkSourceUrl(rawUrl);
  if (!checked.ok) return { ok: false, url: rawUrl, error: checked.error };
  const url = checked.url;

  const hostCheck = await assertPublicHost(new URL(url).hostname.replace(/^\[|\]$/g, ""));
  if (!hostCheck.ok) return { ok: false, url, error: hostCheck.error };

  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: "follow",
      // 有的站点不认默认 UA，给一个普通的
      headers: {
        "user-agent": "Mozilla/5.0 (compatible; olysad-relay price-sync)",
        accept: "text/html,application/xhtml+xml",
      },
      cache: "no-store",
    });
    if (!res.ok) return { ok: false, url, error: `数据源返回 HTTP ${res.status}` };

    // 大小保护：没 content-length 就边读边数
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_BYTES) {
      return { ok: false, url, error: `页面太大（${(buf.byteLength / 1024 / 1024).toFixed(1)} MB），已放弃` };
    }
    const html = new TextDecoder("utf-8", { fatal: false }).decode(buf);
    const prices = parsePrices(html);
    if (prices.size < MIN_PARSED) {
      return {
        ok: false,
        url,
        error:
          `只解析到 ${prices.size} 个模型（少于 ${MIN_PARSED} 个），` +
          `大概率是数据源页面结构变了。为安全起见不返回结果。`,
      };
    }
    return { ok: true, url, prices, bytes: buf.byteLength, ms: Date.now() - started };
  } catch (e) {
    const err = e as Error;
    const msg = err.name === "AbortError" ? `请求超时（${FETCH_TIMEOUT_MS / 1000} 秒）` : err.message;
    return { ok: false, url, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 解析页面 HTML。
 *
 * 认的结构（llm24 的表格，2026-12 实测）：
 *   <tr class="table-row ...">
 *     ... <code ... title="模型名">模型名</code> ...
 *     ... <td>$2.00</td> <td>$10.00</td> ...     ← 前两个形如 $数字 的格子 = 输入价、输出价
 *   </tr>
 *
 * 没有价格的模型（语音、图像类，页面显示 "-"）自然解析不出来，跳过即可——
 * 它们本来也没有 token 单价，不该进 relay_pricing。
 */
export function parsePrices(html: string): Map<string, UpstreamPrice> {
  const out = new Map<string, UpstreamPrice>();
  const rows = html.match(/<tr[^>]*class="[^"]*table-row[^"]*"[^>]*>([\s\S]*?)<\/tr>/gi) ?? [];
  for (const row of rows) {
    // 模型名：优先取 <code title="...">，没有就退回 <code> 的文本
    const codeMatch = /<code[^>]*\btitle="([^"]+)"/i.exec(row) ?? /<code[^>]*>([^<]+)<\/code>/i.exec(row);
    if (!codeMatch) continue;
    const model = decodeEntities(codeMatch[1]!).trim();
    if (!model) continue;

    // 价格：该行里所有 $数字 的格子，前两个就是输入 / 输出
    const cells = row.match(/<td[^>]*>[\s\S]*?<\/td>/gi) ?? [];
    const nums: number[] = [];
    for (const td of cells) {
      const text = stripTags(td).trim();
      const m = /^\$?\s*([\d,]+(?:\.\d+)?)\s*$/.exec(text);
      if (!m) continue;
      const n = Number(m[1]!.replace(/,/g, ""));
      if (Number.isFinite(n)) nums.push(n);
      if (nums.length >= 2) break;
    }
    if (nums.length < 2) continue;

    // 同一个模型出现两次（页面有「推荐」和「全部」两张表）：保守处理，只认第一次
    if (!out.has(model)) out.set(model, { prompt: nums[0]!, completion: nums[1]! });
  }
  return out;
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ");
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

/* ---------------- 对比 ---------------- */

/** 变动幅度超过这个比例，算「需要人工确认」。价格翻倍 / 腰斩不能默默写进去 */
export const BIG_CHANGE_RATIO = 0.2;
/** 金额比较容差：差这么点以内当没变（浮点误差 + 上游四舍五入） */
const EPS = 1e-9;

export interface PriceChange {
  model: string;
  from: UpstreamPrice;
  to: UpstreamPrice;
  /** 输入价变动比例；-1 表示原来是 0 涨上来了，计算不出来 */
  prompt_ratio: number;
  completion_ratio: number;
  /** true = 变动太大，需要管理员单独确认 */
  big: boolean;
}

export interface SyncDiff {
  /** 数据源有的、库里也有的、价格完全一样 */
  unchanged: number;
  /** 价格变了 */
  changes: PriceChange[];
  /** 数据源有、库里没有（新上架的模型） */
  added: string[];
  /** 库里有、数据源这次没给（**不删**，只提示） */
  missing: string[];
  /** 库里总条数，用来给页面显示 */
  total: number;
}

/** 从两份价格算出差异。纯函数，方便单测 */
export function diffPrices(
  upstream: Map<string, UpstreamPrice>,
  current: Map<string, { prompt_per_mtok: number; completion_per_mtok: number }>,
): SyncDiff {
  const changes: PriceChange[] = [];
  const added: string[] = [];
  let unchanged = 0;

  for (const [model, up] of upstream) {
    const cur = current.get(model);
    if (!cur) {
      added.push(model);
      continue;
    }
    const from = { prompt: cur.prompt_per_mtok, completion: cur.completion_per_mtok };
    if (Math.abs(from.prompt - up.prompt) <= EPS && Math.abs(from.completion - up.completion) <= EPS) {
      unchanged++;
      continue;
    }
    const pr = ratio(from.prompt, up.prompt);
    const cr = ratio(from.completion, up.completion);
    changes.push({
      model,
      from,
      to: up,
      prompt_ratio: pr,
      completion_ratio: cr,
      big: Math.abs(pr) > BIG_CHANGE_RATIO || Math.abs(cr) > BIG_CHANGE_RATIO,
    });
  }

  const missing = [...current.keys()].filter((m) => !upstream.has(m));
  changes.sort((a, b) => a.model.localeCompare(b.model));
  added.sort();
  missing.sort();
  return { unchanged, changes, added, missing, total: current.size };
}

/** 变动比例：(新 - 旧) / 旧；旧是 0 时返回 ±2 表示「无法计算，肯定是大变动」 */
function ratio(from: number, to: number): number {
  if (from === 0) return to === 0 ? 0 : 2;
  return (to - from) / from;
}

/* ---------------- 一次性做完：抓 + 比 ---------------- */

export type SyncPreview =
  | {
      ok: true;
      url: string;
      fetched_ms: number;
      bytes: number;
      upstream_count: number;
      diff: SyncDiff;
      /**
       * 数据源抓到的原始价格表。**不给前端**（接口层只挑 diff 出去），
       * 但应用阶段要用它取「新增模型」的价格——diff.added 只存了模型名。
       */
      upstream: Map<string, UpstreamPrice>;
    }
  | { ok: false; url: string; error: string };

/**
 * 抓一份数据源并算出跟库里的差异。
 * **只读**：这个函数跑一万次也不会改一行数据。
 */
export async function previewPriceSync(rawUrl: string): Promise<SyncPreview> {
  const fetched = await fetchUpstreamPrices(rawUrl);
  if (!fetched.ok) return { ok: false, url: fetched.url, error: fetched.error };

  try {
    const rows = await fetchAllPrices();
    const current = new Map(
      rows.map((r) => [
        String(r.model),
        { prompt_per_mtok: Number(r.prompt_per_mtok), completion_per_mtok: Number(r.completion_per_mtok) },
      ]),
    );
    return {
      ok: true,
      url: fetched.url,
      fetched_ms: fetched.ms,
      bytes: fetched.bytes,
      upstream_count: fetched.prices.size,
      diff: diffPrices(fetched.prices, current),
      upstream: fetched.prices,
    };
  } catch (e) {
    return { ok: false, url: fetched.url, error: `读当前单价失败：${(e as Error).message}` };
  }
}

/* ---------------- 应用（真正写库，只有管理员点确认才走到这） ---------------- */

/**
 * 把预览结果写进 relay_pricing。
 *
 * 传进来的是「要应用的模型列表」而不是整份 diff：
 *   - 自动应用的部分由接口层决定（小幅变动 + 新增）
 *   - 大幅变动由管理员在页面上一个个勾选后才进来
 *
 * 只 upsert、**从不 delete**。数据源没给的模型一律保留——
 * 删掉一个模型等于让它的调用退回「差值估算」，金额反而更不准。
 */
export async function applyPriceChanges(
  changes: { model: string; prompt: number; completion: number }[],
): Promise<{ applied: number }> {
  if (!statsEnabled()) throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 未配置");
  if (!changes.length) return { applied: 0 };

  const now = new Date().toISOString();
  // 分批 upser，单次别太大
  const BATCH = 200;
  for (let i = 0; i < changes.length; i += BATCH) {
    const batch = changes.slice(i, i + BATCH).map((c) => ({
      model: c.model,
      prompt_per_mtok: c.prompt,
      completion_per_mtok: c.completion,
      note: "数据源自动刷新",
      updated_at: now,
    }));
    const { error } = await adminClient().from("relay_pricing").upsert(batch, { onConflict: "model" });
    if (error) throw new Error(error.message);
  }

  // 写完了要让读缓存失效，否则接下来 5 分钟还按旧价算钱（见 pricing.ts）
  const { loadPrices } = await import("./pricing");
  await loadPrices(true);
  return { applied: changes.length };
}
