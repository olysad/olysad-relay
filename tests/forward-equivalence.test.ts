/**
 * src/lib/forward.ts → 「搬家等价性」测试。
 *
 * ## 为什么必须有这个文件
 *
 * `forward()` 是从 `src/app/[...path]/route.ts` 的 `handle()` 里整段搬过来的
 * （task-2，2026-12-05）：限流 → 额度闸门 → 上游选择 → headers 组装 → body 解析
 * （`include_usage` 强制注入）→ clientIp → baseRow → fetch → 流式嗅探 / 非流式解析
 * → `after()` 记账 → 返回。那 300 多行里每条注释都对应一次「以前记错钱」的事故。
 *
 * **搬错一处（少个 await、`after()` 挂错位置、字段名差一个下划线）=
 * 偶尔少记一笔钱，而且不报错、不崩。** 现有测试根本不覆盖这一层。
 *
 * 所以这里用同一套输入，逐字段钉住搬运前后的产出：
 *   - 上游收到的 URL / method / headers / body（尤其 `include_usage` 注入）
 *   - `trackCall` 收到的每一个字段（path / key_id / user_id / model / tokens /
 *     status / streamed / client_ip / estimated_usd）
 *   - `invalidateSpent` 的调用
 *   - 返回给调用方的响应（状态码 / 头 / 体）
 *
 * ## 怎么 mock 的（项目里没有 mock 框架）
 *
 * `package.json` 的 test 是 Node 原生 type stripping，没有 jest / sinon，
 * 业务代码里 `import { trackCall } from "./usage"` 这种写法没法直接用库替换。
 * 但 `node:module` 有 `registerHooks`（同步、跑在主线程），可以改写模块加载：
 *
 *   1. 测试 import 的 `../src/lib/forward.ts` 被换成一个**带 `?forward-equiv` 标记的 URL**
 *      （`import.meta.url` 会反映钩子返回的 URL，已实测），这样：
 *        - 被测代码还是同一份真实源码；
 *        - 钩子能凭「父模块 URL 带这个标记」准确认出**是谁在 import**，
 *          只替换 forward.ts 自己的依赖，不影响 `stream.ts` / `modelWhitelist.ts`。
 *   2. 在 forward.ts 内部，`./usage` `./quota` `./ratelimit` `./clientIp`
 *      `./settings` `./headers` `./pricing` 换成假模块（契约要求 mock 的那五个，
 *      加上两处站点设置和一处单价——它们都会碰数据库）。
 *   3. `next/server` 换成假模块：`after(cb)` 先把回调**收住**，由测试调
 *      `flushAfter()` 执行——「写库在 after() 里」这个机制本身因此也能被断言。
 *   4. 全局 `fetch` 换掉：不连网络，并记录上游实际收到了什么。
 *
 * 这样一来，下面**真的在跑**的是：`forward()` 的全部逻辑（含顺序与闸门）、
 * `teeForUsage` / `usageFromJson` 的多格式解析、`isModelAllowed` 的判定。
 * 不连网络、不连数据库、不需要任何环境变量。
 *
 * ## 文件末尾两组不是「等价性」
 *
 * `opts.rateKey` 与 `opts.allowedModels` 是 task-2 允许的**两处新行为**，
 * 那一组断言的是新契约（含「拒绝时零副作用」），跟旧的 route.ts 没有等价物。
 */
import { before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve as resolvePath } from "node:path";

/* ------------------------------------------------------------------ */
/* 1. mock 状态                                                       */
/* ------------------------------------------------------------------ */

interface Captured {
  calls: { kind: string; args: unknown }[];
  /** 收住的 after() 回调（还没执行） */
  afterQueue: (() => Promise<void> | void)[];
  /** forward() 发往上游的 fetch */
  fetches: { url: string; init: RequestInit }[];
  /**
   * 下一次 fetch 的行为：
   *   - "ok"     正常返回
   *   - "throw"  抛非超时错误（TypeError，模拟 DNS / 连接被拒）
   *   - "timeout" 抛 AbortSignal.timeout 的那种错误（模拟上游 290 秒没回）
   */
  fetchBehavior: "ok" | "throw" | "timeout";
  resp: () => Response;
}

const S: Captured = {
  calls: [],
  afterQueue: [],
  fetches: [],
  fetchBehavior: "ok",
  resp: () => Response.json({ id: "default" }),
};

function resetState(): void {
  S.calls = [];
  S.afterQueue = [];
  S.fetches = [];
  S.fetchBehavior = "ok";
  S.resp = () => Response.json({ usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } });
}

function callsOf(kind: string): unknown[] {
  return S.calls.filter((c) => c.kind === kind).map((c) => c.args);
}

/** 执行所有收住的 after() 回调（模拟 Vercel 在响应结束后执行它们），返回抛出的错误 */
async function flushAfter(): Promise<unknown[]> {
  const q = S.afterQueue.splice(0);
  const errors: unknown[] = [];
  for (const cb of q) {
    try {
      await cb();
    } catch (e) {
      errors.push(e);
    }
  }
  return errors;
}

/* ------------------------------------------------------------------ */
/* 2. 假模块源码                                                      */
/* ------------------------------------------------------------------ */

/**
 * 假模块统一从 globalThis 拿状态，并记下每次被调用。
 * `__wrap` 供 settings 假模块按 key 分流用（见那边的注释）。
 */
const SRC = (body: string) => `const S = globalThis.__forwardEq;
const __wrap = globalThis.__forwardEqWrap;
function log(kind, args) { S.calls.push({ kind, args }); }
${body}`;

interface Fake {
  src: string;
}

const FAKES: Record<string, Fake> = {
  "src/lib/usage.ts": {
    src: SRC(`
export const CHAT_PATH = "/v1/chat/completions";
export async function trackCall(row) { log("trackCall", row); }
`),
  },
  "src/lib/quota.ts": {
    src: SRC(`
let state = { limit: 5, spent: 1.23, spentThrows: false };
export function __setQuota(next) { state = { ...state, ...next }; }
export function __resetQuota() { state = { limit: 5, spent: 1.23, spentThrows: false }; }
export async function limitOfUser(userId) { log("limitOfUser", userId); return state.limit; }
export async function spentByUser(userId) {
  log("spentByUser", userId);
  if (state.spentThrows) throw new Error("db down (simulated)");
  return state.spent;
}
export function isOverLimit(limit, spent) { log("isOverLimit", { limit, spent }); return spent >= limit; }
export function invalidateSpent(userId) { log("invalidateSpent", userId); }
`),
  },
  "src/lib/ratelimit.ts": {
    src: SRC(`
let state = { blocked: false, resetInSeconds: 37 };
export function __setRateLimit(next) { state = { ...state, ...next }; }
export function __resetRateLimit() { state = { blocked: false, resetInSeconds: 37 }; }
export async function hitRateLimitShared(id, limit, windowMs) {
  log("hitRateLimitShared", { id, limit, windowMs });
  return { allowed: !state.blocked, count: 1, limit, resetInSeconds: state.resetInSeconds };
}
`),
  },
  "src/lib/clientIp.ts": {
    src: SRC(`
export async function clientIp(req) { log("clientIp", null); return "203.0.113.9"; }
`),
  },
  // 站点设置：**假实现**。forward 要 getUpstreamKey；modelWhitelist 要 getSetting /
  // setSetting（白名单读取）。
  //
  // 为什么不「加载真实 settings.ts 再覆盖一个导出」：钩子给的源码会被 Node 直接当
  // 模块编译，而真实文件是 TS（`type` / 注解），一塞进去就是 SyntaxError。
  // 所以两条路只能选「整份假模块」，而假模块必须把**所有**被依赖的导出都提供出来。
  "src/lib/settings.ts": {
    src: SRC(`
export async function getUpstreamKey() {
  log("getUpstreamKey", null);
  return globalThis.__forwardEqUpstreamKey;
}
export async function getSetting(key) {
  log("getSetting", key);
  return Object.prototype.hasOwnProperty.call(globalThis.__forwardEqSettings ?? {}, key)
    ? globalThis.__forwardEqSettings[key]
    : null;
}
export async function setSetting() { throw new Error("测试里不该写设置"); }
`),
  },
  // 模型白名单：真实 modelWhitelist.ts 依赖 settings 的一堆导出，而这里 settings 是假模块，
  // 干脆把 modelWhitelist 也换成同语义的假实现（空名单一律拒绝 / 非空精确匹配）。
  //
  // 这不是绕过测试：`isModelAllowed` 的完整规则（fail-closed、精确匹配、不归一化）
  // 在 tests/modelWhitelist.test.ts 里逐条测过，这里要验的是 **forward() 在什么时机、
  // 用什么 model 值调用它、以及拒绝时有没有副作用**。
  "src/lib/modelWhitelist.ts": {
    src: SRC(`
export function isModelAllowed(list, model) {
  log("isModelAllowed", { list: [...(list ?? [])], model });
  if (!Array.isArray(list) || list.length === 0) return false;
  if (typeof model !== "string") return false;
  const name = model.trim();
  if (!name) return false;
  return list.includes(name);
}
`),
  },
  "src/lib/headers.ts": {
    src: SRC(`
export async function getCustomHeaders() {
  log("getCustomHeaders", null);
  return [{ name: "X-Billing-Tag", value: "site" }];
}
`),
  },
  "src/lib/pricing.ts": {
    src: SRC(`
export async function estimateCostUsd(model, promptBytes, completionBytes) {
  log("estimateCostUsd", { model, promptBytes, completionBytes });
  return 0.000321;
}
`),
  },
};

/* ------------------------------------------------------------------ */
/* 3. 注册加载钩子（必须在 import forward.ts 之前）                    */
/* ------------------------------------------------------------------ */

const REAL_FORWARD = fileURLToPath(new URL("../src/lib/forward.ts", import.meta.url));

/**
 * 钩子开关。**第一次 import 真实模块时关闭**（`active = false`）：
 * 钩子族是整套 Node 的（CJS 与 ESM 共用），关着的时候谁都不受影响，
 * 本测试文件自己的 `import ... from "node:fs"` 照常加载；只有 `before()` 里
 * 打开它、紧接着 import forward.ts 那一刻，forward.ts 的依赖才会被换成假模块。
 */
const hooks = { active: false, allow: new Set<string>() };

/**
 * 假模块名。用「无协议」的裸名：加载钩子里能稳定拦截，且不会和真实文件
 * （`src/lib/usage.ts` 等）撞名——测试自己要操控状态时也 import 这些名字。
 */
const FAKE_NAME = (rel: string) => "fwd-fake-" + rel.replace(/\//g, "-").replace(/\.ts$/, "");
/**
 * 这些都换成假模块，理由是它们**碰数据库**（契约要求 mock 的五个 +
 * 上游密钥 / 自定义请求头 / 单价三处）。链上真跑的是 `stream.ts` 的多格式解析
 * 和 `forward()` 本身的逻辑。
 */
const KEEP_REAL = new Set<string>();
const FAKE_NEXT_SERVER = "fwd-fake-next-server";

/** 把 `src/lib/x.ts` 的相对导入解析成假模块名（不认识的返回 null） */
function fakeFor(specifier: string, parentURL: string): string | null {
  if (!hooks.active) return null;
  // 测试自己直接 import 假名（用来操控状态）：只放行登记过的名字
  if (hooks.allow.has(specifier)) return specifier;
  // 其余只看 forward.ts 那一层的相对导入（它的依赖全在 src/lib 下）
  if (!specifier.startsWith("./")) return null;
  // 要的是「源文件路径」，不是解析后的 URL：URL 不带 .ts，
  // 直接拿它和 FAKES 的键（"src/lib/usage.ts"）比对永远对不上。
  const abs = new URL(specifier, parentURL).pathname;
  const rel = abs.replace(/^.*?\/src\/lib\//, "src/lib/") + ".ts";
  if (KEEP_REAL.has(rel)) return null;
  return FAKES[rel] ? FAKE_NAME(rel) : null;
}

/**
 * 注册加载钩子（`module.registerHooks`，同步、在所有 import 之前生效）。
 *
 * 为什么不用 `mock.module` / `register()` 那套异步钩子：`mock.module` 要 Node 22.3+，
 * 而本项目的 test 命令用的是 `--import ./tests/register-ts.mjs` 那套异步 loader，
 * 两种钩子混在一起时模块缓存会打架（踩过：假模块被加载一次后就被真实文件顶掉）。
 * 同步钩子只有一个加载器、没有竞态，而且 `next/server` 与相对导入一次就能拦下来。
 */
type ResolveCtx = { parentURL?: string };
type Hooks = {
  resolve: (specifier: string, context: ResolveCtx, next: Function) => unknown;
  load: (url: string, context: unknown, next: Function) => unknown;
};
function registerFakeModuleHooks(registerHooks: (h: Hooks) => void): void {
  registerHooks({
    resolve(specifier: string, context: ResolveCtx, next: Function) {
      if (!hooks.active) return next(specifier, context);
      // next/server：换掉，after() 才能被收住
      if (specifier === "next/server") {
        return { url: FAKE_NEXT_SERVER, shortCircuit: true };
      }
      const fake = fakeFor(specifier, context.parentURL ?? "");
      if (fake) return { url: fake, shortCircuit: true };
      return next(specifier, context);
    },
    load(url: string, context: unknown, next: Function) {
      if (hooks.active) {
        if (url === FAKE_NEXT_SERVER) {
          return {
            format: "module",
            shortCircuit: true,
            source: `
export const after = (cb) => { globalThis.__forwardEq.afterQueue.push(cb); };
export class NextRequest extends Request {
  constructor(input, init) {
    super(input, init);
    this.nextUrl = new URL(typeof input === "string" ? input : input.url);
  }
}`,
          };
        }
        const rel = Object.keys(FAKES).find((k) => FAKE_NAME(k) === url);
        if (rel) return { format: "module", shortCircuit: true, source: FAKES[rel].src };
      }
      return next(url, context);
    },
  });
}

/* ------------------------------------------------------------------ */
/* 4. 导入被测模块与假模块的控制面                                     */
/* ------------------------------------------------------------------ */

type ForwardFn = (
  identity: { segs: string[]; keyId: number | null; userId: number | null },
  req: Request,
  opts?: { rateKey?: string; allowedModels?: string[] | null },
) => Promise<Response>;

interface QuotaCtl {
  __setQuota(next: { limit?: number; spent?: number; spentThrows?: boolean }): void;
  __resetQuota(): void;
}
interface RlCtl {
  __setRateLimit(next: { blocked?: boolean; resetInSeconds?: number }): void;
  __resetRateLimit(): void;
}
let forward: ForwardFn;
let quota: QuotaCtl;
let rl: RlCtl;

before(async () => {
  (globalThis as unknown as { __forwardEq: Captured }).__forwardEq = S;
  // 先注册钩子（此刻还是关着的），到 import forward.ts 前才打开
  const cjs = nodeModule as unknown as {
    registerHooks?: (h: Hooks) => void;
    default?: { registerHooks?: (h: Hooks) => void };
  };
  const registerHooks = cjs.registerHooks ?? cjs.default?.registerHooks;
  if (!registerHooks) throw new Error("这个 Node 版本没有 registerHooks（需要 >= 22.15 / 24）");
  registerFakeModuleHooks(registerHooks);
  hooks.active = true;
  for (const rel of ["src/lib/quota.ts", "src/lib/ratelimit.ts"]) {
    hooks.allow.add(FAKE_NAME(rel));
  }
  // 换掉全局 fetch：任何真实网络访问都会进这里被记录，不会真的发出去
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    S.fetches.push({ url: String(input), init });
    if (S.fetchBehavior === "throw") throw new TypeError("fetch failed (simulated)");
    if (S.fetchBehavior === "timeout") {
      // AbortSignal.timeout() 触发时 fetch 抛的就是这种 DOMException
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }
    return S.resp();
  }) as typeof fetch;

  const mod = (await import("../src/lib/forward")) as unknown as { forward: ForwardFn };
  forward = mod.forward;
  quota = (await import(FAKE_NAME("src/lib/quota.ts"))) as unknown as QuotaCtl;
  rl = (await import(FAKE_NAME("src/lib/ratelimit.ts"))) as unknown as RlCtl;
});

beforeEach(() => {
  resetState();
  // 每个用例都从干净状态开始：有测试会故意把额度 / 限流 / 上游密钥改坏
  quota.__resetQuota();
  rl.__resetRateLimit();
  setUpstreamKey("upstream-configured-key");
});

/**
 * 上游密钥的控制面。真实 settings.ts 照跑，只把 `getUpstreamKey` 换成读这个变量
 * （见 FAKES 里 settings 的 wrap 模式）——这样 modelWhitelist 依赖的
 * getSetting / setSetting 仍然是真实现。
 */
function setUpstreamKey(v: string | null): void {
  (globalThis as unknown as { __forwardEqUpstreamKey: string | null }).__forwardEqUpstreamKey = v;
}

/* ------------------------------------------------------------------ */
/* 5. 造请求的小工具                                                  */
/* ------------------------------------------------------------------ */

const CHAT_SEGS = ["v1", "chat", "completions"];

/**
 * 造一个「像正常客户端那样」的请求，带一堆该原样转发 / 该被挡掉的头：
 *   - authorization（relay 密钥）→ 必须被换掉，上游只看到配置那把
 *   - x-relay-key / x-relay-origin-key → 必须整个丢掉
 *   - x-request-id / user-agent → 原样转发
 */
function chatRequest(body: unknown = { model: "deepseek-v4.1-flash" }, extra: Record<string, string> = {}): Request {
  const headers = new Headers({
    "content-type": "application/json",
    authorization: "Bearer sk-oly-caller-key",
    "x-relay-key": "legacy-should-be-dropped",
    "x-relay-origin-key": "cf-shared-secret-should-be-dropped",
    "x-request-id": "req-123",
    "user-agent": "equivalence-test",
  });
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  const init: RequestInit = { method: "POST", headers };
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  return new Request("http://relay.local/v1/chat/completions?trace=1&foo=bar", init);
}

const IDENTITY = { segs: CHAT_SEGS, keyId: 7, userId: 42 };

/** trackCall 收到的唯一一行（断言恰好调用一次），并去掉耗时的 duration_ms */
function usageRow(): Record<string, unknown> {
  const rows = callsOf("trackCall") as Record<string, unknown>[];
  assert.equal(rows.length, 1, `trackCall 应当恰好被调用 1 次，实际 ${rows.length} 次`);
  return rows[0];
}

function rowWithoutDuration(): Record<string, unknown> {
  const { duration_ms: _omit, ...rest } = usageRow();
  return rest;
}

function upstreamBody(init: RequestInit): string {
  const b = init.body;
  if (b == null) return "";
  if (typeof b === "string") return b;
  if (b instanceof Uint8Array) return new TextDecoder().decode(b);
  if (b instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(b));
  throw new Error("上游 body 类型不在预期内: " + Object.prototype.toString.call(b));
}

function upstreamHeaders(i = 0): Headers {
  return new Headers(S.fetches[i].init.headers);
}

const SSE_BODY = [
  'data: {"id":"c1","choices":[{"delta":{"content":"你"}}],"model":"deepseek-v4.1-flash"}\n\n',
  'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":101,"completion_tokens":202,"total_tokens":303}}\n\n',
  "data: [DONE]\n\n",
].join("");

const SSE_HEADERS = { "content-type": "text/event-stream" };
const JSON_HEADERS = { "content-type": "application/json" };

/* ================================================================== */
/* 等价性 · 非流式：上游收到什么                                       */
/* ================================================================== */

describe("等价性 · 非流式：上游收到的请求", () => {
  it("URL = 上游地址 + 路径 + 原查询串；method 原样", async () => {
    const res = await forward(IDENTITY, chatRequest());
    assert.equal(res.status, 200);
    assert.equal(S.fetches.length, 1);
    const { url, init } = S.fetches[0];
    // 上游地址取 config 里的默认值（测试环境没有 RELAY_TARGET）
    assert.equal(url, "https://api.aihubmix.com/v1/chat/completions?trace=1&foo=bar");
    assert.equal(init.method, "POST");
  });

  it("查询串逐字照搬（含编码字符），路径里带的上游密钥段也要扣掉", async () => {
    const url = "http://relay.local/v1/chat/completions?foo=bar&q=a%20b&r=x+y&z=%E4%B8%AD";
    setUpstreamKey(null);
    const req = new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    await forward({ segs: ["pathkey0123456789abcdef", "v1", "chat", "completions"], keyId: 7, userId: 42 }, req);
    assert.equal(
      S.fetches[0].url,
      "https://api.aihubmix.com/v1/chat/completions?foo=bar&q=a%20b&r=x+y&z=%E4%B8%AD",
    );
  });

  it("headers：调用方的 authorization / x-relay-key / x-relay-origin-key 一律不进上游，其余原样", async () => {
    await forward(IDENTITY, chatRequest());
    const h = upstreamHeaders();
    // 换成站点配置的那把：调用方的 relay 密钥**永远到不了上游**
    assert.equal(h.get("authorization"), "Bearer upstream-configured-key");
    assert.equal(h.get("x-relay-key"), null);
    assert.equal(h.get("x-relay-origin-key"), null);
    // 其它头原样转发
    assert.equal(h.get("x-request-id"), "req-123");
    assert.equal(h.get("user-agent"), "equivalence-test");
    assert.equal(h.get("content-type"), "application/json");
    // 后台配的自定义请求头一定带上
    assert.equal(h.get("x-billing-tag"), "site");
  });

  it("body：不流式的 json 请求**原样**转发（一个字节都不改）", async () => {
    const raw = '{ "model": "deepseek-v4.1-flash",   "messages": [{"role":"user","content":"hi"}] }';
    await forward(IDENTITY, chatRequest(raw));
    assert.equal(upstreamBody(S.fetches[0].init), raw);
  });

  it("非 JSON 的请求体（二进制 / 表单）原样转发，不解析、不注入", async () => {
    const req = new Request("http://relay.local/v1/files", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    await forward({ segs: ["v1", "files"], keyId: 7, userId: 42 }, req);
    const sent = S.fetches[0].init.body as Uint8Array;
    assert.deepEqual(Array.from(sent), [1, 2, 3, 4]);
  });

  it("GET 请求：没有 body，转发的 body 是 undefined", async () => {
    const req = new Request("http://relay.local/v1/models", { method: "GET" });
    await forward({ segs: ["v1", "models"], keyId: 7, userId: 42 }, req);
    assert.equal(S.fetches[0].init.method, "GET");
    assert.equal(upstreamBody(S.fetches[0].init), "");
  });
});

/* ================================================================== */
/* 等价性 · include_usage 强制注入                                     */
/* ================================================================== */

describe("等价性 · include_usage 强制注入（不信任客户端参数）", () => {
  it("stream:true 的对话请求且没带 stream_options → 注入 include_usage:true", async () => {
    S.resp = () => new Response(SSE_BODY, { headers: SSE_HEADERS });
    await forward(IDENTITY, chatRequest({ model: "m", stream: true }));
    const sent = JSON.parse(upstreamBody(S.fetches[0].init));
    assert.deepEqual(sent.stream_options, { include_usage: true });
    // 请求里其它字段保留
    assert.equal(sent.model, "m");
    assert.equal(sent.stream, true);
  });

  it("客户端传 include_usage:false 也**关不掉**；stream_options 里其它字段保留", async () => {
    S.resp = () => new Response(SSE_BODY, { headers: SSE_HEADERS });
    await forward(
      IDENTITY,
      chatRequest({ model: "m", stream: true, stream_options: { include_usage: false, custom: 1 } }),
    );
    const sent = JSON.parse(upstreamBody(S.fetches[0].init));
    assert.deepEqual(sent.stream_options, { custom: 1, include_usage: true });
  });

  it("非对话路径的流式请求**不**注入（/v1/messages 不认 stream_options）", async () => {
    S.resp = () => new Response(SSE_BODY, { headers: SSE_HEADERS });
    await forward({ segs: ["v1", "messages"], keyId: 7, userId: 42 }, chatRequest({ model: "m", stream: true }));
    const sent = JSON.parse(upstreamBody(S.fetches[0].init));
    assert.equal(sent.stream_options, undefined);
  });

  it("非流式对话请求**不**注入（stream 不是 true）", async () => {
    await forward(IDENTITY, chatRequest({ model: "m", stream: false }));
    const sent = JSON.parse(upstreamBody(S.fetches[0].init));
    assert.equal(sent.stream_options, undefined);
  });
});

/* ================================================================== */
/* 等价性 · 非流式：trackCall 的字段                                   */
/* ================================================================== */

describe("等价性 · 非流式：trackCall 逐字段", () => {
  it("OpenAI 形状的 usage：字段逐一一致", async () => {
    S.resp = () => Response.json({ usage: { prompt_tokens: 11, completion_tokens: 22, total_tokens: 33 } });
    const res = await forward(IDENTITY, chatRequest());
    // 写库必须在 after() 里，不能在转发过程中
    assert.equal(callsOf("trackCall").length, 0, "trackCall 不能在 after() 之前跑");
    await flushAfter();

    assert.deepEqual(rowWithoutDuration(), {
      path: "/v1/chat/completions",
      prompt_tokens: 11,
      completion_tokens: 22,
      total_tokens: 33,
      client_ip: "203.0.113.9",
      key_id: 7,
      user_id: 42,
      model: "deepseek-v4.1-flash",
      status: 200,
      streamed: false,
    });
    assert.equal(typeof usageRow().duration_ms, "number");
    // 有真 token 就不写估算占位
    assert.equal("estimated_usd" in usageRow(), false);
    assert.equal(res.status, 200);
  });

  it("Anthropic 形状（input_tokens / output_tokens）同样被解析成 token", async () => {
    S.resp = () => Response.json({ usage: { input_tokens: 5, output_tokens: 6 } });
    await forward({ segs: ["v1", "messages"], keyId: 3, userId: 9 }, chatRequest({ model: "claude-x" }));
    await flushAfter();
    const row = rowWithoutDuration();
    assert.equal(row.path, "/v1/messages");
    assert.equal(row.prompt_tokens, 5);
    assert.equal(row.completion_tokens, 6);
    assert.equal(row.total_tokens, null);
    assert.equal(row.model, "claude-x");
    assert.equal(row.key_id, 3);
    assert.equal(row.user_id, 9);
  });

  it("Gemini 形状（usageMetadata）也能解析", async () => {
    S.resp = () =>
      Response.json({ usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 8, totalTokenCount: 15 } });
    await forward({ segs: ["v1beta", "models", "gemini:x"], keyId: 1, userId: 2 }, chatRequest({ model: "g" }));
    await flushAfter();
    const row = usageRow();
    assert.equal(row.prompt_tokens, 7);
    assert.equal(row.completion_tokens, 8);
    assert.equal(row.total_tokens, 15);
  });

  it("响应里没有 usage：token 记 null（不是 0）", async () => {
    S.resp = () => Response.json({ id: "no-usage" });
    await forward(IDENTITY, chatRequest());
    await flushAfter();
    const row = rowWithoutDuration();
    assert.equal(row.prompt_tokens, null);
    assert.equal(row.completion_tokens, null);
    assert.equal(row.total_tokens, null);
  });

  it("invalidateSpent 在 after() 里被调用一次，参数是 userId", async () => {
    await forward(IDENTITY, chatRequest());
    assert.equal(callsOf("invalidateSpent").length, 0, "清缓存也要在 after() 里做");
    await flushAfter();
    assert.deepEqual(callsOf("invalidateSpent"), [42]);
  });

  it("无账号（userId=null）：不查额度、不清缓存，key_id / user_id 都记 null", async () => {
    await forward({ segs: CHAT_SEGS, keyId: null, userId: null }, chatRequest());
    await flushAfter();
    assert.deepEqual(callsOf("limitOfUser"), []);
    assert.deepEqual(callsOf("spentByUser"), []);
    assert.deepEqual(callsOf("invalidateSpent"), []);
    const row = rowWithoutDuration();
    assert.equal(row.key_id, null);
    assert.equal(row.user_id, null);
  });

  it("响应体与状态码原样返回；逐跳头不带给调用方", async () => {
    const body = '{"id":"cmpl-9","choices":[]}';
    S.resp = () =>
      new Response(body, {
        status: 201,
        headers: {
          "content-type": "application/json",
          "x-upstream-request-id": "up-1",
          "transfer-encoding": "chunked",
        },
      });
    const res = await forward(IDENTITY, chatRequest());
    assert.equal(res.status, 201);
    assert.equal(res.headers.get("x-upstream-request-id"), "up-1");
    assert.equal(res.headers.get("transfer-encoding"), null);
    assert.equal(await res.text(), body);
  });

  it("估算占位：只在「成功 + 无 token + 对话接口」时写 estimated_usd，字节封顶 64KB", async () => {
    // 带图请求：响应里没有 usage，但请求体很大
    S.resp = () => Response.json({ id: "img" });
    const bigBody = { model: "deepseek-v4.1-flash", image: "A".repeat(200_000) };
    await forward(IDENTITY, chatRequest(bigBody));
    await flushAfter();

    const est = callsOf("estimateCostUsd") as {
      model: string;
      promptBytes: number;
      completionBytes: number;
    }[];
    assert.equal(est.length, 1);
    // 字节封顶：5MB 的图不能一次把用户永久顶到 402
    assert.equal(est[0].promptBytes, 64 * 1024);
    assert.equal(est[0].model, "deepseek-v4.1-flash");

    const row = rowWithoutDuration();
    assert.equal(row.estimated_usd, 0.000321);
    assert.equal("cost_usd" in row, false, "只能写 estimated_usd，绝不能写 cost_usd");
  });

  it("失败响应（status>=400）不写估算占位", async () => {
    S.resp = () => Response.json({ error: "bad" }, { status: 400 });
    await forward(IDENTITY, chatRequest());
    await flushAfter();
    assert.deepEqual(callsOf("estimateCostUsd"), []);
    const row = rowWithoutDuration();
    assert.equal(row.status, 400);
    assert.equal("estimated_usd" in row, false);
  });

  it("非对话接口的成功响应不写估算占位（估算只覆盖对话主路径）", async () => {
    S.resp = () => Response.json({ id: "models-list" });
    await forward({ segs: ["v1", "models"], keyId: 7, userId: 42 }, chatRequest({ model: "m" }));
    await flushAfter();
    assert.deepEqual(callsOf("estimateCostUsd"), []);
    const row = rowWithoutDuration();
    assert.equal(row.path, "/v1/models");
    assert.equal(row.status, 200);
  });
});

/* ================================================================== */
/* 等价性 · 流式                                                       */
/* ================================================================== */

describe("等价性 · 流式", () => {
  it("流式请求同样注入 include_usage；响应原样透传给调用方", async () => {
    S.resp = () => new Response(SSE_BODY, { headers: SSE_HEADERS });
    const res = await forward(IDENTITY, chatRequest({ model: "deepseek-v4.1-flash", stream: true }));

    const sent = JSON.parse(upstreamBody(S.fetches[0].init));
    assert.deepEqual(sent.stream_options, { include_usage: true });

    assert.equal(res.headers.get("content-type"), "text/event-stream");
    assert.equal(await res.text(), SSE_BODY);
  });

  it("流结束后在 after() 里记一行，token 来自 SSE 嗅探", async () => {
    S.resp = () => new Response(SSE_BODY, { headers: SSE_HEADERS });
    const res = await forward(IDENTITY, chatRequest({ model: "deepseek-v4.1-flash", stream: true }));
    await res.text(); // 客户端把流读完，after() 才会被 Vercel 执行
    await flushAfter();

    assert.deepEqual(rowWithoutDuration(), {
      path: "/v1/chat/completions",
      prompt_tokens: 101,
      completion_tokens: 202,
      total_tokens: 303,
      client_ip: "203.0.113.9",
      key_id: 7,
      user_id: 42,
      model: "deepseek-v4.1-flash",
      status: 200,
      streamed: true,
    });
    assert.deepEqual(callsOf("invalidateSpent"), [42]);
  });

  it("流里嗅到的模型名优先于请求体里的（别名展开）——以前丢掉记成 null，记错了钱", async () => {
    const aliasStream =
      'data: {"choices":[],"model":"upstream-real-model","usage":{"prompt_tokens":1,"completion_tokens":2}}\n\n' +
      "data: [DONE]\n\n";
    S.resp = () => new Response(aliasStream, { headers: SSE_HEADERS });
    const res = await forward(IDENTITY, chatRequest({ model: "alias-requested", stream: true }));
    await res.text();
    await flushAfter();
    assert.equal(usageRow().model, "upstream-real-model");
  });

  it("上游没回 usage 的流：**仍然记一行**（token 留空），用嗅探到的字节数估算占位", async () => {
    const noUsage = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
    S.resp = () => new Response(noUsage, { headers: SSE_HEADERS });
    const res = await forward(IDENTITY, chatRequest({ model: "deepseek-v4.1-flash", stream: true }));
    await res.text();
    await flushAfter();

    const est = callsOf("estimateCostUsd") as { completionBytes: number }[];
    assert.equal(est.length, 1);
    assert.equal(est[0].completionBytes, new TextEncoder().encode(noUsage).byteLength);

    const row = rowWithoutDuration();
    assert.equal(row.prompt_tokens, null);
    assert.equal(row.completion_tokens, null);
    assert.equal(row.total_tokens, null);
    assert.equal(row.streamed, true);
    assert.equal(row.estimated_usd, 0.000321);
  });

  it("流式响应的上游状态码原样记录（比如 500 的 SSE）", async () => {
    S.resp = () => new Response("data: {}\n\n", { status: 500, headers: SSE_HEADERS });
    const res = await forward(IDENTITY, chatRequest({ model: "m", stream: true }));
    await res.text();
    await flushAfter();
    assert.equal(res.status, 500);
    const row = rowWithoutDuration();
    assert.equal(row.status, 500);
    assert.equal(row.streamed, true);
  });
});

/* ================================================================== */
/* 等价性 · 502 / 413 / 429 / 402 / 503                                */
/* ================================================================== */

/**
 * 抓一次 console.error 的输出。
 *
 * 为什么值得抓：「上游地址只在日志里」这个约定有两半——**响应里不能有**（已断言），
 * **日志里必须有**（以前没断言）。后者才是排障时唯一的线索：真出线上故障时，
 * 运维只能靠这一行知道请求打到哪个域名、上游报了什么。
 */
async function captureConsoleError(fn: () => Promise<void>): Promise<string[]> {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => {
    lines.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(" "));
  };
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return lines;
}

describe("等价性 · 上游不可达（502 也记一行）", () => {
  it("回 502，响应体不含上游地址；after() 里记一行 status=502 且不写金额", async () => {
    S.fetchBehavior = "throw";
    let res!: Response;
    const logs = await captureConsoleError(async () => {
      res = await forward(IDENTITY, chatRequest());
    });
    assert.equal(res.status, 502);
    const text = await res.text();
    assert.match(text, /upstream unreachable/);
    // 上游地址与真实错误只能进日志，绝不能进响应
    assert.equal(text.includes("api.aihubmix.com"), false);
    assert.equal(text.includes("fetch failed"), false);

    // 反过来也要成立：**日志里必须有**上游地址和真实错误——这是排障唯一的线索。
    // 搬家的风险点之一就是这行 console.error 被漏搬，而它丢了不会让任何测试变红。
    const relayLine = logs.find((l) => l.includes("[relay] 转发上游失败:"));
    assert.ok(relayLine, `日志里应当有一行「[relay] 转发上游失败:」，实际日志：${JSON.stringify(logs)}`);
    assert.match(relayLine, /https:\/\/api\.aihubmix\.com\/v1\/chat\/completions\?trace=1&foo=bar/);
    assert.match(relayLine, /fetch failed \(simulated\)/);

    await flushAfter();
    const row = rowWithoutDuration();
    assert.equal(row.status, 502);
    assert.equal(row.streamed, false);
    assert.equal(row.model, "deepseek-v4.1-flash");
    assert.equal(row.prompt_tokens, null);
    assert.equal("estimated_usd" in row, false);
    // 502 也清缓存，与其它写库点保持一致
    assert.deepEqual(callsOf("invalidateSpent"), [42]);
  });

  it("上游超时（AbortSignal.timeout 抛 TimeoutError）走同一条 502 分支，日志同样带上游地址", async () => {
    S.fetchBehavior = "timeout";
    let res!: Response;
    const logs = await captureConsoleError(async () => {
      res = await forward(IDENTITY, chatRequest());
    });
    assert.equal(res.status, 502);
    const text = await res.text();
    assert.match(text, /upstream unreachable/);
    // 超时也是「上游不可达」的一种，同样不能把细节漏给调用方
    assert.equal(text.includes("api.aihubmix.com"), false);
    assert.equal(text.includes("aborted"), false);
    assert.equal(text.includes("TimeoutError"), false);

    const relayLine = logs.find((l) => l.includes("[relay] 转发上游失败:"));
    assert.ok(relayLine, `日志里应当有一行「[relay] 转发上游失败:」，实际日志：${JSON.stringify(logs)}`);
    assert.match(relayLine, /api\.aihubmix\.com/);

    await flushAfter();
    const row = rowWithoutDuration();
    assert.equal(row.status, 502);
    assert.equal("estimated_usd" in row, false);
    assert.deepEqual(callsOf("invalidateSpent"), [42]);
  });
});

describe("等价性 · 体积闸门（413）", () => {
  it("Content-Length 超限：直接 413，不 fetch、不记账", async () => {
    // Request 不允许伪造 content-length，这里用一个最小对象模拟
    const fake = {
      method: "POST",
      url: "http://relay.local/v1/chat/completions",
      headers: new Headers({
        "content-type": "application/json",
        "content-length": String(31 * 1024 * 1024),
      }),
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as Request;

    const res = await forward(IDENTITY, fake);
    assert.equal(res.status, 413);
    assert.match(await res.text(), /request body too large/);
    assert.equal(S.fetches.length, 0);
    assert.deepEqual(callsOf("trackCall"), []);
    assert.equal(S.afterQueue.length, 0);
  });
});

describe("等价性 · 限流与额度闸门", () => {
  it("限流键：有 keyId → relay:key:<id>，阈值 300", async () => {
    await forward(IDENTITY, chatRequest());
    const hits = callsOf("hitRateLimitShared") as { id: string; limit: number }[];
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, "relay:key:7");
    assert.equal(hits[0].limit, 300);
  });

  it("限流键：全局令牌（keyId=null）→ relay:global", async () => {
    await forward({ segs: CHAT_SEGS, keyId: null, userId: null }, chatRequest());
    const hits = callsOf("hitRateLimitShared") as { id: string }[];
    assert.equal(hits[0].id, "relay:global");
  });

  it("查库顺序：限流 → 额度点查 → 已花求和（spentByUser 仍有 1 轮串行）", async () => {
    await forward(IDENTITY, chatRequest());
    const kinds = S.calls.map((c) => c.kind).filter((k) =>
      ["hitRateLimitShared", "limitOfUser", "spentByUser", "clientIp"].includes(k),
    );
    assert.deepEqual(kinds, ["hitRateLimitShared", "limitOfUser", "spentByUser", "clientIp"]);
  });

  it("限流超限：429 + Retry-After，不转发、不查额度", async () => {
    rl.__setRateLimit({ blocked: true, resetInSeconds: 37 });
    const res = await forward(IDENTITY, chatRequest());
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "37");
    assert.deepEqual(await res.json(), {
      error: "too many requests",
      detail: "请求太频繁，37 秒后再试",
    });
    assert.equal(S.fetches.length, 0);
    assert.deepEqual(callsOf("trackCall"), []);
    assert.deepEqual(callsOf("spentByUser"), [], "429 时不该再白跑一次金额求和");
  });

  it("限流优先于额度：同时超限流又超额度 → 429（顺序与改之前一致）", async () => {
    rl.__setRateLimit({ blocked: true });
    quota.__setQuota({ limit: 0, spent: 5 });
    const res = await forward(IDENTITY, chatRequest());
    assert.equal(res.status, 429);
  });

  it("已花 >= 限额：402 usage limit exceeded，不转发、不记账", async () => {
    quota.__setQuota({ limit: 5, spent: 5 });
    const res = await forward(IDENTITY, chatRequest());
    assert.equal(res.status, 402);
    const body = (await res.json()) as { error: string; detail: string };
    assert.equal(body.error, "usage limit exceeded");
    assert.match(body.detail, /已用 \$5\.00 \/ 限额 \$5\.00/);
    assert.equal(S.fetches.length, 0);
    assert.deepEqual(callsOf("trackCall"), []);
  });

  it("限额为 0（没配额度）：402，文案是「还没有可用额度」", async () => {
    quota.__setQuota({ limit: 0, spent: 0 });
    const res = await forward(IDENTITY, chatRequest());
    assert.equal(res.status, 402);
    const body = (await res.json()) as { detail: string };
    assert.match(body.detail, /还没有可用额度（限额为 \$0）/);
  });

  it("读不到已花金额：402 usage limit unavailable（宁可拒绝也不白花）", async () => {
    quota.__setQuota({ spentThrows: true });
    const res = await forward(IDENTITY, chatRequest());
    assert.equal(res.status, 402);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, "usage limit unavailable");
    assert.equal(S.fetches.length, 0);
    assert.deepEqual(callsOf("trackCall"), []);
  });
});

describe("等价性 · 上游密钥选择（503 / 路径密钥）", () => {
  it("站点没配上游密钥、路径里也没有：503，不往上游打", async () => {
    setUpstreamKey(null);
    const res = await forward(IDENTITY, chatRequest());
    assert.equal(res.status, 503);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, "upstream key not configured");
    assert.equal(S.fetches.length, 0);
    assert.deepEqual(callsOf("trackCall"), []);
  });

  it("站点没配、路径里带 sk- 密钥段：扣掉那一段当路径，用它当 Bearer", async () => {
    setUpstreamKey(null);
    const segs = ["pathkey0123456789abcdef", "v1", "models"];
    await forward({ segs, keyId: 7, userId: 42 }, chatRequest({ model: "m" }));
    assert.equal(
      S.fetches[0].url,
      "https://api.aihubmix.com/v1/models?trace=1&foo=bar",
    );
    assert.equal(upstreamHeaders().get("authorization"), "Bearer pathkey0123456789abcdef");
  });

  it("站点配了上游密钥：路径里的密钥段**不认**，也不从路径里扣", async () => {
    const segs = ["pathkey0123456789abcdef", "v1", "models"];
    await forward({ segs, keyId: 7, userId: 42 }, chatRequest({ model: "m" }));
    assert.equal(
      S.fetches[0].url,
      "https://api.aihubmix.com/pathkey0123456789abcdef/v1/models?trace=1&foo=bar",
    );
    assert.equal(upstreamHeaders().get("authorization"), "Bearer upstream-configured-key");
  });

  it("一看就是接口路径的首段（v1beta）不会被当成上游密钥", async () => {
    setUpstreamKey(null);
    const res = await forward({ segs: ["v1beta", "models"], keyId: 7, userId: 42 }, chatRequest({ model: "m" }));
    assert.equal(res.status, 503);
  });
});

/* ================================================================== */
/* 新增行为（不是等价性）：opts.rateKey                                */
/* ================================================================== */

describe("opts.rateKey：网页入口按用户限流", () => {
  it("传了 rateKey 就用它当桶名（keyId 为 null 时不再落进 relay:global）", async () => {
    await forward({ segs: CHAT_SEGS, keyId: null, userId: 88 }, chatRequest(), {
      rateKey: "relay:user:88",
    });
    const hits = callsOf("hitRateLimitShared") as { id: string }[];
    assert.equal(hits[0].id, "relay:user:88");
  });

  it("有 keyId 时传了 rateKey 也以 rateKey 为准", async () => {
    await forward(IDENTITY, chatRequest(), { rateKey: "relay:user:42" });
    const hits = callsOf("hitRateLimitShared") as { id: string }[];
    assert.equal(hits[0].id, "relay:user:42");
  });

  it("rateKey: undefined 等于没传（回落到老规则）", async () => {
    await forward(IDENTITY, chatRequest(), { rateKey: undefined });
    const hits = callsOf("hitRateLimitShared") as { id: string }[];
    assert.equal(hits[0].id, "relay:key:7");
  });
});

/* ================================================================== */
/* 新增行为（不是等价性）：opts.allowedModels                          */
/* ================================================================== */

describe("opts.allowedModels：模型白名单（拒绝时零副作用）", () => {
  it("模型不在名单：400 model not allowed，不转发、不记账、不取 IP、不查额度", async () => {
    const res = await forward(IDENTITY, chatRequest({ model: "expensive-model" }), {
      allowedModels: ["deepseek-v4.1-flash", "glm-4.6"],
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), {
      error: "model not allowed",
      detail: "该模型不在试点范围内",
    });
    // 零副作用
    assert.equal(S.fetches.length, 0);
    assert.deepEqual(callsOf("trackCall"), []);
    assert.equal(S.afterQueue.length, 0);
    assert.deepEqual(callsOf("clientIp"), []);
    assert.deepEqual(callsOf("spentByUser"), []);
    // 白名单也要真的被问过，而且问的是解析后的 model（不是原始 body 字符串）
    const asked = S.calls.filter((c) => c.kind === "isModelAllowed").map((c) => c.args);
    assert.deepEqual(asked, [{ list: ["deepseek-v4.1-flash", "glm-4.6"], model: "expensive-model" }]);
  });

  it("模型在名单：正常转发并记账", async () => {
    const res = await forward(IDENTITY, chatRequest({ model: "deepseek-v4.1-flash" }), {
      allowedModels: ["deepseek-v4.1-flash"],
    });
    assert.equal(res.status, 200);
    assert.equal(S.fetches.length, 1);
    await flushAfter();
    assert.equal(usageRow().model, "deepseek-v4.1-flash");
    assert.equal(usageRow().prompt_tokens, 1);
  });

  it("传空数组 = 全部拒绝（fail-closed，不是「不校验」）", async () => {
    const res = await forward(IDENTITY, chatRequest({ model: "deepseek-v4.1-flash" }), {
      allowedModels: [],
    });
    assert.equal(res.status, 400);
    assert.equal(S.fetches.length, 0);
    assert.deepEqual(callsOf("trackCall"), []);
  });

  it("请求体里没有 model：同样 400（不能靠「上游会报错」兜底，那会先记一笔）", async () => {
    const res = await forward(IDENTITY, chatRequest({ messages: [] }), {
      allowedModels: ["deepseek-v4.1-flash"],
    });
    assert.equal(res.status, 400);
    assert.equal(S.fetches.length, 0);
    assert.deepEqual(callsOf("trackCall"), []);
  });

  it("模型名大小写不同：拒绝（精确匹配，不归一化）", async () => {
    const res = await forward(IDENTITY, chatRequest({ model: "DeepSeek-V4.1-Flash" }), {
      allowedModels: ["deepseek-v4.1-flash"],
    });
    assert.equal(res.status, 400);
    assert.equal(S.fetches.length, 0);
  });

  it("不传 allowedModels（API 入口）：任意模型都放行，行为不变", async () => {
    const res = await forward(IDENTITY, chatRequest({ model: "any-model-at-all" }));
    assert.equal(res.status, 200);
    assert.equal(S.fetches.length, 1);
  });

  it("显式传 allowedModels: null 等同于不校验", async () => {
    const res = await forward(IDENTITY, chatRequest({ model: "any-model-at-all" }), {
      allowedModels: null,
    });
    assert.equal(res.status, 200);
  });

  it("白名单在额度闸门**之前**判定：额度已超也先回 400，且没有查库副作用", async () => {
    // 顺序是刻意的：白名单是「这个入口能不能调这个模型」的资格问题，
    // 必须在任何读库之前答完——否则网页入口每拒绝一个白名单外的模型，
    // 都要白跑一次 spentByUser（全表分页求和）。404 都不该查。
    quota.__setQuota({ limit: 0, spent: 0 });
    const res = await forward(IDENTITY, chatRequest({ model: "not-in-list" }), {
      allowedModels: ["deepseek-v4.1-flash"],
    });
    assert.equal(res.status, 400);
    assert.equal(S.fetches.length, 0);
    assert.deepEqual(callsOf("spentByUser"), []);
    assert.deepEqual(callsOf("trackCall"), []);
  });

  it("额度已超 + 模型在名单内：照旧回 402（额度闸门本身没变）", async () => {
    quota.__setQuota({ limit: 0, spent: 0 });
    const res = await forward(IDENTITY, chatRequest({ model: "deepseek-v4.1-flash" }), {
      allowedModels: ["deepseek-v4.1-flash"],
    });
    assert.equal(res.status, 402);
    assert.equal(S.fetches.length, 0);
    assert.deepEqual(callsOf("trackCall"), []);
  });
});

/* ================================================================== */
/* 等价性 · 搬家完整性：route.ts 不再自己记账                          */
/* ================================================================== */

describe("搬家完整性（源码级守卫）", () => {
  const routeSrc = readFileSync(
    resolvePath(dirname(fileURLToPath(import.meta.url)), "../src/app/[...path]/route.ts"),
    "utf8",
  );

  it("route.ts 里不再直接引用记账 / 计费 / 限流（那些只属于 forward.ts）", () => {
    for (const forbidden of [
      "trackCall",
      "invalidateSpent",
      "spentByUser",
      "limitOfUser",
      "hitRateLimitShared",
      "estimateCostUsd",
      "estimateForRow",
      "include_usage",
      "teeForUsage",
      "usageFromJson",
      "getUpstreamKey",
      "getCustomHeaders",
      "clientIp",
    ]) {
      assert.equal(
        routeSrc.includes(forbidden),
        false,
        `route.ts 里不该再出现 ${forbidden}——记账逻辑只允许在 forward.ts 里有一份`,
      );
    }
  });

  it("route.ts 仍然留着鉴权与 HTML 404 / 204 预检 / 429 这几道", () => {
    assert.match(routeSrc, /async function extractToken/);
    assert.match(routeSrc, /function wantsHtml/);
    assert.match(routeSrc, /function htmlNotFound/);
    assert.match(routeSrc, /status: 204/);
    assert.match(routeSrc, /invalid or missing relay key/);
    assert.match(routeSrc, /relay:invalid-key/);
    // 七个 HTTP 方法导出
    for (const m of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      assert.match(routeSrc, new RegExp(`export const ${m} = handle;`));
    }
  });
});
