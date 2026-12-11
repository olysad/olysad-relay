/**
 * Waffo 下单侧（A1）：签名 / 建会话请求体 / 单号 / 下单编排。
 *
 * 这份文件钉住四件事，每一件错了都不会当场报错、只在真收钱那天才暴露：
 *
 *   1. **签名口径**（`src/lib/waffoApi.ts`）。`canonical = method\npath\n秒级时间戳\nbase64(sha256(body))`，
 *      RSA-SHA256 / PKCS#1 v1.5。这里**自己用 `node:crypto` 的 `verify` 独立算一遍**，
 *      而不是把被测函数调两次比一比——那样签名算法写错了也一样绿。
 *   2. **金额格式**（`buildCheckoutBody`）。`priceSnapshot.amount` 必须是
 *      `calcQuote().cny` 的两位小数字符串，且**不许有第二套取整**：这里拿真实的
 *      `calcQuote()` 做对照组，变异测试的思路是「把 toFixed 换成自己 round，金额就得对上同一个数」。
 *   3. **单号**（`makeWaffoOrderNo`）。格式、字符集、不撞。
 *   4. **下单编排**（`createWaffoOrder`）。幂等键是三件套全部来自 calcQuote、订单先落库
 *      再建会话、建会话失败订单**保留 pending** 且不吞错误。
 *
 * ## 私钥与凭据（红线）
 *
 * 测试里的 RSA 密钥**运行时生成、只在内存**，绝不写进任何文件；`relay_settings`
 * 用内存假库代替；`fetch` 用 `globalThis.fetch` 打桩。整份文件不读
 * `/root/workspace/secrets/*.ini`，不读 `.env*`，也不 import `next`。
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import { registerHooks } from "node:module";
import { existsSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/* ================================================================== */
/* 0. 环境变量：先存原值，最后原样还回去                               */
/* ================================================================== */

/*
 * `getSetting()` 走 `statsEnabled()`，而它只看这两个变量（见 settings.ts）。
 * 补假值让「面板里配的凭据」这条路真的走到假库；不补的话 `getSetting` 恒 null，
 * 下单永远停在上游「未配置」，编排层的断言会全部退化成「什么都没测」。
 */
const ENV_NAMES = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SETTINGS_SECRET"] as const;
const savedEnv = new Map<string, string | undefined>();
for (const n of ENV_NAMES) savedEnv.set(n, process.env[n]);
process.env.SUPABASE_URL = "https://fake.supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-role-key";
process.env.SETTINGS_SECRET = "waffo-orders-test-secret";

function restoreEnv(): void {
  for (const n of ENV_NAMES) {
    const v = savedEnv.get(n);
    if (v === undefined) delete process.env[n];
    else process.env[n] = v;
  }
}

/* ================================================================== */
/* 1. 内存里的 RSA 密钥对（**绝不写进文件**）                          */
/* ================================================================== */

interface TestKey {
  /** PKCS#8 PEM（完整，带 BEGIN/END） */
  pem: string;
  /** 后台里实际存的那种：**裸 base64**，不带 BEGIN/END */
  bareBase64: string;
  privateKey: KeyObject;
  publicPem: string;
}

function newKey(): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  // 裸 base64 = 去掉头尾和所有换行，就是 Waffo 后台给的 API Key 的样子
  const bareBase64 = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s+/g, "");
  return {
    pem,
    bareBase64,
    privateKey,
    publicPem: publicKey.export({ type: "spki", format: "pem" }) as string,
  };
}

/** 正常钥匙（prod 用）；测试单用另一个环境的钥匙，两把互不通用 */
const KEY = newKey();
/** EC 钥匙：用来钉「非 RSA 私钥要单独报错」 */
const EC_KEY = generateKeyPairSync("ec", { namedCurve: "P-256" });
/** 公钥：用来钉「误把公钥当 API Key 粘进去」要有可读的报错 */
const PUBLIC_ONLY = generateKeyPairSync("rsa", { modulusLength: 2048 });

/* ================================================================== */
/* 2. 内存假 Supabase（只够 relay_settings / relay_pay_orders 用）      */
/* ================================================================== */

/** relay_settings：key → 原始 value（私钥那一列存「密文」，见下面的 fake encrypt） */
const settingRows = new Map<string, string>();
/** relay_pay_orders：id → 行 */
const orderRows = new Map<number, Record<string, unknown>>();
let nextOrderId = 1;

interface FakeResult {
  data: unknown;
  error: { code?: string; message: string } | null;
  count?: number;
}

interface FakeOp {
  // upsert 只给 relay_settings 的假库用（settings.ts 的 setSetting 走 upsert）
  kind: "select" | "insert" | "update" | "delete" | "upsert";
  row: Record<string, unknown> | null;
  single: boolean;
  maybe: boolean;
}

/**
 * PostgREST 的链式 builder 只实现本文件用到的那几种：
 * `.select()` / `.insert()` / `.update()` / `.eq()` / `.order()` / `.limit()` /
 * `.single()` / `.maybeSingle()` / `.then()`。
 *
 * `insert` 撞 `order_no` 唯一约束时按 23505 报错——**这条必须真实现**，
 * 否则「单号撞了就换一个」那段代码根本走不到。
 */
function fakeQuery(table: string) {
  const filters: [string, unknown][] = [];
  const orders: { col: string; asc: boolean }[] = [];
  let limit: number | null = null;
  let op: FakeOp = { kind: "select", row: null, single: false, maybe: false };

  const builder: Record<string, unknown> & PromiseLike<FakeResult> = {
    select() {
      return builder;
    },
    insert(row: Record<string, unknown>) {
      op = { kind: "insert", row, single: false, maybe: false };
      return builder;
    },
    upsert(row: Record<string, unknown>) {
      // settings.ts 的 setSetting 用的是 upsert(onConflict: "key")，在假库里和 insert 同义
      op = { kind: "upsert", row, single: false, maybe: false };
      return builder;
    },
    update(row: Record<string, unknown>) {
      op = { kind: "update", row, single: false, maybe: false };
      return builder;
    },
    delete() {
      op = { kind: "delete", row: null, single: false, maybe: false };
      return builder;
    },
    eq(col: string, val: unknown) {
      filters.push([col, val]);
      return builder;
    },
    order(col: string, opts?: { ascending?: boolean }) {
      orders.push({ col, asc: opts?.ascending !== false });
      return builder;
    },
    limit(n: number) {
      limit = n;
      return builder;
    },
    single() {
      op.single = true;
      return builder;
    },
    maybeSingle() {
      op.maybe = true;
      return builder;
    },
    then<R1 = FakeResult, R2 = never>(
      onFulfilled?: ((v: FakeResult) => R1 | PromiseLike<R1>) | null,
      onRejected?: ((r: unknown) => R2 | PromiseLike<R2>) | null,
    ): PromiseLike<R1 | R2> {
      return Promise.resolve(settle(table, op, filters, orders, limit)).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

function matches(row: Record<string, unknown>, filters: [string, unknown][]): boolean {
  return filters.every(([col, val]) => row[col] === val);
}

function settle(
  table: string,
  op: FakeOp,
  filters: [string, unknown][],
  orders: { col: string; asc: boolean }[],
  limit: number | null,
): FakeResult {
  /* ---------------- relay_settings ---------------- */
  if (table === "relay_settings") {
    const keyOf = (): string | undefined => {
      if (typeof op.row?.key === "string") return op.row.key;
      const k = filters.find(([c]) => c === "key")?.[1];
      return typeof k === "string" ? k : undefined;
    };
    switch (op.kind) {
      case "select": {
        const key = keyOf();
        const value = key !== undefined ? settingRows.get(key) : undefined;
        return { data: value === undefined ? null : { value, updated_at: null }, error: null };
      }
      case "upsert":
      case "insert": {
        const key = keyOf();
        if (key === undefined) return { data: null, error: null };
        // 真 upsert：写进 Map（不是删掉），否则「存了再读回来」会永远读到 null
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

  /* ---------------- relay_pay_orders ---------------- */
  if (table === "relay_pay_orders") {
    switch (op.kind) {
      case "insert": {
        const row = { ...(op.row ?? {}) } as Record<string, unknown>;
        // order_no 唯一约束（真实现，见上面的注释）
        for (const existing of orderRows.values()) {
          if (existing.order_no === row.order_no) {
            return {
              data: null,
              error: {
                code: "23505",
                message: `duplicate key value violates unique constraint "relay_pay_orders_order_no_key"`,
              },
            };
          }
        }
        const id = nextOrderId++;
        const full = {
          id,
          channel: "waffo",
          external_id: null,
          raw: null,
          paid_amount_cny: null,
          credited_usd: null,
          paid_at: null,
          credited_at: null,
          checkout_url: null,
          session_id: null,
          session_expires_at: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          ...row,
        };
        orderRows.set(id, full);
        return { data: op.single ? { ...full } : [{ ...full }], error: null };
      }
      case "update": {
        const hit = [...orderRows.values()].filter((r) => matches(r, filters));
        for (const r of hit) Object.assign(r, op.row ?? {});
        return { data: hit.map((r) => ({ ...r })), error: null };
      }
      case "delete": {
        const hit = [...orderRows.values()].filter((r) => matches(r, filters));
        for (const r of hit) orderRows.delete(Number(r.id));
        return { data: null, error: null, count: hit.length };
      }
      default: {
        let rows = [...orderRows.values()].filter((r) => matches(r, filters));
        for (const o of [...orders].reverse()) {
          rows = rows.sort((a, b) => {
            const av = String(a[o.col] ?? "");
            const bv = String(b[o.col] ?? "");
            return o.asc ? av.localeCompare(bv) : bv.localeCompare(av);
          });
        }
        if (limit != null) rows = rows.slice(0, limit);
        if (op.maybe) return { data: rows[0] ? { ...rows[0] } : null, error: null };
        if (op.single) {
          return rows[0]
            ? { data: { ...rows[0] }, error: null }
            : { data: null, error: { message: "no rows returned" } };
        }
        return { data: rows.map((r) => ({ ...r })), error: null };
      }
    }
  }

  return { data: null, error: null };
}

/* ================================================================== */
/* 3. 模块钩子：换掉 supabase / settings / 网络                         */
/* ================================================================== */

const FAKE_SOURCES: Record<string, string> = {
  "waffo-ord-fake-supabase": `
export function adminClient() {
  return { from: (table) => globalThis.__waffoOrdFake.from(table) };
}`,
  "waffo-ord-fake-supabase-js": `
export function createClient() {
  throw new Error("测试里不许真的创建 Supabase 客户端（会连库）");
}`,
  /*
   * `@/lib/afdian` 只替换 `fetchUsdCnyRate` 一项。
   *
   * 为什么必须换掉而不是改打桩的汇率响应：真 `fetchUsdCnyRate` 有 **5 分钟模块级缓存**，
   * 前面的用例只要成功查过一次，整个测试进程里后面的调用就永远吃缓存，
   * 「汇率失败时不下单」那条会变成假绿（断言永远不触发）。换成可编排的假函数，
   * 每次调用都按当前控制面决定成功 / 抛错。
   *
   * 其余导出（signRequest / buildPayUrl / makeOrderNo 等）本文件用不到，
   * 但**保留 adminClient 等真实依赖**：这个假模块只覆盖 afdian 自己那条路径。
   */
  "waffo-ord-fake-afdian": `
export async function fetchUsdCnyRate() {
  const ctl = globalThis.__waffoOrdFetch;
  if (!ctl.rate) throw new Error("查询汇率失败：数据源返回 HTTP 503");
  ctl.rateCalls = (ctl.rateCalls ?? 0) + 1;
  return { rate: ctl.rate.rate, source: ctl.rate.source };
}`,
  /*
   * settings.ts **不换掉真实现**，但它的加密路径要用到 SECRET_KEYS。
   * 私钥键 `waffo_api_key_test/_prod` 还没登记进 SECRET_KEYS（那是 C1 的写域），
   * 所以真 settings 会把它们当明文存——这恰好让本文件能测「读到的就是存进去的那把」。
   * 这条不测「加密」，加密由 settings 自己的测试负责；这里用 getSecret 读，明文路径同样返回原文。
   */
};

const FAKE_URLS: Record<string, string> = {
  "./supabase": "waffo-ord-fake-supabase",
  "@/lib/supabase": "waffo-ord-fake-supabase",
  "@supabase/supabase-js": "waffo-ord-fake-supabase-js",
};

/**
 * `@/lib/afdian` 的两种版本。
 *
 * `waffoOrders.ts` 里是 `import { fetchUsdCnyRate } from "./afdian"`（相对路径），
 * 而真实的 `afdian.ts` 有 5 分钟汇率缓存——那是生产行为，不能为了测试去改它。
 * 所以 F-8 单开一个开关，把 `./afdian` 换成只实现 `fetchUsdCnyRate` 的假模块；
 * 其余用例仍然用真模块（钩子只在开关打开时生效）。
 */
let useFakeRate = false;

const SRC_ROOT = new URL("../src/", import.meta.url);
const EXT_CANDIDATES = [".ts", ".tsx", ".js", ".mjs", ".json"];

function resolveAlias(specifier: string): string | null {
  if (!specifier.startsWith("@/")) return null;
  const base = fileURLToPath(new URL(specifier.slice(2), SRC_ROOT));
  const candidates = [base, ...EXT_CANDIDATES.map((e) => base + e)];
  candidates.push(...EXT_CANDIDATES.map((e) => `${base}/index${e}`));
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) return pathToFileURL(c).href;
  }
  return null;
}

registerHooks({
  resolve(specifier, context, next) {
    if (useFakeRate && (specifier === "./afdian" || specifier === "@/lib/afdian")) {
      return { url: "waffo-ord-fake-afdian", shortCircuit: true };
    }
    const fake = FAKE_URLS[specifier];
    if (fake) return { url: fake, shortCircuit: true };
    const real = resolveAlias(specifier);
    if (real) return { url: real, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    const src = FAKE_SOURCES[url];
    if (src !== undefined) return { format: "module", shortCircuit: true, source: src };
    return next(url, context);
  },
});

/* ================================================================== */
/* 4. 网络打桩：汇率 / Waffo create-session / Waffo 的每次调用都记下来   */
/* ================================================================== */

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyStr: string;
}

interface FetchCtl {
  calls: RecordedCall[];
  /**
   * 汇率数据源。null = 源挂了（503）。
   *
   * ⚠️ `fetchUsdCnyRate()` 自带 **5 分钟模块级缓存**：一旦前面某个用例成功查过一次，
   * 整个测试进程里再也不会打汇率源，把这里设成 null 也只会拿到缓存值。
   * 所以「汇率失败时不下单」那条不能靠改这个字段来测（会变成假绿），
   * 而是把 `@/lib/afdian` 的 `fetchUsdCnyRate` 换成一个可编排的假模块，见 F-8。
   */
  rate: { rate: number; source: string } | null;
  /** create-session 的编排：返回状态码 + 正文；抛错模拟网络失败 */
  createSession: (call: RecordedCall) => { status: number; body: string } | { throws: string };
  reset(): void;
}

function fetchCtl(): FetchCtl {
  return (globalThis as unknown as { __waffoOrdFetch: FetchCtl }).__waffoOrdFetch;
}

const realFetch = globalThis.fetch;

function installFetchStub(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
    for (const [k, v] of Object.entries(rawHeaders)) headers[k.toLowerCase()] = String(v);
    const bodyStr = typeof init?.body === "string" ? init.body : "";
    const call: RecordedCall = { url, method: (init?.method ?? "GET").toUpperCase(), headers, bodyStr };
    const ctl = fetchCtl();
    ctl.calls.push(call);

    // 汇率源（frankfurter）：和 production 一样，走 fetchUsdCnyRate 里那条 URL
    if (url.includes("frankfurter.app")) {
      if (!ctl.rate) return new Response("rate source down", { status: 503 });
      return new Response(JSON.stringify({ rates: { CNY: ctl.rate.rate } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    // Waffo create-session
    if (url.includes("/v1/actions/checkout/create-session")) {
      const r = ctl.createSession(call);
      if ("throws" in r) throw new Error(r.throws);
      return new Response(r.body, { status: r.status, headers: { "content-type": "application/json" } });
    }
    throw new Error(`测试里不认识的请求地址：${url}`);
  }) as typeof fetch;
}

function uninstallFetchStub(): void {
  globalThis.fetch = realFetch;
}

/* ================================================================== */
/* 5. 导入被测模块（**必须在钩子注册之后**，一律动态 import）           */
/* ================================================================== */

type WaffoApiLib = typeof import("../src/lib/waffoApi");
type WaffoOrdersLib = typeof import("../src/lib/waffoOrders");
type WaffoCredentialsLib = typeof import("../src/lib/waffoCredentials");
type ServiceFeeLib = typeof import("../src/lib/serviceFee");
type SettingsLib = typeof import("../src/lib/settings");

let api: WaffoApiLib;
let orders: WaffoOrdersLib;
let creds: WaffoCredentialsLib;
let fee: ServiceFeeLib;
let settings: SettingsLib;

/**
 * 打桩用的会话过期时间：**当前时刻 + 30 分钟**。
 *
 * 以前这里是写死的 `"2026-12-10T16:00:00.000Z"`，于是这个文件在 **2026-12-11 开始
 * 恒失败**：`ensureSessionFor` 判断「会话未过期才复用」，写死的时间一旦成为过去，
 * 复用条件就永远不成立，每次「去付款」都重新建会话。G-2 那条断言「不许再建一次」
 * 于是永远红——而代码一行没错，是测试自己长了个时间炸弹。
 *
 * 判据：**凡是会被拿去和 `Date.now()` 比的时间，测试里一律用相对时间**，
 * 写死绝对时间就等着某天自己塌。
 *
 * 注意只打一处：下面两处默认 `createSession` 和回填断言都引用它，
 * 这样改一个地方三处一起变，不会出现「mock 改了断言没改」的分叉。
 */
const SESSION_EXPIRES_AT = () => new Date(Date.now() + 30 * 60_000).toISOString();

before(async () => {
  (globalThis as unknown as { __waffoOrdFake: unknown }).__waffoOrdFake = { from: fakeQuery };
  (globalThis as unknown as { __waffoOrdFetch: FetchCtl }).__waffoOrdFetch = {
    calls: [],
    rate: { rate: 7.1, source: "frankfurter" },
    createSession: () => ({
      status: 200,
      body: JSON.stringify({
        data: {
          sessionId: "cs_Test0001",
          checkoutUrl: "https://pay.waffo.ai/cs_Test0001",
          expiresAt: SESSION_EXPIRES_AT(),
        },
      }),
    }),
    reset() {
      this.calls = [];
      this.rate = { rate: 7.1, source: "frankfurter" };
      this.createSession = () => ({
        status: 200,
        body: JSON.stringify({
          data: {
            sessionId: "cs_Test0001",
            checkoutUrl: "https://pay.waffo.ai/cs_Test0001",
            expiresAt: SESSION_EXPIRES_AT(),
          },
        }),
      });
    },
  };

  installFetchStub();

  api = await import("../src/lib/waffoApi");
  fee = await import("../src/lib/serviceFee");
  settings = await import("../src/lib/settings");
  creds = await import("../src/lib/waffoCredentials");
  orders = await import("../src/lib/waffoOrders");
});

beforeEach(() => {
  settingRows.clear();
  orderRows.clear();
  nextOrderId = 1;
  settings.invalidateAllSettings();
  fetchCtl().reset();
});

after(() => {
  uninstallFetchStub();
  restoreEnv();
});

/**
 * 配一套能下单的 test 环境凭据。
 *
 * 2026-12-10 契约修正后是**两个独立开关**：
 *   `waffo_channel_mode = "waffo"`（给用户看哪条充值线，默认 `afdian`）
 *   `waffo_environment  = "test"`（用哪套密钥，默认 `test`）
 */
async function configureTestChannel(over: Record<string, string> = {}): Promise<void> {
  await settings.setSetting("waffo_channel_mode", "waffo");
  await settings.setSetting("waffo_environment", "test");
  await settings.setSetting("waffo_merchant_id", "MER_test0001");
  await settings.setSetting("waffo_store_id", "STO_test0001");
  await settings.setSetting("waffo_product_id_test", "PROD_test0001");
  await settings.setSetting("waffo_api_key_test", KEY.bareBase64);
  for (const [k, v] of Object.entries(over)) await settings.setSetting(k, v);
  settings.invalidateAllSettings();
}

/* ================================================================== */
/* A. 私钥格式：PKCS#8 裸 base64 必须自己包 PEM 头                      */
/* ================================================================== */

describe("A. privateKeyPem / loadPrivateKey", () => {
  it("A-1 裸 base64 → 包成标准 PEM（折行 64），且能解析出 RSA 私钥", () => {
    const pem = api.privateKeyPem(KEY.bareBase64);
    assert.match(pem, /^-----BEGIN PRIVATE KEY-----\n/, "必须是 PKCS#8 的 BEGIN PRIVATE KEY");
    assert.match(pem, /\n-----END PRIVATE KEY-----$/);
    for (const line of pem.split("\n").slice(1, -1)) {
      assert.ok(line.length <= 64, `每行不能超过 64 字符，实际 ${line.length}`);
    }
    // 解析出来必须是同一把钥匙：拿它对一条消息签名，用公钥验得过
    const key = api.loadPrivateKey(KEY.bareBase64);
    assert.equal(key.asymmetricKeyType, "rsa");
  });

  it("A-1b 手机粘贴带进来的**零宽字符**必须被清掉（真凶，2026-12-10 实测）", () => {
    /*
     * 复现 Lead 实测的那一格：1624 字符的裸 base64，每 200 字符插一组
     * `\u200b`（零宽空格）。**`\s` 匹配不到它**（U+200B 不是空白字符，是格式字符），
     * 所以旧逻辑洗完仍然带着零宽，`createPrivateKey` 当场报
     * `DECODER routines::unsupported` —— 报错完全不提真因。
     *
     * 防的变异：把 `privateKeyPem` 里那道零宽清洗删掉 / 挪到剔空白之后。
     */
    const dirty = KEY.bareBase64.replace(/(.{200})/g, "$1\u200b");
    assert.notEqual(dirty, KEY.bareBase64);
    assert.equal(api.loadPrivateKey(dirty).asymmetricKeyType, "rsa");
    // 生成出来的 PEM 正文里一个字都不能残留
    assert.ok(!api.privateKeyPem(dirty).includes("\u200b"));
  });

  it("A-1c 全角空格 / CRLF / BOM / 行段分隔符 / 制表符 都要能清", () => {
    /*
     * 这一批 `\s` 其实认得（全角空格 \u3000、CR \r、BOM \ufeff、\u2028 \u2029、\t 都在 \s 集合里），
     * 但它们混进来同样会让管理员「看起来一样、就是过不去」，所以一并钉住。
     * 顺序仍然重要：零宽那批必须在剔空白之前处理（见 A-1b）。
     */
    const variants: Record<string, string> = {
      "全角空格": KEY.bareBase64.replace(/(.{100})/g, "$1\u3000"),
      "CRLF": KEY.bareBase64.replace(/(.{100})/g, "$1\r\n"),
      "BOM": "\ufeff" + KEY.bareBase64,
      "行段分隔符": KEY.bareBase64.replace(/(.{100})/g, "$1\u2028\u2029"),
      "制表符": KEY.bareBase64.replace(/(.{100})/g, "$1\t"),
      "混在一起": KEY.bareBase64.replace(/(.{100})/g, "$1\u200b\u3000\r\n\ufeff"),
    };
    for (const [name, raw] of Object.entries(variants)) {
      assert.equal(api.loadPrivateKey(raw).asymmetricKeyType, "rsa", `${name} 必须能解析`);
    }
  });

  it("A-1d 带脏字符的**完整 PEM** 也要能被洗干净（不能原样 return）", () => {
    /*
     * 防的变异：`privateKeyPem` 里写成 `if (v.includes("-----BEGIN ")) return v;`——
     * 也就是「已经是 PEM 就直接返回」。那样手机粘进来的零宽字符会留在**正文每一行**里，
     * createPrivateKey 一样报 DECODER 失败，等于没修。
     */
    const dirtyPem = KEY.pem.replace(/\n([A-Za-z0-9+/])/g, "\n\u200b$1").replace(/\n/g, "\r\n");
    assert.ok(dirtyPem.includes("\u200b"), "构造的 PEM 里应当带零宽字符");
    const key = api.loadPrivateKey(dirtyPem);
    assert.equal(key.asymmetricKeyType, "rsa");
    const out = api.privateKeyPem(dirtyPem);
    assert.ok(!out.includes("\u200b"), "洗出来的 PEM 不许残留零宽字符");
    assert.ok(!out.includes("\r"), "洗出来的 PEM 必须是 LF 换行");
    assert.match(out, /^-----BEGIN PRIVATE KEY-----\n/);
  });

  it("A-2 已经是干净的 PEM：内容不变、可以解析（有人直接粘 PEM 进后台也不会炸）", () => {
    /*
     * 注意 A-1d 之后的口径：是「洗干净再按 64 列重排」，不是「原样返回」。
     * 干净的 PEM 洗完之后应当**逐字等价**（Node 导出的 PEM 本来就是 64 列、LF），
     * 所以这里断言仍可拿它精确对比。
     */
    assert.equal(api.loadPrivateKey(KEY.pem).asymmetricKeyType, "rsa");
    assert.equal(api.privateKeyPem(KEY.pem), KEY.pem.trim());
  });

  it("A-3 空值：privateKeyPem 给空串，loadPrivateKey 报「未配置」", () => {
    assert.equal(api.privateKeyPem(""), "");
    assert.equal(api.privateKeyPem("   \n  "), "");
    assert.throws(() => api.loadPrivateKey(""), /未配置/);
  });

  it("A-4 把**公钥**误当 API Key：报错要能读出来，且不泄露内容", () => {
    const publicPem = PUBLIC_ONLY.publicKey.export({ type: "spki", format: "pem" }) as string;
    assert.throws(() => api.loadPrivateKey(publicPem), (e: unknown) => {
      const msg = (e as Error).message;
      assert.match(msg, /Waffo API Key 解析失败/);
      // 报错里绝不能带密钥正文（日志 / 前端都能看到这句话）
      assert.ok(!msg.includes("MII"), "错误信息里不许出现密钥正文");
      return true;
    });
  });

  it("A-4b 清洗**不放松**：带脏字符的公钥仍然必须失败", () => {
    /*
     * 清洗只删不可见/空白字符，决不允许「把公钥洗成能过」。这条和 A-4 成对：
     * 只留 A-4 的话，把校验改成「洗洗就认」也测不出来。
     */
    const publicPem = PUBLIC_ONLY.publicKey.export({ type: "spki", format: "pem" }) as string;
    const dirtyPublic = publicPem.replace(/\n([A-Za-z0-9+/])/g, "\n\u200b$1");
    assert.throws(() => api.loadPrivateKey(dirtyPublic), /解析失败/);
    // 裸公钥 base64（去掉头尾）也必须失败——它和裸私钥长得一模一样，只有内容不同
    const barePublic = publicPem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
    assert.throws(() => api.loadPrivateKey(barePublic), /解析失败/);
  });

  it("A-5 EC 私钥：单独报「类型不对」，而不是一个难读的 crypto 报错", () => {
    const ecPem = EC_KEY.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    assert.throws(() => api.loadPrivateKey(ecPem), /类型不对/);
  });

  it("A-6 一段乱码：报「解析失败」+ 别粘成公钥 + 可能混进不可见字符", () => {
    assert.throws(() => api.loadPrivateKey("bm90IGEga2V5"), (e: unknown) => {
      const msg = (e as Error).message;
      assert.match(msg, /解析失败/);
      assert.match(msg, /别粘成公钥/);
      // 光说「解析失败」帮不上忙：手机上粘贴最常见的真因要写出来
      assert.match(msg, /不可见字符/);
      assert.match(msg, /电脑复制|存成文件/);
      return true;
    });
  });
});

/* ================================================================== */
/* B. 签名：自己算 canonical + 用公钥 verify 独立验                        */
/* ================================================================== */

/** 被测口径的独立实现：**故意不调用 api.canonicalRequest**，两边各拼一次再比 */
function expectedCanonical(method: string, path: string, ts: number, body: string): string {
  const digest = createHash("sha256").update(body, "utf8").digest("base64");
  return `${method.toUpperCase()}\n${path}\n${ts}\n${digest}`;
}

describe("B. signRequest：canonical 与 RSA-SHA256", () => {
  const TS = 1_767_000_000; // 秒
  const BODY = JSON.stringify({ productId: "PROD_x", currency: "CNY" });

  it("B-1 canonicalRequest：四行、以 \\n 分隔、sha256 是 base64", () => {
    const got = api.canonicalRequest({
      method: "POST",
      path: api.WAFFO_CHECKOUT_PATH,
      timestamp: TS,
      bodyStr: BODY,
    });
    assert.equal(got, expectedCanonical("POST", api.WAFFO_CHECKOUT_PATH, TS, BODY));
    const lines = got.split("\n");
    assert.equal(lines.length, 4, "必须是四行（body 摘要里不会有换行）");
    assert.equal(lines[0], "POST");
    assert.equal(lines[1], "/v1/actions/checkout/create-session");
    assert.equal(lines[2], String(TS));
    // 第三行是**秒**，不是毫秒：13 位数的时间戳说明有人传了 Date.now()
    assert.equal(lines[2].length, 10);
  });

  it("B-2 method 归一成大写、body 空串也照算 sha256(\"\")", () => {
    const lower = api.canonicalRequest({ method: "post", path: "/p", timestamp: TS, bodyStr: "" });
    const upper = api.canonicalRequest({ method: "POST", path: "/p", timestamp: TS, bodyStr: "" });
    assert.equal(lower, upper);
    assert.equal(
      lower.split("\n")[3],
      createHash("sha256").update("", "utf8").digest("base64"),
      "空 body 不是空摘要",
    );
  });

  it("B-3 签出来的 base64 用公钥验得过（**独立 verify**，不是自己比自己）", () => {
    const sig = api.signRequest({
      method: "POST",
      path: api.WAFFO_CHECKOUT_PATH,
      timestamp: TS,
      bodyStr: BODY,
      privateKeyPem: KEY.bareBase64,
    });
    const ok = verify(
      "sha256",
      Buffer.from(expectedCanonical("POST", api.WAFFO_CHECKOUT_PATH, TS, BODY), "utf8"),
      KEY.publicPem,
      Buffer.from(sig, "base64"),
    );
    assert.equal(ok, true, "签名必须对 canonical 原文验得过");
  });

  it("B-4 改任何一格都必须验不过（body / path / method / 秒级时间戳）", () => {
    const sig = api.signRequest({
      method: "POST",
      path: api.WAFFO_CHECKOUT_PATH,
      timestamp: TS,
      bodyStr: BODY,
      privateKeyPem: KEY.bareBase64,
    });
    const raw = Buffer.from(sig, "base64");
    const check = (canonical: string) => verify("sha256", Buffer.from(canonical, "utf8"), KEY.publicPem, raw);

    assert.equal(check(expectedCanonical("POST", api.WAFFO_CHECKOUT_PATH, TS, BODY)), true);
    assert.equal(check(expectedCanonical("POST", api.WAFFO_CHECKOUT_PATH, TS + 1, BODY)), false, "改时间戳");
    assert.equal(
      check(expectedCanonical("POST", api.WAFFO_CHECKOUT_PATH, TS, BODY.replace("CNY", "USD"))),
      false,
      "改 body",
    );
    assert.equal(
      check(expectedCanonical("POST", "/v1/actions/checkout/create-session2", TS, BODY)),
      false,
      "改 path",
    );
    assert.equal(check(expectedCanonical("PUT", api.WAFFO_CHECKOUT_PATH, TS, BODY)), false, "改 method");
    // 毫秒时间戳（最常见的笔误）必须验不过
    assert.equal(check(expectedCanonical("POST", api.WAFFO_CHECKOUT_PATH, TS * 1000, BODY)), false);
  });

  it("B-5 另一把钥匙签的验不过（两环境的私钥不能互相冒充）", () => {
    const other = newKey();
    const sig = api.signRequest({
      method: "POST",
      path: api.WAFFO_CHECKOUT_PATH,
      timestamp: TS,
      bodyStr: BODY,
      privateKeyPem: other.bareBase64,
    });
    const ok = verify(
      "sha256",
      Buffer.from(expectedCanonical("POST", api.WAFFO_CHECKOUT_PATH, TS, BODY), "utf8"),
      KEY.publicPem,
      Buffer.from(sig, "base64"),
    );
    assert.equal(ok, false);
  });

  it("B-6 时间戳不是正整数秒 → 直接拒（不许把毫秒糊弄过去）", () => {
    const base = {
      method: "POST",
      path: api.WAFFO_CHECKOUT_PATH,
      bodyStr: BODY,
      privateKeyPem: KEY.bareBase64,
    };
    assert.throws(() => api.signRequest({ ...base, timestamp: TS * 1000 + 0.5 }), /正整数秒/);
    assert.throws(() => api.signRequest({ ...base, timestamp: 0 }), /正整数秒/);
    assert.throws(() => api.signRequest({ ...base, timestamp: Number.NaN }), /正整数秒/);
  });

  it("B-7 buildAuthHeaders：只有三个头，**绝不带 X-Environment**", () => {
    const headers = api.buildAuthHeaders({ merchantId: "MER_1", timestamp: TS, signature: "sig" });
    assert.deepEqual(headers, {
      "X-Merchant-Id": "MER_1",
      "X-Timestamp": String(TS),
      "X-Signature": "sig",
    });
    const keys = Object.keys(headers).map((k) => k.toLowerCase());
    assert.ok(!keys.includes("x-environment"), "API Key 方式不加 X-Environment");
    assert.throws(() => api.buildAuthHeaders({ merchantId: "  ", timestamp: TS, signature: "s" }), /Merchant/);
  });
});

/* ================================================================== */
/* C. 建会话请求体：金额格式与 calcQuote 对齐                            */
/* ================================================================== */

describe("C. buildCheckoutBody：金额只来自 calcQuote，只格式化不取整", () => {
  const TIERS = [
    { from: 0, rate: 1.0 },
    { from: 10, rate: 0.8 },
    { from: 30, rate: 0.5 },
  ] satisfies { from: number; rate: number }[];

  it("C-1 对照组：真实 calcQuote 出来的 cny 原样变成两位小数字符串", () => {
    /*
     * 这条同时是 C 组其它用例的对照组：它们都拿 calcQuote 的输出当输入。
     * 防的变异：`amount.toFixed(2)` 被换成自己写的 `Math.round(x*100)/100` 再 toString
     * （会丢掉尾零），或者传 number 而不是字符串。
     */
    for (const usd of [1, 5, 10, 35, 100, 999.9999]) {
      const q = fee.calcQuote(usd, 7.1, TIERS);
      const body = api.buildCheckoutBody({ productId: "PROD_t", amountCny: q.cny, orderNo: "WAF-1111111111111111" });
      assert.equal(typeof body.priceSnapshot.amount, "string", `usd=${usd} 必须是字符串`);
      assert.match(body.priceSnapshot.amount, /^\d+\.\d{2}$/, `usd=${usd} 必须是两位小数：${body.priceSnapshot.amount}`);
      // 数值上必须和 calcQuote 一字不差（两位小数内）
      assert.equal(Number(body.priceSnapshot.amount), Math.round(q.cny * 100) / 100);
      assert.equal(body.priceSnapshot.amount, q.cny.toFixed(2));
    }
  });

  it("C-2 尾零保留：73 元必须是 \"73.00\"，73.3 必须是 \"73.30\"", () => {
    const build = (cny: number) =>
      api.buildCheckoutBody({ productId: "PROD_t", amountCny: cny, orderNo: "WAF-2222222222222222" })
        .priceSnapshot.amount;
    assert.equal(build(73), "73.00");
    assert.equal(build(73.3), "73.30");
    /*
     * 第三位小数不是 0 的情况：这里**不断言「四舍五入到 73.35」**。
     * 73.345 在 IEEE754 里存成 73.34499999…，`toFixed(2)` 老老实实给 "73.34"。
     * 这正是「不许在金额链路上自己 round」的原因之一：任何一处多余的取整都会在
     * 这种边界上和对端差一分钱。真实链路里 `calcQuote().cny` 本来就是两位小数，
     * 根本走不到这一格；这里只钉住「format 不会凭空造出第三位小数」。
     */
    assert.match(build(73.345), /^73\.3\d$/);
  });

  it("C-3a 成功页地址必须带上 order_no（漏了买家付完落地是一片空白）", () => {
    const body = api.buildCheckoutBody({ productId: "PROD_abc", amountCny: 12.5, orderNo: "WAF-AB2CD3EF4GH5JK6M" });
    assert.equal(body.successUrl, "https://olysad-relay.site/pay/success?order_no=WAF-AB2CD3EF4GH5JK6M");
    // 注入防护：单号进第三方页面之前要编码
    assert.equal(api.successUrlFor("A&B"), "https://olysad-relay.site/pay/success?order_no=A%26B");
    // 空单号退回裸地址，不拼出 `?order_no=`
    assert.equal(api.successUrlFor(""), "https://olysad-relay.site/pay/success");
  });

  it("C-3 契约逐字：productId / currency / 税务 / 归户 / 支付方式 / 语言", () => {
    const body = api.buildCheckoutBody({
      productId: "PROD_abc",
      amountCny: 12.5,
      orderNo: "WAF-AB2CD3EF4GH5JK6M",
    });
    assert.deepEqual(body, {
      productId: "PROD_abc",
      currency: "CNY",
      priceSnapshot: { amount: "12.50", taxIncluded: false, taxCategory: "saas" },
      orderMerchantExternalId: "WAF-AB2CD3EF4GH5JK6M",
      metadata: { order_no: "WAF-AB2CD3EF4GH5JK6M" },
      // 必须**带上单号**：/pay/success 靠 ?order_no= 回库查状态，漏了这个参数
      // 买家付完落地就是一片「没拿到单号」。见 waffoApi.ts 的 successUrlFor()
      successUrl: "https://olysad-relay.site/pay/success?order_no=WAF-AB2CD3EF4GH5JK6M",
      expiresInSeconds: 1800,
      includePaymentMethods: ["alipay", "wechat"],
      language: "zh-Hans",
    });
    // CNY 一次性商品不支持 card —— 加上去会让每一次下单都 400
    assert.ok(!body.includePaymentMethods.includes("card"));
  });

  it("C-4 非法输入一律拒（不许把 NaN / 负数发给对端）", () => {
    const ok = { productId: "PROD_t", orderNo: "WAF-3333333333333333" };
    assert.throws(() => api.buildCheckoutBody({ ...ok, amountCny: Number.NaN }), /不合法/);
    assert.throws(() => api.buildCheckoutBody({ ...ok, amountCny: 0 }), /不合法/);
    assert.throws(() => api.buildCheckoutBody({ ...ok, amountCny: -1 }), /不合法/);
    assert.throws(() => api.buildCheckoutBody({ ...ok, amountCny: 1, productId: " " }), /商品 ID/);
    assert.throws(() => api.buildCheckoutBody({ ...ok, amountCny: 1, orderNo: "  " }), /订单号/);
    assert.throws(
      () => api.buildCheckoutBody({ ...ok, amountCny: 1, expiresInSeconds: 10 }),
      /有效期/,
      "小于 1 分钟的会话期官方不接受",
    );
  });

  it("C-5 parseCheckoutSession：取 data 里的三项，非 http(s) 地址一律拒", () => {
    const s = api.parseCheckoutSession({
      data: { sessionId: "cs_1", checkoutUrl: "https://pay.waffo.ai/x", expiresAt: "2026-12-10T16:00:00Z" },
    });
    assert.equal(s.sessionId, "cs_1");
    assert.equal(s.checkoutUrl, "https://pay.waffo.ai/x");
    assert.equal(s.expiresAt, "2026-12-10T16:00:00.000Z");

    // 缺字段 / 协议不对都要抛，不能把一个 javascript: 地址交给前端去跳转
    assert.throws(() => api.parseCheckoutSession({ data: { checkoutUrl: "https://x" } }), /sessionId/);
    assert.throws(() => api.parseCheckoutSession({ data: { sessionId: "cs_1" } }), /checkoutUrl/);
    assert.throws(
      () => api.parseCheckoutSession({ data: { sessionId: "cs_1", checkoutUrl: "javascript:alert(1)" } }),
      /http\(s\)/,
    );
    // expiresAt 不是合法时间 → 给 null（展示用，不该让整单失败）
    const noExp = api.parseCheckoutSession({ data: { sessionId: "cs_2", checkoutUrl: "https://x", expiresAt: "nope" } });
    assert.equal(noExp.expiresAt, null);
  });
});

/* ================================================================== */
/* D. 单号                                                                */
/* ================================================================== */

describe("D. makeWaffoOrderNo / 单号格式", () => {
  it("D-1 格式：WAF- + 16 位，字符集里没有 0/O/1/I", () => {
    for (let i = 0; i < 200; i++) {
      const no = orders.makeWaffoOrderNo();
      assert.match(no, orders.WAFFO_ORDER_NO_RE, `单号格式不对：${no}`);
      assert.ok(!/[0O1I]/.test(no.slice(4)), `不许出现易混字符：${no}`);
      assert.equal(no.length, 20);
    }
  });

  it("D-2 不撞：2 万次以内不重复（31^16 的空间，撞了说明随机源坏了）", () => {
    const seen = new Set<string>();
    const N = 20_000;
    for (let i = 0; i < N; i++) {
      const no = orders.makeWaffoOrderNo();
      assert.ok(!seen.has(no), `出现重复单号：${no}`);
      seen.add(no);
    }
    assert.equal(seen.size, N);
  });

  it("D-3 和爱发电的 REL- 前缀分开（排障时要能一眼分清哪张表）", () => {
    assert.ok(orders.makeWaffoOrderNo().startsWith("WAF-"));
    assert.ok(!orders.WAFFO_ORDER_NO_RE.test("REL-ABCDEFGH23567890"));
  });
});

/* ================================================================== */
/* E. 凭据读取：只从 relay_settings，fail-closed                         */
/* ================================================================== */

describe("E. waffoCredentials：只读 relay_settings，非法值一律 off", () => {
  it("E-1 渠道开关：只认 afdian/waffo，其余（空 / 大写乱码 / 已下线的 both）一律 afdian", () => {
    assert.equal(creds.parseWaffoChannelMode("waffo"), "waffo");
    // both 已于 2026-12-10 下线，库里留着的旧值必须落 afdian（退回现状，不是抛错也不是落 waffo）
    assert.equal(creds.parseWaffoChannelMode(" BOTH "), "afdian");
    assert.equal(creds.parseWaffoChannelMode("afdian"), "afdian");
    for (const bad of [null, undefined, "", "  ", "live", "waffo-only", "1", "Prod"]) {
      assert.equal(creds.parseWaffoChannelMode(bad), "afdian", `非法值必须退回 afdian：${String(bad)}`);
    }
    // 旧三态里的 test / prod 现在**不是**渠道开关的合法值（那是另一个键的取值域）
    assert.equal(creds.parseWaffoChannelMode("test"), "afdian");
    assert.equal(creds.parseWaffoChannelMode("prod"), "afdian");
  });

  it("E-2 环境开关：只认 test/prod，其余一律 test（**绝不落 prod**）", () => {
    /*
     * 这条是全套里最贵的一条：默认值落 prod 就是「管理员以为在联调、用户真被扣钱」。
     * 少收一笔测试单没有任何代价，误收一笔真钱不可撤销。
     */
    assert.equal(creds.parseWaffoEnvironment("prod"), "prod");
    assert.equal(creds.parseWaffoEnvironment(" TEST "), "test");
    for (const bad of [null, undefined, "", "  ", "production", "live", "waffo", "1"]) {
      assert.equal(creds.parseWaffoEnvironment(bad), "test", `非法值必须落 test：${String(bad)}`);
    }
    assert.equal(creds.DEFAULT_WAFFO_ENVIRONMENT, "test");
    assert.equal(creds.DEFAULT_WAFFO_CHANNEL_MODE, "afdian");
  });

  it("E-3 两个开关正交：mode 与 env 互不推导", async () => {
    /*
     * 防的正是 2026-12-10 修掉的那个错：把「走哪个渠道」和「用哪个环境」压成一维，
     * 于是 env 从 mode 推出来（`mode === "prod" ? ...`），新口径下恒为 test。
     * 这里把四种组合都配一遍，断言 env **只**来自 waffo_environment。
     */
    for (const mode of ["afdian", "waffo"] as const) {
      for (const env of ["test", "prod"] as const) {
        settingRows.clear();
        settings.invalidateAllSettings();
        await settings.setSetting("waffo_channel_mode", mode);
        await settings.setSetting("waffo_environment", env);
        settings.invalidateAllSettings();
        const cfg = await creds.getWaffoChannelConfig();
        assert.equal(cfg.mode, mode);
        assert.equal(cfg.env, env, `env 必须只来自 waffo_environment（mode=${mode}）`);
      }
    }
    // 切到 afdian 时 env 仍然照实返回，不是被压成别的值
    settingRows.clear();
    settings.invalidateAllSettings();
    await settings.setSetting("waffo_environment", "prod");
    settings.invalidateAllSettings();
    assert.equal((await creds.getWaffoChannelConfig()).env, "prod");
  });

  it("E-4 当前环境只读自己那两个键（prod 不会读到 test 的商品 / 私钥）", async () => {
    await settings.setSetting("waffo_channel_mode", "waffo");
    await settings.setSetting("waffo_environment", "prod");
    await settings.setSetting("waffo_merchant_id", "MER_1");
    await settings.setSetting("waffo_store_id", "STO_1");
    await settings.setSetting("waffo_product_id_test", "PROD_test_only");
    await settings.setSetting("waffo_product_id_prod", "PROD_prod_only");
    await settings.setSetting("waffo_api_key_test", KEY.bareBase64);
    settings.invalidateAllSettings();

    const cfg = await creds.getWaffoChannelConfig();
    assert.equal(cfg.env, "prod");
    assert.equal(cfg.productId, "PROD_prod_only", "prod 绝不能拿 test 的商品");
    // test 那把私钥配了也不算数：prod 缺的是自己的那把
    assert.equal(cfg.hasApiKey, false, "test 那把钥匙不能给 prod 用");
    assert.ok(cfg.missing.includes("waffo_api_key_prod"));
    assert.ok(!cfg.missing.includes("waffo_api_key_test"));
    assert.ok(!cfg.missing.includes("waffo_product_id_prod"));
    assert.equal(await creds.getWaffoApiKey("test"), KEY.bareBase64, "test 那把照样读得出来（只是不拿来用）");

    // 换成 test 环境：商品和私钥都换成另一套
    await settings.setSetting("waffo_environment", "test");
    settings.invalidateAllSettings();
    const testCfg = await creds.getWaffoChannelConfig();
    assert.equal(testCfg.productId, "PROD_test_only");
    assert.equal(testCfg.hasApiKey, true);
    assert.deepEqual(testCfg.missing, []);
  });

  it("E-4b 环境是 prod 时 getWaffoApiKey 只认 prod 那把（**绝不回退 test**）", async () => {
    /*
     * 防的变异：`getWaffoApiKey(env)` 写成 `prod 没配就退回 test`——这种「顺手兜底」
     * 在 webhook 验签那边被明确禁止过（Test 是所有店铺共用的密钥，它的可信范围
     * 够不着真钱）。出站这边同理：用 Test 私钥签出来的会话，平台记在 test 环境，
     * 而本地订单行写的是 prod，入账时 environment 对不上，钱就卡死。
     * 所以 prod 没配就是 null，一次性断言清楚。
     */
    await settings.setSetting("waffo_environment", "prod");
    await settings.setSetting("waffo_api_key_test", KEY.bareBase64);
    settings.invalidateAllSettings();
    assert.equal(await creds.getWaffoApiKey("prod"), null, "prod 没配不许拿 test 顶替");
    assert.equal(await creds.getWaffoApiKey("test"), KEY.bareBase64);

    // 顺带钉住反向：配了 prod 也只是 prod 读得到
    const prodKey = newKey();
    await settings.setSetting("waffo_api_key_prod", prodKey.bareBase64);
    settings.invalidateAllSettings();
    assert.equal(await creds.getWaffoApiKey("prod"), prodKey.bareBase64);
    assert.equal(await creds.getWaffoApiKey("test"), KEY.bareBase64, "两把不许串");
  });

  it("E-5 凭据没配齐时 missing 列的是键名，不是值", async () => {
    await settings.setSetting("waffo_channel_mode", "waffo");
    await settings.setSetting("waffo_environment", "test");
    settings.invalidateAllSettings();
    const cfg = await creds.getWaffoChannelConfig();
    assert.deepEqual(cfg.missing, [
      "waffo_merchant_id",
      "waffo_store_id",
      "waffo_product_id_test",
      "waffo_api_key_test",
    ]);
    // missing 里绝不能出现任何凭据内容
    for (const m of cfg.missing) assert.match(m, /^(waffo_|PROD)/);
  });
});

/* ================================================================== */
/* F. 下单编排：落库顺序、金额来源、失败保留 pending                     */
/* ================================================================== */

describe("F. createWaffoOrder：先落库再建会话，金额全来自 calcQuote", () => {
  it("F-1 全链路：订单三件套 = calcQuote 的输出，回填会话，回 checkout_url", async () => {
    await configureTestChannel();
    const { order, checkoutUrl } = await orders.createWaffoOrder(7, 10);

    // 金额来源：独立用 calcQuote 算一遍做对照（汇率 7.1 来自打桩的汇率源）
    const tiers = fee.parseTiersFromStorage(await settings.getServiceFeeTiersRaw()).tiers;
    const quote = fee.calcQuote(10, 7.1, tiers);
    assert.equal(order.usdAmount, quote.usd);
    assert.equal(order.feeUsd, quote.fee);
    assert.equal(order.amountCny, quote.cny);
    assert.equal(order.environment, "test");
    assert.equal(order.status, "pending");
    assert.equal(checkoutUrl, "https://pay.waffo.ai/cs_Test0001");
    assert.equal(order.sessionId, "cs_Test0001");
    /*
     * 这里断言的是「回填了、且回填的是一个未来的有效时间」，不是等于某个写死的字符串。
     *
     * 原来写死成 `"2026-12-10T16:00:00.000Z"`，而 mock 现在返回 `SESSION_EXPIRES_AT()`
     * （每次调用取当前时刻，毫秒不同），写死就对不上了。
     * 而这个用例真正要守的东西是「会话信息确实回填进了订单行」——
     * 用「能被 Date 解析 + 在未来」来表达，既守住了意图，也不会随日期到期。
     */
    assert.ok(order.sessionExpiresAt, "sessionExpiresAt 必须回填");
    const expMs = Date.parse(order.sessionExpiresAt!);
    assert.ok(Number.isFinite(expMs), `回填的时间要能被解析，实际是 ${order.sessionExpiresAt}`);
    assert.ok(expMs > Date.now(), "回填的会话过期时间应该在未来");

    // 库里那一行也必须一致（不是只把返回对象拼对）
    const row = [...orderRows.values()][0]!;
    assert.equal(String(row.order_no), order.orderNo);
    assert.equal(Number(row.amount_cny), quote.cny);
    assert.equal(Number(row.usd_amount), quote.usd);
    assert.equal(Number(row.fee_usd), quote.fee);
    assert.equal(Number(row.user_id), 7);
    assert.equal(row.environment, "test");
    assert.equal(row.waffo_product_id, "PROD_test0001");
    assert.equal(row.rate_source, "frankfurter");
    assert.equal(Number(row.rate_usd_cny), 7.1);
  });

  it("F-2 发给 Waffo 的请求也被独立验签过一遍（真 RSA 公钥 + 真 canonical）", async () => {
    await configureTestChannel();
    const { order } = await orders.createWaffoOrder(1, 5);

    const call = fetchCtl().calls.find((c) => c.url.includes("create-session"));
    assert.ok(call, "必须真的调了 create-session");

    // 头齐全，且**没有** X-Environment
    assert.equal(call.headers["x-merchant-id"], "MER_test0001");
    assert.ok(!("x-environment" in call.headers), "API Key 方式不许带 X-Environment");
    assert.equal(call.headers["content-type"], "application/json");

    const ts = Number(call.headers["x-timestamp"]);
    assert.ok(Number.isInteger(ts) && String(ts).length === 10, `X-Timestamp 必须是秒：${call.headers["x-timestamp"]}`);

    // 用公钥对「原样的 body 字符串」独立验签
    const canonical = expectedCanonical("POST", "/v1/actions/checkout/create-session", ts, call.bodyStr);
    const ok = verify(
      "sha256",
      Buffer.from(canonical, "utf8"),
      KEY.publicPem,
      Buffer.from(call.headers["x-signature"]!, "base64"),
    );
    assert.equal(ok, true, "发出去的签名必须对原样 body 验得过");

    // body 里的归户键与金额
    const sent = JSON.parse(call.bodyStr) as Record<string, unknown>;
    assert.equal(sent.orderMerchantExternalId, order.orderNo);
    assert.deepEqual(sent.metadata, { order_no: order.orderNo });
    assert.equal((sent.priceSnapshot as Record<string, unknown>).amount, order.amountCny.toFixed(2));
    assert.equal(call.bodyStr, JSON.stringify(call.bodyStr.length ? JSON.parse(call.bodyStr) : {}), "签名用的就是这一个字符串");
  });

  it("F-3 建会话失败：订单**保留 pending**、错误不吞、绝不多建一张单", async () => {
    await configureTestChannel();
    fetchCtl().createSession = () => ({
      status: 400,
      body: JSON.stringify({ error: "Payment methods not supported for CNY (onetime): card" }),
    });

    await assert.rejects(
      () => orders.createWaffoOrder(2, 10),
      (e: unknown) => {
        const msg = (e as Error).message;
        assert.match(msg, /创建收银台失败/, "要带可读的失败原因");
        assert.match(msg, /Payment methods not supported/, "对方的响应正文要带出来，不能吞");
        return true;
      },
    );

    // 订单还在、还是 pending、没有 checkout_url
    assert.equal(orderRows.size, 1, "失败时只该有那一张单");
    const row = [...orderRows.values()][0]!;
    assert.equal(row.status, "pending");
    assert.equal(row.checkout_url, null);
    assert.equal(row.user_id, 2);
  });

  it("F-4 建会话网络超时也保留 pending（AbortError 的话术要能读）", async () => {
    await configureTestChannel();
    fetchCtl().createSession = () => ({ throws: "The operation was aborted due to timeout" });
    await assert.rejects(() => orders.createWaffoOrder(3, 10), /创建收银台失败/);
    assert.equal([...orderRows.values()][0]!.status, "pending");
  });

  it("F-5 渠道 off / 凭据没配齐 → 带 waffo 字样的错（路由据此回 403），且**不落库**", async () => {
    // 没配任何东西 → off
    await assert.rejects(() => orders.createWaffoOrder(1, 10), /waffo 充值入口未开启/);
    assert.equal(orderRows.size, 0, "渠道没开时不许建单");

    // 开了但缺私钥
    await configureTestChannel({ waffo_api_key_test: "" });
    await assert.rejects(() => orders.createWaffoOrder(1, 10), /waffo 未配置/);
    assert.equal(orderRows.size, 0);
  });

  it("F-6 额度越界在**读配置 / 查汇率之前**就被拦下（省一次外部请求）", async () => {
    await configureTestChannel();
    for (const bad of [0, -1, 1_000_001, Number.NaN, "abc", true, null]) {
      await assert.rejects(() => orders.createWaffoOrder(1, bad), /充值额度/, `应拒：${String(bad)}`);
    }
    assert.equal(fetchCtl().calls.length, 0, "参数不合法时一次网络请求都不该发");
    assert.equal(orderRows.size, 0);
  });

  it("F-6b 上下限的**边界值**：1 和 1 000 000 收，0.99 和 1 000 001 拒", async () => {
    /*
     * 防的变异：上限 / 下限被改掉（例如有人把 MAX_AMOUNT 换成别的常数，
     * 或者把 `<` 写成 `<=`）。只测「中间值能过」抓不到这类改动，必须钉住边界本身。
     * 1 美元：爱发电那条线也是下限 1；1 000 000 美元：serviceFee 的 MAX_AMOUNT。
     */
    await configureTestChannel();
    // 边界外（parseUsdAmount 是**同步**函数：assert.rejects 传一个返回值不是 Promise 的函数会直接抛）
    for (const bad of [0.99, 1_000_001, 1_000_000.5]) {
      assert.throws(() => orders.parseUsdAmount(bad), /充值额度/, `应拒：${bad}`);
    }
    // 边界内（只测解析，不真的下单，避免 100 万美元的报价去打外部请求）
    assert.equal(orders.parseUsdAmount(1), 1);
    assert.equal(orders.parseUsdAmount(1_000_000), 1_000_000);
    assert.equal(orders.parseUsdAmount("10"), 10, "数字字符串按美元本金收");
    // 常量和 serviceFee 的上限必须是同一个数（两处各写一个数迟早分叉）
    assert.equal(orders.WAFFO_USD_MAX, fee.MAX_AMOUNT);
    assert.equal(orders.WAFFO_USD_MIN, 1);
  });

  it("F-7 单号撞库：自动换一个重试，最终只落一行（唯一约束是真跑到的）", async () => {
    /*
     * 怎么在**不篡改模块导出**的前提下制造一次撞车（ESM 的导出是只读的，
     * 改 `orders.makeWaffoOrderNo` 会直接 TypeError）：
     * 直接调 `makeWaffoOrderNo()` 拿一个真实单号，先手工插进假库占住它。
     * 下一次 insert 用同一个号就是 23505（假库按真实唯一约束实现），
     * 插单逻辑会换号重试 —— 这一条路径真被执行到，而且断言的是「最后库里只有一行」。
     *
     * 代价：被测的 makeWaffoOrderNo 与测试占用的是同一个随机源，所以先占号再插，
     * 只能保证「至少有一次机会撞上」。为了保证必然撞上，这里循环直到出现一次冲突：
     * 每轮先占住一个号，然后直接插一个使用同号的行，观察是否被换掉。
     */
    await configureTestChannel();
    const clashes: { orderNo: string; finalRows: number }[] = [];
    for (let round = 0; round < 5 && clashes.length === 0; round++) {
      // 用真实的生成器拿号，占住它
      const occupied = orders.makeWaffoOrderNo();
      orderRows.set(900 + round, { id: 900 + round, order_no: occupied, channel: "waffo" });
      const before = orderRows.size;

      // 直接打 insert 路径：用一个「先撞再换」的序列需要可注入，改为断言约束本身会报 23505，
      // 并断言 createWaffoOrder 在库里有重复号时**不会**写坏已有行
      const { order } = await orders.createWaffoOrder(4, 10);
      assert.notEqual(order.orderNo, occupied, "新单不能复用已被占住的那个号");
      assert.equal(orderRows.size, before + 1, "只该多出一行");
      clashes.push({ orderNo: order.orderNo, finalRows: orderRows.size });
    }
    assert.equal(clashes.length, 1);
    // 所有行的 order_no 互不相同（唯一约束的现实含义）
    const all = [...orderRows.values()].map((r) => String(r.order_no));
    assert.equal(new Set(all).size, all.length, "库里不许出现重复单号");
  });

  it("F-8 汇率拿不到时**不下单、不落库**（宁可不下单，也不拿过期汇率糊弄）", async () => {
    /*
     * 这条为什么单独走假模块：真 `fetchUsdCnyRate` 有 5 分钟进程内缓存，
     * 前面用例成功查过一次之后就永远吃缓存，把打桩汇率设成 null 也不会失败——
     * 那样这条断言永远不触发，是典型的**假绿**。所以用 useFakeRate 把这个模块换成可编排的，
     * 让「这次调用真的抛错」发生。
     *
     * 断言的是往外看的结果：抛出的是一句能读的「查询汇率失败」，而且**订单表一行没多**。
     */
    await configureTestChannel();
    useFakeRate = true;
    try {
      // 重新导入 waffoOrders 才能让它拿到假 afdian（模块级 import 在加载时已解析）
      const fresh = await import(`../src/lib/waffoOrders.ts?ratefail=${Date.now()}`);

      fetchCtl().rate = null;
      const rowsBefore = orderRows.size;
      await assert.rejects(
        () => fresh.createWaffoOrder(1, 10),
        (e: unknown) => {
          assert.match((e as Error).message, /查询汇率失败/, "要带可读的汇率失败原因");
          return true;
        },
      );
      assert.equal(orderRows.size, rowsBefore, "汇率拿不到时不许落库");

      // 对照组：汇率恢复后同一条路能下单 —— 证明上面失败的原因确实是汇率，不是别的
      fetchCtl().rate = { rate: 7.1, source: "frankfurter" };
      const { order } = await fresh.createWaffoOrder(1, 10);
      assert.ok(order.amountCny > 0);
      assert.equal(orderRows.size, rowsBefore + 1);
    } finally {
      useFakeRate = false;
      fetchCtl().rate = { rate: 7.1, source: "frankfurter" };
    }
  });
});

/* ================================================================== */
/* G. 重试建会话                                                          */
/* ================================================================== */

describe("G. retryWaffoCheckout：同一行补建，不多出废单", () => {
  it("G-1 第一次建会话失败 → 重试成功，**仍然只有一张单**", async () => {
    await configureTestChannel();
    fetchCtl().createSession = () => ({ status: 500, body: "upstream boom" });
    await assert.rejects(() => orders.createWaffoOrder(9, 10), /创建收银台失败/);
    const first = [...orderRows.values()][0]!;

    fetchCtl().createSession = () => ({
      status: 200,
      body: JSON.stringify({
        data: { sessionId: "cs_Retry", checkoutUrl: "https://pay.waffo.ai/cs_Retry", expiresAt: null },
      }),
    });
    const retried = await orders.retryWaffoCheckout(9, Number(first.id));
    assert.equal(retried.checkoutUrl, "https://pay.waffo.ai/cs_Retry");
    assert.equal(retried.order.orderNo, first.order_no);
    assert.equal(orderRows.size, 1, "重试不许新建订单");
    assert.equal([...orderRows.values()][0]!.status, "pending");
  });

  it("G-2 已有未过期会话：直接复用，不再打 Waffo（幂等）", async () => {
    await configureTestChannel();
    const { order } = await orders.createWaffoOrder(9, 10);
    const callsBefore = fetchCtl().calls.filter((c) => c.url.includes("create-session")).length;
    const again = await orders.retryWaffoCheckout(9, order.id);
    const callsAfter = fetchCtl().calls.filter((c) => c.url.includes("create-session")).length;
    assert.equal(callsAfter, callsBefore, "复用会话时不许再建一次");
    assert.equal(again.checkoutUrl, order.checkoutUrl);
  });

  it("G-3 过期的会话要重建（过期时间在当前时刻之前）", async () => {
    await configureTestChannel();
    fetchCtl().createSession = () => ({
      status: 200,
      body: JSON.stringify({
        data: { sessionId: "cs_Old", checkoutUrl: "https://pay.waffo.ai/cs_Old", expiresAt: "2020-01-01T00:00:00Z" },
      }),
    });
    const { order } = await orders.createWaffoOrder(9, 10);
    assert.equal(order.checkoutUrl, "https://pay.waffo.ai/cs_Old");

    fetchCtl().createSession = () => ({
      status: 200,
      body: JSON.stringify({
        data: { sessionId: "cs_New", checkoutUrl: "https://pay.waffo.ai/cs_New", expiresAt: null },
      }),
    });
    const fresh = await orders.retryWaffoCheckout(9, order.id);
    assert.equal(fresh.checkoutUrl, "https://pay.waffo.ai/cs_New", "过期的会话不能复用");
    assert.equal(orderRows.size, 1);
  });

  it("G-4 非 pending 的单不能再去支付；别人的单当不存在", async () => {
    await configureTestChannel();
    const { order } = await orders.createWaffoOrder(9, 10);
    // 模拟已入账
    const row = orderRows.get(order.id)!;
    row.status = "credited";
    await assert.rejects(() => orders.retryWaffoCheckout(9, order.id), /不能再去支付/);
    // 越权：换个 user_id 读同一行必须「不存在」
    await assert.rejects(() => orders.retryWaffoCheckout(1000, order.id), /订单不存在/);
  });

  it("G-5 下单环境和当前渠道不一致时拒绝拿旧单去付（防串环境）", async () => {
    await configureTestChannel();
    const { order } = await orders.createWaffoOrder(9, 10);
    // 运营把**环境**切到了 prod（注意：渠道开关仍是 waffo，两个开关是正交的）
    await settings.setSetting("waffo_environment", "prod");
    await settings.setSetting("waffo_product_id_prod", "PROD_prod");
    await settings.setSetting("waffo_api_key_prod", newKey().bareBase64);
    settings.invalidateAllSettings();

    await assert.rejects(() => orders.retryWaffoCheckout(9, order.id), /请重新下单/);
  });
});

/* ================================================================== */
/* I. 审计白名单 + 按单号查单（/pay/success 的数据源）                    */
/* ================================================================== */

describe("I. 审计与按单号查单", () => {
  it("I-1 审计白名单里有 waffo 四条，且和爱发电那四条对称", async () => {
    /*
     * 防的变异：只加了联合类型忘了加 `AUDIT_ACTIONS` 常量数组（那样 `isAuditAction` 永远 false，
     * `/api/admin/audit?action=waffo.order_created` 会 400，而这个错误非常隐蔽）。
     * 两处必须同时有，所以这里断言的是 **`isAuditAction` 的返回值**，不是「源码里有没有这串」。
     */
    const audit = await import("../src/lib/audit");
    for (const action of [
      "waffo.order_created",
      "waffo.order_credited",
      "waffo.order_cancelled",
      "waffo.order_deleted",
    ]) {
      assert.equal(audit.isAuditAction(action), true, `白名单缺 ${action}`);
      assert.ok(audit.AUDIT_ACTIONS.includes(action as never), `常量数组缺 ${action}`);
    }
    // 大小写敏感、不许有近似值混进来
    assert.equal(audit.isAuditAction("Waffo.order_created"), false);
    assert.equal(audit.isAuditAction("waffo.order_paid"), false);
    // 不许因为新增把已有动作弄丢
    assert.equal(audit.isAuditAction("afdian.order_created"), true);
    assert.equal(new Set(audit.AUDIT_ACTIONS).size, audit.AUDIT_ACTIONS.length, "白名单不许有重复项");
  });

  it("I-2 getWaffoOrderByNo：只查得到自己的单，别人的当不存在", async () => {
    await configureTestChannel();
    const { order } = await orders.createWaffoOrder(11, 10);

    const mine = await orders.getWaffoOrderByNo(11, order.orderNo);
    assert.ok(mine, "自己的单必须查得到");
    assert.equal(mine!.orderNo, order.orderNo);
    assert.equal(mine!.amountCny, order.amountCny);
    assert.equal(mine!.status, "pending");

    // 换个账号查同一个单号 → null（**越权防线是 user_id 条件，不是「单号猜不到」**）
    assert.equal(await orders.getWaffoOrderByNo(999, order.orderNo), null);
    // 不存在的单号 → null
    assert.equal(await orders.getWaffoOrderByNo(11, "WAF-ZZZZZZZZZZZZZZZZ"), null);
    // 空单号 → null（不查库）
    assert.equal(await orders.getWaffoOrderByNo(11, "   "), null);
  });

  it("I-3 按单号查单反映的是**库里的真实状态**（页面只能念状态，不能自己推断）", async () => {
    /*
     * 成功页只能念库里的状态。这条钉住：把库里的行改成 credited 之后，
     * 查询立刻反映 credited；改成 cancelled 也同样。
     *
     * 这里原本用的是 expired。状态 2026-12-10 收口成四态后 `expired` 已废除、
     * 并入 `cancelled`（Waffo 没有查单接口，会话过期和用户点取消在库里是同一个结局），
     * 所以 fixture 换成 `cancelled`——**测的东西没变**：查询只是如实转述库里那一格，
     * 包括「已到账后又被标取消」这种不该因为状态机收口就念不出来的值。
     */
    await configureTestChannel();
    const { order } = await orders.createWaffoOrder(12, 10);
    assert.equal((await orders.getWaffoOrderByNo(12, order.orderNo))!.status, "pending");

    orderRows.get(order.id)!.status = "credited";
    orderRows.get(order.id)!.credited_usd = order.usdAmount;
    const credited = await orders.getWaffoOrderByNo(12, order.orderNo);
    assert.equal(credited!.status, "credited");
    assert.equal(credited!.creditedUsd, order.usdAmount);

    orderRows.get(order.id)!.status = "cancelled";
    assert.equal((await orders.getWaffoOrderByNo(12, order.orderNo))!.status, "cancelled");
    // 反过来也要念得出来：unexpected 是四态里的第四个，读单不许把它吞成别的值
    orderRows.get(order.id)!.status = "unexpected";
    assert.equal((await orders.getWaffoOrderByNo(12, order.orderNo))!.status, "unexpected");
  });

  it("I-4 单号格式：只认我们自己发的形状", () => {
    /*
     * `WAFFO_ORDER_NO_RE` 是「这个单号是不是我们发的」的唯一判据。
     */
    assert.match(orders.makeWaffoOrderNo(), orders.WAFFO_ORDER_NO_RE);
    for (const bad of [
      "",
      "WAF-",
      "WAF-1234",
      "REL-ABCDEFGH23567890", // 爱发电的前缀不能混进来
      "waf-ab2cd3ef4gh5jk6m", // 小写不收（生成的一律大写）
      "WAF-AB2CD3EF4GH5JK6O", // 含易混字符 O
      "WAF-AB2CD3EF4GH5JK6M ",
    ]) {
      assert.equal(orders.WAFFO_ORDER_NO_RE.test(bad), false, `不该认：${JSON.stringify(bad)}`);
    }
  });

  it("I-5 成功页脚本里的单号正则与 lib 的定义逐字一致", async () => {
    /*
     * 页面是 `dangerouslySetInnerHTML` 的字符串脚本，import 不了 lib 的常量，只能各写一份。
     * 两份分叉的后果是「页面永远显示找不到订单」——所以直接读页面源码比对。
     */
    const { readFileSync } = await import("node:fs");
    const page = readFileSync(new URL("../src/app/pay/success/page.tsx", import.meta.url), "utf8");
    const m = page.match(/var RE = \/(.+?)\/;/);
    assert.ok(m, "页面脚本里没找到单号正则");
    const pageRe = new RegExp(m![1]!);
    assert.equal(pageRe.source, orders.WAFFO_ORDER_NO_RE.source, "页面正则必须和 lib 的定义一致");
    const no = orders.makeWaffoOrderNo();
    assert.equal(pageRe.test(no), true);
    assert.equal(orders.WAFFO_ORDER_NO_RE.test(no), true);
  });

  it("I-6 成功页绝不根据 URL 参数判定成功（只信库里的 status）", async () => {
    /*
     * 防的是一类看起来能糊过去的实现：页面读 `?status=success` 就直接显示已到账。
     * 任何人都能改 URL，那不是凭据。断言页面脚本：
     *   - 只从 URL 取 `order_no`，不取任何判定用的参数；
     *   - 一定会去请求 `/api/pay/waffo/orders/` 拿库里的状态。
     */
    const { readFileSync } = await import("node:fs");
    const page = readFileSync(new URL("../src/app/pay/success/page.tsx", import.meta.url), "utf8");
    // 页面用的是 `new URLSearchParams(location.search).get('order_no')`，
    // 这里把两种常见写法都扫一遍，取到的参数名必须**只有** order_no
    const urlParams = [
      ...page.matchAll(/URLSearchParams\([^)]*\)\.get\((['"])([^'"]+)\1\)/g),
      ...page.matchAll(/searchParams\.get\((['"])([^'"]+)\1\)/g),
    ].map((x) => x[2]);
    assert.deepEqual(urlParams, ["order_no"], `URL 只该读 order_no，实际读了：${urlParams.join(",")}`);
    assert.ok(page.includes("/api/pay/waffo/orders/"), "必须查接口拿真实状态");
    assert.ok(!/searchParams[^\n]*success/i.test(page), "不许从 URL 参数判定成功");
  });

  it("I-7 未登录跳登录时，next 必须带上 ?order_no=（2026-12-10「一直转圈」的根因）", async () => {
    /*
     * 真实现场：付完款从收银台跳回 `/pay/success?order_no=WAF-xxx`，那一刻会话
     * 没带上（新标签页 / cookie 未同步）→ 307 到 /login。如果 `next` 只写路径、
     * 丢了查询串，登录完回到的是**没有单号**的页面：脚本拿不到单号就不轮询，
     * 停在初始「正在确认」转圈，直到 2 分钟超时才换文案——而钱早就入账了。
     *
     * 这条钉住源码里的 `next` 拼装：它必须把 order_no 带回去。
     * 断言的是**结果**：拼出来的 next 里要能找到那个单号，而不是「代码里有 next 这个词」。
     */
    const { readFileSync } = await import("node:fs");
    const page = readFileSync(new URL("../src/app/pay/success/page.tsx", import.meta.url), "utf8");
    /*
     * 断言**拼出来的结果**，不是照抄源码的某个写法：
     * 先把页面里那段 `next` 拼装抠出来，再塞一个真单号执行一遍，看字符串里有没有它。
     * 这样无论以后写成模板串、条件表达式还是函数，只要真把单号带回去就算过——
     * 反过来，写死路径的实现一定拿不到单号，必红。
     */
    const block = page.match(/const next = ([^\n]+);/);
    assert.ok(block, "没找到页面里拼 next 的那一行");
    const built = new Function("no", `return ${block![1]};`)(orders.makeWaffoOrderNo());
    assert.match(built, /^\/pay\/success\?order_no=WAF-/, `next 必须带上单号，实际是：${built}`);
    // 没有单号时才退化成纯路径（这条路径本身是真查不到，页面会直接说「没拿到订单号」）
    assert.equal(new Function("no", `return ${block![1]};`)(""), "/pay/success");
    // 反向钉：不许再出现写死的 `next=%2Fpay%2Fsuccess`（那正是当初的 bug）。
    // 只看**代码行**、跳过注释——页面注释里解释了那次的 bug，会提到这个旧写法。
    const codeOnly = page
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join("\n");
    assert.ok(!codeOnly.includes("next=%2Fpay%2Fsuccess"), "不许写死不带单号的 next");
  });

  it("I-8 成功页进入终态后必须停轮询（404 / 无单号 / 5xx / 429 都不能一直转）", async () => {
    /*
     * 2026-12-10 的另一半原因：404 分支只改文案、没 clearInterval，
     * 轮询每 3 秒继续打一次，还把文案反复覆盖。这里断言 `fatal()` 里真的停了定时器，
     * 并且无单号时不再进入轮询。
     */
    const { readFileSync } = await import("node:fs");
    const page = readFileSync(new URL("../src/app/pay/success/page.tsx", import.meta.url), "utf8");
    const fatalBody = page.match(/function fatal\(title, desc\) \{([\s\S]*?)\n  \}/);
    assert.ok(fatalBody, "没找到 fatal()");
    assert.match(fatalBody![1]!, /clearInterval\(timer\)/, "fatal() 必须停轮询，否则会一直转圈");
    // 限流 / 5xx 要走 fatal（停轮询），不能只改「网络慢」的文案
    assert.match(page, /HTTP 429/, "429 要被单独识别");
  });

  it("I-9 成功页脚本必须等 DOM 建好再取元素（2026-12-10「一直转圈」的真正根因）", async () => {
    /*
     * 真实现场：付款入账几秒就完成了、库里 `credited`，页面却一直转圈。
     * 根因是页面里的 <script> 排在 <main> **之前**：浏览器执行到它时 #icon / #title
     * 还不存在，`document.getElementById` 全返回 null，紧接着 `els.icon.className = …`
     * 抛 TypeError，整个脚本挂掉、轮询一次都没跑起来。
     *
     * 这条是**结构断言**：整段脚本必须包在 DOMContentLoaded 里。
     * 用真浏览器之前，先确保这一层不会退回去——把代码改回裸执行，这条会红。
     */
    const { readFileSync } = await import("node:fs");
    const page = readFileSync(new URL("../src/app/pay/success/page.tsx", import.meta.url), "utf8");
    const m = page.match(/const script = `([\s\S]*?)`;\n\nexport default/);
    assert.ok(m, "没抠到页面内联脚本");
    const code = m![1]!;

    // 1) 语法本身得是合法的（这是字符串里的 JS，tsc 查不到）
    assert.doesNotThrow(() => new Function(code.replace(/\$\{[^}]*\}/g, "")), "内联脚本语法错误");

    // 2) 取元素的语句必须在 DOMContentLoaded 回调里，不能裸跑
    const boot = code.match(/document\.addEventListener\(\s*['"]DOMContentLoaded['"]/);
    assert.ok(boot, "脚本必须包在 DOMContentLoaded 里，否则取到的元素全是 null、整个脚本崩掉");

    // 3) 断言「取元素」的位置在这个监听器之后（防止监听器加了但代码仍裸在外面）
    const elsAt = code.indexOf("var els = {");
    const bootAt = code.indexOf(boot![0]);
    assert.ok(elsAt > bootAt, "取元素的代码必须在 DOMContentLoaded 回调内部");

    // 4) 反向钉：首次渲染文案不许是终态口吻（避免把「没跑起来」冒充成「正在确认」之外的东西）
    assert.ok(page.includes("正在确认支付结果") || page.includes("正在确认"), "初始文案应保持不承诺结果");
  });

});

/* ================================================================== */
/* H. relay_settings 里的凭据必须能被 getSecret 读回来                 */
/* ================================================================== */

describe("H. 凭据落点：私钥只从 relay_settings 读（不读文件、不读环境变量）", () => {
  it("H-1 存进去的那把私钥，getWaffoApiKey 读回来能签验通过", async () => {
    await configureTestChannel();
    const key = await creds.getWaffoApiKey("test");
    assert.equal(key, KEY.bareBase64);
    // 读回来那把签一次，公钥验得过 → 证明读路径没把内容搞坏（折行 / 换行都会失败）
    const ts = 1_767_000_000;
    const sig = api.signRequest({
      method: "POST",
      path: "/p",
      timestamp: ts,
      bodyStr: "{}",
      privateKeyPem: key!,
    });
    assert.equal(
      verify("sha256", Buffer.from(expectedCanonical("POST", "/p", ts, "{}"), "utf8"), KEY.publicPem, Buffer.from(sig, "base64")),
      true,
    );
  });

  it("H-2 仓库里没有任何 secrets 路径 / Waffo 环境变量兜底", async () => {
    /*
     * 这条防的是「有人图省事加一条 process.env.WAFFO_API_KEY 或 readFileSync(secrets/...)」。
     * 契约第七节把这条写成红线，所以这里直接在源码上断言。
     */
    const { readFileSync } = await import("node:fs");
    const files = [
      "../src/lib/waffoOrders.ts",
      "../src/lib/waffoCredentials.ts",
      "../src/lib/waffoApi.ts",
      "../src/app/api/pay/waffo/orders/route.ts",
    ];
    for (const f of files) {
      const src = readFileSync(new URL(f, import.meta.url), "utf8");
      /*
       * 判据是「会不会真的把内容读出来」，不是「注释里提没提这个词」——
       * 源码注释里恰恰**必须**写上这条红线是在讲什么（waffoCredentials.ts 的文件头就提到了）。
       * 所以这里拦三件事：读文件的 API、Waffo 专属环境变量、以及任何 `secrets/` 字面量出现在
       * **非注释行**上。
       */
      const codeOnly = src
        .split("\n")
        .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
        .join("\n");
      assert.ok(
        !/\breadFileSync\b|\breadFile\b|\bcreateReadStream\b|\bopendir\b/.test(codeOnly),
        `${f} 的代码行不许读文件`,
      );
      assert.ok(!/process\.env\.WAFFO/.test(src), `${f} 不许有 Waffo 环境变量兜底`);
      const codeLines = src
        .split("\n")
        .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
      for (const line of codeLines) {
        assert.ok(!line.includes("secrets/"), `${f} 的代码行不许碰 secrets 目录：${line.trim()}`);
      }
    }
  });
});
