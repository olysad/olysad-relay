/**
 * W1：Waffo **双公钥**改造的测试闸门——「两把都验 + 钥匙环境绑定 body.mode」。
 *
 * ## 为什么这个文件存在（先读这一段再改代码）
 *
 * 2026-12-10 之前 `relay_settings` 只存了一把 webhook 公钥（实测是 **Test** 那把），
 * 于是真实付款（`prod` 推送）必然验签失败：钱付了、事件进不来，而且验签代码看起来
 * 完全正确、无从下手。这就是技术债 W1。
 *
 * 修法不是「把两把拼起来随便试」，而是：
 *   1. prod / test 两把公钥各读各的（`getWaffoWebhookPublicKey(env)`）；
 *   2. 路由按 `prod → test` 顺序各验一次；
 *   3. **验中的那把钥匙所属的环境，必须严格等于 body 里的 `mode`**，否则 401。
 *
 * 第 3 步是「两把都验」能安全成立的全部前提：**删掉它，任何拿着 Test 私钥的人
 * （Test 是所有店铺共用的平台级密钥）就都能伪造一条 `mode: "prod"` 的已付款事件。**
 * `waffo.test.ts` 里那批用例**抓不到这件事**——它们只测 `verifyWebhookSignature`
 * 单把钥匙的验签，而「拿 test 钥匙签的、声称自己是 prod」这个组合，在纯验签层面
 * 是**完全合法**的（签名确实是真的）。所以这里必须在**路由层**用状态码钉住。
 *
 * ## 三层结构（下面的 describe 顺序就是契约 A / B / C 三组）
 *
 * | 组 | 被测对象 | 怎么测 |
 * | --- | --- | --- |
 * | A | `verifyWebhookSignature` / `parseWaffoEnv` 纯函数 | 直接调用，不断网不连库 |
 * | B | `settings.getWaffoWebhookPublicKey()` 选钥与旧键回退 | `registerHooks` 把 `@/lib/supabase` 换成内存假库 |
 * | C | 真实 `POST` 路由（`src/app/api/pay/waffo/webhook/route.ts`） | 打桩依赖后直接 `await POST(req)`，断言状态码 |
 *
 * ## 打桩方案（都照本仓库已验证过的做法，没有发明新机制）
 *
 * - **B/C 用 `module.registerHooks`（同步、主线程）**，照 `tests/r2.test.ts` /
 *   `tests/chat-api.test.ts`。**不能用** `tests/register-ts.mjs` 那种 `register()`：
 *   那个钩子跑在独立 loader 线程，eval 出来的假模块看到的是另一个 `globalThis`，
 *   读不到测试线程设的控制面（chat-api.test.ts 里实测踩过，注释记着）。
 * - **B 组的假库必须真有 upsert 语义**：`r2.test.ts` 的 `fakeQuery` 里 `upsert`
 *   分支走的是 `settingRows.delete(key)`（它只需要跑通读路径）。这里要是照抄，
 *   「用 `setSetting` 存一把公钥、再读回来」会永远读到 null，
 *   **整组 B 会变成假绿**，所以本文件自己写了一个把值写进 Map 的版本。
 * - **C 组不启动 Next**：`next/server` 只提供类型 import（`import type`），
 *   真实 `Request` 就够了，照 `tests/chat-api.test.ts`。
 *
 * ## 环境变量
 *
 * `getSetting()` 在 `statsEnabled()` 为 false 时**直接 return null、根本不查库**
 * （见 settings.ts 的 `if (!statsEnabled()) return null`）。所以要测 B 组，
 * 必须先给假的 `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY`。值没有意义、不会被真的用来连库
 * ——`adminClient` 已经被钩子换成内存假实现。文件结束（`after`）时原样还原。
 *
 * ## 三条自查判据（每写完一条都对着问过）
 *
 * 1. **这行代码真被执行了吗？** —— 每组都在对应层面断言：A 直接调纯函数；
 *    B 断言 `getWaffoWebhookPublicKey()` 的**返回值**（不是断言假库里有几行）；
 *    C 断言**真实路由**吐出来的 `Response.status`（不是调用次数）。
 * 2. **把它改坏，测试会红吗？** —— 每条 `it` 的标题都写了它防的变异，
 *    末尾的实现说明里也逐条列了。最关键的两条（B-2 与 C-核心）用「对照组 + 反例」
 *    成对写：只留反例会「全 401 也全绿」，只留对照组会「全 200 也全绿」。
 * 3. **断言的是结果还是账面数？** —— 全部断「对外可见的结果」：
 *    验签的布尔值、选钥拿到的 PEM 是否就是那把、HTTP 状态码。
 *    没有一条断言内部函数被调了几次这种账面数。
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { registerHooks } from "node:module";
import { existsSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/* ================================================================== */
/* 0. 环境变量：先存原值，最后原样还回去                                */
/* ================================================================== */

/*
 * `getSetting()` 依赖 `statsEnabled()`，而它只看这两个变量。测试里补假值，
 * 让「面板里的公钥」这条路真的走到假库；不补的话 `getSetting` 恒 null，
 * B 组四条会全部退化成「什么都没测」。
 */
const ENV_NAMES = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SETTINGS_SECRET"] as const;
const savedEnv = new Map<string, string | undefined>();
for (const n of ENV_NAMES) savedEnv.set(n, process.env[n]);
process.env.SUPABASE_URL = "https://fake.supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-role-key";
// 加密钥匙固定住（公钥是明码存的，这里只是让同进程内的行为稳定）
process.env.SETTINGS_SECRET = "waffo-double-key-test-secret";

function restoreEnv(): void {
  for (const n of ENV_NAMES) {
    const v = savedEnv.get(n);
    if (v === undefined) delete process.env[n];
    else process.env[n] = v;
  }
}

/* ================================================================== */
/* 1. 内存密钥对：**运行时生成，绝不写真实公钥进文件**                  */
/* ================================================================== */

interface TestKeyPair {
  /** spki 格式的 PEM，就是存进 relay_settings 的那份 */
  pem: string;
  privateKey: KeyObject;
}

function newKeyPair(): TestKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { pem: publicKey.export({ type: "spki", format: "pem" }) as string, privateKey };
}

/*
 * 四把钥匙，作用各不相同。**A/B/C 三轮共用同一对**，这样「A 组验过的密钥」
 * 和「C 组路由里用的密钥」是同一批，不会出现「各测各的、谁也不挨着谁」。
 *
 *   PROD / TEST       —— 一对正常钥匙，分别当 prod / test 公钥用
 *   ATTACKER          —— 谁都不是的钥匙：模拟「不知道任何真私钥的人自己造一对」
 *                        （C 组「两把都验不过」用它签）
 */
const PROD = newKeyPair();
const TEST = newKeyPair();
const ATTACKER = newKeyPair();

/** 按官方口径签一份：签名原文 `${t}.${原始 body}` → RSA-SHA256 → base64 */
function signBody(rawBody: string, t: number, key: KeyObject): string {
  return sign("sha256", Buffer.from(`${t}.${rawBody}`, "utf8"), key).toString("base64");
}

/** 每次调用取此刻的时间戳：路由内部用的是真实 `Date.now()`，必须落在 45 分钟窗口内 */
function nowT(): number {
  return Date.now();
}

/* ================================================================== */
/* 2. 内存假 Supabase（**真 upsert 语义**，只够 settings.ts 用）        */
/* ================================================================== */

/*
 * ⚠️ 和 `tests/r2.test.ts` 的 `fakeQuery` 的关键区别（别照抄那个）：
 * r2 那边 `upsert()` 只是把 `mode` 置成 "other"，然后在 `then` 里
 * `settingRows.delete(key)` —— 它是靠「删除」来模拟写入，因为 r2 的用例只读不写。
 * 这里要测「保存公钥之后能读回来」，照抄的话写进去的值立刻被删掉，读永远是 null，
 * 于是「两把都配了各取各的」这条会因为**库是空的**而绿得毫无意义。
 * 所以下面按 op 分派：select 读、upsert 写、delete 删。
 */
const settingRows = new Map<string, string>();

interface FakeOp {
  kind: "select" | "upsert" | "delete" | "insert" | "update";
  row: Record<string, unknown> | null;
}

function fakeQuery(table: string) {
  const filters: [string, unknown][] = [];
  let op: FakeOp = { kind: "select", row: null };

  const builder: Record<string, unknown> & PromiseLike<{ data: unknown; error: null }> = {
    select() {
      // upsert().select() 也是这个（waffoEventStore 那种链式），这里以 op 为准
      return builder;
    },
    insert(row: Record<string, unknown>) {
      op = { kind: "insert", row };
      return builder;
    },
    upsert(row: Record<string, unknown>) {
      op = { kind: "upsert", row };
      return builder;
    },
    update(row: Record<string, unknown>) {
      op = { kind: "update", row };
      return builder;
    },
    delete() {
      op = { kind: "delete", row: null };
      return builder;
    },
    eq(col: string, val: unknown) {
      filters.push([col, val]);
      return builder;
    },
    maybeSingle() {
      return builder;
    },
    then<R1 = { data: unknown; error: null }, R2 = never>(
      onFulfilled?: ((v: { data: unknown; error: null }) => R1 | PromiseLike<R1>) | null,
      onRejected?: ((r: unknown) => R2 | PromiseLike<R2>) | null,
    ): PromiseLike<R1 | R2> {
      const result = settle(table, op, filters);
      return Promise.resolve(result).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

/** 把一次 query 落到 Map 上，返回 PostgREST 形状的结果 */
function settle(
  table: string,
  op: FakeOp,
  filters: [string, unknown][],
): { data: unknown; error: null } {
  if (table !== "relay_settings") return { data: null, error: null };

  const keyOf = (): string | undefined => {
    // 优先用假行里的 key（upsert 的 row 自带），其次用 eq("key", …)（读 / 删）
    if (typeof op.row?.key === "string") return op.row.key;
    const k = filters.find(([c]) => c === "key")?.[1];
    return typeof k === "string" ? k : undefined;
  };

  switch (op.kind) {
    case "select": {
      const key = keyOf();
      const value = key !== undefined ? settingRows.get(key) : undefined;
      return { data: value === undefined ? null : { value }, error: null };
    }
    case "upsert": {
      const key = keyOf();
      if (key === undefined) return { data: null, error: null };
      // ← 这里就是「真 upsert」：写进 Map，不是删除
      settingRows.set(key, String(op.row?.value ?? ""));
      return { data: null, error: null };
    }
    case "delete": {
      const key = keyOf();
      if (key !== undefined) settingRows.delete(key);
      return { data: null, error: null };
    }
    default:
      return { data: null, error: null };
  }
}

/* ================================================================== */
/* 3. 模块钩子：把生产模块换成假实现，真实路由一行不改地跑              */
/* ================================================================== */

const FAKE_SOURCES: Record<string, string> = {
  /* ---------------- B 组用：settings 的假库 ---------------- */
  "waffo-dk-fake-supabase": `
export function adminClient() {
  return { from: (table) => globalThis.__waffoDkFake.from(table) };
}`,
  "waffo-dk-fake-supabase-js": `
export function createClient() {
  throw new Error("测试里不许真的创建 Supabase 客户端（会连库）");
}`,

  /* ---------------- C 组用：路由的四个依赖 ---------------- */
  /*
   * `@/lib/config`：只换 statsEnabled。默认 true，让「落库」这条路可达；
   * 单独测「统计未启用」时再��成 false（本文件的用例不需要，保留能力不写死）。
   */
  "waffo-dk-fake-config": `
export function statsEnabled() {
  return globalThis.__waffoDkRoute.statsEnabled;
}
export const SUPABASE_URL = "https://fake.supabase.test";
export const SUPABASE_SERVICE_KEY = "fake-service-role-key";`,

  /*
   * `@/lib/settings`：**两把公钥由测试逐条编排**，返回 null 表示「没配」。
   *
   * ⚠️ 注意这里返回的是**真的 PEM 字符串**，路由拿它去跑**真的**
   * `verifyWebhookSignature`（`@/lib/waffo` 没打桩）。所以「钥匙环境 ≠ mode
   * 必须 401」这条断的是真验签 + 真绑定逻辑，不是假函数自己说了算。
   */
  "waffo-dk-fake-settings": `
export async function getWaffoWebhookPublicKey(env) {
  const S = globalThis.__waffoDkRoute;
  S.keyCalls.push(env);
  return env === "prod" ? S.keys.prod : S.keys.test;
}`,

  /* `@/lib/ratelimit`：默认放行；要测 429 时把它关掉（本文件不测 429，留给别的用例） */
  "waffo-dk-fake-ratelimit": `
export function hitRateLimit() {
  return globalThis.__waffoDkRoute.limit;
}`,

  /* `@/lib/waffoEventStore`：记录落库，按编排返回 "inserted" / "duplicate" / 抛错 */
  "waffo-dk-fake-event-store": `
export async function saveEvent(event, rawBody) {
  const S = globalThis.__waffoDkRoute;
  S.saved.push({ event, rawBody });
  if (S.saveThrows) throw new Error(S.saveThrows);
  return S.saveResult;
}`,

  /*
   * `@/lib/waffoCredit`：**入账编排整块打桩**。
   *
   * 为什么必须打桩：C 组测的是「验签 → 落库 → 响应码」这条路由骨架，
   * 真入账要查 `relay_pay_orders`、调事务 RPC，那是 `tests/waffo-credit.test.ts`
   * 的职责。不打桩的话路由会真的去查这个假库，查不到事件行 → `action: "retry"`
   * → 一律 503，C-1/C-2 这两个**对照组**当场红掉（2026-12-10 全量跑就踩到了）。
   *
   * ⚠️ 打桩**不降低 C-3 的强度**：C-3 断的是 401 且 `saved.length === 0`，
   * 那两条都在**入账之前**就成立了——验签/绑定拦下的事件根本走不到这个假模块。
   * 所以这个桩只影响「已经放行的事件拿到什么响应码」，动不了 W1 的安全闸门。
   *
   * 默认返回 `credited / ok`，让放行的事件回 200；要测「入账失败 → 503」时
   * 用 `routeCtl().creditOutcome` 把它编排成 `retry`。
   */
  "waffo-dk-fake-waffo-credit": `
export async function processEventCredit() {
  const S = globalThis.__waffoDkRoute;
  S.creditCalls += 1;
  return S.creditOutcome;
}
export async function creditPendingOrders() {
  // 路由里是 void creditPendingOrders(20).catch(...)，这里给个空实现即可；
  // 「顺带补账报错不能影响响应」由补账自己的测试覆盖
  const S = globalThis.__waffoDkRoute;
  S.pendingCalls += 1;
  return { scanned: 0, credited: 0, stillAwaiting: 0, needsAttention: 0, retried: 0, skipped: 0 };
}`,
};

/** specifier → 假模块 URL */
const FAKE_URLS: Record<string, string> = {
  // settings.ts 里写的是相对路径 "./supabase"；别名 @/lib/supabase 一并拦，防以后改写法
  "./supabase": "waffo-dk-fake-supabase",
  "@/lib/supabase": "waffo-dk-fake-supabase",
  "@supabase/supabase-js": "waffo-dk-fake-supabase-js",
  // 路由里写的是别名
  "@/lib/config": "waffo-dk-fake-config",
  "@/lib/settings": "waffo-dk-fake-settings",
  "@/lib/ratelimit": "waffo-dk-fake-ratelimit",
  "@/lib/waffoEventStore": "waffo-dk-fake-event-store",
  "@/lib/waffoCredit": "waffo-dk-fake-waffo-credit",
};

/*
 * 为什么分成两个开关：
 *  - `libsActive` 控制 B 组（只换 supabase）；
 *  - `routeActive` 控制 C 组（换路由的四个依赖）。
 * settings.ts 在 B 组已经被加载过一次（它 import 的 "./supabase" 是相对路径），
 * C 组那批别名拦截不会影响已加载的模块，两套互不干扰。
 */
const hooksOn = { libs: false, route: false };

/**
 * 把 tsconfig 里的 `@/*`（→ `./src/*`）翻译成真实的 file URL。
 *
 * 为什么必须有这一步：生产路由用的是 `@/lib/settings` 这类别名，
 * **Node 完全不认识它**（它会当成 scoped 包 `@/lib` 去找 node_modules，
 * 报 `Cannot find package '@/lib'`）。`tests/resolve-ts.mjs` 只补扩展名、不认别名。
 *
 * 为什么不用 `stripTypeScriptTypes` 先转一遍再 eval：那等于把文件里的
 * `import type` 也抹掉，TypeScript 的**类型**导出在运行时并不存在——
 * 路由里 `import type { WaffoEnv }` 这类是纯类型，真实加载时 Node 的
 * type-stripping 会正确删掉；自己重写转译只会引入第二套语义。走真文件最诚实。
 *
 * 补扩展名照 `resolve-ts.mjs` 的候选顺序来（本项目里只会命中 .ts / .tsx）。
 */
const SRC_ROOT = new URL("../src/", import.meta.url);
const EXT_CANDIDATES = [".ts", ".tsx", ".js", ".mjs", ".json"];

function resolveAlias(specifier: string): string | null {
  if (!specifier.startsWith("@/")) return null;
  const base = new URL(specifier.slice(2), SRC_ROOT);
  const basePath = fileURLToPath(base);
  const candidates = [basePath, ...EXT_CANDIDATES.map((e) => basePath + e)];
  candidates.push(...EXT_CANDIDATES.map((e) => `${basePath}/index${e}`));
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) return pathToFileURL(c).href;
  }
  return null;
}

function registerFakeModules(): void {
  registerHooks({
    resolve(specifier, context, next) {
      if (hooksOn.libs) {
        const url = FAKE_URLS[specifier];
        // B 组只换 supabase 相关；路由那批别名留给 C 组
        if (url && (specifier === "./supabase" || specifier === "@/lib/supabase" || specifier === "@supabase/supabase-js")) {
          return { url, shortCircuit: true };
        }
      }
      if (hooksOn.route) {
        const url = FAKE_URLS[specifier];
        if (url) return { url, shortCircuit: true };
        /*
         * 没被兜成假模块的 `@/` 别名一律落到真实文件。
         * 这里**同时**处理了 `@/lib/waffo`（不打包：路由要跑的是真验签）
         * 和 `import type` 的那些——`types.ts` 之类纯类型导入会在 load 时被剥掉。
         */
        const real = resolveAlias(specifier);
        if (real) return { url: real, shortCircuit: true };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      const src = FAKE_SOURCES[url];
      if (src !== undefined && (hooksOn.libs || hooksOn.route)) {
        return { format: "module", shortCircuit: true, source: src };
      }
      return next(url, context);
    },
  });
}

/* ================================================================== */
/* 4. C 组的控制面                                                     */
/* ================================================================== */

interface RouteCtl {
  keys: { prod: string | null; test: string | null };
  keyCalls: string[];
  limit: { allowed: boolean };
  saveResult: "inserted" | "duplicate";
  saveThrows: string | null;
  saved: { event: { mode?: string; eventId: string }; rawBody: string }[];
  statsEnabled: boolean;
  /**
   * 假入账编排的返回值。默认「已入账、回 200」。
   *
   * 形状故意和真 `CreditOutcome` 一致（`state` / `action` / `idempotent` / `note`），
   * 这样路由里读它的那几行是真代码路径。
   */
  creditOutcome: { state: string | null; action: "ok" | "retry"; idempotent: boolean; note: string | null };
  /** 入账桩被调了几次（用来证明「验签拦下的事件根本没走到入账」） */
  creditCalls: number;
  /** 顺带补账桩被调了几次 */
  pendingCalls: number;
  reset(): void;
}

function routeCtl(): RouteCtl {
  return (globalThis as unknown as { __waffoDkRoute: RouteCtl }).__waffoDkRoute;
}

/* ================================================================== */
/* 5. 导入被测模块（**必须在钩子注册之后**，一律动态 import）           */
/* ================================================================== */

type WaffoLib = typeof import("../src/lib/waffo");
type SettingsLib = typeof import("../src/lib/settings");
type WebhookRoute = typeof import("../src/app/api/pay/waffo/webhook/route");

let waffo: WaffoLib;
let settings: SettingsLib;
let route: WebhookRoute;

before(async () => {
  (globalThis as unknown as { __waffoDkFake: unknown }).__waffoDkFake = { from: fakeQuery };
  (globalThis as unknown as { __waffoDkRoute: RouteCtl }).__waffoDkRoute = {
    keys: { prod: null, test: null },
    keyCalls: [],
    limit: { allowed: true },
    saveResult: "inserted",
    saveThrows: null,
    saved: [],
    statsEnabled: true,
    creditOutcome: { state: "credited", action: "ok", idempotent: false, note: null },
    creditCalls: 0,
    pendingCalls: 0,
    reset() {
      this.keys = { prod: null, test: null };
      this.keyCalls = [];
      this.limit = { allowed: true };
      this.saveResult = "inserted";
      this.saveThrows = null;
      this.saved = [];
      this.statsEnabled = true;
      this.creditOutcome = { state: "credited", action: "ok", idempotent: false, note: null };
      this.creditCalls = 0;
      this.pendingCalls = 0;
    },
  };

  registerFakeModules();

  // A 组：纯函数，无依赖，先拿下来（后面 B/C 的钩子开关对它没有任何影响）
  waffo = await import("../src/lib/waffo");

  // B 组：只开 libs 开关换掉 supabase
  hooksOn.libs = true;
  settings = await import("../src/lib/settings");
  hooksOn.libs = false;

  // C 组：开 route 开关换掉路由的四个依赖。settings 已在上面加载过，不受影响
  hooksOn.route = true;
  route = await import("../src/app/api/pay/waffo/webhook/route");
  hooksOn.route = false;
});

beforeEach(() => {
  settingRows.clear();
  settings.invalidateAllSettings();
  routeCtl().reset();
});

after(restoreEnv);

/* ================================================================== */
/* 6. 造请求的小工具                                                   */
/* ================================================================== */

const URL_PAY = "http://relay.local/api/pay/waffo/webhook";

/** 一个字段齐全的合法事件；`over` 用来替换 / 删除字段 */
function eventBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "PAY_double_key_0001",
    timestamp: "2026-12-10T08:30:00.000Z",
    eventType: "order.completed",
    eventId: "PAY_double_key_0001",
    storeId: "STO_3bVzrkD0FJjFdZNLk8Ualx",
    storeName: "My Store",
    mode: "prod",
    data: {
      orderId: "ORD_5dXBtmF2HLlHfbPNm0Wcnz",
      orderStatus: "completed",
      currency: "CNY",
      chargedAmount: "0",
      orderMerchantExternalId: "REL-TEST0001",
    },
    ...over,
  };
}

/** 删掉某个键（JSON.stringify 会忽略 undefined，效果等于「这个字段没来」） */
function without(obj: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...obj };
  delete copy[key];
  return copy;
}

/**
 * 签名一份 body 并造出真实 `Request`。
 *
 * `body` 参数是**字符串**而不是对象：签名原文就是这串字节，路由也会 `req.text()`
 * 原样读回来。先 stringify 再签、再原样当 body 传，两边必然一致——
 * 这里绝不把 body 再 `JSON.stringify` 一次（那正是 waffo.ts 文件头第 1 条坑）。
 */
function webhookRequest(rawBody: string, key: KeyObject, headers: Record<string, string> = {}): Request {
  const t = nowT();
  const signature = signBody(rawBody, t, key);
  return new Request(URL_PAY, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-waffo-signature": `t=${t},v1=${signature}`,
      ...headers,
    },
    body: rawBody,
  });
}

/** 调真实路由。`as Request` 是因为生产签名要的是 NextRequest，而 NextRequest 就是 Request */
async function post(req: Request): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const res = await route.POST(req as unknown as Parameters<typeof route.POST>[0]);
  let json: Record<string, unknown> | null = null;
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

/* ================================================================== */
/* A. 纯函数层：两把钥匙互不相认（不需要打桩）                          */
/* ================================================================== */

describe("A. 验签纯函数：两把钥匙各认各的", () => {
  const BODY = JSON.stringify(eventBody({ mode: "prod" }));
  const T = 1_767_000_000_000; // 固定时间戳，和系统时钟解耦
  const NOW = T + 1_000;

  /*
   * 这组是本文件的**地基**：如果 `verifyWebhookSignature` 本身对「另一把钥匙签的东西」
   * 也返回 true，那 C 组那些 401 断言就无从谈起（第 5 步再严格也没用，
   * 因为 matchedEnv 会随便命中一把）。
   */
  it("A-1 双钥互斥：A 对签的 body，拿 B 公钥验 → false（防「验签把两把拼起来挨个试」）", () => {
    /*
     * 防的变异：把路由 / 选钥层写成「两把里随便哪把验过就放行」（等于回到单键时代
     * 的「蒙一把」）。真到了那一步，纯验签层面也会有人想去「兼容」多把钥匙——
     * 这条钉死：**判 bool 的验签函数一次只认一把**，换一把就是 false。
     */
    const sig = signBody(BODY, T, TEST.privateKey);
    const r = waffo.verifyWebhookSignature(BODY, `t=${T},v1=${sig}`, PROD.pem, NOW);
    assert.equal(r.ok, false, "test 私钥签的东西，用 prod 公钥必须验不过");

    // 反方向同样：不能只有「单行道」互斥
    const sig2 = signBody(BODY, T, PROD.privateKey);
    const r2 = waffo.verifyWebhookSignature(BODY, `t=${T},v1=${sig2}`, TEST.pem, NOW);
    assert.equal(r2.ok, false, "prod 私钥签的东西，用 test 公钥必须验不过");
  });

  it("A-2 对照组：自己那把验自己签的 → true（防 A-1 因为「全 false」假绿）", () => {
    /*
     * 防的变异：把 `verifyWebhookSignature` 改坏成永远返回 false（比如 createPublicKey
     * 抛错被吞、或 base64 变体解码写错）。那时 A-1 的两条断言**照样绿**。
     * 没有这条对照组，整个 A 组等于什么都没测。
     */
    const sigProd = signBody(BODY, T, PROD.privateKey);
    const rProd = waffo.verifyWebhookSignature(BODY, `t=${T},v1=${sigProd}`, PROD.pem, NOW);
    assert.equal(rProd.ok, true, rProd.ok ? "" : `prod 自己签的必须过：${rProd.reason}`);

    const sigTest = signBody(BODY, T, TEST.privateKey);
    const rTest = waffo.verifyWebhookSignature(BODY, `t=${T},v1=${sigTest}`, TEST.pem, NOW);
    assert.equal(rTest.ok, true, rTest.ok ? "" : `test 自己签的必须过：${rTest.reason}`);

    // 再钉一层「同一份 body、两把钥匙都验得过」这个前提本身成立：
    // 否则 A-1 可能只是因为 body 被改了才 false（不是钥匙换了的功劳）
    assert.notEqual(PROD.pem, TEST.pem, "两把测试公钥必须是不同的钥匙");
  });

  it("A-3 parseWaffoEnv 仍是宽松解析（config 侧用）：PROD / ' Prod ' → prod，production → null", () => {
    /*
     * 防的变异：有人把 `parseWaffoEnv` 顺手改成严格匹配，以为「反正 body.mode 要严格」。
     * 那是两回事——这个函数用于**配置侧 / 管理面板**的输入归一，宽松是设计的意图。
     * 同时它也是「路由不要复用它」的对照：下面的 C 组证明路由走的是严格匹配。
     */
    const p = settings.parseWaffoEnv;
    assert.equal(p("prod"), "prod");
    assert.equal(p("PROD"), "prod");
    assert.equal(p(" Prod "), "prod");
    assert.equal(p("test"), "test");
    assert.equal(p("TEST"), "test");
    // 白名单封闭：不认识的变体一律 null，不猜
    for (const bad of ["production", "", " Prod2", null, undefined] as const) {
      assert.equal(p(bad), null, `应判非法：${String(bad)}`);
    }
  });
});

/* ================================================================== */
/* B. 选钥层：新键 / 旧键回退（打桩 supabase，跑真的 settings.ts）      */
/* ================================================================== */

describe("B. getWaffoWebhookPublicKey：旧键只喂 test，prod 永不回退", () => {
  /*
   * ⚠️ 这一组**不能**直接拿 `TEST.pem` 去和读回来的值比相等。
   *
   * `setSetting()` 会 `.trim()`（"空串 = 删除"那条分支需要它），而
   * `generateKeyPairSync` 导出的 PEM 末尾带一个 `\n`。所以「存进去再读出来」的值
   * 天然比 `TEST.pem` 少这一个换行。
   *
   * 这是**测试自己的坑，不是生产代码的 bug**：PEM 末尾有无换行都可以被
   * `createPublicKey` 正常解析（C 组那些真验签就是拿路由读回来的值跑的，全过）。
   * 断言的就该是「读回来的值 == 写进库的值」，所以这里用 `trimmed()` 表达
   * 「经过 setSetting 存进库之后应该长成的样子」，而不是绕过 setSetting 往 Map 里塞原始值
   * ——那样就跳过了「面板保存 → 读配置」这条真实链路。
   */
  const stored = (pem: string): string => pem.trim();
  /*
   * 这组靠 `setSetting` 写假库（**真 upsert**）再读回来，走的是生产代码里
   * 那条「面板保存 → 读配置」的完整链路，而不是往 Map 里手塞值绕过校验。
   *
   * `beforeEach` 里已经 `invalidateAllSettings()`：这几条用例都依赖 60 秒内存缓存
   * 被清掉，否则上一例写进缓存的「旧键」会串到下一例，
   * 让「prod 永不回退」在**这里**假绿（它读到的根本不是本轮的库）。
   */

  it("B-1 只有旧键时：getWaffoWebhookPublicKey('test') 拿到旧键那把", async () => {
    /*
     * 防的变异：删掉 `getWaffoWebhookPublicKey` 里的旧键回退分支。
     * 后果是**当前线上所有测试推送立刻全部 401**（拆键那一刻库里只有旧键），
     * 这是一个「为了修一个 bug 而制造一次新中断」的变异，必须能抓到。
     */
    await settings.setSetting(settings.SETTING_KEYS.waffoWebhookPublicKey, TEST.pem);
    settings.invalidateAllSettings();

    const got = await settings.getWaffoWebhookPublicKey("test");
    assert.equal(got, stored(TEST.pem), "新键没配时 test 必须回退到旧键");
  });

  it("B-2 ★只有旧键时：getWaffoWebhookPublicKey('prod') 必须 null（旧键绝不喂给 prod）", async () => {
    /*
     * ★ W1 的核心断言。
     *
     * 防的变异：把回退分支上移、或去掉 `if (env === "prod") return …` 那个提前返回，
     * 让 prod 也吃旧键。后果是**整次 W1 改造白做**：旧键实测是 **Test** 的公钥，
     * 拿它去放行真实付款事件，等于让一个测试环境（所有店铺共用）的密钥
     * 给「钱真的付成功了」背书。
     *
     * 注意这条**必须**和 B-1 成对存在：
     *   - 只有 B-2：「新旧键都不给」的坏实现也能让它绿（永远 null）；
     *   - 只有 B-1：「prod 也回退」的坏实现照样让 B-1 绿。
     * 两条一起才把「test 回退、prod 不回退」这个**不对称**钉死。
     */
    await settings.setSetting(settings.SETTING_KEYS.waffoWebhookPublicKey, TEST.pem);
    settings.invalidateAllSettings();

    const got = await settings.getWaffoWebhookPublicKey("prod");
    assert.equal(got, null, "旧键是 Test 那把的历史存放处，prod 绝不能回退到它");
  });

  it("B-3 两把都配了：各取各的，不串（防「读一笔配置时两把串了」）", async () => {
    /*
     * 防的变异：键名写错（比如 test 分支读成 prod 的键）、或两把读进同一个变量。
     * 这种错在「当前环境只配了一把」时看不出来，等两把都配齐那天才发作，
     * 表现是「验签恒失败」，而且日志里两把看起来都「已配置」。
     */
    await settings.setSetting(settings.SETTING_KEYS.waffoWebhookPublicKeyTest, TEST.pem);
    await settings.setSetting(settings.SETTING_KEYS.waffoWebhookPublicKeyProd, PROD.pem);
    await settings.setSetting(settings.SETTING_KEYS.waffoWebhookPublicKey, ATTACKER.pem); // 旧键也在，必须被新键盖过
    settings.invalidateAllSettings();

    // 旧键是 ATTACKER 那把：如果读出来的不是 TEST/PROD，就说明「新键没盖过旧键」或「两把串了」
    assert.equal(await settings.getWaffoWebhookPublicKey("test"), stored(TEST.pem), "test 必须取 test 键");
    assert.equal(await settings.getWaffoWebhookPublicKey("prod"), stored(PROD.pem), "prod 必须取 prod 键");
    assert.notEqual(await settings.getWaffoWebhookPublicKey("prod"), stored(ATTACKER.pem), "prod 绝不能读到旧键");
    assert.notEqual(PROD.pem, TEST.pem);
  });

  it("B-4 都没配：两把都是 null（防「没配时给了个默认值」）", async () => {
    /*
     * 防的变异：在「没配」时返回一个默认公钥 / 空串（空串会让路由判不出「没配」，
     * 517 行那种 `if (!keys.prod && !keys.test)` 就失效了）。这里同时断言空串要**归一成 null**：
     * `readWaffoKey` 里的 `?.trim() || null` 被删掉的话，`""` 会原样返回。
     */
    assert.equal(await settings.getWaffoWebhookPublicKey("test"), null);
    assert.equal(await settings.getWaffoWebhookPublicKey("prod"), null);

    // 存一个空串进库：必须读成 null，不能是 ""
    await settings.setSetting(settings.SETTING_KEYS.waffoWebhookPublicKeyTest, "   ");
    settings.invalidateAllSettings();
    assert.equal(await settings.getWaffoWebhookPublicKey("test"), null, "空白值必须归一成 null");
  });

  it("B-5 hasLegacyWaffoWebhookKey：只回布尔，不吐内容（后台提示用）", async () => {
    /*
     * 防的变异：这个函数改成返回公钥内容。一旦它能把明文交出去，调用方迟早
     * 会顺手塞进接口回包 / 日志，前后端边界就破了。断言只认布尔。
     */
    assert.equal(await settings.hasLegacyWaffoWebhookKey(), false);
    await settings.setSetting(settings.SETTING_KEYS.waffoWebhookPublicKey, TEST.pem);
    settings.invalidateAllSettings();
    const got = await settings.hasLegacyWaffoWebhookKey();
    assert.equal(got, true);
  });
});

/* ================================================================== */
/* C. 路由层：钥匙环境 ↔ body.mode 强绑定（最关键的一组）               */
/* ================================================================== */

describe("C. webhook 路由：验中的钥匙环境必须等于 body.mode", () => {
  /** 只配 prod 一把（最常见的一种线上形态） */
  function onlyProd(): void {
    routeCtl().keys = { prod: PROD.pem, test: null };
  }
  /** 只配 test 一把 */
  function onlyTest(): void {
    routeCtl().keys = { prod: null, test: TEST.pem };
  }
  /** 两把都配 */
  function bothKeys(): void {
    routeCtl().keys = { prod: PROD.pem, test: TEST.pem };
  }

  it("C-1 对照组：prod 钥匙签 + mode='prod' → 200（防「全 401」也算通过）", () => {
    /*
     * 防的变异：绑定那步写成「永远不符」（比如比较写成 `!== "test"` 的反面、
     * 或拿 matchedEnv 和别的东西比）。那时下面每一条 401 都会绿得毫无意义。
     * 没有这条和 C-2，整个 C 组测的只是「路由会拒」，不是「只会拒该拒的」。
     */
    bothKeys();
    return post(webhookRequest(JSON.stringify(eventBody({ mode: "prod" })), PROD.privateKey)).then((r) => {
      assert.equal(r.status, 200, `合法 prod 事件必须 200，实际 ${r.status} ${JSON.stringify(r.json)}`);
      assert.equal(r.json?.ok, true);
      assert.equal(r.json?.duplicate, false);
      assert.equal(routeCtl().saved.length, 1, "200 之前必须真的落库");
      assert.equal(routeCtl().saved[0]?.event.mode, "prod");
    });
  });

  it("C-2 对照组：test 钥匙签 + mode='test' → 200（防 test 通路被写死关掉）", async () => {
    /*
     * 防的变异：只认 prod 钥匙 / 循环里漏了 test（`VERIFY_ORDER` 只剩 ["prod"]）。
     * 现实中这会让**所有测试推送**恒 401，而 prod 通路看起来一切正常，
     * 排查方向会严重跑偏。C-1 抓不到这个变异，只有这条能抓。
     */
    bothKeys();
    const r = await post(webhookRequest(JSON.stringify(eventBody({ mode: "test" })), TEST.privateKey));
    assert.equal(r.status, 200, `合法 test 事件必须 200，实际 ${r.status} ${JSON.stringify(r.json)}`);
    assert.equal(r.json?.ok, true);
    assert.equal(routeCtl().saved[0]?.event.mode, "test");
  });

  it("C-3 ★★核心：test 钥匙签 + mode='prod' → 401（防 Test 私钥伪造 Prod 事件）", async () => {
    /*
     * ★★ **这是本文件最重要的一条，也是 W1 改造唯一的安全闸门。**
     *
     * 防的变异：删掉路由里 `if (event.mode !== matchedEnv) return reject(401, …)` 那一行
     * （或把它挪到落库 / 200 之后）。删掉之后会发生什么：
     *
     *   - Test 环境是**所有店铺共用**的一套平台级密钥，任何拿到它的人
     *     （不止我们，而是能调 Waffo 测试环境的任何人）都能签一条内容任意的事件；
     *   - 这条事件的签名是**真的**——纯验签层（A 组）会如实返回 true，抓不到；
     *   - 落库时 `mode: "prod"` 被原样写进去，下游 W2 入账按 mode 分真假，
     *     于是这条假事件会被当成**真实付款**。
     *
     * 这条断言的是**对外可见的结果**（HTTP 401），而且同时断「405/200 都不算」：
     * 只有 401 才说明走的是「验签通过但环境不符」这条分支，而不是别的原因拒的。
     */
    bothKeys();
    const raw = JSON.stringify(eventBody({ mode: "prod" }));
    const r = await post(webhookRequest(raw, TEST.privateKey));
    assert.equal(r.status, 401, `test 钥匙签的 prod 事件必须 401，实际 ${r.status} ${JSON.stringify(r.json)}`);
    assert.equal(routeCtl().saved.length, 0, "被拒的事件绝不能落库");
  });

  it("C-4 反方向：prod 钥匙签 + mode='test' → 401（单向拦截不算修好）", async () => {
    /*
     * 防的变异：绑定写成单向的（比如 `if (matchedEnv === "test" && event.mode === "prod")`），
     * 只堵了「test 冒充 prod」，漏了反方向。反方向不是伪造付款，但同样说明
     * 「钥匙来源」与「声明来源」没对上——真实 prod 事件被标成 test 之后，
     * 下游按 mode 分真假会把**真付款**当成测试事件丢掉。
     */
    bothKeys();
    const r = await post(webhookRequest(JSON.stringify(eventBody({ mode: "test" })), PROD.privateKey));
    assert.equal(r.status, 401, `prod 钥匙签的 test 事件必须 401，实际 ${r.status} ${JSON.stringify(r.json)}`);
    assert.equal(routeCtl().saved.length, 0);
  });

  it("C-5 mode 缺失 → 401（防「缺字段就当对」）", async () => {
    /*
     * 防的变异：把绑定写成 `if (event.mode && event.mode !== matchedEnv)`。
     * 缺 mode 时 `undefined` 是 falsy，这个写法会**直接放过**——而下游入账按 mode
     * 分真假，一条 mode 为 undefined 的事件流下去，等于给它开了个「我什么都不声明」的后门。
     */
    bothKeys();
    const raw = JSON.stringify(without(eventBody(), "mode"));
    assert.equal(JSON.parse(raw).mode, undefined, "确认 body 里确实没有 mode 字段");
    const r = await post(webhookRequest(raw, PROD.privateKey));
    assert.equal(r.status, 401, `缺 mode 必须 401，实际 ${r.status} ${JSON.stringify(r.json)}`);
    assert.equal(routeCtl().saved.length, 0);

    // test 钥匙同样：缺 mode 也不能过
    const r2 = await post(webhookRequest(raw, TEST.privateKey));
    assert.equal(r2.status, 401, "缺 mode 时 test 钥匙也不能过");
  });

  it("C-6 mode='PROD'（大写）→ 401，钉死严格匹配（防「顺手 toLowerCase 一下」）", async () => {
    /*
     * 防的变异：路由里图省事写成 `event.mode.toLowerCase() === matchedEnv` 或直接复用
     * `parseWaffoEnv`（trim + toLowerCase 的宽松版）。宽松匹配会打开一扇门：
     * mode 是**签名覆盖的 body 里的字段**，它一旦被宽松解释，`"PROD "`、`"Prod"`、
     * `"\tprod"` 这些变体全部会落进同一个池子，将来任何地方拿 mode 做比较
     * 就得跟着宽松，攻击面随调用点数量线性扩大。
     *
     * 契约（rev 2）明确：`"PROD"` / `"Prod"` / `" prod"` / `"production"` 一律不符 → 401。
     * 实测样本里 mode 一直是小写 `test` / `prod`，严格匹配没有误伤。
     */
    bothKeys();
    for (const mode of ["PROD", "Prod", " prod", "prod ", "production"] as const) {
      const raw = JSON.stringify(eventBody({ mode }));
      const r = await post(webhookRequest(raw, PROD.privateKey));
      assert.equal(r.status, 401, `mode=${JSON.stringify(mode)} 必须 401，实际 ${r.status}`);
    }
    assert.equal(routeCtl().saved.length, 0, "大小写变体一条都不许落库");
  });

  it("C-7 两把都没配 → 503，**不能是 401**（防「配置问题被当成签名问题」）", async () => {
    /*
     * 防的变异：把「没配」和「验不过」合并成 401。两者的处置方向完全相反——
     *   401 会让人去查签名算法 / 以为有人在攻击；
     *   503 才是「去后台补配置」，而且 Waffo 收到 503 会**重试**，事件不丢。
     * 并成 401 的话，运维会盯着验签代码看半天，事件则在重试耗尽后真的丢了。
     */
    routeCtl().keys = { prod: null, test: null };
    const r = await post(webhookRequest(JSON.stringify(eventBody({ mode: "prod" })), PROD.privateKey));
    assert.equal(r.status, 503, `没配公钥必须 503，实际 ${r.status} ${JSON.stringify(r.json)}`);
    assert.equal(r.json?.error, "Webhook 未配置");
    assert.equal(routeCtl().saved.length, 0);
  });

  it("C-8 两把都验不过（陌生私钥签的）→ 401，且不落库", async () => {
    /*
     * 防的变异：验签循环里把 `break` 写成忘了、或 `matchedEnv` 在失败分支里也被赋值。
     * 用一个**谁都不是**的私钥签（攻击者自己生成的一对），两把公钥都必须拒绝它。
     * 这条也顺带证明 C-1/C-2 的 200 不是「随便什么签名都放行」。
     */
    bothKeys();
    const r = await post(webhookRequest(JSON.stringify(eventBody({ mode: "prod" })), ATTACKER.privateKey));
    assert.equal(r.status, 401, `陌生私钥必须 401，实际 ${r.status} ${JSON.stringify(r.json)}`);
    assert.equal(routeCtl().saved.length, 0);
  });

  it("C-9 验签被拒时**不解析 body**：即使 body 是垃圾也回 401（不泄露解析结论）", async () => {
    /*
     * 防的变异：把 `parseEvent` 挪到验签之前（或把 400 提前）。
     * 顺序反了会有两个后果：① 未签名者能通过「400 还是 401」探出我们对 body 的校验规则；
     * ② 验签前读 `event.mode` 就等于相信了一条**没人签过**的 body，
     * 而 C-3 的绑定恰恰建立在「mode 来自验过签的 body」之上。
     * 这里用一段不是 JSON 的 body 签名，必须仍然因为「验签不过」回 401，不是 400。
     */
    bothKeys();
    const garbage = "这不是 JSON";
    const r = await post(webhookRequest(garbage, ATTACKER.privateKey));
    assert.equal(r.status, 401, `验签先于解析，垃圾 body 也必须 401，实际 ${r.status}`);
  });

  it("C-10 仅配 prod 一把时，test 钥匙签的东西也是 401（没配的那把不被「借用」）", async () => {
    /*
     * 防的变异：验签循环里对「没配的那一把」没做 `if (!pem) continue`，
     * 而是把 null 当公钥传进 `verifyWebhookSignature`。那会返回
     * 「公钥无法解析」→ 路由按配置问题回 **503**，于是「有人在用错钥匙推送」
     * 这件事被伪装成「我们没配好」，真正的攻击信号被吞掉。
     * 这条钉住：没配的那把只是**跳过**，不是「配置坏了」。
     */
    onlyProd();
    const r = await post(webhookRequest(JSON.stringify(eventBody({ mode: "test" })), TEST.privateKey));
    assert.equal(r.status, 401, `只配 prod 时 test 签名必须 401，实际 ${r.status} ${JSON.stringify(r.json)}`);

    // 反过来：只配 test 时，prod 钥匙签的东西同理
    onlyTest();
    const r2 = await post(webhookRequest(JSON.stringify(eventBody({ mode: "prod" })), PROD.privateKey));
    assert.equal(r2.status, 401, `只配 test 时 prod 签名必须 401，实际 ${r2.status}`);
  });

  it("C-11 入账失败 → 503，但**事件已经落库**（「重试只重试入账，不重复落库」的契约）", async () => {
    /*
     * 这条钉的是 W2 入账接入之后最容易搞错的一件事：**落库和入账是两件事，失败要分开表达**。
     *
     * 为什么必须是 503 而不是 200：入账没成却回 2xx，Waffo 认为送达成功、不再重试，
     * 而那条事件的 `credit_state` 还停在可重试态——除非有人手动补账，这笔钱永远不会到账。
     *
     * 为什么落库必须已经发生：事件先落盘是重试安全的**全部前提**。重试到达时
     * `saveEvent` 会命中 duplicate，但那时入账会重新尝试（duplicate ≠ 已入账）；
     * 反过来说，如果 503 时事件没落库，重试就会是一次全新的处理，而对方重试次数
     * 只有 3 次、33 分钟——中间任何一次失败都是丢事件的概率。
     *
     * 防的变异：把入账挪到落库**之前**（落库失败要回 503，挪到前面会让 503 时没有事件行）；
     * 或者把入账的 retry 吞成 200（下面 `saved.length === 1` 那条照样绿，但 status 会红）。
     */
    bothKeys();
    routeCtl().creditOutcome = { state: null, action: "retry", idempotent: false, note: null };

    const r = await post(webhookRequest(JSON.stringify(eventBody({ mode: "prod" })), PROD.privateKey));

    assert.equal(r.status, 503, `入账未完成必须 503（让对方重试），实际 ${r.status} ${JSON.stringify(r.json)}`);
    assert.equal(routeCtl().saved.length, 1, "503 时事件**必须已经落库**，否则重试就没有幂等依据");
    assert.equal(routeCtl().saved[0]?.event.mode, "prod");
    assert.equal(routeCtl().creditCalls, 1, "入账必须真的被尝试过（不是靠 saveThrows 走的另一条分支）");
  });

  it("C-12 验证拦下的事件**根本走不到入账**（入账桩零调用）", async () => {
    /*
     * 这条是给 C-3 补的一条「侧面证据」：证明 C-11 那个入账桩没有被验签失败的事件碰到。
     * 一旦有人把入账挪到 `event.mode !== matchedEnv` 那个 401 **之前**，
     * C-3 用假桩仍然会绿（因为 401 还是 401），但这里会红——顺序被破坏了。
     *
     * 换句话说：**C-3 守的是「必须 401」，这条守的是「401 之前不许入账」**。
     */
    bothKeys();
    const r = await post(webhookRequest(JSON.stringify(eventBody({ mode: "prod" })), TEST.privateKey));
    assert.equal(r.status, 401);
    assert.equal(routeCtl().creditCalls, 0, "被环境绑定拦下的事件绝不能调入账");
    assert.equal(routeCtl().saved.length, 0);
  });
});
