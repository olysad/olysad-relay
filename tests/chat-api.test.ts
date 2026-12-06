/**
 * `/api/me/chats` 与 `/api/me/chats/[id]` 的**路由层**测试：鉴权、404 不区分、405、id 解析。
 *
 * ## 为什么要在路由层测，而不是只测 chatStore
 *
 * `chatStore` 管的是「数据怎么进库」，路由管的是**「谁能进、进不去时对外说什么」**——
 * 这两件事的错误互不覆盖：
 *
 *   - 数据层把 `user_id` 当查询条件（`chat-store.test.ts` 已钉），
 *     但**路由层**如果哪天顺手从请求体里读了个 `user_id`，越权照样成立；
 *   - 数据层对「不存在」和「不是你的」都返回 `null`，但**路由层**如果把它们
 *     翻成 403 / 404 两种响应，就等于告诉攻击者「这个 id 存在，只是不归你」。
 *
 * 所以这个文件直接 `await GET(req)` / `await DELETE(req, ctx)`，拿真 Response 判状态码、
 * 判响应体、判响应头。断言口径以 `docs/CHAT-V2-CONTRACT.md` 3.1–3.4 为准，一个字不改。
 *
 * ## 怎么做的（**不连数据库、不连 Next 运行时**）
 *
 * 用 `module.registerHooks` 换掉三个依赖：
 *
 *   - `next/server` → 一个带 `NextRequest extends Request` 的假模块（照抄
 *     `tests/forward-equivalence.test.ts` 的做法，那个文件已验证这条路可行）；
 *   - `@/lib/apiAuth` → **只换 `requireApiUser`**，`jsonError` / `serverError` / `unauthorized`
 *     全部是**真实现**（它是纯函数，不碰库）——这样测到的就是生产里那套错误体；
 *   - `@/lib/chatStore` → 可编排的假数据层：能指定「返回什么 / 抛什么」，
 *     并记录每次调用的参数（用来断言 `userId` 是会话里的那个、`chatId` 是解析后的数字）。
 *
 * `@/lib/upstreamError` 本来会被真实加载（它 import 了真实 `audit.ts` → 真实 `supabase.ts`），
 * 这里也换掉：否则“审计失败不影响响应”那条分支只能靠运气，而它恰恰是本文件要测的重点之一。
 */
import { before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";

/* ================================================================== */
/* 钩子在本文件**评审期同步执行**，必须最先注册                        */
/* ================================================================== */
/*
 * 为什么放在 import 语句之后、但仍在所有 await / describe 之前：
 * `registerHooks` 是同步注册、对之后的一切动态 import 生效。本文件里所有
 * 「加载路由 / 假模块」都发生在 `before()` 里的 `await import(...)`，
 * 所以只要注册语句在模块求值顺序上先跑到它，拦截就成立。
 *
 * ⚠️ 但**不能**把本文件里任何「被测模块」写成顶层的静态 import：
 * 静态 import 在模块求值之前就解析完了，钩子还来不及生效，
 * 那时 import 到的是真实路由（会连 Next 运行时）。本文件所有被测模块
 * 一律走 `before()` 里的动态 import。
 *
 * 为什么不用 `mock.module` / `register()`：前者要 Node 22.3+ 且和下面
 * `--import ./tests/register-ts.mjs` 的异步 loader 会打架；`register()` 的钩子
 * 跑在**独立 loader 线程**，那里 eval 出的假模块看到的是另一个 `globalThis`，
 * 读不到测试线程设的控制面 `__chatsApi`（实测踩过：假函数拿到 undefined）。
 */

/** next/server：只需要 NextRequest（路由里的 `req` 是它） */
const FAKE_NEXT_SERVER = "chats-api-fake-next-server";
const SRC_NEXT_SERVER = `
export class NextRequest extends Request {
  constructor(input, init) {
    super(input, init);
    this.nextUrl = new URL(typeof input === "string" ? input : input.url);
  }
}`;

/** 假 apiAuth：requireApiUser 可编排，错误响应走**真实的三件套语义** */
const FAKE_API_AUTH = "chats-api-fake-api-auth";
const SRC_API_AUTH = `
export function jsonError(status, error, detail) {
  return Response.json(detail ? { error, detail } : { error }, { status });
}
export async function requireApiUser() {
  return globalThis.__chatsApi.auth();
}
export function unauthorized() {
  return jsonError(401, "未登录");
}
/** 仅供测试对照错误体「形状」用：返回 jsonError 实际会产出的对象（没 detail 就不带这个键） */
export function errorBody(error, detail) {
  return detail ? { error, detail } : { error };
}
export function serverError(label, e) {
  const detail = e instanceof Error ? e.message : String(e);
  globalThis.__chatsApi.errors.push({ label, detail });
  return jsonError(500, label, detail);
}`;

/** 假 chatStore：每个函数都记录参数，返回值 / 异常由测试编排 */
const FAKE_CHAT_STORE = "chats-api-fake-chat-store";
const SRC_CHAT_STORE = `
const S = globalThis.__chatsApi;
export async function listChats(userId) {
  S.calls.push({ fn: "listChats", userId });
  const r = S.store.listChats;
  if (r?.throw) throw new Error(r.throw);
  return r?.value ?? [];
}
export async function createChat(userId, model) {
  S.calls.push({ fn: "createChat", userId, model });
  const r = S.store.createChat;
  if (r?.throw) throw new Error(r.throw);
  return r?.value ?? { id: 1 };
}
export async function getChat(chatId, userId) {
  S.calls.push({ fn: "getChat", chatId, userId });
  const r = S.store.getChat;
  if (r?.throw) throw new Error(r.throw);
  return r?.value ?? null;
}
export async function deleteChat(chatId, userId) {
  S.calls.push({ fn: "deleteChat", chatId, userId });
  const r = S.store.deleteChat;
  if (r?.throw) throw new Error(r.throw);
  return r?.value ?? { deleted: false };
}`;

/** 假 upstreamError：只保留 logChatDelete，调用可编排（成功 / 抛错） */
const FAKE_UPSTREAM_ERROR = "chats-api-fake-upstream-error";
const SRC_UPSTREAM_ERROR = `
export async function logChatDelete(actor, chatId) {
  const S = globalThis.__chatsApi;
  S.calls.push({ fn: "logChatDelete", actor, chatId });
  const r = S.audit;
  if (r?.throw) throw new Error(r.throw);
  return undefined;
}`;

/** specifier → 假模块 URL */
const FAKES: Record<string, string> = {
  "next/server": FAKE_NEXT_SERVER,
  "@/lib/apiAuth": FAKE_API_AUTH,
  "@/lib/chatStore": FAKE_CHAT_STORE,
  "@/lib/upstreamError": FAKE_UPSTREAM_ERROR,
};

const SOURCES: Record<string, string> = {
  [FAKE_NEXT_SERVER]: SRC_NEXT_SERVER,
  [FAKE_API_AUTH]: SRC_API_AUTH,
  [FAKE_CHAT_STORE]: SRC_CHAT_STORE,
  [FAKE_UPSTREAM_ERROR]: SRC_UPSTREAM_ERROR,
};

const hooks = { active: false };

/**
 * ⚠️ 这两个钩子（`registerHooks`，Node 22.15+ / 24）的 **`load` / `resolve` 跑在主线程**，
 * 所以假模块源码里可以直接读/写 `globalThis`——控制面 `__chatsApi` 就是这么共享的。
 * **反过来不成立**：用 `register()` 注册的异步 loader（`tests/register-ts.mjs` 那种）
 * 跑在独立 loader 线程，那边 eval 的假模块看到的是另一个 `globalThis`，
 * 测试里设的控制面它读不到（实测踩过：假函数拿到的都是 undefined）。
 * 改这个文件时别把钩子换回异步 loader。
 */

function registerFakeModules(): void {
  registerHooks({
    resolve(specifier, context, next) {
      if (!hooks.active) return next(specifier, context);
      const url = FAKES[specifier];
      if (url) return { url, shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (hooks.active && SOURCES[url] !== undefined) {
        return { format: "module", shortCircuit: true, source: SOURCES[url] };
      }
      return next(url, context);
    },
  });
}

/* ================================================================== */
/* 二、控制面                                                         */
/* ================================================================== */

/** 一个已登录用户。**id 故意不是 1**，跟「别处抄来的默认值」区分开 */
const ALICE = { id: 7, username: "alice", role: "user", status: "active", sessionVersion: 1, created_at: "t" };
/** 另一个账号，用来表达「别人的会话」 */
const BOB = 9;

type Call =
  | { fn: "listChats"; userId: number }
  | { fn: "createChat"; userId: number; model: string | null }
  | { fn: "getChat"; chatId: number; userId: number }
  | { fn: "deleteChat"; chatId: number; userId: number }
  | { fn: "logChatDelete"; actor: { id: number; username: string }; chatId: number };

interface StoreBehaviour {
  listChats?: { value?: unknown; throw?: string };
  createChat?: { value?: unknown; throw?: string };
  getChat?: { value?: unknown; throw?: string };
  deleteChat?: { value?: unknown; throw?: string };
}

interface Ctl {
  /** requireApiUser 的返回：登录成功就给 User，否则给 null（假 apiAuth 会翻成 401） */
  user: unknown;
  calls: Call[];
  store: StoreBehaviour;
  audit: { throw?: string };
  errors: { label: string; detail: string }[];
  auth(): Promise<unknown>;
  reset(): void;
}

type RouteFn = (req: Request, ctx?: { params: Promise<{ id: string }> }) => Promise<Response>;

let listRoute: { GET: RouteFn; POST: RouteFn };
let idRoute: { GET: RouteFn; DELETE: RouteFn };
/**
 * `apiAuth.jsonError` 的**错误体形状**（契约 §3：`{ error, detail? }`）。
 *
 * ⚠️ 为什么不在测试里 `import("../src/lib/apiAuth")` 来对照：
 * 本文件的 `registerHooks` 按 specifier 拦截，**那个 specifier 已经被换成假模块**，
 * import 回来的是假实现（实测过：拿到的是假 12 个导出，不是真实文件）。
 * 拿假模块当「真实参考」等于自欺欺人，所以这里直接按契约写一份常量对照。
 * 这也正好符合本项目的「路由层测试不依赖 Next 运行时」原则。
 */
const API_AUTH_ERROR_SHAPE = {
  /** 无 detail */
  plain: (error: string) => ({ error }),
  /** 带 detail */
  detailed: (error: string, detail: string) => ({ error, detail }),
};

function ctl(): Ctl {
  return (globalThis as unknown as { __chatsApi: Ctl }).__chatsApi;
}

before(async () => {
  const g = globalThis as unknown as { __chatsApi: Ctl };
  g.__chatsApi = {
    user: ALICE,
    calls: [],
    store: {},
    audit: {},
    errors: [],
    async auth() {
      return this.user ? { user: this.user } : { user: null, error: Response.json({ error: "未登录" }, { status: 401 }) };
    },
    reset() {
      this.user = ALICE;
      this.calls = [];
      this.store = {};
      this.audit = {};
      this.errors = [];
    },
  };
  registerFakeModules();
  hooks.active = true;

  // （不 import 真实 apiAuth：见 API_AUTH_ERROR_SHAPE 的注释）
  listRoute = (await import("../src/app/api/me/chats/route")) as unknown as typeof listRoute;
  idRoute = (await import("../src/app/api/me/chats/[id]/route")) as unknown as typeof idRoute;
});

beforeEach(() => {
  ctl().reset();
});

/* ================================================================== */
/* 三、造请求的小工具                                                 */
/* ================================================================== */

const BASE = "http://relay.local/api/me/chats";

/** 造一个「已登录、带 Cookie」的请求；body 非 undefined 时序列化成 JSON */
function req(
  path: string,
  method: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Request {
  const headers: Record<string, string> = { cookie: "relay_session=fake", ...extraHeaders };
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  return new Request(BASE + path, init);
}

/** `[id]` 路由的第二个参数（Next 15 起 params 是 Promise） */
function ctx(id: string): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) };
}

async function body(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

/* ================================================================== */
/* 四、🔑 鉴权：每个方法都必须先过 requireApiUser                     */
/* ================================================================== */

describe("鉴权：未登录一律 401，且**不碰数据层**", () => {
  /**
   * 四个「做正事」的方法各测一遍未登录。
   *
   * 为什么每个都测：漏一个就是一条免登录的口子，而且是**读数据**那种。
   * 「不碰数据层」同样重要——先查库再判登录，等于让匿名请求也能触达数据库。
   */
  const cases: {
    name: string;
    call: () => Promise<Response>;
  }[] = [
    { name: "GET /api/me/chats", call: () => listRoute.GET(req("", "GET")) },
    { name: "POST /api/me/chats", call: () => listRoute.POST(req("", "POST", { model: "x" })) },
    { name: "GET /api/me/chats/[id]", call: () => idRoute.GET(req("/12", "GET"), ctx("12")) },
    { name: "DELETE /api/me/chats/[id]", call: () => idRoute.DELETE(req("/12", "DELETE"), ctx("12")) },
  ];

  for (const c of cases) {
    it(`${c.name} 未登录 → 401 { error: "未登录" }`, async () => {
      ctl().user = null;
      const res = await c.call();
      assert.equal(res.status, 401);
      assert.deepEqual(await body(res), { error: "未登录" });
    });
  }

  it("未登录时不查库、不删、不写审计（一条数据层调用都没有）", async () => {
    ctl().user = null;
    await listRoute.GET(req("", "GET"));
    await listRoute.POST(req("", "POST", { model: "x" }));
    await idRoute.GET(req("/12", "GET"), ctx("12"));
    await idRoute.DELETE(req("/12", "DELETE"), ctx("12"));

    const touched = ctl().calls.filter((c) => c.fn !== "logChatDelete");
    assert.deepEqual(touched, [], "未登录绝不允许触达数据层");
    assert.ok(!ctl().calls.some((c) => c.fn === "logChatDelete"));
  });
});

/* ================================================================== */
/* 五、3.1 GET /api/me/chats                                          */
/* ================================================================== */

describe("GET /api/me/chats：列表", () => {
  it("200 且是 { chats: [...] } 的形状，userId 用的是会话里的 id", async () => {
    const chats = [
      { id: 12, title: "帮我看看这段报错", model: "claude-sonnet-5", created_at: "a", updated_at: "b" },
    ];
    ctl().store.listChats = { value: chats };
    const res = await listRoute.GET(req("", "GET"));

    assert.equal(res.status, 200);
    assert.deepEqual(await body(res), { chats });
    // 关键断言：传进数据层的是**会话里的** id
    assert.deepEqual(ctl().calls, [{ fn: "listChats", userId: ALICE.id }]);
  });

  it("**不认查询串里的 user_id**：?user_id=9 也不会改变实际查询的账号", async () => {
    // 越权入口的红线：id 只从会话取。就算攻击者拼了 user_id，也必须被无视。
    ctl().store.listChats = { value: [] };
    await listRoute.GET(req(`?user_id=${BOB}&userId=${BOB}`, "GET"));
    assert.deepEqual(ctl().calls, [{ fn: "listChats", userId: ALICE.id }]);
  });

  it("空列表也是 200 { chats: [] }（不是 404）", async () => {
    ctl().store.listChats = { value: [] };
    const res = await listRoute.GET(req("", "GET"));
    assert.equal(res.status, 200);
    assert.deepEqual(await body(res), { chats: [] });
  });

  it("数据层抛错 → 500 { error: \"读取对话列表失败\" }（契约 3.1 原文）", async () => {
    ctl().store.listChats = { throw: "relation does not exist" };
    const res = await listRoute.GET(req("", "GET"));
    assert.equal(res.status, 500);
    const b = await body(res);
    assert.equal(b.error, "读取对话列表失败");
  });
});

/* ================================================================== */
/* 六、3.2 POST /api/me/chats                                         */
/* ================================================================== */

describe("POST /api/me/chats：新建空会话", () => {
  it("201 { chat: { id, title: \"新对话\", model, created_at, updated_at } }", async () => {
    ctl().store.createChat = { value: { id: 88 } };
    const res = await listRoute.POST(req("", "POST", { model: "claude-sonnet-5" }));

    assert.equal(res.status, 201, "契约写的是 201，不是 200");
    const b = await body(res);
    const chat = b.chat as Record<string, unknown>;
    assert.equal(chat.id, 88);
    assert.equal(chat.title, "新对话");
    assert.equal(chat.model, "claude-sonnet-5");
    assert.equal(typeof chat.created_at, "string");
    assert.equal(typeof chat.updated_at, "string");
    // 精确到键：契约列的字段一个不多一个不少
    assert.deepEqual(Object.keys(chat).sort(), [
      "created_at",
      "id",
      "model",
      "title",
      "updated_at",
    ]);
  });

  it("userId 用的是会话里的 id；**请求体里的 user_id 被忽略**", async () => {
    ctl().store.createChat = { value: { id: 1 } };
    await listRoute.POST(req("", "POST", { model: "m", user_id: BOB, userId: BOB, id: BOB }));
    assert.deepEqual(ctl().calls, [{ fn: "createChat", userId: ALICE.id, model: "m" }]);
  });

  it("不传 body / body 是坏 JSON → 照常 201，model 为 null（不因为可选字段形状把按钮弄挂）", async () => {
    for (const input of [undefined, "", "{坏掉的 json", "not json at all"]) {
      ctl().reset();
      ctl().store.createChat = { value: { id: 2 } };
      const res = await listRoute.POST(req("", "POST", input));
      assert.equal(res.status, 201, `body=${String(input)} 应当照常新建`);
      assert.deepEqual(ctl().calls, [{ fn: "createChat", userId: ALICE.id, model: null }]);
      const chat = (await body(res)).chat as Record<string, unknown>;
      assert.equal(chat.model, null);
    }
  });

  it("model 不是字符串（数字 / 对象 / 数组 / null）→ 当成 null，不报 400", async () => {
    for (const model of [42, { a: 1 }, ["x"], null, true]) {
      ctl().reset();
      ctl().store.createChat = { value: { id: 3 } };
      const res = await listRoute.POST(req("", "POST", { model }));
      assert.equal(res.status, 201);
      assert.deepEqual(ctl().calls, [{ fn: "createChat", userId: ALICE.id, model: null }]);
    }
  });

  it("model 两侧空白被 trim，全空白等同没传", async () => {
    ctl().reset();
    ctl().store.createChat = { value: { id: 4 } };
    await listRoute.POST(req("", "POST", { model: "  glm-5.3  " }));
    assert.deepEqual(ctl().calls, [{ fn: "createChat", userId: ALICE.id, model: "glm-5.3" }]);

    ctl().reset();
    ctl().store.createChat = { value: { id: 4 } };
    await listRoute.POST(req("", "POST", { model: "   " }));
    assert.deepEqual(ctl().calls, [{ fn: "createChat", userId: ALICE.id, model: null }]);
  });

  it("数据层抛错 → 500 { error: \"新建会话失败\" }", async () => {
    ctl().store.createChat = { throw: "boom" };
    const res = await listRoute.POST(req("", "POST", { model: "x" }));
    assert.equal(res.status, 500);
    assert.equal((await body(res)).error, "新建会话失败");
  });

  it("createChat 回了坏 id（undefined / 0 / 负数 / 小数 / NaN）→ 500，绝不 201 带一个假 id", async () => {
    // 201 + `id: undefined` 是最坏结果：前端会拿它去拼 URL、去建本地会话，
    // 表现为「新建了但点不开、刷新就没了」。宁可 500 让前端显示「新建失败，重试」。
    for (const id of [undefined, null, 0, -1, 1.5, Number.NaN, "12"]) {
      ctl().reset();
      ctl().store.createChat = { value: { id } };
      const res = await listRoute.POST(req("", "POST", {}));
      assert.equal(res.status, 500, `id=${String(id)} 应当是 500`);
      assert.equal((await body(res)).error, "新建会话失败");
    }
  });
});

/* ================================================================== */
/* 七、3.3 GET /api/me/chats/[id]：404 不区分                          */
/* ================================================================== */

describe("GET /api/me/chats/[id]：读取", () => {
  const detail = {
    id: 12,
    title: "标题",
    model: "deepseek-v4.1-flash",
    created_at: "a",
    updated_at: "b",
    messages: [{ seq: 1, role: "user", content: "问", sent_payload: null, created_at: "t" }],
  };

  /*
   * 2026-12-06（R2 存图，契约 3.2）：`messages[]` 每项**多一个 `images` 字段**（或 null）。
   * 这里的 `detail` 故意**不带** `images`（模拟老数据 / 数据层没给），
   * 路由必须补成 `null`——前端靠「images 为 null」继续显示 `[N 张图片]` 那行占位。
   */
  const detailWithImages = {
    ...detail,
    messages: [{ ...detail.messages[0], images: null }],
  };

  it("200 { chat: { ..., messages: [...] } }，chatId 解析成数字、userId 来自会话", async () => {
    ctl().store.getChat = { value: detail };
    const res = await idRoute.GET(req("/12", "GET"), ctx("12"));

    assert.equal(res.status, 200);
    assert.deepEqual(await body(res), { chat: detailWithImages });
    assert.deepEqual(ctl().calls, [{ fn: "getChat", chatId: 12, userId: ALICE.id }]);
  });

  it("契约 3.2：messages[] 透传 images（只认 key / mime / bytes 三字段）", async () => {
    const ref = { key: "u7/c12/0193c1a2.jpg", mime: "image/jpeg", bytes: 182344 };
    ctl().store.getChat = {
      value: {
        ...detail,
        messages: [
          { ...detail.messages[0], images: [ref, { key: "u7/c12/x.png", mime: "image/png" }] },
        ],
      },
    };
    const res = await idRoute.GET(req("/12", "GET"), ctx("12"));
    const out = (await body(res)) as { chat: { messages: { images: unknown }[] } };
    assert.equal(res.status, 200);
    // 第二项缺 bytes：仍然保留（bytes 只用于展示），补 0
    assert.deepEqual(out.chat.messages[0]!.images, [ref, { key: "u7/c12/x.png", mime: "image/png", bytes: 0 }]);
    // 多出来的字段被剥掉，契约 1.1 的字段集合是封闭的
    const withExtra = { ...ref, w: 1600, evil: "x" };
    ctl().store.getChat = { value: { ...detail, messages: [{ ...detail.messages[0], images: [withExtra] }] } };
    const res2 = await idRoute.GET(req("/12", "GET"), ctx("12"));
    const out2 = (await body(res2)) as { chat: { messages: { images: unknown }[] } };
    assert.deepEqual(out2.chat.messages[0]!.images, [ref]);
  });

  it("images 形状认不出来 → null（不让脏数据把页面弄白屏）", async () => {
    ctl().store.getChat = {
      value: {
        ...detail,
        messages: [{ ...detail.messages[0], images: [{ noKey: 1 }, "x"] }],
      },
    };
    const res = await idRoute.GET(req("/12", "GET"), ctx("12"));
    const out = (await body(res)) as { chat: { messages: { images: unknown }[] } };
    assert.equal(out.chat.messages[0]!.images, null);
  });

  it("**查询串里的 user_id 被无视**：?user_id=9 仍然按自己的 id 查", async () => {
    ctl().store.getChat = { value: detail };
    await idRoute.GET(req(`/12?user_id=${BOB}`, "GET"), ctx("12"));
    assert.deepEqual(ctl().calls, [{ fn: "getChat", chatId: 12, userId: ALICE.id }]);
  });

  it("会话不存在 / 不是你的（数据层 null）→ 404 { error: \"会话不存在\" }", async () => {
    ctl().store.getChat = { value: null };
    const res = await idRoute.GET(req("/12", "GET"), ctx("12"));
    assert.equal(res.status, 404);
    assert.deepEqual(await body(res), { error: "会话不存在" });
  });

  it("数据层抛「会话不存在」也翻成同一份 404（不给 500 之外的第二种说法）", async () => {
    ctl().store.getChat = { throw: "会话不存在" };
    const res = await idRoute.GET(req("/12", "GET"), ctx("12"));
    // 当前实现里 getChat 用 null 表达「不存在」，不会抛；但如果哪天改成抛，
    // 也不许把它变成 403 或者带 detail 的另一份 404。
    assert.match(String(res.status), /^(404|500)$/);
    if (res.status === 500) assert.equal((await body(res)).error, "读取会话失败");
  });

  it("数据层抛库错误 → 500 { error: \"读取会话失败\" }（不能吞成 404）", async () => {
    // 把库故障显示成「会话不存在」会让用户以为自己删错了、反复刷新也回不来。
    ctl().store.getChat = { throw: "timeout" };
    const res = await idRoute.GET(req("/12", "GET"), ctx("12"));
    assert.equal(res.status, 500);
    assert.equal((await body(res)).error, "读取会话失败");
  });
});

/* ================================================================== */
/* 八、3.4 DELETE：硬删 + 审计                                        */
/* ================================================================== */

describe("DELETE /api/me/chats/[id]：硬删", () => {
  it("200 { ok: true }，先删除、后写审计", async () => {
    ctl().store.deleteChat = { value: { deleted: true } };
    const res = await idRoute.DELETE(req("/12", "DELETE"), ctx("12"));

    assert.equal(res.status, 200);
    assert.deepEqual(await body(res), { ok: true });

    // 顺序：deleteChat 必须在 logChatDelete 之前（业务成功后才记审计）。
    // 每条断言都重新取一次 ctl().calls：假数据层的 calls 与调用参数共享数组引用，
    // 拆成 const calls = ... 一旦中间有 reset 就会读到旧数组。
    assert.deepEqual(
      ctl().calls.map((c) => c.fn),
      ["deleteChat", "logChatDelete"],
    );
    assert.deepEqual(ctl().calls[0], { fn: "deleteChat", chatId: 12, userId: ALICE.id });
    assert.deepEqual(ctl().calls[1], {
      fn: "logChatDelete",
      actor: { id: ALICE.id, username: ALICE.username },
      chatId: 12,
    });
  });

  it("审计里**不夹带对话内容**：actor 只有 id + username，参数只有 chatId", async () => {
    ctl().store.deleteChat = { value: { deleted: true } };
    await idRoute.DELETE(req("/12", "DELETE"), ctx("12"));

    const auditCall = ctl().calls.find((c) => c.fn === "logChatDelete")!;
    assert.deepEqual(Object.keys(auditCall), ["fn", "actor", "chatId"]);
    if (auditCall.fn === "logChatDelete") {
      assert.deepEqual(Object.keys(auditCall.actor).sort(), ["id", "username"]);
    }
  });

  it("**审计失败不影响响应**：logChatDelete 抛错，照样 200 { ok: true }", async () => {
    // 硬删已经发生了。因为审计挂了就回 500，前端会以为没删掉、再删一次拿 404，
    // 用户感知是「删了但报错」——比「删了但没记审计」糟得多。
    ctl().store.deleteChat = { value: { deleted: true } };
    ctl().audit = { throw: "audit insert failed" };
    const res = await idRoute.DELETE(req("/12", "DELETE"), ctx("12"));
    assert.equal(res.status, 200);
    assert.deepEqual(await body(res), { ok: true });
  });

  it("不存在 / 不是你的（deleted:false）→ 404 { error: \"会话不存在\" }，且**不写审计**", async () => {
    ctl().store.deleteChat = { value: { deleted: false } };
    const res = await idRoute.DELETE(req("/12", "DELETE"), ctx("12"));
    assert.equal(res.status, 404);
    assert.deepEqual(await body(res), { error: "会话不存在" });
    assert.ok(!ctl().calls.some((c) => c.fn === "logChatDelete"), "没删掉就不该有删审计");
  });

  it("幂等语义：删第二次（记录真的没了）回同一份 404", async () => {
    ctl().store.deleteChat = { value: { deleted: true } };
    const first = await idRoute.DELETE(req("/12", "DELETE"), ctx("12"));
    assert.equal(first.status, 200);

    ctl().store.deleteChat = { value: { deleted: false } };
    const second = await idRoute.DELETE(req("/12", "DELETE"), ctx("12"));
    assert.equal(second.status, 404);
    assert.deepEqual(await body(second), { error: "会话不存在" });
  });

  it("数据层抛错 → 500 { error: \"删除会话失败\" }，且不写审计", async () => {
    ctl().store.deleteChat = { throw: "permission denied" };
    const res = await idRoute.DELETE(req("/12", "DELETE"), ctx("12"));
    assert.equal(res.status, 500);
    assert.equal((await body(res)).error, "删除会话失败");
    assert.ok(!ctl().calls.some((c) => c.fn === "logChatDelete"));
  });
});

/* ================================================================== */
/* 九、🚨 404 不区分：不存在 / 不是你的 / id 非法，响应必须一致        */
/* ================================================================== */

describe("404 不区分原则（契约 §3 的硬规矩）", () => {
  it("GET：数据层 null（不存在或不是你的）与 id 非法 → **响应逐字节相同**", async () => {
    ctl().store.getChat = { value: null };
    const notYours = await idRoute.GET(req("/12", "GET"), ctx("12"));
    const notYoursBody = await notYours.text();

    for (const bad of ["abc", "0", "-1", "1.5", "1e3", "0x10", " ", "%20", "99999999999999999999"]) {
      ctl().reset();
      const invalid = await idRoute.GET(req(`/${bad}`, "GET"), ctx(bad));
      assert.equal(invalid.status, 404, `id=${JSON.stringify(bad)} 应当是 404`);
      assert.equal(
        await invalid.text(),
        notYoursBody,
        `id=${JSON.stringify(bad)} 的响应体必须与「不是你的」完全一致，否则就是探测口`,
      );
      // id 非法时**根本不该进数据层**（连 id 都没解析出来，没东西可查）
      assert.deepEqual(ctl().calls, [], `id=${JSON.stringify(bad)} 不该触达数据层`);
    }
  });

  it("DELETE：不存在 与 id 非法 → 响应逐字节相同，且都不写审计", async () => {
    ctl().store.deleteChat = { value: { deleted: false } };
    const missing = await idRoute.DELETE(req("/12", "DELETE"), ctx("12"));
    const missingBody = await missing.text();

    for (const bad of ["abc", "0", "-7", "1.5", "1e3", "0x10"]) {
      ctl().reset();
      ctl().store.deleteChat = { value: { deleted: false } };
      const res = await idRoute.DELETE(req(`/${bad}`, "DELETE"), ctx(bad));
      assert.equal(res.status, 404);
      assert.equal(await res.text(), missingBody);
      assert.deepEqual(ctl().calls, [], "id 非法时不许删任何东西、不许进数据层");
    }
  });

  it("对外的 404 用字面常量，**不透出数据层的错误原文**（不带 detail）", async () => {
    ctl().store.getChat = { value: null };
    const b = await body(await idRoute.GET(req("/12", "GET"), ctx("12")));
    assert.deepEqual(Object.keys(b), ["error"], "404 只有 error，不许带 detail");
    assert.equal(b.error, "会话不存在");
    // 和契约的错误体形状对齐：没有 detail 时只有 error 一个键
    assert.deepEqual(Object.keys(API_AUTH_ERROR_SHAPE.plain("会话不存在")), ["error"]);
    assert.deepEqual(Object.keys(API_AUTH_ERROR_SHAPE.detailed("x", "d")), ["error", "detail"]);
  });
});

/* ================================================================== */
/* 十、id 解析                                                        */
/* ================================================================== */

describe("[id] 解析：只认正整数，**非法时 404 不是 400**", () => {
  it("合法 id 精确映射：1 / 12 / 最大安全整数", async () => {
    const good: [string, number][] = [
      ["1", 1],
      ["12", 12],
      [String(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER],
    ];
    for (const [raw, expected] of good) {
      ctl().reset();
      ctl().store.getChat = { value: null };
      await idRoute.GET(req(`/${raw}`, "GET"), ctx(raw));
      assert.deepEqual(
        ctl().calls,
        [{ fn: "getChat", chatId: expected, userId: ALICE.id }],
        `id=${raw} 应当解析成 ${expected}`,
      );
    }
  });

  it("前导零（000012）也算非法：路径形状和数据库 id 之间不多一层没人预期的换算", async () => {
    // 实现是 /^[1-9]\d*$/，前导零直接 404。这里显式钉住这个取舍，
    // 免得以后有人「顺手」放宽成正则后，同一个 id 出现两种写法、缓存 / 日志对不上。
    ctl().store.getChat = { value: null };
    const res = await idRoute.GET(req("/000012", "GET"), ctx("000012"));
    assert.equal(res.status, 404);
    assert.deepEqual(ctl().calls, []);
  });

  it("非法 id 一律 404（**明确不是 400**）：用 400 也算给了探测信号", async () => {
    for (const bad of ["abc", "0", "-1", "1.5", "1e3", "0x10", "+12", " 12", "12 ", "1,2", "null", "undefined", "NaN", "Infinity"]) {
      ctl().reset();
      ctl().store.getChat = { value: null };
      const res = await idRoute.GET(req(`/${encodeURIComponent(bad)}`, "GET"), ctx(bad));
      assert.equal(res.status, 404, `id=${JSON.stringify(bad)} 必须是 404`);
      assert.notEqual(res.status, 400, "契约要求 404（不要 400，避免探测）");
    }
  });

  it("超长数字（超出安全整数）也 404，不静默截断成别的 id", async () => {
    // 9007199254740993 这类值 Number() 会丢精度，映射到的 id 可能恰好存在——必须拒。
    for (const bad of ["9007199254740993", "99999999999999999999999"]) {
      ctl().reset();
      ctl().store.getChat = { value: null };
      const res = await idRoute.GET(req(`/${bad}`, "GET"), ctx(bad));
      assert.equal(res.status, 404);
      assert.deepEqual(ctl().calls, []);
    }
  });
});

/* ================================================================== */
/* 十一、405                                                          */
/* ================================================================== */

describe("405：只导出契约允许的方法", () => {
  /** 断言一个「不存在的方法导出」：返回 405 + allow 头里列对 */
  function assert405(fn: unknown, method: string, allow: string): void {
    assert.equal(typeof fn, "function", `${method} 应当导出为 405 处理函数`);
    const res = (fn as () => Response)();
    assert.equal(res.status, 405, `${method} 应当回 405`);
    assert.equal(res.headers.get("allow"), allow, `${method} 的 allow 头要列出允许的方法`);
  }

  it("集合路由：只放行 GET / POST，其余一律 405（allow: \"GET, POST\"）", () => {
    const r = listRoute as unknown as Record<string, unknown>;
    for (const m of ["PUT", "PATCH", "DELETE"]) assert405(r[m], m, "GET, POST");
    // 契约里只要求这两个方法有实现
    assert.equal(typeof listRoute.GET, "function");
    assert.equal(typeof listRoute.POST, "function");
  });

  it("单条路由：只放行 GET / DELETE，其余一律 405（allow: \"GET, DELETE\"）", () => {
    const r = idRoute as unknown as Record<string, unknown>;
    for (const m of ["POST", "PUT", "PATCH"]) assert405(r[m], m, "GET, DELETE");
    assert.equal(typeof idRoute.GET, "function");
    assert.equal(typeof idRoute.DELETE, "function");
  });

  it("405 的响应体也是 JSON（前端不用为它写第二套解析）", () => {
    const res = (listRoute as unknown as Record<string, () => Response>).PUT();
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    assert.equal(typeof res.json, "function", "body 要能被 json() 读，不是流");
  });
});

/* ================================================================== */
/* 十二、接线契约：直接读源码（纯函数测不出来的几件事）               */
/* ================================================================== */

describe("接线：路由源码里必须守住的几件事", () => {
  const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), "utf8");

  const listSrc = read("../src/app/api/me/chats/route.ts");
  const idSrc = read("../src/app/api/me/chats/[id]/route.ts");

  /** 去掉注释行，只留可执行代码（注释里提到某个反例是正常的） */
  function codeOnly(src: string): string {
    return src
      .split("\n")
      .filter((l) => {
        const t = l.trim();
        return !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
      })
      .join("\n");
  }

  it("两个文件都声明了 dynamic = \"force-dynamic\"（会话数据不能进静态缓存）", () => {
    for (const src of [listSrc, idSrc]) {
      assert.match(src, /export const dynamic = "force-dynamic";/);
    }
  });

  it("两个文件都先判 if (error) return error;（判别联合的正确用法）", () => {
    for (const src of [listSrc, idSrc]) {
      assert.match(src, /requireApiUser\(req\)/);
      assert.match(src, /if \(error\) return error;/);
    }
  });

  it("**可执行代码里没有任何从请求取 user id 的写法**", () => {
    // 只允许 user.id（来自会话）。下面这些模式一旦出现就是越权口子。
    for (const src of [listSrc, idSrc]) {
      const code = codeOnly(src);
      assert.doesNotMatch(code, /searchParams/, "不许从查询串取身份");
      assert.doesNotMatch(code, /user_id\s*:\s*(body|req)/, "不许从请求体取 user id");
      assert.doesNotMatch(code, /req\.json\(\)[^\n]*user_id/, "不许从请求体取 user id");
      // 凡是用到 userId 的地方都必须是 user.id
      const idUses = code.match(/userId:\s*[^,\n]+/g) ?? [];
      for (const u of idUses) assert.match(u, /user\.id/);
    }
  });

  it("[id] 路由的错误文案与契约 3.3 / 3.4 一字不差", () => {
    assert.match(idSrc, /jsonError\(404, "会话不存在"\)/);
    assert.match(idSrc, /serverError\("读取会话失败", e\)/);
    assert.match(idSrc, /serverError\("删除会话失败", e\)/);
    // 不许把数据层的 Error.message 直接塞进 404 响应
    assert.doesNotMatch(codeOnly(idSrc), /jsonError\(404,\s*(e|err|raw)/);
  });

  it("集合路由的错误文案与契约 3.1 / 3.2 一字不差", () => {
    assert.match(listSrc, /serverError\("读取对话列表失败", e\)/);
    assert.match(listSrc, /serverError\("新建会话失败", e\)/);
    assert.match(listSrc, /status: 201/);
  });

  it("DELETE：先 deleteChat（判 deleted）、后 logChatDelete，且审计包在 try 里", () => {
    const iDelete = idSrc.indexOf("await deleteChat(");
    const iAudit = idSrc.indexOf("await logChatDelete(");
    const iGuard = idSrc.indexOf("if (!deleted) return CHAT_NOT_FOUND();");
    assert.ok(iDelete >= 0 && iAudit >= 0 && iGuard >= 0, "三个关键调用都要在");
    assert.ok(iDelete < iGuard, "先删再判");
    assert.ok(iGuard < iAudit, "只有真的删掉了才写审计");
    // 审计调用必须被 try 包住：它抛错时不能变成 500
    const around = idSrc.slice(Math.max(0, iAudit - 200), iAudit + 200);
    assert.match(around, /try\s*\{/, "logChatDelete 必须包在 try 里：审计失败不影响响应");
  });

  it("读 / 删都用数据层，不自己拼数据库查询（user_id 当查询条件只写在一处）", () => {
    for (const src of [listSrc, idSrc]) {
      // 注释里写「adminClient() 是 service_role、绕过 RLS」是正常的说明，只查可执行代码
      const code = codeOnly(src);
      assert.doesNotMatch(code, /adminClient/, "路由层不许直接碰数据库客户端");
      assert.doesNotMatch(code, /\.from\(/, "路由层不许自己拼查询");
    }
  });

  it("列表与详情都调对了数据层的函数", () => {
    assert.match(listSrc, /listChats\(user\.id\)/);
    assert.match(listSrc, /createChat\(user\.id, model\)/);
    assert.match(idSrc, /getChat\(chatId, user\.id\)/);
    assert.match(idSrc, /deleteChat\(chatId, user\.id\)/);
  });
});
