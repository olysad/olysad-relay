/**
 * R2 存图的**HTTP 层**测试：读图代理 `/api/img/[...key]` + `/api/chat` 那一侧的两个
 * 纯函数模块（`api/chat/r2Images.ts`）+ `chatLimits` 的历史图保险丝。
 *
 * ## 为什么这么测（和 chat-api.test.ts 同一套做法）
 *
 * 直接 `await GET(req, ctx)` 拿真 Response 判状态码 / 响应头 / 字节，**不连 Next 运行时、
 * 不连 R2、不连数据库**。用 `module.registerHooks` 把下面三样换成假的：
 *
 *   - `next/server` → `NextRequest extends Request`；
 *   - `@/lib/session` → 可编排的「现在是谁」；
 *   - `@/lib/r2` → 可编排的 `r2Configured` / `getImage` / `putImage`（记录每次调用）。
 *
 * ⚠️ 钩子必须在**所有 await 之前**同步注册；被测模块一律走 `before()` 里的动态 import
 * （顶层静态 import 在钩子生效之前就解析完了，会拿到真实模块）。
 *
 * ## 这个文件要钉住的几条红线
 *
 * 1. `/api/img` 的**归属只认 `u<userId>/` 前缀**，不属于自己 / 不存在 / R2 没配
 *    **一律同一个 404**（响应对攻击者没有区分度）；
 * 2. 正常读图的响应头：`private` + `immutable` + `etag` + 原 content-type；
 * 3. `/api/chat` 的降级：**图存不上不能让消息发不出去**——
 *    `uploadTurnImages()` 永不抛、部分失败照样返回成功的那些；
 * 4. 历史图取回：只对 user 消息、`content` 已有图就跳过、取不到就跳过并计数。
 *
 * ## ⚠️ 关于本文件里的「源码契约测试」（第六、八节）
 *
 * 那几组**不跑逻辑，只 `readFileSync` 读源码 + 位置 / 字面量断言**（照
 * `tests/api-chat-guard.test.ts` 的路子）。它们守的是「这行调用还在、顺序还对」，
 * 而这类问题**没有运行时表现可以观察**（删掉降级响应头那一行，所有行为测试照样绿）。
 *
 * **它们钉的是字面写法，不是行为。** 重构时如果报红：
 *   1. 先判断是不是**等价改写**（例如 `res.ok && x` ↔ `x && res.ok`、换个变量名）；
 *   2. 是等价改写 → **改测试**（把断言改成新写法），不是把实现改回去；
 *   3. 不是等价改写 → 说明行为真的变了，按实现的意图判断该留哪边。
 *
 * 评审 C 实测过：`res.ok → !res.ok` / 整行删掉 都会红；整块重新缩进不会误报。
 * 误报是「显眼的红」，代价可接受——比静默漏掉强一万倍。
 *
 * ## 断言「结果」，不只断言「计数」
 *
 * 评审 B 抓过一次真 bug：第二轮兜底摘错了地方，`droppedImages` 账面数是对的，
 * 但 `kept` 里的 `image_url` 块一个没少——只断言计数的测试全绿。
 * 所以凡是涉及「丢图」的用例，**都要数 `kept` 里实际还剩几个块**。
 */
import { before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";

/* ================================================================== */
/* 一、假模块（钩子同步注册，必须最先）                                */
/* ================================================================== */

const FAKE_NEXT_SERVER = "r2-routes-fake-next-server";
const SRC_NEXT_SERVER = `
export class NextRequest extends Request {
  constructor(input, init) {
    super(input, init);
    this.nextUrl = new URL(typeof input === "string" ? input : input.url);
  }
}`;

const FAKE_SESSION = "r2-routes-fake-session";
const SRC_SESSION = `
export async function requireUser() {
  return globalThis.__r2Routes.user;
}`;

/**
 * 假 r2：三个函数都可编排，并且**记录调用参数**。
 *
 * `getImage` / `putImage` 的失败方式照真实实现的口径写：
 *   - `getImage` 不抛（返回 null），所以假实现也返回 null；
 *   - `putImage` 抛（调用方据此记降级），所以假实现也抛。
 * 这样假实现和真实现的**契约**一致，测出来的分支才是真的。
 */
const FAKE_R2 = "r2-routes-fake-r2";
const SRC_R2 = `
export async function r2Configured() {
  const S = globalThis.__r2Routes;
  if (S.r2.configuredThrow) throw new Error(S.r2.configuredThrow);
  return S.r2.configured;
}
export async function getImage(key) {
  const S = globalThis.__r2Routes;
  S.calls.push({ fn: "getImage", key });
  if (S.r2.getThrow) throw new Error(S.r2.getThrow);
  const v = S.r2.objects[key];
  return v ? { bytes: v.bytes, mime: v.mime } : null;
}
export async function putImage(userId, chatId, bytes, mime) {
  const S = globalThis.__r2Routes;
  S.calls.push({ fn: "putImage", userId, chatId, mime, size: bytes.length });
  const fail = S.r2.putFailures[S.calls.filter((c) => c.fn === "putImage").length - 1];
  if (fail) throw new Error("R2 490");
  return { key: \`u\${userId}/c\${chatId}/obj-\${S.calls.filter((c) => c.fn === "putImage").length}.\${mime === "image/png" ? "png" : "jpg"}\` };
}
export async function deleteImages(keys) {
  globalThis.__r2Routes.calls.push({ fn: "deleteImages", keys });
}`;

/*
 * ⚠️ **`@/lib/apiAuth` 也必须换掉**（这是本项目一个很隐蔽的坑，踩过）：
 *
 * `tests/register-ts.mjs` 那个异步 loader 只补扩展名、**不认 tsconfig 的 `@/` 别名**，
 * 所以 `@/lib/*` 这类 specifier 必须在这里**一个不漏地**拦下来。
 * 只拦一部分的话，Node 解析到第一个没被拦住的 `@/lib/xxx` 时会直接抛
 * `ERR_MODULE_NOT_FOUND: Cannot find package '@/lib'`——报错信息指向的是**整个目录**，
 * 看起来像「别名没配」，实际是「漏了一个 specifier」。
 * （症状：整个测试文件在此之前 import 的模块全都加载失败，所有用例被 cancel。）
 *
 * apiAuth 只用到 `jsonError`，照真实实现写（它就是纯函数）；`serverError` 只记日志。
 */
const FAKE_API_AUTH = "r2-routes-fake-api-auth";
const SRC_API_AUTH = `
export function jsonError(status, error, detail) {
  return Response.json(detail ? { error, detail } : { error }, { status });
}
export function serverError(label, e) {
  return jsonError(500, label);
}
export function unauthorized() {
  return jsonError(401, "未登录");
}`;

const FAKES: Record<string, string> = {
  "next/server": FAKE_NEXT_SERVER,
  "@/lib/session": FAKE_SESSION,
  "@/lib/r2": FAKE_R2,
  "@/lib/apiAuth": FAKE_API_AUTH,
};
const SOURCES: Record<string, string> = {
  [FAKE_NEXT_SERVER]: SRC_NEXT_SERVER,
  [FAKE_SESSION]: SRC_SESSION,
  [FAKE_R2]: SRC_R2,
  [FAKE_API_AUTH]: SRC_API_AUTH,
};

const hooks = { active: false };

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
/* 二、控制面                                                          */
/* ================================================================== */

type R2Call =
  | { fn: "getImage"; key: string }
  | { fn: "putImage"; userId: number; chatId: number; mime: string; size: number }
  | { fn: "deleteImages"; keys: string[] };

interface Ctl {
  user: { id: number } | null;
  calls: R2Call[];
  r2: {
    configured: boolean;
    configuredThrow?: string;
    getThrow?: string;
    objects: Record<string, { bytes: Uint8Array; mime: string }>;
    /** 第 N 次 putImage（0 起）抛错 */
    putFailures: Record<number, boolean>;
  };
  reset(): void;
}

function ctl(): Ctl {
  return (globalThis as unknown as { __r2Routes: Ctl }).__r2Routes;
}

/** base64 → 字节（测试里造图用） */
function bytesOf(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "utf8"));
}

function dataUri(mime: string, text: string): string {
  return `data:${mime};base64,${Buffer.from(text, "utf8").toString("base64")}`;
}

type ImgRoute = {
  GET: (req: Request, ctx: { params: Promise<{ key: string[] }> }) => Promise<Response>;
  HEAD: (req: Request, ctx: { params: Promise<{ key: string[] }> }) => Promise<Response>;
  POST: () => Response;
  OPTIONS: () => Response;
};
type R2Images = {
  decodeDataUri: (uri: string) => { mime: string; bytes: Uint8Array } | null;
  dataUrisOf: (content: unknown) => string[];
  uploadTurnImages: (
    userId: number,
    chatId: number,
    uris: string[],
  ) => Promise<{ refs: { key: string; mime: string; bytes: number }[]; failed: number; degraded: string | null; intended: number }>;
  restoreHistoryImages: (
    messages: unknown[],
    alreadyPresent: (m: Record<string, unknown>) => number,
    userId: number,
  ) => Promise<{ messages: unknown[]; restored: number; missing: number; attempted: number }>;
  isOwnImageKey: (key: unknown, userId: number) => boolean;
  countDataUris: (messages: unknown[]) => number;
};
type Limits = typeof import("../src/lib/chatLimits");

let imgRoute: ImgRoute;
let r2Images: R2Images;
let limits: Limits;

before(async () => {
  /*
   * 钩子在 `before()` 里才注册：`module.registerHooks` 从注册那一刻起对**之后**的
   * 动态 import 生效，本文件所有被测模块都在下面这个 `before()` 里 import。
   * 不能写成顶层静态 import——那个在钩子生效之前就解析完了，会拿到真实模块。
   */
  registerFakeModules();
  hooks.active = true;

  (globalThis as unknown as { __r2Routes: Ctl }).__r2Routes = {
    user: { id: 7 },
    calls: [],
    r2: { configured: true, objects: {}, putFailures: {} },
    reset() {
      this.user = { id: 7 };
      this.calls = [];
      this.r2 = { configured: true, objects: {}, putFailures: {} };
    },
  };

  imgRoute = (await import("../src/app/api/img/[...key]/route")) as unknown as ImgRoute;
  r2Images = (await import("../src/app/api/chat/r2Images")) as unknown as R2Images;
  limits = (await import("../src/lib/chatLimits")) as unknown as Limits;
});

beforeEach(() => {
  ctl().reset();
});

/** 造一个读图请求；`key` 走 catch-all 的段数组（真实 Next 就是这么传的） */
function imgReq(keySegs: string[]): { req: Request; ctx: { params: Promise<{ key: string[] }> } } {
  return { req: new Request("http://relay.local/api/img/x"), ctx: { params: Promise.resolve({ key: keySegs }) } };
}

/* ================================================================== */
/* 三、GET /api/img/[...key]                                          */
/* ================================================================== */

describe("GET /api/img/[...key]：鉴权代理", () => {
  const KEY = "u7/c12/0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.jpg";

  it("未登录 → 401 unauthorized", async () => {
    ctl().user = null;
    const { req, ctx } = imgReq(KEY.split("/"));
    const res = await imgRoute.GET(req, ctx);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: "unauthorized" });
    // 没登录就不该去问 R2（省一次网络请求，也不给未登录者探测响应时间的机会）
    assert.equal(ctl().calls.length, 0);
  });

  it("正常：200 + 原 content-type + private/immutable 缓存 + etag，字节逐字相同", async () => {
    const bytes = bytesOf("jpeg-bytes");
    ctl().r2.objects[KEY] = { bytes, mime: "image/jpeg" };
    const { req, ctx } = imgReq(KEY.split("/"));
    const res = await imgRoute.GET(req, ctx);

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/jpeg");
    // private：私密内容，中间代理不许缓存；immutable：key 里带 uuid，内容永远不会变
    assert.equal(res.headers.get("cache-control"), "private, max-age=31536000, immutable");
    assert.ok(res.headers.get("etag"), "必须带 etag");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
    assert.deepEqual(ctl().calls, [{ fn: "getImage", key: KEY }]);
  });

  it("**别人的 key → 404，和「不存在」逐字节一致，而且根本不问 R2**", async () => {
    const foreign = "u9/c12/0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.jpg";
    ctl().r2.objects[foreign] = { bytes: bytesOf("secret"), mime: "image/jpeg" };
    const { req, ctx } = imgReq(foreign.split("/"));
    const res = await imgRoute.GET(req, ctx);
    assert.equal(res.status, 404);
    const body = await res.json();

    // 对照：对象不存在时的响应
    const missing = imgReq("u7/c12/0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.png".split("/"));
    const res2 = await imgRoute.GET(missing.req, missing.ctx);
    assert.equal(res2.status, 404);
    assert.deepEqual(await res2.json(), body);

    // 越权的 key 不该产生 R2 请求（否则响应时间差能被用来探测 key 是否存在）
    assert.equal(ctl().calls.filter((c) => c.fn === "getImage").length, 1);
    assert.equal((ctl().calls[0] as { key: string }).key, "u7/c12/0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.png");
  });

  it("前缀边界：u7 不能看到 u70 的图（斜杠是关键）", async () => {
    for (const key of ["u70/c1/0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.jpg", "u7", "u7/", "u1/c1/0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.jpg", "x/u7/c1/0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.jpg"]) {
      const { req, ctx } = imgReq(key.split("/"));
      const res = await imgRoute.GET(req, ctx);
      assert.equal(res.status, 404, `${key} 必须是 404`);
    }
  });

  it("R2 未配置 → 404（不是 503：503 等于告诉对方「这里本来有东西」）", async () => {
    ctl().r2.configured = false;
    const { req, ctx } = imgReq(KEY.split("/"));
    const res = await imgRoute.GET(req, ctx);
    assert.equal(res.status, 404);
  });

  it("读配置 / 读对象抛错 → 仍然 404，不 500（图片是可选项，不该把页面炸成错误）", async () => {
    ctl().r2.configuredThrow = "settings down";
    const a = imgReq(KEY.split("/"));
    assert.equal((await imgRoute.GET(a.req, a.ctx)).status, 404);

    ctl().r2.configuredThrow = undefined;
    ctl().r2.getThrow = "boom";
    const b = imgReq(KEY.split("/"));
    assert.equal((await imgRoute.GET(b.req, b.ctx)).status, 404);
  });

  it("只放行 GET / HEAD，其余 405，allow: \"GET, HEAD\"", () => {
    const res = imgRoute.POST();
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "GET, HEAD");
  });
});

/* ================================================================== */
/* 四、chatLimits：历史图保险丝                                       */
/* ================================================================== */

describe("planHistoryImages：按**真实字节**全量携带，超预算才从最旧的丢", () => {
  const MB = 1024 * 1024;
  /**
   * `kept` 里**实际还剩几张图**（数 refs，不数账面 `droppedImages`）。
   *
   * ⚠️ 每一条涉及「丢图」的用例都要断言它：评审 B 抓到过「账面数对、实际一张没删」的
   * bug（第二轮摘错了地方）。只断言 `droppedImages` 的测试是发现不了那类问题的。
   */
  const keptRefCount = (kept: unknown[]): number =>
    kept.reduce<number>((n, m) => {
      const refs = (m as { imageRefs?: unknown[] }).imageRefs;
      return n + (Array.isArray(refs) ? refs.length : 0);
    }, 0);
  /** 造一条带 n 张图、每张 bytes 字节的 user 消息（refs 里带真实字节数） */
  const msg = (role: string, n: number, bytes: number, tag = "x") => ({
    role,
    content: `[${n} 张图片]`,
    imageRefs: Array.from({ length: n }, (_, i) => ({ key: `${tag}-${i}`, bytes })),
  });

  it("没有图 → 原样返回、不加任何说明", () => {
    const msgs = [{ role: "system" }, { role: "user", content: "hi" }, { role: "assistant", content: "yo" }];
    const p = limits.planHistoryImages(msgs, limits.refBytesOf);
    assert.equal(p.kept, msgs);
    assert.equal(p.droppedImages, 0);
    assert.equal(p.note, null, "什么都没丢时不许往 system 里塞说明");
  });

  it("**预算够就一张都不丢**（用户拍板的全量携带）", () => {
    // 手机截图常见 300KB × 8 张 = 2.4MB，远没到 24MB
    const msgs = [msg("user", 4, 300 * 1024, "a"), { role: "assistant", content: "答" }, msg("user", 4, 300 * 1024, "b")];
    const p = limits.planHistoryImages(msgs, limits.refBytesOf);
    assert.equal(p.kept, msgs);
    assert.equal(p.droppedImages, 0);
    assert.equal(p.note, null);
  });

  it("**120 张 4MB 图不许全部带出去**（评审 B / C 的复验场景）", () => {
    /*
     * 真实场景：120 轮，每轮 1 张 4MB 图。二进制 480MB，base64 后 ≈ 640MB，
     * 而 forward 的闸门是 30MB。旧的「2000 字符/张」估算认为只占 240_000，预算都没撞到。
     *
     * 新逻辑：24MB 预算 ÷ (4MB × 4/3 ≈ 5.33MB) ≈ **最多 4 张**能带。
     */
    const msgs = Array.from({ length: 120 }, (_, i) => msg("user", 1, 4 * MB, `r${i}`));
    const p = limits.planHistoryImages(msgs, limits.refBytesOf);

    // 带出去的图数必须远小于 120，且落在「24MB 预算」的算术范围内
    const keptImages = msgs.length - p.droppedImages;
    assert.ok(keptImages <= 4, `24MB 预算最多装 4 张 4MB 图，实际带了 ${keptImages} 张`);
    // 🚨 断言**结果**：kept 里真的要少掉这么多张（不能账面数对、实际没删）
    assert.equal(keptRefCount(p.kept), keptImages, "kept 里实际剩的图数必须等于账面对上的张数");
    assert.ok(p.droppedImages >= 116, `必须丢掉绝大多数，实际丢 ${p.droppedImages} 张`);
    // 说明里必须有数字，模型要知道「你看不全」
    assert.match(p.note ?? "", /更早的 116 张图/);
    // 而且**说明里的数字要和实际丢掉的一致**（不是另算一份）
    const actualDropped = 120 - keptRefCount(p.kept);
    assert.match(p.note ?? "", new RegExp(`更早的 ${actualDropped} 张图`), "note 的数字必须等于实际丢掉的张数");

    // 真实字节复核：**留下来的**（kept 里仍带 imageRefs 的）图 base64 后必须装得进 24MB
    const keptBytes = p.kept
      .filter((m) => (m as { imageRefs?: { key: string; bytes: number }[] }).imageRefs)
      .reduce(
        (n, m) =>
          n +
          ((m as { imageRefs: { key: string; bytes: number }[] }).imageRefs || []).reduce(
            (k, r) => k + Math.ceil(r.bytes * (4 / 3)),
            0,
          ),
        0,
      );
    assert.ok(
      keptBytes <= limits.HISTORY_IMAGE_BYTES_BUDGET,
      `${keptBytes} 字节超过了预算 ${limits.HISTORY_IMAGE_BYTES_BUDGET}`,
    );
    // 最新的那张必须在
    assert.ok((p.kept[119] as { imageRefs?: unknown }).imageRefs, "最新那条的图必须保留");
    // 最旧的几张必须不带
    assert.equal((p.kept[0] as { imageRefs?: unknown }).imageRefs, undefined);
  });

  it("**6 张 4MB 图就超过 24MB 预算**（旧实现的盲区：6～300 张一张都不丢）", () => {
    const msgs = Array.from({ length: 6 }, (_, i) => msg("user", 1, 4 * MB, `r${i}`));
    const p = limits.planHistoryImages(msgs, limits.refBytesOf);
    assert.ok(p.droppedImages > 0, "4MB × 6 = 32MB > 24MB，必须丢");
    assert.equal(6 - p.droppedImages, 4, "24MB 只装得下 4 张 4MB 图");
    assert.equal(keptRefCount(p.kept), 4, "**实际**也只剩 4 张");
  });

  it("超预算 → 从最旧的开始丢**整条消息的图**，消息本身留着", () => {
    // 预算只够 2 张（每张 3MB → base64 4MB）
    const msgs = [
      msg("user", 1, 3 * MB, "old"),
      { role: "assistant", content: "a" },
      msg("user", 1, 3 * MB, "mid"),
      msg("user", 1, 3 * MB, "new"),
    ];
    const p = limits.planHistoryImages(msgs, limits.refBytesOf, 8 * MB);
    assert.equal(p.droppedImages, 1);
    // 最旧那条文字还在（上下文的一部分），只是不再带图
    assert.equal((p.kept[0] as { content: string }).content, "[1 张图片]");
    assert.equal((p.kept[0] as { imageRefs?: unknown }).imageRefs, undefined);
    assert.ok((p.kept[3] as { imageRefs?: unknown[] }).imageRefs);
    // 入参没被改脏
    assert.ok((msgs[0] as { imageRefs?: unknown[] }).imageRefs);
  });

  it("最新那条**无条件保留**，哪怕它自己就超预算", () => {
    const msgs = [msg("user", 4, 10 * MB, "newest")];
    const p = limits.planHistoryImages(msgs, limits.refBytesOf, 1 * MB);
    assert.equal(p.droppedImages, 0);
    assert.equal(p.kept[0], msgs[0]);
  });

  it("assistant 消息上的 imageRefs 一律不看（契约 3.4：只对 user）", () => {
    const msgs = [{ role: "assistant", content: "x", imageRefs: [{ key: "a", bytes: MB }] }];
    const p = limits.planHistoryImages(msgs, limits.refBytesOf, 1);
    assert.equal(p.droppedImages, 0);
    assert.equal(p.note, null);
  });

  it("refs 缺 / 坏的 bytes 按 0 算（第一轮最保守，交给第二轮兜）", () => {
    const msgs = [
      { role: "user", content: "x", imageRefs: [{ key: "a" }, { key: "b", bytes: -1 }, { key: "c", bytes: "999" }] },
    ];
    // 请求体是不可信输入，这里故意造脏 refs（缺 bytes / 负数 / 字符串），
    // 用 `as never` 绕过类型检查——测的正是运行期对脏数据的容错
    const p = limits.planHistoryImages(msgs as never[], limits.refBytesOf as never, 1);
    assert.equal(p.droppedImages, 0, "认不出的 bytes 不能导致图被丢掉");
  });

  it("预算常量：24MB，且比 forward 的 30MB 闸门小——必须的余量", () => {
    assert.equal(limits.HISTORY_IMAGE_BYTES_BUDGET, 24 * 1024 * 1024);
    assert.equal(limits.FORWARD_MAX_BODY_BYTES, 30 * 1024 * 1024);
    assert.ok(
      limits.HISTORY_IMAGE_BYTES_BUDGET < limits.FORWARD_MAX_BODY_BYTES,
      "预算必须严格小于闸门，留出文字 / 本轮新图 / 工具定义的余量",
    );
    assert.equal(limits.IMAGE_BASE64_MAX_BYTES, Math.ceil(4 * 1024 * 1024 * (4 / 3)));
  });

  it("**trimHistory 的真实口径：字符闸门 40_000 先到，只装得下 20 张图；我们的字节预算 4 张**", () => {
    /*
     * 事实核对（2026-12-06，自己跑代码验的，不靠推算）：
     *   trimHistory 里 `contentWeight(m)` 对每条「1 张图」的消息**恒记 2000**
     *   （`image_url` 块只看块类型，不看 base64 长度），两个限制是
     *     `kept.length >= MAX_HISTORY_MESSAGES(40)` **或** `chars + len > MAX_HISTORY_CHARS(40_000)`，
     *   先到哪个算哪个 → 40_000 / 2000 = **20 条**，也就是 20 张图。
     *   所以「40 条上限先撞」的推测**不对**，先撞的是字符上限，20 张就停。
     *
     *   实测：19 条 → 不裁；20 条 → 不裁；21 条 → 裁 1 条留 20 条；
     *   40 条 → 裁 20 条；41 条 → 裁 21 条。
     *
     * 但无论哪一个先到，**40 张 4MB 图（≈213MB）在旧口径里都一道闸门都不触发**——
     * 它们被当成 80_000 字符，刚好卡在 20 张这个「安静的上限」上。
     * 而我们按真实字节的预算只装 4 张。**所以字节预算必然先于两道上限生效。**
     */
    const imgContent = [{ type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } }];
    const mk = (n: number) => Array.from({ length: n }, () => ({ role: "user", content: imgContent }));

    // ① 旧口径的真实数字（钉住事实，防有人凭印象改）
    assert.equal(limits.MAX_HISTORY_MESSAGES, 40);
    assert.equal(limits.MAX_HISTORY_CHARS, 40_000);
    assert.equal(limits.MAX_HISTORY_CHARS / limits.IMAGE_CHAR_WEIGHT, 20, "40_000 / 2000 = 20 张");
    assert.equal(limits.trimHistory(mk(20)).dropped, 0, "20 条刚好不裁");
    assert.equal(limits.trimHistory(mk(21)).dropped, 1, "第 21 条开始裁");
    assert.equal(limits.trimHistory(mk(40)).dropped, 20, "40 条时只剩 20 条");
    // trimHistory 只回计数、**不进 system**：被它裁掉的图，模型完全不知道
    const t40 = limits.trimHistory(mk(40));
    assert.equal(typeof (t40 as { note?: unknown }).note, "undefined", "trimHistory 没有、也不该有 system 说明");

    // ② 我们的字节预算比它更早、更准：40 张 4MB 图 → 只剩 4 张
    const msgs = Array.from({ length: 40 }, (_, i) => msg("user", 1, 4 * MB, `r${i}`));
    const p = limits.planHistoryImages(msgs, limits.refBytesOf);
    assert.equal(40 - p.droppedImages, 4, "24MB ÷ (4MB×4/3) = 4 张");
    assert.equal(keptRefCount(p.kept), 4, "**实际**也只剩 4 张");
    assert.ok(p.note, "丢的图必须有 system 说明（trimHistory 那边没有）");
    // 而且**丢弃发生在 trimHistory 之前**（消息一条都没少，只是老的摘了图）
    assert.equal(p.kept.length, 40, "字节预算只摘图、不删消息——消息留给后续 trimHistory 判");
  });

  it("contentWeight 仍然按 2000 计（trimHistory 的既有口径，没被我改）", () => {
    assert.equal(limits.IMAGE_CHAR_WEIGHT, 2_000);
    assert.equal(limits.contentWeight({ role: "user", content: "abc" }), 3);
    assert.equal(
      limits.contentWeight({ role: "user", content: [{ type: "image_url" }, { type: "text", text: "12" }] }),
      limits.IMAGE_CHAR_WEIGHT + 2,
    );
  });
});

describe("dataUriBytesOf / 第二轮体积兜底（review B 🔴 新质询 3 + 🟡 新质询 4）", () => {
  const MB = 1024 * 1024;
  /** 数一组消息里**实际还剩**多少个 image_url 块——断言结果，不是账面数 */
  const countBlocks = (msgs: unknown[]): number =>
    msgs.reduce<number>((n, m) => {
      const c = (m as { content?: unknown }).content;
      if (!Array.isArray(c)) return n;
      return n + c.filter((b) => (b as { type?: string } | null)?.type === "image_url").length;
    }, 0);
  /** 这些块在请求体里占多少字节（模拟真实 base64 长度） */
  const blockBytes = (msgs: unknown[]): number =>
    msgs.reduce<number>((n, m) => {
      const c = (m as { content?: unknown }).content;
      if (!Array.isArray(c)) return n;
      return (
        n +
        c.reduce<number>((k, b) => {
          const url = (b as { image_url?: { url?: unknown } } | null)?.image_url?.url;
          return typeof url === "string" ? k + url.length : k;
        }, 0)
      );
    }, 0);

  /** 造一条「已取回」的消息：content 里是 n 个 data URI 块 */
  const restored = (n: number, uriLen: number) => ({
    role: "user",
    content: Array.from({ length: n }, () => ({
      type: "image_url",
      image_url: { url: "data:image/jpeg;base64," + "A".repeat(uriLen) },
    })),
  });

  it("按 data URI 的**实际字符数**算（不乘 4/3）", () => {
    const url = "data:image/jpeg;base64," + "A".repeat(1000);
    const refs = limits.dataUriBytesOf([{ type: "image_url", image_url: { url } }])!;
    assert.equal(refs.length, 1);
    assert.equal(refs[0]!.bytes, url.length);
  });

  it("没有 image_url 块 → undefined", () => {
    assert.equal(limits.dataUriBytesOf("纯文本"), undefined);
    assert.equal(limits.dataUriBytesOf([{ type: "text", text: "x" }]), undefined);
  });

  it("**字节预算的临界值 = 真实长度之和**（不是 ×4/3，🟡 新质询 4）", () => {
    /*
     * 评审 B 实测：3 条各 3000 字符的 data URI，临界预算是 12000 而不是 9000。
     * 修好后必须是 9000：预算给 9000 全留，给 8999 就丢 1 张。
     */
    // `dataUriBytesOf` 返回的是**整个 url 的长度**（含 "data:image/jpeg;base64," 前缀），
    // 所以临界预算要按真实 url 长度算，不能只按 base64 部分
    const urlLen = "data:image/jpeg;base64,".length + 3000;
    const msgs = [restored(1, 3000), restored(1, 3000), restored(1, 3000)];
    const exactly = limits.planHistoryImages(
      msgs as never[],
      (m) => limits.dataUriBytesOf((m as { content: unknown }).content),
      urlLen * 3,
      { strip: "content", bytesAreFinal: true },
    );
    assert.equal(exactly.droppedImages, 0, `${urlLen * 3} 字节刚好装下 3 条，不许因为乘 4/3 而丢`);
    assert.equal(countBlocks(exactly.kept), 3);

    const oneShort = limits.planHistoryImages(
      msgs as never[],
      (m) => limits.dataUriBytesOf((m as { content: unknown }).content),
      urlLen * 3 - 1,
      { strip: "content", bytesAreFinal: true },
    );
    assert.equal(oneShort.droppedImages, 1, "差 1 字节就要丢一张");
    // 反证：如果还按 4/3 换算，`urlLen*3` 这个预算会**丢掉**一些（旧 bug 的行为）
    const stillOverestimating = limits.planHistoryImages(
      msgs as never[],
      (m) => limits.dataUriBytesOf((m as { content: unknown }).content),
      urlLen * 3,
      { strip: "content", bytesAreFinal: false },
    );
    assert.ok(stillOverestimating.droppedImages > 0, "bytesAreFinal=false 时才会多丢（这条证明参数真的起作用）");
  });

  it("**第二轮是真的把 image_url 块删掉**，不是只摘 imageRefs（🔴 新质询 3）", () => {
    /*
     * 评审 B 的实测场景：4 条各 8MB data URI、预算 20MB。
     * 第一版：droppedImages = 3（账面对），但 kept 里 4 条**全部仍带 block** → 端到端照样 413。
     * 这里同时断言账面数和**结果**（实际块数）。
     */
    const uriLen = 8 * MB;
    const msgs = [restored(1, uriLen), restored(1, uriLen), restored(1, uriLen), restored(1, uriLen)];
    const p = limits.planHistoryImages(
      msgs as never[],
      (m) => limits.dataUriBytesOf((m as { content: unknown }).content),
      20 * MB,
      { strip: "content", bytesAreFinal: true },
    );
    assert.ok(p.droppedImages > 0, "账面数必须反映超预算");
    // 🚨 关键断言：actual 结果
    assert.equal(countBlocks(p.kept), 2, "20MB ÷ 8MB = 2 张，kept 里必须真的只剩 2 个块");
    assert.ok(blockBytes(p.kept) <= 20 * MB, "实际体积必须落回预算内");
    // text 块不能被连带删掉
    const withText = limits.planHistoryImages(
      [{ role: "user", content: [{ type: "text", text: "看图" }, { type: "image_url", image_url: { url: "x".repeat(30 * MB) } }] }, restored(1, 1000)] as never[],
      (m) => limits.dataUriBytesOf((m as { content: unknown }).content),
      1 * MB,
      { strip: "content", bytesAreFinal: true },
    );
    assert.ok(
      (withText.kept[0] as { content: { type: string }[] }).content.some((b) => b.type === "text"),
      "只摘 image_url，text 块要留着",
    );
  });

  it("`strip: \"refs\"` 模式下不动 content（第一轮语义没被我改坏）", () => {
    const msgs = [
      { role: "user", content: "旧", imageRefs: [{ key: "a", bytes: 10 * MB }] },
      { role: "user", content: "新", imageRefs: [{ key: "b", bytes: 10 * MB }] },
    ];
    const p = limits.planHistoryImages(msgs, limits.refBytesOf, 15 * MB);
    assert.equal(p.droppedImages, 1);
    assert.equal((p.kept[0] as { imageRefs?: unknown }).imageRefs, undefined, "摘掉 imageRefs");
    assert.equal((p.kept[0] as { content: string }).content, "旧", "文字一个字都不碰");
  });

  /* ------------------------- 端到端三场景 ------------------------- */

  /**
   * 模拟 route 的真实两轮链：
   *   第一轮（refs.bytes，strip:"refs"）→ 取回成 content 里的 data URI → 第二轮（真实长度，strip:"content"）
   *
   * 这是评审 B 复验会跑的三条，钉成测试，断言的是**最终实际发出去几块 / 多少字节**。
   */
  function runPipeline(rawRefs: Array<{ bytes?: number }>, uriLen: number) {
    const msgs = rawRefs.map((r, i) => ({ role: "user", content: `第${i}条`, imageRefs: [{ key: `k${i}`, ...r }] }));
    const p1 = limits.planHistoryImages(msgs, limits.refBytesOf, undefined, { strip: "refs" });
    // 取回：refs → content 里的 data URI
    const restoredMsgs = p1.kept.map((m) => {
      const refs = (m as { imageRefs?: unknown[] }).imageRefs;
      if (!Array.isArray(refs) || refs.length === 0) return m;
      const blocks: unknown[] = [];
      if (typeof (m as { content?: unknown }).content === "string") {
        blocks.push({ type: "text", text: (m as { content: string }).content });
      }
      for (const _ of refs) blocks.push({ type: "image_url", image_url: { url: "data:image/jpeg;base64," + "A".repeat(uriLen) } });
      const next = { ...(m as object), content: blocks } as Record<string, unknown>;
      delete next.imageRefs;
      return next;
    });
    const p2 = limits.planHistoryImages(
      restoredMsgs as never[],
      (m) => limits.dataUriBytesOf((m as { content: unknown }).content),
      undefined,
      { strip: "content", bytesAreFinal: true },
    );
    return {
      dropped1: p1.droppedImages,
      dropped2: p2.droppedImages,
      blocks: countBlocks(p2.kept),
      bytes: blockBytes(p2.kept),
    };
  }

  const URI4MB = Math.round(4 * MB * (4 / 3));

  it("场景1：**bytes 缺失** 80 张 → 第二轮兜住，≤4 张且 <30MB", () => {
    const r = runPipeline(Array.from({ length: 80 }, () => ({})), URI4MB);
    assert.equal(r.dropped1, 0, "第一轮按 0 算，不丢");
    assert.ok(r.dropped2 > 0, "第二轮必须动手");
    assert.ok(r.blocks <= 4, `实际带出 ${r.blocks} 张，必须 ≤4`);
    assert.ok(r.bytes < limits.FORWARD_MAX_BODY_BYTES, "必须小于 forward 的 30MB 闸门，否则 413");
    assert.ok(r.bytes <= limits.HISTORY_IMAGE_BYTES_BUDGET);
  });

  it("场景2：**bytes 谎报 1KB** 20 张 → 第二轮兜住，≤4 张且 <30MB", () => {
    const r = runPipeline(Array.from({ length: 20 }, () => ({ bytes: 1024 })), URI4MB);
    assert.equal(r.dropped1, 0);
    assert.ok(r.dropped2 > 0);
    assert.ok(r.blocks <= 4, `实际带出 ${r.blocks} 张，必须 ≤4`);
    assert.ok(r.bytes < limits.FORWARD_MAX_BODY_BYTES);
  });

  it("场景3：**bytes 正确** 12 张 4MB → 仍是 4 张 / 21.33MB（正常路径没被修坏）", () => {
    const r = runPipeline(Array.from({ length: 12 }, () => ({ bytes: 4 * MB })), URI4MB);
    assert.equal(r.blocks, 4, "24MB ÷ 5.33MB = 4 张");
    assert.equal(r.dropped2, 0, "第一轮已经砍够，第二轮不该再动手");
    // 21.33MB ± 容差（data URI 长度取整）
    assert.ok(Math.abs(r.bytes - 21.33 * MB) < 0.1 * MB, `实际 ${(r.bytes / MB).toFixed(2)}MB`);
    assert.ok(r.bytes < limits.FORWARD_MAX_BODY_BYTES);
  });
});

describe("historyImagesMissingNote / appendSystemNote", () => {
  it("missing 为 0 → 不加说明；> 0 → 带「发过 N 张、M 张取不到」", () => {
    assert.equal(limits.historyImagesMissingNote(3, 0), null);
    assert.equal(limits.historyImagesMissingNote(0, 1), null);
    const note = limits.historyImagesMissingNote(3, 1)!;
    assert.match(note, /3 张/);
    assert.match(note, /1 张暂时取不到/);
  });

  it("appendSystemNote：已有 system 就追加到末尾，不新插一条", () => {
    const msgs = [{ role: "system", content: "原始" }, { role: "user", content: "问" }];
    const out = limits.appendSystemNote(msgs, "补充") as Array<{ role: string; content: string }>;
    assert.equal(out.length, 2);
    assert.equal(out[0]!.content, "原始\n\n补充");
    // 入参没被改
    assert.equal((msgs[0] as { content: string }).content, "原始");
  });

  it("appendSystemNote：没有 system 就新插一条在最前；note 为空时原样返回", () => {
    const msgs = [{ role: "user", content: "问" }];
    const out = limits.appendSystemNote(msgs, "补充") as Array<{ role: string; content: string }>;
    assert.equal(out[0]!.role, "system");
    assert.equal(out[0]!.content, "补充");
    assert.equal(limits.appendSystemNote(msgs, null), msgs);
    assert.equal(limits.appendSystemNote(msgs, "  "), msgs);
  });
});

/* ================================================================== */
/* 五、api/chat/r2Images.ts                                           */
/* ================================================================== */

describe("decodeDataUri / dataUrisOf", () => {
  it("拆出 mime 和字节；字节和原串一致", () => {
    const d = r2Images.decodeDataUri(dataUri("image/png", "hi"))!;
    assert.equal(d.mime, "image/png");
    assert.equal(Buffer.from(d.bytes).toString("utf8"), "hi");
  });

  it("不是 data: / 不是 base64 / 非图片 / 空内容 → null（这一张当失败）", () => {
    for (const bad of ["https://x/y.jpg", "data:image/png,abc", "data:text/plain;base64,aGk=", "data:image/png;base64,", ""]) {
      assert.equal(r2Images.decodeDataUri(bad), null, bad);
    }
  });

  it("dataUrisOf 只取 image_url 块里的 data URI，顺序不变", () => {
    const c = [
      { type: "text", text: "看图" },
      { type: "image_url", image_url: { url: "data:image/png;base64,QQ==" } },
      { type: "image_url", image_url: { url: "https://evil/x.png" } },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,Qg==" } },
    ];
    assert.deepEqual(r2Images.dataUrisOf(c), ["data:image/png;base64,QQ==", "data:image/jpeg;base64,Qg=="]);
    assert.deepEqual(r2Images.dataUrisOf("纯文本"), []);
  });
});

describe("uploadTurnImages：上传失败绝不能让回答也挂掉", () => {
  it("没有图 → 什么都不做，也不算降级", async () => {
    const r = await r2Images.uploadTurnImages(7, 12, []);
    assert.deepEqual(r, { refs: [], failed: 0, degraded: null, intended: 0 });
    assert.equal(ctl().calls.length, 0);
  });

  it("R2 没配置 → 不降级、不上传（功能没开，不是「图没存上」）", async () => {
    ctl().r2.configured = false;
    const r = await r2Images.uploadTurnImages(7, 12, [dataUri("image/png", "hi")]);
    assert.equal(r.degraded, null);
    assert.deepEqual(r.refs, []);
    assert.equal(r.intended, 1);
    assert.equal(ctl().calls.length, 0);
  });

  it("全部成功 → refs 有序，带上真实字节数", async () => {
    const r = await r2Images.uploadTurnImages(7, 12, [dataUri("image/png", "ab"), dataUri("image/jpeg", "cde")]);
    assert.equal(r.degraded, null);
    assert.equal(r.failed, 0);
    assert.deepEqual(r.refs.map((x) => [x.mime, x.bytes]), [["image/png", 2], ["image/jpeg", 3]]);
    assert.ok(r.refs.every((x) => x.key.startsWith("u7/c12/")));
    // 传给 R2 的是会话里的 userId / 这一轮的 chatId（c0 的情况见下）
    assert.deepEqual(ctl().calls[0], { fn: "putImage", userId: 7, chatId: 12, mime: "image/png", size: 2 });
  });

  it("第一轮（chatId=0）→ 中间段 c0，不报错", async () => {
    const r = await r2Images.uploadTurnImages(7, 0, [dataUri("image/png", "x")]);
    assert.equal(r.refs.length, 1);
    assert.equal(r.refs[0]!.key.split("/")[1], "c0");
  });

  it("**单张失败 → 其它张照传**，整体标降级 upload-failed，**不抛**", async () => {
    ctl().r2.putFailures = { 0: true }; // 第 0 张失败
    const r = await r2Images.uploadTurnImages(7, 12, [
      dataUri("image/png", "a"),
      dataUri("image/png", "b"),
    ]);
    assert.equal(r.refs.length, 1, "成功的那张必须留下");
    assert.equal(r.failed, 1);
    assert.equal(r.degraded, "upload-failed");
  });

  it("全部失败 → 空 refs + 降级，**不抛**（调用方照常回答）", async () => {
    ctl().r2.putFailures = { 0: true, 1: true };
    const r = await r2Images.uploadTurnImages(7, 12, [dataUri("image/png", "a"), dataUri("image/png", "b")]);
    assert.deepEqual(r.refs, []);
    assert.equal(r.degraded, "upload-failed");
  });

  it("data URI 解不出来 → 记为失败，不影响其它张", async () => {
    const r = await r2Images.uploadTurnImages(7, 12, ["data:image/png;base64,", dataUri("image/png", "ok")]);
    assert.equal(r.refs.length, 1);
    assert.equal(r.failed, 1);
  });

  it("读配置抛错也不抛（当没配置处理）", async () => {
    ctl().r2.configuredThrow = "settings down";
    const r = await r2Images.uploadTurnImages(7, 12, [dataUri("image/png", "x")]);
    assert.deepEqual(r.refs, []);
    assert.equal(r.degraded, null);
  });
});

describe("restoreHistoryImages：只有 key 的历史图从 R2 取回", () => {
  const UUID = "0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d";
  /**
   * 造一条**形状合法且属于用户 7** 的引用。
   *
   * 新加的归属 / 形状校验（review A 🔴-1 / 🟡-3）会让 `u7/c1/a.png` 这种假 key
   * 直接被拒，所以测试数据必须用生成侧的真实形状（uuid + 白名单扩展名）。
   */
  /**
   * 用 uuid 的**末位**区分不同文件，保持整串形状合法：
   * `0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d` → `...5c6e` / `...5c6f`。
   */
  const ref = (name = "a") => {
    const n = name.charCodeAt(0) % 16;
    const tail = UUID.slice(0, 35) + "0123456789abcdef"[n];
    return { key: `u7/c1/${tail}.png`, mime: "image/png", bytes: 2 };
  };

  it("user 消息的 imageRefs → 拼成 [text, image_url,...]，并摘掉 imageRefs", async () => {
    ctl().r2.objects[ref("A").key] = { bytes: bytesOf("A"), mime: "image/png" };
    ctl().r2.objects[ref("B").key] = { bytes: bytesOf("B"), mime: "image/png" };
    const msgs = [{ role: "user", content: "看图", imageRefs: [ref("A"), ref("B")] }];
    const r = await r2Images.restoreHistoryImages(msgs, () => 0, 7);

    assert.equal(r.restored, 2);
    assert.equal(r.missing, 0);
    const content = (r.messages[0] as { content: unknown[] }).content;
    assert.deepEqual(content, [
      { type: "text", text: "看图" },
      { type: "image_url", image_url: { url: dataUri("image/png", "A") } },
      { type: "image_url", image_url: { url: dataUri("image/png", "B") } },
    ]);
    assert.equal((r.messages[0] as { imageRefs?: unknown }).imageRefs, undefined);
    // 入参没被改脏
    assert.ok((msgs[0] as { imageRefs?: unknown }).imageRefs);
  });

  it("content 里已经有图（这一轮刚发的）→ 跳过取回", async () => {
    const msgs = [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:x" } }], imageRefs: [ref("k")] }];
    const r = await r2Images.restoreHistoryImages(msgs, () => 1, 7);
    assert.equal(r.attempted, 0);
    assert.equal(ctl().calls.length, 0);
    assert.equal(r.messages, msgs);
  });

  it("**取不到的那张跳过**，其它的照常拼，缺失数交给 system 说明", async () => {
    ctl().r2.objects[ref("ok").key] = { bytes: bytesOf("OK"), mime: "image/png" };
    // gone 那张不在假 R2 里 → getImage 返回 null
    const msgs = [{ role: "user", content: "", imageRefs: [ref("gone"), ref("ok")] }];
    const r = await r2Images.restoreHistoryImages(msgs, () => 0, 7);
    assert.equal(r.attempted, 2);
    assert.equal(r.restored, 1);
    assert.equal(r.missing, 1);
    // 空文字不塞空 text 块（上游对 [{type:"text",text:""}] 未必友好）
    assert.deepEqual((r.messages[0] as { content: unknown[] }).content, [
      { type: "image_url", image_url: { url: dataUri("image/png", "OK") } },
    ]);
  });

  it("一张都取不到 → 消息原样返回（不制造空数组）", async () => {
    const msgs = [{ role: "user", content: "问", imageRefs: [ref("gone")] }];
    const r = await r2Images.restoreHistoryImages(msgs, () => 0, 7);
    assert.equal(r.messages, msgs);
    assert.equal(r.missing, 1);
    assert.equal(r.restored, 0);
  });

  it("assistant 上的 imageRefs 不处理；坏条目直接忽略", async () => {
    const msgs = [{ role: "assistant", content: "答", imageRefs: [ref("k")] }];
    const r = await r2Images.restoreHistoryImages(msgs, () => 0, 7);
    assert.equal(r.attempted, 0);
    const r2 = await r2Images.restoreHistoryImages(
      [{ role: "user", content: "q", imageRefs: [{ nope: 1 }, ref("x")] }],
      () => 0,
      7,
    );
    assert.equal(r2.attempted, 1, "只认有 key 的条目");
  });

  it("getImage 抛错 → 当「取不到」处理，不影响其它张", async () => {
    ctl().r2.getThrow = "boom";
    const r = await r2Images.restoreHistoryImages(
      [{ role: "user", content: "q", imageRefs: [ref("x")] }],
      () => 0,
      7,
    );
    assert.equal(r.missing, 1);
  });
});

/* ================================================================== */
/* 六、route.ts 源码接线契约（评审 C 的 Q2：响应头零覆盖）              */
/* ================================================================== */

/**
 * 这一组**不跑逻辑、只读源码**，照 `tests/api-chat-guard.test.ts:599-660` 的路子。
 *
 * ## 为什么必须有（评审 C 的 Q2，🔴）
 *
 * 前面那些用例测的是 `uploadTurnImages()` 的**返回值**（`degraded: "upload-failed"`），
 * 但**没人测 route 把它变成响应头**。`grep` 证明过：`x-chat-images-degraded` 在
 * `tests/` 里零命中（除了这个文件自己）。
 *
 * 后果：删掉 `outHeaders.set("x-chat-images-degraded", ...)` 那一行，
 * 或者把 `res.ok` 写成 `!res.ok`，**全部测试照样绿**——
 * 线上用户永远看不到「这一轮的图没存上」，图就静默丢了。
 * 这种「看起来覆盖了、其实没覆盖」正是项目最痛的一类问题。
 *
 * 这里钉住三件事：响应头在 return 之前、上传与 forward 并行、图预算在 trimHistory 之前。
 */
describe("route.ts 源码接线（review C Q2）", () => {
  const routeSrc = readFileSync(
    new URL("../src/app/api/chat/route.ts", import.meta.url),
    "utf8",
  );

  /** 某段代码在源码里的位置；找不到直接失败（比 indexOf 返 -1 更能说明问题） */
  function pos(needle: string): number {
    const i = routeSrc.indexOf(needle);
    assert.ok(i >= 0, `route.ts 里找不到：${needle}`);
    return i;
  }

  it("x-chat-images-degraded 的 set() 必须在 return new Response(...) 之前", () => {
    const iSet = pos('outHeaders.set("x-chat-images-degraded"');
    const iReturn = pos("return new Response(res.body");
    assert.ok(iSet < iReturn, "响应头必须在返回响应之前设置，否则浏览器永远收不到");

    // 还要守住 gate：只在 res.ok 时才带（上游报错时这一轮本来就没落库，
    // 这时再叠一句「图没存上」只是噪音）。
    // 判的是**代码行**，不看注释——注释里提到 `!res.ok` 是正常的。
    const codeLines = routeSrc
      .split("\n")
      .filter((l) => {
        const t = l.trim();
        return !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
      })
      .join("\n");
    assert.match(
      codeLines,
      /if \(res\.ok && uploadedImages\.degraded\)/,
      "必须是 `res.ok && ...`，不能写成 `!res.ok` 或去掉 gate",
    );
    // 值来自上传结果，不是写死的常量（否则「什么时候降级」完全脱钩）
    assert.match(codeLines, /set\("x-chat-images-degraded", uploadedImages\.degraded\)/);
  });

  it("uploadTurnImages( 必须在 await forward( 之前且**不 await**（证明是并行不是串行）", () => {
    const iUpload = pos("const uploadImagesPromise = uploadTurnImages(");
    const iForward = pos("await forward(");
    assert.ok(iUpload < iForward, "上传要在 forward 之前启动，才能和它并行");

    // 启动那一刻**绝不能 await**：串行的话 R2 的几百毫秒会整个加在首字节前面
    assert.match(routeSrc, /const uploadImagesPromise = uploadTurnImages\(/, "必须是「先拿 Promise」的写法");
    assert.doesNotMatch(
      routeSrc,
      /const uploadImagesPromise = await uploadTurnImages\(/,
      "启动上传时不许 await（那样就退化成串行）",
    );
    // 结果确实被等过（否则落库和响应头会读到空结果）。
    // 联网分支有多个 break 出口，这里只要求「至少一处 Promise.all 同时等 forward 和上传」。
    assert.match(routeSrc, /Promise\.all\(\[[\s\S]{0,400}?uploadImagesPromise,[\s\S]{0,40}?\]\)/, "普通分支必须并行等");

    // 上传结果最终交给了落库（images 列）和响应头，两个都不能漏
    assert.match(routeSrc, /images: uploadedImages\.refs\.length > 0 \? uploadedImages\.refs : undefined/);
  });

  it("planHistoryImages( / restoreHistoryImages( 必须在 trimHistory( 之前（否则 system 说明会被裁掉）", () => {
    const iPlan1 = pos("const historyPlan = planHistoryImages(");
    const iRestore = pos("await restoreHistoryImages(");
    const iPlan2 = pos("const afterRestorePlan = planHistoryImages(");
    const iTrim = pos("const trimmed = trimHistory(withSystem)");
    assert.ok(iPlan1 < iRestore, "第一轮预算在取图之前（不取字节就能算出要丢哪些）");
    assert.ok(iRestore < iPlan2, "第二轮体积兜底在取图之后（按真实 data URI 长度算）");
    assert.ok(iPlan2 < iTrim, "图预算必须在 trimHistory 之前：system 说明要先写进去才不会被裁");

    // 说明确实并进了 system，而不是只记日志
    assert.match(routeSrc, /appendSystemNote\(\s*injectDefaultSystemPrompt\(/);
  });

  it("传的是**字节**预算，不是老版的固定权重（防回退）", () => {
    const codeLines = routeSrc
      .split("\n")
      .filter((l) => {
        const t = l.trim();
        return !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
      })
      .join("\n");
    // 老的 `planHistoryImages(msgs, IMAGE_CHAR_WEIGHT, ...)` 写法必须不存在了
    assert.doesNotMatch(codeLines, /planHistoryImages\([^)]*IMAGE_CHAR_WEIGHT/, "不许再按固定字符权重估体积");
    assert.doesNotMatch(codeLines, /HISTORY_IMAGE_CHAR_BUDGET/, "旧常量已经删了，不许复活");
    // 第一轮的取值函数读 refs 自带的真实字节
    assert.match(codeLines, /refBytesOf|imageRefsOf/);
    // 第二轮按 data URI 实测
    assert.match(codeLines, /dataUriBytesOf\(/);
  });
});

/* ================================================================== */
/* 七、🔴-1：/api/chat 的 imageRefs 归属（评审 A 实测可越权的那条）      */
/* ================================================================== */

/**
 * 背景：`/api/img` 有严格的归属校验，但**同一条数据走的追问这条路**原来没有——
 * `restoreHistoryImages()` 直接拿请求体里的 key 去 `getImage()`。
 * 登录用户 1 只要发 `imageRefs:[{key:"u12/..."}]`，别人的图就被取回来拼进
 * **他自己的**上游上下文，还能当 key 存在性探测器。
 *
 * 这一组把两条入口都钉住：越权 key **一个字节都不许取**，而且不能进上游。
 */
describe("restoreHistoryImages：key 归属（review A 🔴-1）", () => {
  const OWNER = 1;
  const foreign = "u12/c5/0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.jpg";
  const mine = "u1/c5/0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.jpg";

  it("**别人的 key 被静默丢弃：getImage 一次都不调、字节不进上游**", async () => {
    // 让「别人的图」在假 R2 里真的存在——如果校验失效，它会原样取回来
    ctl().r2.objects[foreign] = { bytes: bytesOf(`BYTES-OF:${foreign}`), mime: "image/jpeg" };
    const msgs = [{ role: "user", content: "看图", imageRefs: [{ key: foreign, mime: "image/jpeg", bytes: 99 }] }];

    const r = await r2Images.restoreHistoryImages(msgs, () => 0, OWNER);

    // ① 根本没请求 R2（不只是「取回来又丢掉」——那也泄漏了存在性 / 流量）
    assert.deepEqual(ctl().calls, [], "越权 key 不许产生任何 getImage 调用");
    // ② 消息原样返回，没有拼进任何 image_url
    assert.equal(r.attempted, 0);
    assert.equal(r.restored, 0);
    assert.deepEqual((r.messages[0] as { content: unknown }).content, "看图");
  });

  it("自己的 key 和别人的 key 混在一起：只取自己的那张", async () => {
    ctl().r2.objects[foreign] = { bytes: bytesOf("SECRET"), mime: "image/jpeg" };
    ctl().r2.objects[mine] = { bytes: bytesOf("MINE"), mime: "image/jpeg" };
    const msgs = [
      { role: "user", content: "q", imageRefs: [{ key: foreign }, { key: mine }] },
    ];
    const r = await r2Images.restoreHistoryImages(msgs, () => 0, OWNER);

    assert.equal(r.attempted, 1, "只把属于自己的那张算进任务");
    assert.equal(r.restored, 1);
    // 取回来的内容只能是自己的字节
    const blocks = (r.messages[0] as { content: unknown[] }).content;
    const urls = blocks
      .filter((b) => (b as { type?: string }).type === "image_url")
      .map((b) => (b as { image_url: { url: string } }).image_url.url);
    assert.equal(urls.length, 1);
    assert.equal(Buffer.from(urls[0]!.split(",")[1]!, "base64").toString("utf8"), "MINE");
    assert.ok(!urls[0]!.includes("U0VDUkVU"), "别人的字节绝不能出现在 data URI 里（U0VDUkVU = SECRET）");
  });

  it("形状不对的 key 一律拒绝：`..` 穿越 / `%` / `//` / 反斜杠 / 缺 uuid / 错扩展名", async () => {
    const bad = [
      "u1/../u12/c5/0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.jpg", // 前缀看起来对，实际落到 u12
      "u1%2F..%2Fu12/c5/0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.jpg",
      "u1//c5/0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.jpg",
      "u1\\c5\\0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.jpg",
      "u1/c5/not-a-uuid.jpg",
      "u1/c5/0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.svg", // 白名单外的扩展名
      "u1/c5/0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.exe",
      "u1/", // 只有前缀
      "u", // 什么都没有
      "", // 空串
    ];
    for (const key of bad) {
      ctl().reset();
      ctl().r2.objects[key] = { bytes: bytesOf("X"), mime: "image/jpeg" };
      const r = await r2Images.restoreHistoryImages(
        [{ role: "user", content: "q", imageRefs: [{ key }] }],
        () => 0,
        1,
      );
      assert.equal(r.attempted, 0, `key ${JSON.stringify(key)} 必须被拒绝`);
      assert.deepEqual(ctl().calls, [], `key ${key} 不许产生 R2 请求`);
    }
  });

  it("合法形状且属于自己 → 正常取回（防止校验写死把正常路径也挡了）", async () => {
    ctl().r2.objects[mine] = { bytes: bytesOf("OK"), mime: "image/jpeg" };
    const r = await r2Images.restoreHistoryImages(
      [{ role: "user", content: "看图", imageRefs: [{ key: mine }] }],
      () => 0,
      OWNER,
    );
    assert.equal(r.restored, 1);
    assert.deepEqual(ctl().calls.map((c) => (c as { fn: string }).fn), ["getImage"]);
  });

  it("isOwnImageKey：user id 是整体比较，u1 不会匹配 u12", () => {
    assert.equal(r2Images.isOwnImageKey(mine, 1), true);
    assert.equal(r2Images.isOwnImageKey(mine, 12), false);
    assert.equal(r2Images.isOwnImageKey(foreign, 12), true);
    assert.equal(r2Images.isOwnImageKey(foreign, 1), false);
  });
});

describe("GET /api/img/[...key]：key 形状（review A 🟡-3）", () => {
  const UUID = "0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d";

  it("**`u1%2F..%2Fu12` 这条越权路径必须 404**（评审 A 用 next 的路由匹配复现过）", async () => {
    // 真实场景：catch-all 的 segs 是**已解码**的，所以这里模拟解码后的结果
    const segs = ["u1/../u12", "c5", "secret.jpg"];
    ctl().r2.objects["u1/../u12/c5/secret.jpg"] = { bytes: bytesOf("SECRET"), mime: "image/jpeg" };
    ctl().r2.objects[`u12/c5/${UUID}.jpg`] = { bytes: bytesOf("SECRET"), mime: "image/jpeg" };

    const { req, ctx } = imgReq(segs);
    const res = await imgRoute.GET(req, ctx);
    assert.equal(res.status, 404, "`..` 穿越必须被形状校验拦下");
    assert.deepEqual(ctl().calls, [], "一个 R2 请求都不许发");
  });

  it("`..` / `%` / `//` / 反斜杠 / 缺 uuid / 错扩展名 一律 404", async () => {
    const bad = [
      ["u1", "..", "u12", "c5", "secret.jpg"],
      ["u1/%2e%2e/u12/c5/secret.jpg"],
      ["u1", "", "c5", "secret.jpg"],
      ["u1\\c5\\" + UUID + ".jpg"],
      ["u1/c5/not-a-uuid.jpg"],
      ["u1/c5/" + UUID + ".svg"],
      ["u1/c5/" + UUID + ".jpg.exe"],
      ["u1/"],
      ["u1"],
    ];
    for (const segs of bad) {
      const { req, ctx } = imgReq(segs);
      const res = await imgRoute.GET(req, ctx);
      assert.equal(res.status, 404, `${JSON.stringify(segs)} 必须 404`);
    }
    assert.deepEqual(ctl().calls, [], "形状不对的 key 一个请求都不许发");
  });

  it("形状合法的 key 照常 200（没有把正常路径挡掉）", async () => {
    const key = `u7/c12/${UUID}.jpg`;
    ctl().r2.objects[key] = { bytes: bytesOf("ok"), mime: "image/jpeg" };
    const { req, ctx } = imgReq(key.split("/"));
    const res = await imgRoute.GET(req, ctx);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/jpeg");
  });
});

describe("HEAD /api/img：与 GET 行为一致，只是不带 body（review A 🟡-4）", () => {
  const UUID = "0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d";
  const key = `u7/c12/${UUID}.jpg`;

  it("存在 → 200 + 同样的头，body 为空", async () => {
    ctl().r2.objects[key] = { bytes: bytesOf("ok-bytes"), mime: "image/jpeg" };
    const { req, ctx } = imgReq(key.split("/"));
    const getRes = await imgRoute.GET(req, ctx);
    const headRes = await imgRoute.HEAD(req, ctx);

    assert.equal(headRes.status, 200);
    assert.equal(headRes.status, getRes.status);
    // 缓存层要看的就是这些头，必须和 GET 一致
    assert.equal(headRes.headers.get("cache-control"), getRes.headers.get("cache-control"));
    assert.equal(headRes.headers.get("content-type"), getRes.headers.get("content-type"));
    assert.equal(headRes.headers.get("etag"), getRes.headers.get("etag"));
    // 不带 body
    assert.equal(await headRes.text(), "");
  });

  it("不存在 / 越权 → 404（与 GET 同一状态码，不是 405）", async () => {
    const a = imgReq(`u7/c12/${UUID}.jpg`.split("/"));
    assert.equal((await imgRoute.HEAD(a.req, a.ctx)).status, 404);
    const b = imgReq(`u9/c12/${UUID}.jpg`.split("/"));
    assert.equal((await imgRoute.HEAD(b.req, b.ctx)).status, 404);
    const c = imgReq(["u7", "..", "u9", "c12", UUID + ".jpg"]);
    assert.equal((await imgRoute.HEAD(c.req, c.ctx)).status, 404);
  });

  it("未登录 → 401（和 GET 一样先认人）", async () => {
    ctl().user = null;
    const { req, ctx } = imgReq(key.split("/"));
    assert.equal((await imgRoute.HEAD(req, ctx)).status, 401);
  });

  it("OPTIONS 仍然 405，allow 里列出 GET, HEAD", () => {
    const res = imgRoute.OPTIONS();
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "GET, HEAD");
  });
});

/* ================================================================== */
/* 八、裁剪说明进 system（2026-12-06 用户拍板）                          */
/* ================================================================== */

/**
 * `trimHistory` 裁掉的消息原来**只告诉用户**（响应头 `x-chat-truncated`），
 * 模型自己不知道——它会以为「用户就说了这些」，于是对更早的内容胡编。
 * 用户拍板：加进 system。
 *
 * 这一组钉住三件事：有裁才说、条数对、**永远只有一条 system**（含数组型 content）。
 */
describe("trimHistoryNote / appendSystemNoteInPlace：裁剪说明进 system", () => {
  it("trimHistoryNote：dropped > 0 才有内容，带正确条数", () => {
    assert.equal(limits.trimHistoryNote(0), null, "没裁就一个字节都不加");
    assert.equal(limits.trimHistoryNote(-1), null);
    const note = limits.trimHistoryNote(7)!;
    assert.match(note, /更早的 7 条对话/);
    // 措辞必须通用：这条对所有长对话生效，不能写成「图片被裁」
    assert.doesNotMatch(note, /图片|图被|image/i);
    // 要明确要求模型别猜
    assert.match(note, /看不到|不要猜/);
  });

  it("dropped === 0：system 原封不动（同一个引用，不加噪音）", () => {
    const msgs = [{ role: "system", content: "原始指令" }, { role: "user", content: "问" }];
    const out = limits.appendSystemNoteInPlace(msgs, limits.trimHistoryNote(0));
    assert.equal(out, msgs, "没裁时必须是同一个数组引用");
  });

  it("string 形态：追加到已有 system 末尾，**不新增 system**，且不改入参", () => {
    const msgs = [{ role: "system", content: "原始指令" }, { role: "user", content: "问" }];
    const out = limits.appendSystemNoteInPlace(msgs, "补充一句") as Array<{ role: string; content: string }>;
    assert.equal(out.length, 2, "不许新增消息");
    assert.equal(out.filter((m) => m.role === "system").length, 1, "只能有一条 system");
    assert.equal(out[0]!.content, "原始指令\n\n补充一句");
    // 入参没被就地改（trimHistory 返回的是原对象引用，改了会污染调用方）
    assert.equal((msgs[0] as { content: string }).content, "原始指令");
    assert.notEqual(out[0], msgs[0], "必须是新对象");
  });

  it("**数组型 content**：追加一个 text 块，原人格一个字都不能丢", () => {
    const msgs = [{ role: "system", content: [{ type: "text", text: "原人格" }] }, { role: "user", content: "问" }];
    const out = limits.appendSystemNoteInPlace(msgs, "补充一句") as Array<{ role: string; content: unknown }>;
    assert.equal(out.length, 2, "不许新增 system");
    const c = out[0]!.content as Array<{ type: string; text?: string }>;
    assert.ok(Array.isArray(c), "数组形态必须还是数组");
    assert.equal(c.length, 2);
    assert.deepEqual(c[0], { type: "text", text: "原人格" }, "原人格不能被吞掉");
    assert.deepEqual(c[1], { type: "text", text: "补充一句" });
    // 入参没被改
    assert.equal((msgs[0] as { content: unknown[] }).content.length, 1);
  });

  it("和图片 note 同时存在：两条说明都在、仍然只有一条 system", () => {
    // 模拟 route 的真实顺序：imageNotes 先并进 system（trimHistory 之前），
    // 裁剪说明再并（trimHistory 之后）
    const withImageNote = limits.appendSystemNote(
      [{ role: "system", content: "原始" }, { role: "user", content: "问" }],
      "更早的 3 张图没有随本次请求发送",
    );
    // trimHistory 之后（这里直接模拟系统在最前）
    const out = limits.appendSystemNoteInPlace(withImageNote, limits.trimHistoryNote(5)) as Array<{
      role: string;
      content: string;
    }>;
    assert.equal(out.length, 2);
    assert.equal(out.filter((m) => m.role === "system").length, 1);
    assert.match(out[0]!.content, /原始/);
    assert.match(out[0]!.content, /更早的 3 张图/, "图片说明还在");
    assert.match(out[0]!.content, /更早的 5 条对话/, "裁剪说明也在");
  });

  it("没有 system 时新插一条在最前（防御性分支，不丢说明）", () => {
    const out = limits.appendSystemNoteInPlace([{ role: "user", content: "问" }], "补充") as Array<{
      role: string;
    }>;
    assert.equal(out[0]!.role, "system");
    assert.equal(out.length, 2);
  });
});

describe("route.ts：裁剪说明接线的源码契约", () => {
  const routeSrc = readFileSync(new URL("../src/app/api/chat/route.ts", import.meta.url), "utf8");

  it("appendSystemNoteInPlace 在 trimHistory **之后**，且传的是 droppedCount", () => {
    const iTrim = routeSrc.indexOf("const trimmed = trimHistory(withSystem)");
    const iAfter = routeSrc.indexOf("appendSystemNoteInPlace(trimmed.messages");
    const iDropped = routeSrc.indexOf("const droppedCount = trimmed.dropped");
    assert.ok(iTrim >= 0 && iAfter >= 0, "两处调用都要在");
    assert.ok(iDropped > iTrim && iDropped < iAfter, "先拿到 dropped，再并进 system");
    assert.ok(iTrim < iAfter, "必须在 trimHistory 之后（说明的文本依赖 dropped）");
    assert.match(routeSrc, /appendSystemNoteInPlace\(trimmed\.messages, trimHistoryNote\(droppedCount\)\)/);
  });

  it("**之后替换而不是追加**：不许出现往 trimmed.messages 尾巴塞 system 的写法", () => {
    const codeLines = routeSrc
      .split("\n")
      .filter((l) => {
        const t = l.trim();
        return !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
      })
      .join("\n");
    // 「追加到末尾」的典型写法一个都不许有
    assert.doesNotMatch(codeLines, /\[\s*\.\.\.trimmed\.messages\s*,\s*\{\s*role:\s*"system"/);
    assert.doesNotMatch(codeLines, /trimmed\.messages\.push\(/);
    // 2026-12-15 裁剪停用后，`appendSystemNoteInPlace` 那一行被注释掉了
    // （裁剪不跑就没有 dropped 要说明）。恢复裁剪时把下面这行加回来。
    // assert.match(codeLines, /appendSystemNoteInPlace\(/);
    assert.doesNotMatch(codeLines, /appendSystemNoteInPlace\(/);
  });

  it("转发和快照用的是 afterTrim（system 已带说明的那份），不是 trimmed.messages", () => {
    const codeLines = routeSrc
      .split("\n")
      .filter((l) => {
        const t = l.trim();
        return !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
      })
      .join("\n");
    assert.match(codeLines, /let loopMessages = afterTrim;/, "发给上游的必须是带说明的那份");
    assert.match(codeLines, /snapshotOf\(checked\.model, afterTrim\)/, "快照要和上游实际收到的一致");
    assert.doesNotMatch(codeLines, /loopMessages = trimmed\.messages/, "不许绕过 afterTrim");
    assert.doesNotMatch(codeLines, /snapshotOf\(checked\.model, trimmed\.messages\)/);
  });
});
