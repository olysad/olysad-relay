/**
 * `src/lib/chatStore.ts` 的关键分支测试：**越权红线 + 硬删语义 + 写库顺序**。
 *
 * ## 为什么测这个
 *
 * `chatStore` 是网页对话的唯一数据层，三个接口（`/api/me/chats`、
 * `/api/me/chats/[id]`、`/api/chat`）全都从它进库。它踩错一步的后果不是
 * 「页面难看」，是下面这三件：
 *
 *   1. **越权**：`adminClient()` 用 service_role，**绕过 RLS**。
 *      `user_id` 一旦不是查询条件（而是查出来再比），A 就能读 / 删 B 的对话。
 *   2. **硬删不硬**：用户 2026-12-05 拍板「删了就是真的没了」。
 *      `deleteChat` 漏删消息 = 留下永远清不掉的孤儿行，硬删变成自欺欺人。
 *   3. **顺序错**：`seq` 是「当前最大 + 1」。saveTurn 先 assistant 后 user，
 *      读出来就正好前后颠倒；标题在每条消息上重新生成，列表里就会跳着变。
 *
 * ## 怎么测的（**不连数据库**）
 *
 * 用 `module.registerHooks` 把 `src/lib/supabase.ts` 换成一个**记录版假客户端**：
 *   - 每次 `.from(表名)` 记一笔；
 *   - 每个链式方法（`select` / `eq` / `order` / `insert` / `update` / `delete` ...）
 *     都记进「这次调用的调用链」，最终 `await` 时记进 `calls` 并返回预置结果；
 *   - 真实 `chatStore.ts` **一行不改**，照常跑它的全部判断。
 *
 * 这样既能断言「查询里到底有没有 `.eq("user_id", ...)`」，又不碰生产库。
 * 钩子的注册方式照抄 `tests/forward-equivalence.test.ts`（同步钩子，没有竞态）。
 */
import { before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

/* ------------------------------------------------------------------ */
/* 1. 记录版假 Supabase 客户端                                         */
/* ------------------------------------------------------------------ */

/** 一次完整的链式调用记录 */
interface RecordedCall {
  table: string;
  /** 按调用顺序记的链式方法名，例如 ["select", "eq", "eq", "order", "order", "limit"] */
  ops: string[];
  /** 每个方法的参数（与 ops 一一对应，用来断言 .eq("user_id", 7) 这种） */
  args: unknown[][];
  /** insert / update 写入的行 */
  payload: unknown;
}

/** 查询结果：`data` 就是数据库会返回的东西；`error` 非空时模拟 PostgREST 报错 */
interface FakeResult {
  data?: unknown;
  error?: { message: string } | null;
}

const state = {
  calls: [] as RecordedCall[],
  /** 按顺序消费：每次链式调用 await 时取走一个结果 */
  results: [] as FakeResult[],
};

function resetState(): void {
  state.calls = [];
  state.results = [];
}

/**
 * 假查询构造器：所有链式方法都只记录 + 返回自己，`then` 让它可以被 await。
 *
 * 为什么 `then` 要 `queueMicrotask`：真实的 PostgREST builder 是「query 对象自己
 * 带 then」的 Thenable，如果直接同步 resolve，`await` 与 `.select().eq()` 的
 * 顺序会被改写（V8 对 already-resolved 的 thenable 只推迟一个 microtask，
 * 而链式方法都是同步调的，其实也够——这里显式用 microtask 是为了不依赖那个细节）。
 */
function fakeQuery(table: string) {
  const call: RecordedCall = { table, ops: [], args: [], payload: undefined };
  state.calls.push(call);

  const record = (op: string) => {
    return (...args: unknown[]) => {
      call.ops.push(op);
      call.args.push(args);
      if (op === "insert" || op === "update") call.payload = args[0];
      return builder;
    };
  };

  const builder: Record<string, unknown> & PromiseLike<FakeResult> = {
    select: record("select"),
    insert: record("insert"),
    update: record("update"),
    delete: record("delete"),
    eq: record("eq"),
    order: record("order"),
    limit: record("limit"),
    maybeSingle: record("maybeSingle"),
    single: record("single"),
    then<R1 = FakeResult, R2 = never>(
      onFulfilled?: ((value: FakeResult) => R1 | PromiseLike<R1>) | null,
      onRejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
    ): PromiseLike<R1 | R2> {
      const next = state.results.shift() ?? { data: null, error: null };
      return Promise.resolve(next).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

/* ------------------------------------------------------------------ */
/* 2. 注册加载钩子，把 supabase.ts 换成假模块                          */
/* ------------------------------------------------------------------ */

const FAKE_SUPABASE = "chat-store-fake-supabase";

/** 裸名 `@supabase/supabase-js` 也换掉：万一以后有模块直接 import 它，别真的建客户端 */
const FAKE_SUPABASE_JS = "chat-store-fake-supabase-js";

/**
 * `./r2` 也换成假的（2026-12-06）。
 *
 * 为什么必须换：`deleteChat` 删完库要去清 R2 对象。真的 `lib/r2.ts` 会读
 * `relay_settings` 再发 HTTP——测试里既没库也没网，而且**一个"删会话"的测试
 * 不该真的去打 Cloudflare**。
 *
 * 换掉之后才能断言**结果**：删会话时到底有没有把那份 key 交出去。
 * 不换就只能看着「`deleteImages` 函数本身有单测」而以为覆盖了——
 * 那测的是工具，不是「删会话会不会用它」。
 */
const FAKE_R2 = "chat-store-fake-r2";

const hooks = { active: false };

/** 假 r2 收到的 deleteImages 调用（每次一个 key 数组）。`beforeEach` 清空 */
const r2Deletes: string[][] = [];

function registerFakeClient(): void {
  registerHooks({
    resolve(specifier, context, next) {
      if (!hooks.active) return next(specifier, context);
      if (specifier === "./supabase" || specifier === "@/lib/supabase") {
        return { url: FAKE_SUPABASE, shortCircuit: true };
      }
      if (specifier === "@supabase/supabase-js") {
        return { url: FAKE_SUPABASE_JS, shortCircuit: true };
      }
      if (specifier === "./r2" || specifier === "@/lib/r2") {
        return { url: FAKE_R2, shortCircuit: true };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (hooks.active && url === FAKE_SUPABASE) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
export function adminClient() {
  return globalThis.__chatStoreFake.adminClient();
}`,
        };
      }
      if (hooks.active && url === FAKE_SUPABASE_JS) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
export function createClient() {
  throw new Error("测试里不许真的创建 Supabase 客户端（会连库）");
}`,
        };
      }
      if (hooks.active && url === FAKE_R2) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
export async function deleteImages(keys) {
  globalThis.__chatStoreFakeR2.deletes.push([...keys]);
}
// chatStore 只用到 deleteImages；其余给个会炸的桩，
// 万一以后 chatStore 开始用它，测试会立刻发现而不是静默假通过
export function putImage() { throw new Error("chatStore 不该上传图片"); }
export function getImage() { throw new Error("chatStore 不该读图片"); }
export function r2Configured() { throw new Error("chatStore 不该判配置"); }
export function headBucket() { throw new Error("chatStore 不该探测桶"); }`,
        };
      }
      return next(url, context);
    },
  });
}

/* ------------------------------------------------------------------ */
/* 3. 导入被测模块                                                     */
/* ------------------------------------------------------------------ */

type Store = typeof import("../src/lib/chatStore");
let store: Store;

/** 所有测试共用的两个账号 id。**故意让它们不同**，方便一眼看出查询用了谁的 id */
const ALICE = 7;
const BOB = 9;

before(async () => {
  (globalThis as unknown as { __chatStoreFake: unknown }).__chatStoreFake = {
    adminClient: () => ({
      from: (table: string) => fakeQuery(table),
    }),
  };
  (globalThis as unknown as { __chatStoreFakeR2: unknown }).__chatStoreFakeR2 = {
    deletes: r2Deletes,
  };
  registerFakeClient();
  hooks.active = true;
  store = await import("../src/lib/chatStore");
});

beforeEach(() => {
  resetState();
  r2Deletes.length = 0;
});

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

/** 一次会话行的形状（字段名与迁移严格对应） */
function chatRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 12,
    user_id: ALICE,
    title: null,
    model: "deepseek-v4.1-flash",
    created_at: "2026-12-05T09:00:00Z",
    updated_at: "2026-12-05T09:00:00Z",
    ...over,
  };
}

/** 断言某次调用里有「这个方法的参数是这一组」 */
function hasOp(call: RecordedCall, op: string, ...args: unknown[]): boolean {
  return call.ops.some((o, i) => o === op && JSON.stringify(call.args[i]) === JSON.stringify(args));
}

/** 找出某张表的全部调用 */
function callsTo(table: string): RecordedCall[] {
  return state.calls.filter((c) => c.table === table);
}

/* ================================================================== */
/* 一、越权红线：user_id 必须是查询条件                                */
/* ================================================================== */

describe("越权红线：getChat 拿别人的 id 一律 null，且 user_id 进了 where", () => {
  it("会话查得到、但不属于这个人（假库返回 null）→ getChat 返回 null", async () => {
    // getOwnedChat 用 .eq("id").eq("user_id").maybeSingle()，归属不匹配时数据库回 null
    state.results = [{ data: null, error: null }];
    const r = await store.getChat(12, BOB);
    assert.equal(r, null);
  });

  it("取会话的那条查询里同时有 id 和 user_id 两个 .eq", async () => {
    state.results = [{ data: null, error: null }];
    await store.getChat(12, BOB);

    const chats = callsTo("relay_chats");
    assert.equal(chats.length, 1);
    assert.ok(hasOp(chats[0]!, "eq", "id", 12), "id 要是查询条件");
    assert.ok(hasOp(chats[0]!, "eq", "user_id", BOB), "user_id 必须是查询条件（防越权的关键）");
  });

  it("不属于你时**根本不去查消息表**（查了就等于已经把别人 id 当自己的用了）", async () => {
    state.results = [{ data: null, error: null }];
    await store.getChat(12, BOB);
    assert.equal(callsTo("relay_chat_messages").length, 0);
  });

  it("属于你时：消息查询按 chat_id 过滤、按 seq 升序", async () => {
    state.results = [
      { data: chatRow(), error: null },
      { data: [], error: null },
    ];
    const r = await store.getChat(12, ALICE);
    assert.ok(r);
    const msgs = callsTo("relay_chat_messages");
    assert.equal(msgs.length, 1);
    assert.ok(hasOp(msgs[0]!, "eq", "chat_id", 12));
    assert.ok(hasOp(msgs[0]!, "order", "seq", { ascending: true }));
  });

  it("listChats：user_id 是查询条件，排序是 updated_at desc + id desc（同秒也稳定）", async () => {
    state.results = [{ data: [], error: null }];
    await store.listChats(ALICE);

    const chats = callsTo("relay_chats");
    assert.equal(chats.length, 1);
    assert.ok(hasOp(chats[0]!, "eq", "user_id", ALICE));
    assert.ok(hasOp(chats[0]!, "order", "updated_at", { ascending: false }));
    assert.ok(hasOp(chats[0]!, "order", "id", { ascending: false }));
    // 列表是侧边栏：上限 200，见 chatStore 的 LIST_LIMIT
    assert.ok(hasOp(chats[0]!, "limit", 200));
  });
});

describe("越权红线：deleteChat / appendMessage / saveTurn 对别人的会话一律不认", () => {
  it("deleteChat：会话取不到 → { deleted: false }，且**一条删除都没发**", async () => {
    state.results = [{ data: null, error: null }];
    const r = await store.deleteChat(12, BOB);
    assert.deepEqual(r, { deleted: false });

    for (const table of ["relay_chat_messages", "relay_chats"]) {
      for (const c of callsTo(table)) {
        assert.ok(!c.ops.includes("delete"), `${table} 不该被删`);
      }
    }
  });

  it("appendMessage：会话取不到 → 静默返回，不写消息、不改会话", async () => {
    state.results = [{ data: null, error: null }];
    await store.appendMessage(12, BOB, { role: "user", content: "偷偷写进去" });

    assert.equal(callsTo("relay_chat_messages").length, 0, "不该往别人的会话写消息");
    for (const c of callsTo("relay_chats")) {
      assert.ok(!c.ops.includes("update"), "不该改别人的会话行");
    }
  });

  it("saveTurn：传了别人的 chatId → 抛「会话不存在」，**不偷偷新建一个**", async () => {
    // 自动新建会让用户以为还在原来的对话里，其实上下文已经断了（chatStore 的注释）
    state.results = [{ data: null, error: null }];
    await assert.rejects(
      () =>
        store.saveTurn(BOB, {
          chatId: 12,
          turn: {
            userIdMessage: { content: "你好", sentPayload: null },
            assistantMessage: { content: "你好" },
          },
        }),
      /会话不存在/,
    );
    for (const c of callsTo("relay_chats")) {
      assert.ok(!c.ops.includes("insert"), "越权时绝不许自动建新会话");
    }
    assert.equal(callsTo("relay_chat_messages").length, 0);
  });

  it("getChat 的错误（PostgREST 报错）会抛出来，由路由翻译成 500 而不是静默当成 404", async () => {
    // 这条很重要：把库错误吞成 null 会让「查库挂了」看起来像「会话不存在」，
    // 用户重试前会以为自己删错了。路由层靠 throw 来往 500 走。
    state.results = [{ data: null, error: { message: "boom" } }];
    await assert.rejects(() => store.getChat(12, ALICE), /boom/);
  });
});

/* ================================================================== */
/* 二、硬删语义                                                        */
/* ================================================================== */

describe("deleteChat：硬删，先删消息再删会话", () => {
  it("顺序必须是 先 relay_chat_messages 再 relay_chats", async () => {
    state.results = [
      { data: chatRow(), error: null }, // getOwnedChat
      { data: null, error: null }, // delete messages
      { data: null, error: null }, // delete chat
    ];
    const r = await store.deleteChat(12, ALICE);
    assert.deepEqual(r, { deleted: true });

    // state.calls 是全局按顺序记的：消息表的删除必须排在会话表的删除之前
    const msgDelete = state.calls.findIndex((c) => c.table === "relay_chat_messages" && c.ops.includes("delete"));
    const chatDelete = state.calls.findIndex((c) => c.table === "relay_chats" && c.ops.includes("delete"));
    assert.ok(msgDelete >= 0, "必须显式删消息（不能只靠级联）");
    assert.ok(chatDelete >= 0, "必须删会话");
    assert.ok(msgDelete < chatDelete, "先删消息，再删会话");
  });

  it("删消息按 chat_id 过滤；删会话同时带 id 和 user_id", async () => {
    state.results = [{ data: chatRow(), error: null }, { data: null, error: null }, { data: null, error: null }];
    await store.deleteChat(12, ALICE);

    const msgCall = callsTo("relay_chat_messages").find((c) => c.ops.includes("delete"))!;
    assert.ok(hasOp(msgCall, "eq", "chat_id", 12));

    const chatCall = callsTo("relay_chats").find((c) => c.ops.includes("delete"))!;
    assert.ok(hasOp(chatCall, "eq", "id", 12));
    assert.ok(hasOp(chatCall, "eq", "user_id", ALICE), "删会话也要带 user_id（双保险）");
  });

  it("**不写 deleted_at**：这是硬删，不是软删（写了库里就有两套删除语义）", async () => {
    state.results = [{ data: chatRow(), error: null }, { data: null, error: null }, { data: null, error: null }];
    await store.deleteChat(12, ALICE);

    for (const c of state.calls) {
      assert.doesNotMatch(JSON.stringify(c.payload ?? null), /deleted_at/, "不许读写 deleted_at");
      for (const [op, args] of c.ops.map((o, i) => [o, c.args[i]] as const)) {
        if (op === "select" && typeof args[0] === "string") {
          assert.doesNotMatch(args[0], /deleted_at/);
        }
      }
    }
  });

  it("删消息失败 → 抛错，**不再去删会话**（会话还在、消息也在，用户重试即可）", async () => {
    state.results = [
      { data: chatRow(), error: null },
      { data: null, error: { message: "permission denied" } },
    ];
    await assert.rejects(() => store.deleteChat(12, ALICE), /permission denied/);
    const chatDelete = callsTo("relay_chats").find((c) => c.ops.includes("delete"));
    assert.equal(chatDelete, undefined, "第一步失败就不能往下删会话");
  });

  /*
   * R2 连带删除（2026-12-06 补）。
   *
   * 为什么单独一组：项目铁律是**硬删**（用户删 = 真的没了）。只删数据库行、
   * 不删 R2 对象的话，图还躺在桶里——用户以为删干净了，其实没有。
   *
   * 为什么以前没测到：`tests/r2.test.ts` 只测了 `deleteImages()` 这个函数本身
   * 「失败不抛」「去重」「拒绝空 key」，**没测 `deleteChat` 到底会不会调它**。
   * 那测的是工具，不是接线——把 `deleteChat` 里那三行删掉，旧测试照样全绿。
   */
  it("**删会话必须连带删 R2 对象**，把这条消息的 images key 交出去", async () => {
    state.results = [
      { data: chatRow(), error: null }, // getOwnedChat
      // listChatImageKeys：两条消息各带一张图（含重复 key，验去重）
      {
        data: [
          { images: [{ key: "u7/c12/aaa.jpg", mime: "image/jpeg", bytes: 10 }] },
          { images: [{ key: "u7/c12/bbb.png", mime: "image/png", bytes: 20 }] },
          { images: [{ key: "u7/c12/aaa.jpg", mime: "image/jpeg", bytes: 10 }] },
          { images: null }, // 老数据：没有图
        ],
        error: null,
      },
      { data: null, error: null }, // delete messages
      { data: null, error: null }, // delete chat
    ];

    const r = await store.deleteChat(12, ALICE);
    assert.deepEqual(r, { deleted: true });

    assert.equal(r2Deletes.length, 1, "必须调一次 deleteImages");
    assert.deepEqual(
      [...r2Deletes[0]!].sort(),
      ["u7/c12/aaa.jpg", "u7/c12/bbb.png"],
      "交出去的必须是这条会话里全部图 key，且去重",
    );
  });

  it("**先删库、再删对象**：删消息失败时一个对象都不许删（否则就是「记录在、图没了」的裂图）", async () => {
    state.results = [
      { data: chatRow(), error: null },
      { data: [{ images: [{ key: "u7/c12/aaa.jpg", mime: "image/jpeg", bytes: 10 }] }], error: null },
      { data: null, error: { message: "permission denied" } }, // 删消息失败
    ];
    await assert.rejects(() => store.deleteChat(12, ALICE), /permission denied/);

    assert.equal(r2Deletes.length, 0, "库还没删干净，绝不能先去删对象");
  });

  it("没图的会话（老数据）→ 不调 deleteImages（不制造空批量删除）", async () => {
    state.results = [
      { data: chatRow(), error: null },
      { data: [{ images: null }], error: null },
      { data: null, error: null },
      { data: null, error: null },
    ];
    await store.deleteChat(12, ALICE);
    assert.equal(r2Deletes.length, 0);
  });

  it("删对象在**数据库两步都成功之后**才发生（顺序：读 key → 删消息 → 删会话 → 删对象）", async () => {
    state.results = [
      { data: chatRow(), error: null },
      { data: [{ images: [{ key: "u7/c12/aaa.jpg", mime: "image/jpeg", bytes: 10 }] }], error: null },
      { data: null, error: null },
      { data: null, error: null },
    ];
    await store.deleteChat(12, ALICE);

    // 用调用顺序证明：key 是在库删之前读的，对象是在库删之后删的
    const tableOrder = state.calls.map((c) => `${c.table}:${c.ops[0]}`);
    const selectImages = tableOrder.indexOf("relay_chat_messages:select");
    const msgDelete = state.calls.findIndex((c) => c.table === "relay_chat_messages" && c.ops.includes("delete"));
    const chatDelete = state.calls.findIndex((c) => c.table === "relay_chats" && c.ops.includes("delete"));

    assert.ok(selectImages >= 0, "必须先读出图 key");
    assert.ok(selectImages < msgDelete, "读 key 在删消息之前");
    assert.ok(msgDelete < chatDelete, "先删消息再删会话");
    assert.equal(r2Deletes.length, 1, "库删干净了才删对象");
  });
});

/* ================================================================== */
/* 三、写：seq 顺序与标题                                              */
/* ================================================================== */

describe("saveTurn：seq 顺序（user 在前、assistant 在后）", () => {
  it("已有会话：两次 append 的次序是 user → assistant，且 seq 是 最大+1 递增", async () => {
    state.results = [
      // getOwnedChat（saveTurn 里先确认归属）
      { data: chatRow(), error: null },
      // appendMessage#1（user）：getOwnedChat → 取最大 seq → insert → update
      { data: chatRow(), error: null },
      { data: { seq: 4 }, error: null },
      { data: null, error: null },
      { data: null, error: null },
      // appendMessage#2（assistant）：同上
      { data: chatRow({ title: "你好" }), error: null },
      { data: { seq: 5 }, error: null },
      { data: null, error: null },
      { data: null, error: null },
    ];

    const r = await store.saveTurn(ALICE, {
      chatId: 12,
      turn: {
        userIdMessage: { content: "你好", sentPayload: [{ role: "user", content: "你好" }] },
        assistantMessage: { content: "你好呀" },
      },
    });
    assert.deepEqual(r, { chatId: 12 });

    const inserts = callsTo("relay_chat_messages").filter((c) => c.ops.includes("insert"));
    assert.equal(inserts.length, 2, "一轮 = 一条 user + 一条 assistant");
    const [first, second] = inserts.map((c) => c.payload as Record<string, unknown>);
    assert.equal(first!.role, "user", "先写 user");
    assert.equal(second!.role, "assistant", "后写 assistant");
    assert.equal(first!.seq, 5, "当前最大 4 → 新 seq 5");
    assert.equal(second!.seq, 6, "接着 5 → 6");
  });

  it("没传 chatId → 先建会话，用新 id 落消息，模型跟着新会话走", async () => {
    state.results = [
      // createChat
      { data: { id: 88 }, error: null },
      // appendMessage(user): getOwnedChat（新会话，还没标题）→ seq → insert → update
      { data: chatRow({ id: 88, title: null }), error: null },
      { data: null, error: null },
      { data: null, error: null },
      { data: null, error: null },
      // appendMessage(assistant)
      { data: chatRow({ id: 88, title: "你好" }), error: null },
      { data: { seq: 1 }, error: null },
      { data: null, error: null },
      { data: null, error: null },
    ];

    const r = await store.saveTurn(ALICE, {
      chatId: null,
      turn: {
        userIdMessage: { content: "你好", sentPayload: null },
        assistantMessage: { content: "在" },
        newChatModel: "claude-sonnet-5",
      },
    });
    assert.deepEqual(r, { chatId: 88 });

    const create = callsTo("relay_chats").find((c) => c.ops.includes("insert"))!;
    const row = create.payload as Record<string, unknown>;
    assert.equal(row.user_id, ALICE, "新会话的 user_id 来自参数（调用方从会话取），不是请求体");
    assert.equal(row.model, "claude-sonnet-5");

    // 两条消息都落在新会话上
    for (const ins of callsTo("relay_chat_messages").filter((c) => c.ops.includes("insert"))) {
      assert.equal((ins.payload as Record<string, unknown>).chat_id, 88);
    }
  });
});

describe("appendMessage：标题只生成一次、sent_payload 只写 user 行", () => {
  it("会话还没有标题 + user 消息 → 用这条内容生成标题", async () => {
    state.results = [
      { data: chatRow({ title: null }), error: null },
      { data: null, error: null },
      { data: null, error: null },
      { data: null, error: null },
    ];
    await store.appendMessage(12, ALICE, { role: "user", content: "帮我看看这段报错" });

    const update = callsTo("relay_chats").find((c) => c.ops.includes("update"))!;
    assert.equal((update.payload as Record<string, unknown>).title, "帮我看看这段报错");
  });

  it("会话已有标题 → update 里**没有 title 字段**（标题不再变）", async () => {
    state.results = [
      { data: chatRow({ title: "旧的标题" }), error: null },
      { data: null, error: null },
      { data: null, error: null },
      { data: null, error: null },
    ];
    await store.appendMessage(12, ALICE, { role: "user", content: "第二条消息" });

    const update = callsTo("relay_chats").find((c) => c.ops.includes("update"))!;
    const payload = update.payload as Record<string, unknown>;
    assert.ok(!("title" in payload), "已有标题时不许改标题");
    assert.ok(typeof payload.updated_at === "string", "updated_at 一定要刷新（列表按它排序）");
  });

  it("assistant 消息永远不会触发标题生成（哪怕会话还没标题）", async () => {
    state.results = [
      { data: chatRow({ title: null }), error: null },
      { data: null, error: null },
      { data: null, error: null },
      { data: null, error: null },
    ];
    await store.appendMessage(12, ALICE, { role: "assistant", content: "AI 的第一句话" });

    const update = callsTo("relay_chats").find((c) => c.ops.includes("update"))!;
    assert.ok(!("title" in (update.payload as Record<string, unknown>)));
  });

  it("user 行带 sent_payload，assistant 行 sent_payload 恒为 null", async () => {
    state.results = [
      { data: chatRow(), error: null },
      { data: null, error: null },
      { data: null, error: null },
      { data: null, error: null },
    ];
    await store.appendMessage(12, ALICE, {
      role: "user",
      content: "hi",
      sentPayload: [{ role: "user", content: "hi" }],
    });
    const userRow = callsTo("relay_chat_messages").find((c) => c.ops.includes("insert"))!
      .payload as Record<string, unknown>;
    assert.deepEqual(userRow.sent_payload, [{ role: "user", content: "hi" }]);

    resetState();
    state.results = [
      { data: chatRow({ title: "x" }), error: null },
      { data: null, error: null },
      { data: null, error: null },
      { data: null, error: null },
    ];
    await store.appendMessage(12, ALICE, {
      role: "assistant",
      content: "hi",
      // 就算调用方传了，assistant 也不存（一份冗余的上下文拷贝）
      sentPayload: [{ role: "user", content: "hi" }],
    });
    const aiRow = callsTo("relay_chat_messages").find((c) => c.ops.includes("insert"))!
      .payload as Record<string, unknown>;
    assert.equal(aiRow.sent_payload, null);
  });

  it("seq = 当前最大 + 1；没有消息时从 1 开始", async () => {
    state.results = [
      { data: chatRow(), error: null },
      { data: null, error: null }, // 没有任何消息
      { data: null, error: null },
      { data: null, error: null },
    ];
    await store.appendMessage(12, ALICE, { role: "user", content: "第一条" });
    const row = callsTo("relay_chat_messages").find((c) => c.ops.includes("insert"))!
      .payload as Record<string, unknown>;
    assert.equal(row.seq, 1);
  });

  it("取 seq 用的是 order desc + limit 1（不是 count）", async () => {
    state.results = [
      { data: chatRow(), error: null },
      { data: { seq: 3 }, error: null },
      { data: null, error: null },
      { data: null, error: null },
    ];
    await store.appendMessage(12, ALICE, { role: "user", content: "x" });

    const seqQuery = callsTo("relay_chat_messages")[0]!;
    assert.ok(hasOp(seqQuery, "order", "seq", { ascending: false }));
    assert.ok(hasOp(seqQuery, "limit", 1));
    assert.ok(!seqQuery.ops.includes("count"), "count 拿不到最大那个数");
  });
});

/* ================================================================== */
/* 四、返回形状：标题兜底、字段一个不多不少                            */
/* ================================================================== */

describe("返回形状", () => {
  it("title 为 null / 空白 → 兜底「新对话」", async () => {
    state.results = [
      { data: [chatRow({ title: null }), chatRow({ id: 13, title: "   " })], error: null },
    ];
    const list = await store.listChats(ALICE);
    assert.deepEqual(
      list.map((c) => c.title),
      ["新对话", "新对话"],
    );
  });

  it("listChats 的每一项只有契约 3.1 那五个字段（不带 user_id）", async () => {
    state.results = [{ data: [chatRow({ user_id: 999 })], error: null }];
    const list = await store.listChats(ALICE);
    assert.deepEqual(Object.keys(list[0]!).sort(), [
      "created_at",
      "id",
      "model",
      "title",
      "updated_at",
    ]);
  });

  // 2026-12-06（R2 存图）：消息多一列 `images`（契约 1.1），所以是**六个**字段了。
  // 这条守卫的用意不变：字段集合是封闭的，多一个少一个都要在这里显式改。
  it("getChat 带上按 seq 升序的消息，每条只有六个字段（原五个 + images）", async () => {
    state.results = [
      { data: chatRow({ title: "标题" }), error: null },
      {
        data: [
          { seq: 1, role: "user", content: "问", sent_payload: null, created_at: "t1" },
          { seq: 2, role: "assistant", content: "答", sent_payload: null, created_at: "t2" },
        ],
        error: null,
      },
    ];
    const r = await store.getChat(12, ALICE);
    assert.ok(r);
    assert.equal(r.title, "标题");
    assert.deepEqual(
      r.messages.map((m) => m.seq),
      [1, 2],
    );
    assert.deepEqual(Object.keys(r.messages[0]!).sort(), [
      "content",
      "created_at",
      "images",
      "role",
      "sent_payload",
      "seq",
    ]);
  });

  it("createChat 没回 id → 抛错（不能把 undefined 当会话 id 用）", async () => {
    state.results = [{ data: null, error: null }];
    await assert.rejects(() => store.createChat(ALICE, null), /没有返回 id/);
  });
});

describe("空回答不落库（2026-12-05：第一版写空串导致历史里 AI 回复全空白）", () => {
  /** 让 getOwnedChat 认为这个会话属于当前用户 */
  function ownedByMe() {
    return { data: chatRow(), error: null };
  }

  it("assistant 内容是空串 → 只有「取会话」那一次查询，不写消息", async () => {
    resetState();
    state.results = [ownedByMe()];
    await store.appendMessage(12, ALICE, { role: "assistant", content: "" });

    assert.equal(callsTo("relay_chat_messages").length, 0, "空回答不该往消息表写任何东西");
    // 取会话那一步照常发生（否则就没法判断归属）
    assert.equal(callsTo("relay_chats").length, 1);
  });

  it("assistant 内容只有空白 → 同样不写", async () => {
    resetState();
    state.results = [ownedByMe()];
    await store.appendMessage(12, ALICE, { role: "assistant", content: "   \n  " });
    assert.equal(callsTo("relay_chat_messages").length, 0);
  });

  it("assistant 有真正内容 → 正常写（别把这条防护做成「一概不写」）", async () => {
    resetState();
    state.results = [
      ownedByMe(),              // getOwnedChat
      { data: null, error: null }, // 查最大 seq
      { data: null, error: null }, // insert
      { data: null, error: null }, // update 会话
    ];
    await store.appendMessage(12, ALICE, { role: "assistant", content: "海洋看起来是蓝色" });
    const msgs = callsTo("relay_chat_messages");
    assert.equal(msgs.length, 2, "一次查 seq、一次 insert");
    const ins = msgs.find((c) => c.ops.includes("insert"));
    assert.ok(ins, "应当有 insert");
    assert.equal((ins!.payload as { content: string }).content, "海洋看起来是蓝色");
  });

  it("user 消息即使是空串也不被这条防护拦掉（那是前端的事，不是这里）", async () => {
    resetState();
    state.results = [
      ownedByMe(),
      { data: null, error: null },
      { data: null, error: null },
      { data: null, error: null },
    ];
    await store.appendMessage(12, ALICE, { role: "user", content: "" });
    assert.ok(
      callsTo("relay_chat_messages").some((c) => c.ops.includes("insert")),
      "空串 user 消息仍然要写（判断只针对 assistant）",
    );
  });
});
