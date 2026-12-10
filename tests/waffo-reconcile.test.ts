/**
 * E1 补账入口：`POST /api/admin/waffo/reconcile` + 后台「补录入账」按钮。
 *
 * ## 这个文件为什么存在
 *
 * `awaiting_order` 是整条 Waffo 链路上唯一**「明知没入账却回 200」**的死角：
 * Webhook 先到、订单行还没落库时，事件被标成 `awaiting_order` 并回 200，
 * 对方据此认为送达、不会再推。唯一能把它捞回来的是 `creditPendingOrders()`，
 * 而在 E1 之前**没有任何入口调它**——积压永久留在那里。
 *
 * 所以这里钉的不是「补账逻辑对不对」（那是 `waffo-credit.test.ts` 的职责），
 * 而是**入口本身**，三类东西各错一次都不会当场报错：
 *
 *   1. **鉴权**：非管理员必须被 403 挡住，且**不许碰一次补账**。
 *      这防的正是项目付过代价的那类写法（`if (!user)` 把 403 静默丢掉）。
 *   2. **一律 200**：补账成功 / 一条没补 / 读库挂了都回 200，结果放 body。
 *      回 500 会让后台只剩一句「网络错误」，把「有 3 条要人看」这条最重要的信息弄丢。
 *   3. **`limit` 的取值**：默认 50、不会为 0 / 负数 / 小数 / 十六进制；**硬上限 200**。
 *      这道闸防的是「按钮被改成一次扫全表」，而它一旦失守是个静默的性能事故。
 *
 * 另外顺带钉：审计动作两处都登记（只加类型不加 `AUDIT_ACTIONS`，
 * `isAuditAction` 永远 false，审计查询按 action 筛会 400，非常隐蔽）、
 * 回包与审计 detail 里**没有任何凭据字段**、后台脚本里按钮真的绑上了。
 *
 * ## 怎么起一个真的 Route Handler
 *
 * `route.ts` 顶层 import 了 `next/server`（Next 15 的这个包没有 `exports` 字段，
 * 测试环境里 `next/server` 解析不到）和 `@/lib/*` 别名。这里用 `registerHooks`：
 *   - `next/server` → 极小的假模块（只需要 `NextRequest`，本文件只用它的 `nextUrl`）；
 *   - `@/*` → 映射到 `src/*`（照 `tests/waffo-orders.test.ts` 的 `resolveAlias`）。
 * 其余一律走真实现，**只有 `supabase` / `audit` / `ratelimit` / `waffoCredit` / `apiAuth`
 * 五个模块被换成可编排的假模块**——见下面每一段的注释。
 *
 * ## 红线
 *
 * 不连库、不读 `secrets/*.ini`、不 import 真的 `next`。全部在内存里跑。
 */
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/* ================================================================== */
/* 1. 假模块                                                          */
/* ================================================================== */

/**
 * `next/server`：只需要 `NextRequest`。
 *
 * 本文件的 route 只读 `req.nextUrl.searchParams.get(...)`，所以假类只要提供这一格。
 * **故意不实现其它 Next 成员**——万一以后路由里多用了一个，会当场报错，
 * 提醒来改这里，而不是悄悄用上一个行为不对的桩。
 */
const FAKE_NEXT_SERVER = `
export class NextRequest {
  constructor(url, init) {
    this.url = url;
    this.nextUrl = new URL(url);
    this.method = (init && init.method) || "GET";
    this.headers = new Headers((init && init.headers) || {});
  }
}`;

/**
 * `@/lib/apiAuth`：可编排的 `requireApiAdmin` + 真的 `statsDisabled`。
 *
 * ⚠️ **这个假模块的返回形状必须和真 `AuthResult` 一模一样**（判别联合：
 * 错误分支里 `user` 是 `null`、`error` 有值）。测试 I-3 会去读**真** `apiAuth.ts`
 * 的源码，确认 route 里写的是 `if (error) return error` 而不是 `if (!user)`——
 * 假模块只能证明「按 error 判就对」，证不了「路由里真的按 error 判了」。
 */
const FAKE_API_AUTH = `
const results = {
  admin: function () {
    return { user: { id: 1, username: "boss", role: "admin" } };
  },
  user: function () {
    return { user: null, error: new Response(JSON.stringify({ error: "没有权限" }), { status: 403 }) };
  },
  anon: function () {
    return { user: null, error: new Response(JSON.stringify({ error: "未登录" }), { status: 401 }) };
  },
};
export async function requireApiAdmin() {
  return results[globalThis.__reconcileCtl.who]();
}
export function statsDisabled() {
  return new Response(JSON.stringify({ error: "统计未启用" }), { status: 503 });
}`;

/**
 * `@/lib/waffoCredit`：只换 `creditPendingOrders` 与 `MAX_PENDING_SCAN`。
 *
 * 真 `creditPendingOrders` 要打库，而且**它自己的上限是 50**——拿真实现的话，
 * 「限 `limit` 为 200 时到底传了多少下去」这个问题根本观察不到（两个都变成 50）。
 * 这里换成可编排的假函数，把**route 实际传下去的数值**记下来：
 * 这正是「上限 200」这条闸唯一的可观测点。
 */
const FAKE_WAFFO_CREDIT = `
export const MAX_PENDING_SCAN = 50;
export async function creditPendingOrders(limit) {
  const ctl = globalThis.__reconcileCtl;
  ctl.calls.push(limit);
  if (ctl.creditThrows) throw new Error(ctl.creditThrows);
  const r = ctl.report;
  return {
    scanned: r.scanned, credited: r.credited, stillAwaiting: r.stillAwaiting,
    needsAttention: r.needsAttention, retried: r.retried, skipped: r.skipped,
  };
}`;

/**
 * `@/lib/config`：只换 `statsEnabled`。
 *
 * 本文件跑在不带 `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` 的环境里，
 * 真 `statsEnabled()` 恒 false，路由第一行就 `statsDisabled()` 回 503——
 * 那样后面所有用例都测不到补账本身。这里让它恒 true，
 * 「没配 Supabase 时回 503」那条不在本文件范围（它由 `statsEnabled` 自己负责）。
 */
const FAKE_CONFIG = `
export function statsEnabled() {
  return true;
}`;

/**
 * `@/lib/audit`：记下每一次 `logAudit` 的入参，**不写库**。
 *
 * 这里用假模块而不是真实现，理由是「审计写了什么」正是要断言的东西；
 * 真 `logAudit` 会去 insert 一行（要打桩 supabase），而且它自己吞掉所有异常，
 * 用它反而看不出有没有被调用。
 *
 * ⚠️ 白名单**转发真的**那两份（经 `globalThis.__realAudit` 注入，不能用 import 语句：
 * 假模块若 `import "@/lib/audit"` 会被本文件自己的钩子再次拦成假的，变成自指）。
 */
const FAKE_AUDIT = `
export function logAudit(input) {
  globalThis.__reconcileCtl.audits.push(input);
  return Promise.resolve();
}
export function isAuditAction(v) {
  return globalThis.__realAudit.isAuditAction(v);
}
export const AUDIT_ACTIONS = globalThis.__realAudit.AUDIT_ACTIONS;`;

/**
 * `@/lib/ratelimit`：**可以关掉的真实现**。
 *
 * 大部分用例要的是「补账本身的行为」，被限流拦住会干扰断言；但限流那条用例要的
 * 恰恰是它。所以让真实现接管，只在 `ctl.rateOn === false` 时全部放行。
 * 真实现的桶是模块级 Map，跨用例会累积——每次 `beforeEach` 调 `resetRateLimits`。
 * 同上：真模块经 `globalThis.__realRateLimit` 注入。
 */
const FAKE_RATELIMIT = `
export function hitRateLimit(id, limit, windowMs) {
  const ctl = globalThis.__reconcileCtl;
  ctl.rateCalls.push(id);
  if (!ctl.rateOn) {
    return { allowed: true, count: 1, limit: limit, resetInSeconds: Math.ceil((windowMs || 60000) / 1000) };
  }
  return globalThis.__realRateLimit.hitRateLimit(id, limit, windowMs);
}`;

/* ================================================================== */
/* 2. 模块解析钩子（必须在 import 被测模块之前注册）                    */
/* ================================================================== */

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

/**
 * 把真 `audit.ts` / `ratelimit.ts` 挂到 globalThis 上，给假模块转发用。
 *
 * **用 `pathToFileURL(绝对路径)` 而不是 `@/lib/audit` 去 import**：后者会命中本文件的
 * 别名钩子、又变成假模块（自指，`AUDIT_ACTIONS` 永远取不到）。
 * 绝对路径的 specifier 不是别名，钩子原样放行，拿到的是真实例。
 *
 * 必须在任何 `@/lib/audit` 被解析之前完成——所以放在 `registerHooks` 之前的顶层 await 里。
 */
const g0 = globalThis as Record<string, unknown>;
const realAuditPath = fileURLToPath(new URL("../src/lib/audit.ts", import.meta.url));
const realRateLimitPath = fileURLToPath(new URL("../src/lib/ratelimit.ts", import.meta.url));
g0.__realAudit = await import(pathToFileURL(realAuditPath).href);
g0.__realRateLimit = await import(pathToFileURL(realRateLimitPath).href);

const FAKE_URLS: Record<string, string> = {
  "next/server": "reconcile-fake-next",
  "@/lib/apiAuth": "reconcile-fake-auth",
  "@/lib/waffoCredit": "reconcile-fake-credit",
  "@/lib/audit": "reconcile-fake-audit",
  "@/lib/ratelimit": "reconcile-fake-ratelimit",
  "@/lib/config": "reconcile-fake-config",
};

const FAKE_SOURCES: Record<string, string> = {
  "reconcile-fake-next": FAKE_NEXT_SERVER,
  "reconcile-fake-auth": FAKE_API_AUTH,
  "reconcile-fake-credit": FAKE_WAFFO_CREDIT,
  "reconcile-fake-audit": FAKE_AUDIT,
  "reconcile-fake-ratelimit": FAKE_RATELIMIT,
  "reconcile-fake-config": FAKE_CONFIG,
};

registerHooks({
  resolve(specifier, context, next) {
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
/* 3. 控制面                                                          */
/* ================================================================== */

interface LogAuditInput {
  action: string;
  actor?: { id: number; username: string } | null;
  targetType?: string | null;
  targetId?: string | number | null;
  detail?: Record<string, unknown> | null;
  req?: unknown;
}

interface Ctl {
  /** `requireApiAdmin` 该返回什么：admin / user / anon */
  who: "admin" | "user" | "anon";
  /** 每次 `creditPendingOrders` 收到的 limit */
  calls: number[];
  /** 下一次 `creditPendingOrders` 抛这个错 */
  creditThrows: string | null;
  /** `creditPendingOrders` 返回的报告（形状照 `CreditPendingReport`） */
  report: {
    scanned: number;
    credited: number;
    stillAwaiting: number;
    needsAttention: number;
    retried: number;
    skipped: number;
  };
  /** 记下来的审计入参 */
  audits: LogAuditInput[];
  /** true = 用真限流；false = 全部放行（默认 false，见 FAKE_RATELIMIT 注释） */
  rateOn: boolean;
  /** 每次限流调用的桶名 */
  rateCalls: string[];
}

const g = globalThis as unknown as {
  __reconcileCtl: Ctl;
  __realAudit: { AUDIT_ACTIONS: readonly string[]; isAuditAction: (v: string) => boolean };
  __realRateLimit: {
    hitRateLimit: (id: string, limit?: number, windowMs?: number) => { allowed: boolean };
    resetRateLimits: () => void;
  };
};

/* 真模块在钩子注册前就挂好了（见上面 g0 那段）；这里只是取个短名字 */
const realAudit = g.__realAudit;
const realRateLimit = g.__realRateLimit;

/* ================================================================== */
/* 4. 被测路由                                                        */
/* ================================================================== */

/*
 * 被测面拆成两半，原因是**框架约束**而不是设计偏好：
 *
 * route 文件只允许导出 `GET` / `POST` / `dynamic` 之类约定字段，多导出一个
 * 普通函数会让 `next build` 报 `does not match the required types of a Next.js Route`
 * （tsc 查不出来，只有 build 会红）。所以 `parseReconcileLimit` 住在
 * `lib/reconcile.ts`，这里把它并进同一个对象，**下面所有用例的写法一个字不用改**。
 */
type RouteModule = typeof import("../src/app/api/admin/waffo/reconcile/route") &
  typeof import("../src/lib/reconcile");

let route: RouteModule;

function reqOf(query = ""): { nextUrl: { searchParams: URLSearchParams } } {
  return { nextUrl: new URL("http://x/api/admin/waffo/reconcile" + query) } as never;
}

async function callRoute(query = ""): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = (await route.POST(reqOf(query) as never)) as Response;
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

const ZERO_REPORT = {
  scanned: 0,
  credited: 0,
  stillAwaiting: 0,
  needsAttention: 0,
  retried: 0,
  skipped: 0,
};

beforeEach(async () => {
  // 真限流的桶是模块级 Map，跨用例会累积——每个用例重开
  realRateLimit.resetRateLimits();

  g.__reconcileCtl = {
    who: "admin",
    calls: [],
    creditThrows: null,
    report: { ...ZERO_REPORT },
    audits: [],
    rateOn: false,
    rateCalls: [],
  };
  if (!route) {
    const [routeMod, libMod] = await Promise.all([
      import("../src/app/api/admin/waffo/reconcile/route"),
      import("../src/lib/reconcile"),
    ]);
    route = { ...libMod, ...routeMod } as RouteModule;
  }
});

/* ================================================================== */
/* A. limit 解析（纯函数）：上限 200 是这个文件的第一道闸                */
/* ================================================================== */

describe("A. parseReconcileLimit：默认 50、上限 200、垃圾输入不放大", () => {
  it("A-1 不传 / 空串 / 只有空白 → 默认 50", () => {
    assert.equal(route.parseReconcileLimit(null), 50);
    assert.equal(route.parseReconcileLimit(undefined), 50);
    assert.equal(route.parseReconcileLimit(""), 50);
    assert.equal(route.parseReconcileLimit("   "), 50);
  });

  it("A-2 正常正整数原样使用", () => {
    assert.equal(route.parseReconcileLimit("1"), 1);
    assert.equal(route.parseReconcileLimit("37"), 37);
    assert.equal(route.parseReconcileLimit("200"), 200);
    // 前后空白不算错
    assert.equal(route.parseReconcileLimit(" 20 "), 20);
  });

  it("A-3 超过 200 一律夹到 200（防「改成全表扫描」）", () => {
    /*
     * 防的变异：把 Math.min 去掉 / 把上限从 200 改成 1e9。
     * 这两处改坏都不会让任何现有测试变红，而后果是点一下按钮可以扫全表。
     */
    assert.equal(route.parseReconcileLimit("201"), 200);
    assert.equal(route.parseReconcileLimit("1000"), 200);
    assert.equal(route.parseReconcileLimit("999999999"), 200);
  });

  it("A-4 非正整数 / 非十进制写法 → 落默认 50（不是 0，也不是被 Number() 吃掉的值）", () => {
    /*
     * 防的变异：删掉 /^\d+$/ 直接用 Number()。
     * 那样 `"0x10"` 会变成 16、`"1e3"` 会变成 1000（再被夹到 200）、
     * `""` 会变成 0（被下面的 n<=0 兜回默认，这条恰好不会红，所以单独列 0x10 / 1e3）。
     */
    for (const bad of ["0", "-5", "2.5", "abc", "0x10", "1e3", "1 0", " ", "+7", "٣"]) {
      assert.equal(route.parseReconcileLimit(bad), 50, `「${bad}」应落默认值 50`);
    }
  });
});

/* ================================================================== */
/* B. 鉴权：非管理员必须 403，且**一次补账都不许发生**                  */
/* ================================================================== */

describe("B. 鉴权：非管理员 403 / 未登录 401，且不触发补账、不写审计", () => {
  it("B-1 普通用户 → 403，没有碰 creditPendingOrders，也没写审计", async () => {
    /*
     * 防的变异：把 `if (error) return error` 写成 `if (!user)`。
     * 但**这个变异 tsc 就会报错**（判别联合），所以 B 组真正防的是
     * 「把鉴权行整个删掉」或「挪到补账之后执行」——那两种 tsc 抓不到。
     */
    g.__reconcileCtl.who = "user";
    g.__reconcileCtl.report = { ...ZERO_REPORT, scanned: 9, credited: 9 };
    const r = await callRoute();
    assert.equal(r.status, 403, "普通用户必须被 403 挡住（不是 200，那等于放行）");
    assert.equal(g.__reconcileCtl.calls.length, 0, "没权限时一次补账都不许发生");
    assert.equal(g.__reconcileCtl.audits.length, 0, "没权限时不许写审计");
  });

  it("B-2 未登录 → 401，同样不触发补账", async () => {
    g.__reconcileCtl.who = "anon";
    const r = await callRoute();
    assert.equal(r.status, 401);
    assert.equal(g.__reconcileCtl.calls.length, 0);
  });

  it("B-3 路由源码里写的是判别联合（`if (error) return error`），不是 `if (!user)`", () => {
    /*
     * 这一条**故意读源码**：假模块证明不了「route 真的按 error 判」。
     * 项目为 `if (!user)` 付过代价（非管理员时 user 与 error 都有值 →
     * 403 被静默丢掉 → 管理员接口对普通用户放行），所以把它当红线钉住。
     * 同一句还用来确认鉴权在补账**之前**（`requireApiAdmin` 的调用位置要早于
     * `creditPendingOrders`）。
     */
    const raw = readFileSync(fileURLToPath(new URL("../src/app/api/admin/waffo/reconcile/route.ts", import.meta.url)), "utf-8");
    /*
     * 只看**代码行**：文件头的注释里正好把 "if (!user)" 当反例写在说明里，
     * 整份源码去匹配会打到那句说明上。注释里提反例是对的，
     * 真正要堵的是它变成能执行的代码。
     */
    const src = raw
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join("\n");
    assert.match(src, /const \{ user, error \} = await requireApiAdmin\(req\);/, "必须用判别联合解构");
    assert.match(src, /if \(error\) return error;/, "必须按 error 提前返回");
    assert.doesNotMatch(src, /if \(!user\)/, "绝不允许写 if (!user)——403 会被静默丢掉");

    const authAt = src.indexOf("requireApiAdmin(req)");
    const creditAt = src.indexOf("creditPendingOrders(");
    assert.ok(authAt > 0 && creditAt > authAt, "鉴权必须在补账之前");
  });
});

/* ================================================================== */
/* C. 一律 200：成功 / 没东西可补 / 读库挂了，都回 200 + body            */
/* ================================================================== */

describe("C. 一律 200：结果放 body，不用状态码表达业务结果", () => {
  it("C-1 正常补账 → 200，六个计数原样转出 + 实际生效的 limit", async () => {
    g.__reconcileCtl.report = {
      scanned: 5,
      credited: 3,
      stillAwaiting: 1,
      needsAttention: 1,
      retried: 0,
      skipped: 2,
    };
    const r = await callRoute();
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, {
      scanned: 5,
      credited: 3,
      stillAwaiting: 1,
      // lib 只给 needsAttention 合计，接口**不拆**成 anomaly / unattributable
      needsAttention: 1,
      skipped: 2,
      errors: 0,
      limit: 50,
    });
    // 回包**不含任何 has-credential / 事件内容类字段**：形状完全固定
    const keys = Object.keys(r.body).sort();
    assert.deepEqual(keys, [
      "credited",
      "errors",
      "limit",
      "needsAttention",
      "scanned",
      "skipped",
      "stillAwaiting",
    ]);
  });

  it("C-2 没有等待补账的事件 → 仍然 200，全是 0（不是 404 / 204）", async () => {
    const r = await callRoute();
    assert.equal(r.status, 200);
    assert.equal(r.body.scanned, 0);
    assert.equal(r.body.credited, 0);
    assert.equal(r.body.errors, 0);
  });

  it("C-3 creditPendingOrders 抛错（读库挂了）→ **仍然 200**，errors=1 + em", async () => {
    /*
     * 防的变异：把 catch 改成 `return jsonError(500, ...)`。
     * 那样后台只会显示「网络错误」，管理员看不出「是读库挂了」还是「补账没东西可补」。
     */
    g.__reconcileCtl.creditThrows = "读取待补账事件失败：connection refused";
    const r = await callRoute();
    assert.equal(r.status, 200, "读库失败也必须 200——这是补账结果，不是服务器故障");
    assert.equal(r.body.errors, 1);
    assert.match(String(r.body.em), /connection refused/);
    assert.equal(r.body.scanned, 0);
  });

  it("C-4 retried 映射成 errors（不是被悄悄丢掉）", async () => {
    /*
     * 防的变异：把 `errors: r.retried` 写成 `errors: 0`——那样「有 4 条没处理完」
     * 在界面上完全不可见，管理员会以为补干净了。
     */
    g.__reconcileCtl.report = { ...ZERO_REPORT, scanned: 4, retried: 4 };
    const r = await callRoute();
    assert.equal(r.status, 200);
    assert.equal(r.body.errors, 4);
    assert.equal(r.body.credited, 0);
  });

  it("C-5 传给 creditPendingOrders 的就是夹过的 limit（不是恒 50，也不是恒 200）", async () => {
    await callRoute("?limit=17");
    await callRoute("?limit=999");
    await callRoute("?limit=abc");
    await callRoute();
    assert.deepEqual(g.__reconcileCtl.calls, [17, 200, 50, 50]);
  });
});

/* ================================================================== */
/* D. 审计：动作两处登记、每次调用都写、detail 只有计数                  */
/* ================================================================== */

describe("D. 审计", () => {
  it("D-1 白名单两处都有 waffo.orders_reconciled（只加类型不加数组会静默失效）", async () => {
    /*
     * 防的变异：只往 `AuditAction` 联合类型里加、忘了 `AUDIT_ACTIONS` 常量数组。
     * 那样 tsc 不报错（数组是 `readonly AuditAction[]`，少一项并不违规），
     * 但 `isAuditAction("waffo.orders_reconciled")` 永远 false，
     * 后台按 action 筛审计会 400。所以这里断言的是**函数的返回值**，不是源码里有没有这串。
     */
    assert.equal(realAudit.isAuditAction("waffo.orders_reconciled"), true);
    assert.ok(realAudit.AUDIT_ACTIONS.includes("waffo.orders_reconciled"));
    // 大小写敏感、近似值不许混进来
    assert.equal(realAudit.isAuditAction("waffo.orders_reconcile"), false);
    assert.equal(realAudit.isAuditAction("Waffo.orders_reconciled"), false);
    // 新增不能弄丢已有动作
    assert.equal(realAudit.isAuditAction("waffo.order_created"), true);
    assert.equal(realAudit.isAuditAction("afdian.order_created"), true);
    assert.equal(
      new Set(realAudit.AUDIT_ACTIONS).size,
      realAudit.AUDIT_ACTIONS.length,
      "白名单不许有重复项",
    );
  });

  it("D-2 管理员点一次 → 恰好一条审计，action 正确、带操作者、detail 只有计数", async () => {
    g.__reconcileCtl.report = { ...ZERO_REPORT, scanned: 6, credited: 2, stillAwaiting: 3, needsAttention: 1 };
    await callRoute("?limit=80");
    assert.equal(g.__reconcileCtl.audits.length, 1);
    const a = g.__reconcileCtl.audits[0]!;
    assert.equal(a.action, "waffo.orders_reconciled");
    assert.deepEqual(a.actor, { id: 1, username: "boss" });
    assert.deepEqual(a.detail, {
      scanned: 6,
      credited: 2,
      stillAwaiting: 3,
      needsAttention: 1,
      skipped: 0,
      errors: 0,
      limit: 80,
    });
    // 审计里**不许出现任何凭据样式的键**（见 lib/audit.ts 文件头那张清单）
    const detailKeys = Object.keys(a.detail ?? {});
    for (const k of detailKeys) {
      assert.doesNotMatch(k, /key|secret|token|password|private/i, `审计 detail 不许出现「${k}」这类键`);
    }
  });

  it("D-3 跑挂了也要记一条（「点了几次都没补上」正是最该被看见的形态）", async () => {
    g.__reconcileCtl.creditThrows = "relation does not exist";
    await callRoute();
    assert.equal(g.__reconcileCtl.audits.length, 1);
    assert.equal(g.__reconcileCtl.audits[0]!.action, "waffo.orders_reconciled");
    assert.equal(g.__reconcileCtl.audits[0]!.detail!.errors, 1);
  });
});

/* ================================================================== */
/* E. 限流：连点的第二道闸仍然回 200，且不触发补账                      */
/* ================================================================== */

describe("E. 限流", () => {
  it("E-1 20 秒内第 4 次 → 仍然 200 + em，且这次没有扫描任何事件", async () => {
    /*
     * 防的变异：把撞限流改成 429 / 让请求穿透限流。
     * 回 429 的话后台只剩「HTTP 429」，管理员看不出「是点太快还是补账坏了」。
     */
    g.__reconcileCtl.rateOn = true;
    realRateLimit.resetRateLimits();
    for (let i = 0; i < 3; i++) {
      const ok = await callRoute();
      assert.equal(ok.status, 200);
      assert.equal(ok.body.em, undefined, `第 ${i + 1} 次不该被限流`);
    }
    const blocked = await callRoute();
    assert.equal(blocked.status, 200, "撞限流也必须 200（结果放 body）");
    assert.match(String(blocked.body.em), /太频繁/);
    assert.equal(blocked.body.scanned, 0);
    // 3 次放行的各扫一次，第 4 次不许再调
    assert.equal(g.__reconcileCtl.calls.length, 3);

    // 限流桶按管理员 id 分：换个管理员是另一个桶（这里只验桶名里有 id）
    assert.ok(g.__reconcileCtl.rateCalls.every((id) => id.includes("1")), "限流桶名要含管理员 id");
  });
});

/* ================================================================== */
/* F. 后台脚本 / 页面：按钮真的存在并绑上了                            */
/* ================================================================== */

describe("F. 后台按钮（源码结构断言，同 admin-dom-contract 的路子）", () => {
  const pageSrc = readFileSync(fileURLToPath(new URL("../src/app/admin/page.tsx", import.meta.url)), "utf-8");
  const scriptSrc = readFileSync(fileURLToPath(new URL("../src/app/admin/pageScript.ts", import.meta.url)), "utf-8");

  it("F-1 page.tsx 有补账按钮，pageScript 绑定了 click 并调对了接口", () => {
    assert.match(pageSrc, /id="wc-reconcile"/, "页面里没有补账按钮");
    assert.match(scriptSrc, /\$\('wc-reconcile'\)\.addEventListener\('click', reconcileWaffoOrders\)/, "按钮没绑事件");
    assert.match(scriptSrc, /fetch\('\/api\/admin\/waffo\/reconcile', \{ method: 'POST' \}\)/, "接口路径或方法不对");
    /*
     * 上面那条不够狠：`\/reconcile'` 是字面量匹配，把路径改成 `/waffo/reconcileX`
     * 照样能过（实测变异逃逸）。所以再钉一次**完整字符串**：
     * 后台打错一个字母 = 请求 404，而 fetch 的 404 不会抛，页面只会显示补账失败。
     */
    assert.ok(
      scriptSrc.includes("'/api/admin/waffo/reconcile'"),
      "接口路径必须逐字是 /api/admin/waffo/reconcile",
    );
  });

  it("F-2 没有新增 DOMContentLoaded（本项目的注入坑，见 ARCHITECTURE 那段）", () => {
    /*
     * 防的变异：给新按钮单独包一个 DOMContentLoaded。
     * 本文件的初始化统一走 boot()，多一个 DOMContentLoaded 在「脚本注入得晚」时
     * 会永远不触发，症状是「按钮点了没反应」且不报错。
     * 全文只允许 boot() 里那一处（`if (document.readyState === 'loading')` 之后）。
     */
    const occurrences = scriptSrc.match(/document\.addEventListener\('DOMContentLoaded'/g) ?? [];
    assert.equal(occurrences.length, 1, "DOMContentLoaded 只许有 boot() 那一处");
  });

  it("F-3a 补账函数的 finally 里必须重置 wcReconciling（否则点一次就永久卡住）", () => {
    /*
     * 防的变异：把 finally 里的 `wcReconciling = false;` 删掉。
     * 那样第一次补账之后守卫 `if (wcReconciling) return;` 永远为真，
     * 按钮文字还停在「补录中…」——**只能刷新页面才能再点**。
     * 这条不是理论风险：401 那条 return 会直达 finally，最容易被顺手删掉的正是它。
     */
    const fn = scriptSrc.slice(scriptSrc.indexOf("async function reconcileWaffoOrders()"));
    const finallyAt = fn.indexOf("} finally {");
    assert.ok(finallyAt > 0, "补账函数缺 finally（按钮状态必须无条件恢复）");
    const finallyBlock = fn.slice(finallyAt, fn.indexOf("\n  }\n}", finallyAt));
    assert.match(finallyBlock, /wcReconciling = false;/, "finally 里必须重置 wcReconciling");
    assert.match(finallyBlock, /btn\.disabled = false;/, "finally 里必须恢复按钮");
  });

  it("F-3 防连点的两层都在：脚本里的 wcReconciling 标识 + 后端的限流", () => {
    assert.match(scriptSrc, /if \(wcReconciling\) return;/, "脚本里没有连点守卫");
    assert.match(scriptSrc, /btn\.disabled = true;/, "按钮没有禁用");
    assert.match(
      readFileSync(fileURLToPath(new URL("../src/app/api/admin/waffo/reconcile/route.ts", import.meta.url)), "utf-8"),
      /hitRateLimit\(/,
      "后端没有限流兜底",
    );
  });
});
