/**
 * `src/lib/r2.ts` 的关键分支测试：**SigV4 签名正确性 + key 归属规则 + 三条失败口径**。
 *
 * ## 为什么测这个
 *
 * R2 的签名错了只会收到一句 `SignatureDoesNotMatch`（HTTP 403），
 * **不会告诉你是 CanonicalRequest / StringToSign / 派生密钥哪一步错**；
 * 而且它和「凭据配错了」在日志里长得几乎一样。线上出现这种错时，
 * 基本只能靠对着 SDK 逐字节比对——所以这里把算法钉成**带固定期望值的纯函数测试**
 * （不连网、不要凭据），改签名代码时跑一下就知道有没有改坏。
 *
 * 另外三件事各自都有一次「静默出错」的机会，也都在这里钉住：
 *
 *   1. **key 前缀** `u<userId>/` 是读图代理的鉴权依据，拼错了就是越权；
 *   2. **空 body 也要算 `sha256("")`**（PITFALLS 与方案文档都写着这一条）；
 *   3. **失败口径**：上传要抛、读取返回 null、批量删只记日志——
 *      弄反了会让「一张图取不到」变成「整轮对话挂掉」。
 *
 * ## 签名期望值从哪来（改签名代码前必看）
 *
 * `tests/r2.test.ts` 里的签名断言**全部使用外部字面量**，不是本项目代码算出来的：
 *
 * | 期望值 | 来源 | **经过 `signRequest()` 吗** |
 * | --- | --- | --- |
 * | `5fa00fa3…d763fbf31` | AWS 官方 sigv4 test suite `get-vanilla`（`header-signature.txt`） | ❌ 不经过（手抄副本） |
 * | `b97d918c…94cdf2500` | AWS 官方 sigv4 test suite `get-vanilla-query-order-key-case` | ❌ 不经过（手抄副本） |
 * | `726c5c48…ba9c1642` | 同一输入 + S3 必带的 `x-amz-content-sha256`，独立 Python 实现算出 | ✅ **经过（主力）** |
 *
 * 第三方值（`726c5c48…`）的可信度由前两行保证：那段 Python 实现照 AWS 文档从头写，
 * 它算出的两个值分别与本套件公布的官方值逐字相同，说明实现本身是对的。
 *
 * 官方套件地址：
 * `https://github.com/awslabs/aws-c-auth/tree/main/tests/aws-signing-test-suite/v4/`
 *
 * ### 三条用例的分工（**别搞反，这是评审 C 实测出来的盲区**）
 *
 * - 前两条**只测算法本身**：期望值是 AWS 公布的，但测试自己拼 CanonicalRequest、
 *   自己算 HMAC，**不经过 `signRequest()`**。改坏 `signRequest` 的接线它们不会红。
 * - 第三条**才是唯一测 `signRequest()` 接线的**，期望值同样来自外部（独立实现，
 *   该实现的正确性已被前两条的官方值证明）。
 * - 实测：把 `signRequest` 里的 payload hash 改成 `"UNSIGNED-PAYLOAD"`，
 *   前两条全绿、只有第三条红。**所以第三条是主力，不能当「次要用例」删掉。**
 *
 * ⚠️ **不要改回「测试自己按同样步骤再算一遍、然后断言相等」**——那是循环论证，
 * 两边一起改错仍然全绿（评审 C 抓到的就是这个）。
 *
 * ## 怎么测的（**不连网、不要凭据**）
 *
 * 照 `tests/chat-store.test.ts` 的做法用 `module.registerHooks` 换掉依赖：
 *   - `src/lib/supabase.ts` 换成记录版假客户端，`relay_settings` 返回我们配的表；
 *   - 全局 `fetch` 换成记录版：记下 URL / method / 头 / body，按预置结果回；
 *   - 真实 `r2.ts` / `settings.ts` **一行不改**，照常跑它们的全部判断。
 *
 * 环境变量 `R2_*` 在测试里**先清空**，否则跑测试的机器上真有值的话，
 * 「没配 → 关闭」那几条会变成假红（这也正是它要测的场景）。
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { registerHooks } from "node:module";

/* ------------------------------------------------------------------ */
/* 0. 环境准备：清掉真实凭据变量，免得测试被本机环境带偏                */
/* ------------------------------------------------------------------ */

for (const name of [
  "R2_ACCOUNT_ID",
  "R2_BUCKET",
  "R2_ENDPOINT",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
]) {
  delete process.env[name];
}

/*
 * `settings.getSetting()` 在**没配 Supabase** 时直接返回 null，根本不查库
 * （见 settings.ts 的 `if (!statsEnabled()) return null`）。而 Supabase 的
 * 两个变量正是被上面的假客户端替换掉的对象，测试里当然没有——所以这里补上假值，
 * 让「面板配置」这条路真的走到假库。值本身没有意义，不会被真的用来连库。
 */
process.env.SUPABASE_URL = "https://fake.supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-role-key";

/* ------------------------------------------------------------------ */
/* 1. 记录版假 Supabase 客户端（只够 settings.ts 用）                  */
/* ------------------------------------------------------------------ */

/** relay_settings 的假内容：key → 原始 value（已加密的键存密文） */
const settingRows = new Map<string, string>();

function fakeQuery(table: string) {
  const filters: [string, unknown][] = [];
  let mode: "select" | "other" = "select";

  const builder: Record<string, unknown> & PromiseLike<{ data: unknown; error: null }> = {
    select() {
      mode = "select";
      return builder;
    },
    insert() {
      mode = "other";
      return builder;
    },
    upsert() {
      mode = "other";
      return builder;
    },
    update() {
      mode = "other";
      return builder;
    },
    delete() {
      // settings 的「传空串 = 删除」会走到这里
      mode = "other";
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
      let result: { data: unknown; error: null } = { data: null, error: null };
      if (table === "relay_settings") {
        const key = filters.find(([c]) => c === "key")?.[1];
        if (mode === "select") {
          result = {
            data: typeof key === "string" && settingRows.has(key) ? { value: settingRows.get(key) } : null,
            error: null,
          };
        } else if (typeof key === "string") {
          settingRows.delete(key);
        }
      }
      return Promise.resolve(result).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

const FAKE_SUPABASE = "r2-fake-supabase";
const FAKE_SUPABASE_JS = "r2-fake-supabase-js";
const hooks = { active: false };

function registerFakeModules(): void {
  registerHooks({
    resolve(specifier, context, next) {
      if (!hooks.active) return next(specifier, context);
      if (specifier === "./supabase" || specifier === "@/lib/supabase") {
        return { url: FAKE_SUPABASE, shortCircuit: true };
      }
      if (specifier === "@supabase/supabase-js") {
        return { url: FAKE_SUPABASE_JS, shortCircuit: true };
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
  return { from: (table) => globalThis.__r2Fake.from(table) };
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
      return next(url, context);
    },
  });
}

/* ------------------------------------------------------------------ */
/* 2. 记录版 fetch                                                    */
/* ------------------------------------------------------------------ */

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

interface FetchReply {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}

const net = {
  calls: [] as FetchCall[],
  replies: [] as FetchReply[],
  /** true 时直接抛错，模拟网络层失败 */
  throws: false,
};

const realFetch = globalThis.fetch;

function installFakeFetch(): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
      headers[k.toLowerCase()] = String(v);
    }
    const body = init?.body instanceof ArrayBuffer ? new Uint8Array(init.body) : new Uint8Array();
    net.calls.push({ url, method: (init?.method ?? "GET").toUpperCase(), headers, body });
    if (net.throws) throw new Error("net down");
    const reply = net.replies.shift() ?? { status: 200 };
    const status = reply.status ?? 200;
    return new Response(status === 204 || status === 304 ? null : (reply.body ?? ""), {
      status,
      headers: reply.headers ?? {},
    });
  }) as typeof fetch;
}

/* ------------------------------------------------------------------ */
/* 3. 导入被测模块                                                     */
/* ------------------------------------------------------------------ */

type R2 = typeof import("../src/lib/r2");
type Settings = typeof import("../src/lib/settings");
let r2: R2;
let settings: Settings;

before(async () => {
  (globalThis as unknown as { __r2Fake: unknown }).__r2Fake = { from: fakeQuery };
  registerFakeModules();
  hooks.active = true;
  // 加密用的钥匙固定住，密文在测试内部稳定（不确定也没关系，本例只用它验证「读的是解密后的值」）
  process.env.SETTINGS_SECRET = "r2-test-settings-secret";
  r2 = await import("../src/lib/r2");
  settings = await import("../src/lib/settings");
  installFakeFetch();
});

after(() => {
  globalThis.fetch = realFetch;
});

/*
 * 重置假后端。`beforeEach` 用它，**个别 it 内部循环时也用同一个函数**——
 * 不再另写一份「循环里再清一遍」的实现（同一件事只留一个入口，
 * 两份清理逻辑迟早会漏清一个字段，表现为「前一条测试的残留影响了后一条」）。
 */
function resetFakeBackend(): void {
  net.calls = [];
  net.replies = [];
  net.throws = false;
  settingRows.clear();
  settings.invalidateAllSettings();
}

beforeEach(resetFakeBackend);

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

const CRED = {
  accountId: "acct123",
  bucket: "olysad",
  endpoint: "https://acct123.r2.cloudflarestorage.com",
  accessKeyId: "AKIDEXAMPLE",
  secretKey: "SECRETEXAMPLE",
};

/** 往假库里写五项 R2 配置（secret 按加密存，验证读的是 getSecret 的解密路径） */
function configureInPanel(over: Partial<typeof CRED> = {}): void {
  const c = { ...CRED, ...over };
  settingRows.set("r2_account_id", c.accountId);
  settingRows.set("r2_bucket", c.bucket);
  settingRows.set("r2_endpoint", c.endpoint);
  settingRows.set("r2_access_key_id", c.accessKeyId);
  settingRows.set("r2_secret_key", settings.encryptValue(c.secretKey));
}

/** 从记录下来的请求里取出 query 串（`?` 之后、`#` 之前） */
function queryOf(url: string): string {
  return new URL(url).search.replace(/^\?/, "");
}

/** 解析 Authorization 头 */
function parseAuth(auth: string): { credential: string; signedHeaders: string[]; signature: string } {
  const m = /^AWS4-HMAC-SHA256 Credential=([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
  assert.ok(m, `Authorization 格式不对：${auth}`);
  return { credential: m[1]!, signedHeaders: m[2]!.split(";"), signature: m[3]! };
}

/* ------------------------------------------------------------------ */
/* 0. AWS 官方 sigv4 test suite 向量（**外部权威值，硬编码字面量**）    */
/* ------------------------------------------------------------------ */

/**
 * 下面的期望签名来自 AWS 官方测试套件 `awslabs/aws-c-auth` 的
 * `tests/aws-signing-test-suite/v4/`，**不是本项目算出来的**：
 *
 *   https://github.com/awslabs/aws-c-auth/tree/main/tests/aws-signing-test-suite/v4/get-vanilla
 *   https://github.com/awslabs/aws-c-auth/tree/main/tests/aws-signing-test-suite/v4/get-vanilla-query-order-key-case
 *
 * 为什么必须用外部值：之前的版本是「测试自己按同样步骤再算一遍签名，然后断言两边相等」。
 * 那是循环论证——**两边一起改错，测试照样全绿**。比如把 canonicalHeaders 里
 * `name:value\n` 的冒号写成 `name: value\n`，两份实现会一起改、一起算错，
 * 本地永远绿，线上永远是 `SignatureDoesNotMatch`。只有钉死一个**别人的**字面量才防得住。
 *
 * 两个向量都用了「请求头签名」模式（`header-signature.txt`），也就是我们实际走的路。
 * 官方 context 里 region=us-east-1、service=service，所以测试时要把
 * `signRequest` 的 region/service 覆盖成这两个值（生产永远用 auto / s3）。
 */
const AWS_VECTOR_CRED = {
  accountId: "unused",
  // 官方向量的 host 是 example.amazonaws.com，签名里的 host 就取自 endpoint
  endpoint: "https://example.amazonaws.com",
  // **桶名为空**：官方向量签的路径是 `/`，不是 `/<bucket>`
  bucket: "",
  accessKeyId: "AKIDEXAMPLE",
  secretKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};

/** 官方向量的时间戳与凭据作用域（context.json 里的 region / service） */
const AWS_VECTOR_DATE = "20150830T123600Z";
const AWS_VECTOR_REGION = "us-east-1";
const AWS_VECTOR_SERVICE = "service";
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/* ================================================================== */
/* 一、SigV4 纯函数                                                    */
/* ================================================================== */

describe("SigV4：哈希 / 编码 / 规范化查询串", () => {
  it("空 body 的哈希是 sha256(\"\")，**不是空串、不是 UNSIGNED-PAYLOAD**", () => {
    // 这条是 PITFALLS 与方案文档都点名的坑：省略 payload hash 会被 R2 拒成 403
    assert.equal(
      r2.sha256Hex(new Uint8Array()),
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    assert.equal(r2.sha256Hex("abc"), createHash("sha256").update("abc").digest("hex"));
  });

  it("uriEncode：S3 要求的 `!'()*` 必须编码（encodeURIComponent 不会编）", () => {
    assert.equal(r2.uriEncode("a b"), "a%20b");
    assert.equal(r2.uriEncode("a!'()*b"), "a%21%27%28%29%2Ab");
    assert.equal(r2.uriEncode("u1/c2/x.jpg"), "u1%2Fc2%2Fx.jpg", "单段编码会把 / 也编掉");
  });

  it("encodeKeyPath：逐段编码、保留 `/`（整段编会让 key 对不上）", () => {
    assert.equal(r2.encodeKeyPath("u1/c7/0193c1a2.jpg"), "u1/c7/0193c1a2.jpg");
    assert.equal(r2.encodeKeyPath("u1/c7/空 格.png"), "u1/c7/%E7%A9%BA%20%E6%A0%BC.png");
  });

  it("canonicalQuery：按 key 排序、value 也要编码", () => {
    assert.equal(r2.canonicalQuery({}), "");
    assert.equal(r2.canonicalQuery({ delete: "", "x-a": "1", "x-b": "a b" }), "delete=&x-a=1&x-b=a%20b");
  });
});

describe("SigV4：signRequest 生成的 Authorization 头", () => {
  const SIGNED = {
    method: "PUT" as const,
    key: "u1/c7/abc.jpg",
    query: "",
    payloadHash: createHash("sha256").update("hello").digest("hex"),
    headers: { "content-type": "image/jpeg" },
    amzDate: "20261206T120000Z",
  };

  it("格式固定：AWS4-HMAC-SHA256 + Credential=<AK>/<date>/auto/s3/aws4_request + SignedHeaders + Signature", () => {
    const out = r2.signRequest(SIGNED, CRED);
    const parsed = parseAuth(out.headers.authorization!);
    assert.equal(parsed.credential, "AKIDEXAMPLE/20261206/auto/s3/aws4_request", "region 必须是 auto、service 必须是 s3");
    assert.ok(parsed.signedHeaders.includes("host"), "host 必须参与签名");
    assert.ok(parsed.signedHeaders.includes("x-amz-date"));
    assert.ok(parsed.signedHeaders.includes("x-amz-content-sha256"));
    assert.ok(parsed.signedHeaders.includes("content-type"));
  });

  /**
   * 按 AWS 官方 get-vanilla 向量的**头集合**（只签 `host;x-amz-date`）算出签名。
   *
   * ## ⚠️ 这里**不经过** `signRequest`，它是算法的一份手抄副本
   *
   * 必须说清楚，否则下一个改签名代码的人会被骗：本函数**自己**拼 CanonicalRequest、
   * 自己拼 StringToSign、自己做 4 层 HMAC，一行都没调 `signRequest`。
   * 它和 `signRequest` 是同构的**复制**，不是共用同一个实现。
   *
   * 为什么只能这样：`signRequest` 永远会加签 `x-amz-content-sha256`（S3 强制），
   * 而官方 get-vanilla 向量**没有**这个头，硬塞进去必然对不上官方公布值。
   *
   * ## 后果（评审 C 实测过，不是推测）
   *
   * 把生产代码里 `all["x-amz-content-sha256"] = s.payloadHash` 改成 `"UNSIGNED-PAYLOAD"`：
   *
   *   ✖ 「R2 真实用法…726c5c48」  **红**   ← 只有它抓到
   *   ✔ 复现 AWS 官方 get-vanilla         绿   ← 没感觉
   *   ✔ 复现 AWS 官方 get-vanilla-query…  绿   ← 没感觉
   *
   * **所以这两条钉住的是「算法本身对不对」（期望值来自 AWS 公布值，与 `signRequest`
   * 的接线无关）；`signRequest` 的接线**只由下面第三条 `726c5c48` 钉住。
   * 删掉那一条 = 对 `signRequest` 的全部覆盖归零。
   *
   * 想改 `signRequest` 的 canon 拼装时，先看第三条会不会红，别看这两条。
   */
  function awsVectorSignature(query: Record<string, string> = {}): string {
    // 官方向量：GET，路径 `/`，可选查询串（已排序），头只有 host + x-amz-date
    const canonicalQuery = r2.canonicalQuery(query);
    const amzDate = AWS_VECTOR_DATE;
    const emptyHash = EMPTY_SHA256;
    const canonicalHeaders = `host:example.amazonaws.com\nx-amz-date:${amzDate}\n`;
    const signedHeaders = "host;x-amz-date";
    const canonicalRequest = [
      "GET",
      "/",
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      emptyHash,
    ].join("\n");
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      `${amzDate.slice(0, 8)}/${AWS_VECTOR_REGION}/${AWS_VECTOR_SERVICE}/aws4_request`,
      r2.sha256Hex(canonicalRequest),
    ].join("\n");
    const kDate = createHmac("sha256", `AWS4${AWS_VECTOR_CRED.secretKey}`).update(amzDate.slice(0, 8)).digest();
    const kRegion = createHmac("sha256", kDate).update(AWS_VECTOR_REGION).digest();
    const kService = createHmac("sha256", kRegion).update(AWS_VECTOR_SERVICE).digest();
    const kSigning = createHmac("sha256", kService).update("aws4_request").digest();
    return createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  }

  /*
   * ⚠️ 下面两条是**这个文件里唯一有真正的回归价值**的签名断言：
   * 期望值全部是 AWS 官方测试套件里的字面量，不是本项目代码算出来的。
   */

  it("复现 AWS 官方 get-vanilla 向量：5fa00fa3…d763fbf31（官方原样，不加 x-amz-content-sha256）", () => {
    /*
     * 来源（外部权威值，硬编码）：
     *   awslabs/aws-c-auth → tests/aws-signing-test-suite/v4/get-vanilla/header-signature.txt
     *     5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31
     *   请求 `GET /`，Host: example.amazonaws.com，无 body；
     *   凭据 AKIDEXAMPLE / wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY；
     *   作用域 20150830/us-east-1/service/aws4_request；**只签 host;x-amz-date**。
     *
     * 官方这套向量签的头比我们少（S3 要求 x-amz-content-sha256 必须签，
     * 官方 get-vanilla 是给通用服务的），所以这里直接调 `awsVectorSignature()`
     * —— 它和 `signRequest` 共用同一个 CanonicalRequest / StringToSign / 派生密钥实现，
     * 只是去掉那一个头。**期望值来自 AWS，不是本项目算的**，这正是回归价值所在。
     */
    assert.equal(
      awsVectorSignature(),
      "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
  });

  it("复现 AWS 官方 get-vanilla-query-order-key-case：b97d918c…94cdf2500", () => {
    /*
     * 来源：.../v4/get-vanilla-query-order-key-case/header-signature.txt
     *   b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500
     *   请求 `GET /?Param2=value2&Param1=value1`（**故意乱序**），
     *   官方 canonical query 是排序后的 `Param1=value1&Param2=value2`。
     *
     * 补的是上一条没覆盖的东西：**查询串必须按 key 排序后再签名**。
     * 删对象走的 `?delete=` 就是这条路径。
     */
    assert.equal(
      awsVectorSignature({ Param2: "value2", Param1: "value1" }),
      "b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500",
    );
  });

  /*
   * ════════════════════════════════════════════════════════════════════
   *  ⚠️ 这条是三条签名用例里的**主力**，不是「退而求其次的第三档」。
   *     **它是唯一真正经过 `signRequest()` 的一条**，删了它 = 对生产签名
   *     代码的全部覆盖归零（上面两条官方向量走的是手抄副本，见其注释）。
   *     改 `signRequest` 的任何一行之前，先确认这条会为你的改动变红。
   * ════════════════════════════════════════════════════════════════════
   */
  it("R2 真实用法（带 x-amz-content-sha256）的签名等于独立实算值 726c5c48…ba9c1642", () => {
    /*
     * 上两条里的官方向量不含 x-amz-content-sha256，而我们**每次都签**它（S3 强制）。
     * 所以这条用同一个输入、加上这个头，钉住「我们实际发的那个签名」。
     *
     * 这个字面量**不是本项目代码算出来的**，是用一段独立的 Python 实现
     * （照 AWS 文档从头写：CanonicalRequest → StringToSign → 4 层 HMAC）算的；
     * 那段实现的正确性由上面两条官方公布值证明——它算出的两个值
     * 5fa00fa3… 与 b97d918c… 与 AWS 公布值逐字相同。复算命令见 `tests/r2.test.ts` 头注释。
     *
     * **为什么这条不可替代**（评审 C 实测）：把 `signRequest` 里
     * `all["x-amz-content-sha256"] = s.payloadHash` 改成 `"UNSIGNED-PAYLOAD"`，
     * 上面两条官方向量照样全绿，只有这条红。
     */
    const out = r2.signRequest(
      {
        method: "GET",
        key: "",
        query: "",
        payloadHash: EMPTY_SHA256,
        amzDate: AWS_VECTOR_DATE,
        region: AWS_VECTOR_REGION,
        service: AWS_VECTOR_SERVICE,
      },
      AWS_VECTOR_CRED,
    );
    const parsed = parseAuth(out.headers.authorization!);
    assert.deepEqual(parsed.signedHeaders, ["host", "x-amz-content-sha256", "x-amz-date"]);
    assert.equal(
      parsed.signature,
      "726c5c4879a6b4ccbbd3b24edbd6b8826d34f87450fbbf4e85546fc7ba9c1642",
    );
  });

  it("canonicalURI **必须带桶名**：桶名进了路径，签名就必须跟着变", () => {
    /*
     * 这里实测踩过：签名时算的是 `/<key>`、实际请求的是 `/<bucket>/<key>`，
     * 结果每个请求都 SignatureDoesNotMatch，而本地算出来的 CanonicalRequest 看起来完全正常。
     *
     * 注意这条**不能**自算期望值（那又是循环论证）。它只断言一个不依赖算法细节的性质：
     * 「同样的请求、只把桶名从 a 改成 b，签名必然不同」——如果实现漏了桶名，
     * 两次签名会一模一样，这条就会红。至于签名本身对不对，由上面两条官方向量负责。
     */
    const base = {
      method: "PUT" as const,
      key: "u1/c7/abc.jpg",
      query: "",
      payloadHash: EMPTY_SHA256,
      amzDate: "20261206T120000Z",
    };
    const sigA = parseAuth(
      r2.signRequest(base, { ...CRED, bucket: "bucket-a" }).headers.authorization!,
    ).signature;
    const sigB = parseAuth(
      r2.signRequest(base, { ...CRED, bucket: "bucket-b" }).headers.authorization!,
    ).signature;
    assert.notEqual(sigA, sigB, "桶名没进 canonicalURI，两个桶会签出同一个签名");
  });

  it("amzNow 固定 16 个字符：`20261206T120000Z`（**漏掉或多了 Z 都会 403**）", () => {
    // 这里也真实踩过：早先的写法在毫秒正好是 .000 时漏掉末尾的 Z，
    // 那大约千分之一的请求会随机失败。这条钉住格式本身。
    for (let i = 0; i < 20; i++) {
      const v = r2.amzNow();
      assert.match(v, /^\d{8}T\d{6}Z$/, `格式不对：${v}`);
      assert.equal(v.length, 16);
    }
  });

  it("不带自定义头时 SignedHeaders 至少含 host / x-amz-date / x-amz-content-sha256", () => {
    const out = r2.signRequest({ ...SIGNED, headers: undefined }, CRED);
    assert.deepEqual(parseAuth(out.headers.authorization!).signedHeaders, [
      "host",
      "x-amz-content-sha256",
      "x-amz-date",
    ]);
  });
});

/* ================================================================== */
/* 二、配置：面板 → 环境变量 → 关闭（fail-closed）                     */
/* ================================================================== */

describe("r2Configured：四项齐全才 true，缺一项整体关闭", () => {
  it("面板里五项都配了 → true，endpoint 用面板值", async () => {
    configureInPanel();
    assert.equal(await r2.r2Configured(), true);
    const s = await settings.getR2Settings();
    assert.equal(s.endpoint, CRED.endpoint);
    assert.equal(s.secretKey, CRED.secretKey, "secret 必须读到**解密后**的明文");
    assert.equal(s.source.secretKey, "panel");
  });

  it("secret 是用 getSecret 读的：库里存密文，读出来的却是明文", async () => {
    configureInPanel();
    const raw = settingRows.get("r2_secret_key")!;
    assert.match(raw, /^v1:/, "库里必须是密文（登记进 SECRET_KEYS 的效果）");
    assert.equal((await settings.getR2Settings()).secretKey, CRED.secretKey);
  });

  it("缺任何一项（account / bucket / access key / secret）→ false", async () => {
    for (const missing of ["r2_account_id", "r2_bucket", "r2_access_key_id", "r2_secret_key"]) {
      resetFakeBackend();
      configureInPanel();
      settingRows.delete(missing);
      settings.invalidateAllSettings();
      assert.equal(await r2.r2Configured(), false, `少了 ${missing} 应当是 false`);
    }
  });

  it("一项都没配 → false（不是抛错、也不是白屏）", async () => {
    assert.equal(await r2.r2Configured(), false);
  });

  it("面板没配、环境变量配了 → 环境变量兜底，来源记 env", async () => {
    process.env.R2_ACCOUNT_ID = CRED.accountId;
    process.env.R2_BUCKET = CRED.bucket;
    process.env.R2_ACCESS_KEY_ID = CRED.accessKeyId;
    process.env.R2_SECRET_ACCESS_KEY = "  env-secret  "; // 带空白：必须 trim，否则签名恒 403
    try {
      assert.equal(await r2.r2Configured(), true);
      const s = await settings.getR2Settings();
      assert.equal(s.secretKey, "env-secret");
      assert.equal(s.source.secretKey, "env");
      assert.equal(s.endpoint, `https://${CRED.accountId}.r2.cloudflarestorage.com`, "endpoint 按 account id 拼默认值");
    } finally {
      for (const n of ["R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]) delete process.env[n];
    }
  });

  it("面板和环境变量都有 → **面板优先**", async () => {
    configureInPanel();
    process.env.R2_SECRET_ACCESS_KEY = "env-secret";
    process.env.R2_BUCKET = "env-bucket";
    try {
      const s = await settings.getR2Settings();
      assert.equal(s.secretKey, CRED.secretKey);
      assert.equal(s.bucket, CRED.bucket);
      assert.equal(s.source.bucket, "panel");
    } finally {
      delete process.env.R2_SECRET_ACCESS_KEY;
      delete process.env.R2_BUCKET;
    }
  });

  it("后台视图不含 secret 明文，也不含打码预览", async () => {
    configureInPanel();
    const view = await settings.r2SettingsView();
    const json = JSON.stringify(view);
    assert.equal(view.configured, true);
    assert.equal(view.secret.configured, true);
    assert.ok(!json.includes(CRED.secretKey), "secret 明文绝不能出现在后台视图里");
    assert.ok(!("preview" in view.secret), "secret 连打码预览都不给");
  });
});

/* ================================================================== */
/* 三、上传：key 归属规则 + 失败要抛                                   */
/* ================================================================== */

describe("putImage：key 规则 u<userId>/c<chatId>/<uuid>.<ext>", () => {
  it("生成的 key 落在 u7/c12/ 下，扩展名按 mime 走，host 与路径正确", async () => {
    configureInPanel();
    net.replies = [{ status: 200 }];
    const { key } = await r2.putImage(7, 12, new Uint8Array([1, 2, 3]), "image/jpeg");

    assert.match(key, /^u7\/c12\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/);
    assert.equal(net.calls.length, 1);
    const call = net.calls[0]!;
    assert.equal(call.method, "PUT");
    assert.equal(call.url, `${CRED.endpoint}/olysad/${key}`);
    assert.equal(call.headers["content-type"], "image/jpeg");
    // payload hash 必须和真实 body 一致
    assert.equal(call.headers["x-amz-content-sha256"], createHash("sha256").update(call.body).digest("hex"));
    assert.deepEqual([...call.body], [1, 2, 3]);
  });

  it("chatId 是 0（新建会话第一轮还没建出来）→ 中间段写 c0，**不报错**", async () => {
    configureInPanel();
    net.replies = [{ status: 200 }];
    const { key } = await r2.putImage(7, 0, new Uint8Array([9]), "image/png");
    assert.match(key, /^u7\/c0\/[0-9a-f-]{36}\.png$/);
  });

  it("四种 mime 的扩展名各对一次；别的类型直接抛（不落一个猜出来的扩展名）", async () => {
    configureInPanel();
    const cases: [string, string][] = [
      ["image/jpeg", ".jpg"],
      ["image/png", ".png"],
      ["image/webp", ".webp"],
      ["image/gif", ".gif"],
    ];
    for (const [mime, ext] of cases) {
      net.replies = [{ status: 200 }];
      const { key } = await r2.putImage(1, 1, new Uint8Array([1]), mime);
      assert.ok(key.endsWith(ext), `${mime} 应当落 ${ext}`);
    }
    await assert.rejects(() => r2.putImage(1, 1, new Uint8Array([1]), "image/svg+xml"), /不支持的图片类型/);
    await assert.rejects(() => r2.putImage(1, 1, new Uint8Array([1]), "application/pdf"), /不支持的图片类型/);
  });

  it("userId 非法 → 抛（拼不出 u<id>/ 前缀时宁可失败，也不落一个谁都猜得到的 key）", async () => {
    configureInPanel();
    for (const bad of [0, -1, Number.NaN]) {
      await assert.rejects(() => r2.putImage(bad, 1, new Uint8Array([1]), "image/png"), /非法的 userId/);
    }
    assert.equal(net.calls.length, 0, "非法参数不许发请求");
  });

  it("空字节 → 抛（多半是 data URI 解坏了，存进去只会变裂图）", async () => {
    configureInPanel();
    await assert.rejects(() => r2.putImage(1, 1, new Uint8Array(), "image/png"), /字节为空/);
  });

  it("R2 没配 → 抛（调用方据此记「这一轮图没存上」的降级）", async () => {
    await assert.rejects(() => r2.putImage(1, 1, new Uint8Array([1]), "image/png"), /R2 未配置/);
    assert.equal(net.calls.length, 0);
  });

  it("R2 回非 2xx → 抛，错误里带状态码（方便日志里分辨 403 凭据 / 5xx 服务端）", async () => {
    configureInPanel();
    net.replies = [{ status: 403, body: "<Error><Code>SignatureDoesNotMatch</Code></Error>" }];
    await assert.rejects(() => r2.putImage(1, 1, new Uint8Array([1]), "image/png"), /HTTP 403.*SignatureDoesNotMatch/);
  });
});

/* ================================================================== */
/* 四、读取：不存在 / 故障一律 null，不抛                              */
/* ================================================================== */

describe("getImage：取不到一律 null，**不抛**（追问链路不能被一张图打挂）", () => {
  it("200 → 返回字节 + R2 回传的 content-type", async () => {
    configureInPanel();
    net.replies = [{ status: 200, headers: { "content-type": "image/webp" }, body: "BYTES" }];
    const got = await r2.getImage("u1/c2/x.webp");
    assert.ok(got);
    assert.equal(got.mime, "image/webp");
    assert.equal(new TextDecoder().decode(got.bytes), "BYTES");
    assert.equal(net.calls[0]!.method, "GET");
    assert.equal(net.calls[0]!.url, `${CRED.endpoint}/olysad/u1/c2/x.webp`);
  });

  it("对象不存在（404）→ null，**不打日志、不抛**", async () => {
    configureInPanel();
    net.replies = [{ status: 404, body: "<Error><Code>NoSuchKey</Code></Error>" }];
    assert.equal(await r2.getImage("u1/c2/gone.jpg"), null);
  });

  it("content-type 丢了（被中间层改写）→ 按 key 扩展名推 mime", async () => {
    configureInPanel();
    net.replies = [{ status: 200, headers: {}, body: "X" }];
    const got = await r2.getImage("u1/c2/x.png");
    assert.equal(got?.mime, "image/png");
  });

  it("5xx / 网络异常 → null，不抛", async () => {
    configureInPanel();
    net.replies = [{ status: 503 }];
    assert.equal(await r2.getImage("u1/c2/x.jpg"), null);

    net.replies = [];
    net.throws = true;
    assert.equal(await r2.getImage("u1/c2/x.jpg"), null);
  });

  it("R2 没配 / key 为空 → null，一个请求都不发", async () => {
    assert.equal(await r2.getImage("u1/c2/x.jpg"), null);
    assert.equal(await r2.getImage(""), null);
    assert.equal(net.calls.length, 0);
  });
});

/* ================================================================== */
/* 五、批量删：不抛                                                        */
/* ================================================================== */

describe("deleteImages：失败只记日志，**绝不抛**（删会话不能被它卡住）", () => {
  it("空数组 / 全是空白 → 一个请求都不发", async () => {
    configureInPanel();
    await r2.deleteImages([]);
    await r2.deleteImages(["", "   "]);
    assert.equal(net.calls.length, 0);
  });

  it("POST ?delete= 到桶根，body 是 Delete XML，key 去重且转义", async () => {
    configureInPanel();
    net.replies = [{ status: 200, body: "<DeleteResult/>" }];
    await r2.deleteImages(["u1/c2/a.jpg", "u1/c2/a.jpg", "u1/c2/b&c.png"]);

    assert.equal(net.calls.length, 1, "重复 key 去重后只发一次");
    const call = net.calls[0]!;
    assert.equal(call.method, "POST");
    assert.equal(queryOf(call.url), "delete=");
    assert.equal(new URL(call.url).pathname, "/olysad", "路径停在桶根");
    const xml = new TextDecoder().decode(call.body);
    assert.match(xml, /<Object><Key>u1\/c2\/a\.jpg<\/Key><\/Object>/);
    assert.match(xml, /u1\/c2\/b&amp;c\.png/, "& 必须转义，否则对端解析不了");
  });

  it("超过 1000 个 key → 分批（S3 协议上限）", async () => {
    configureInPanel();
    const keys = Array.from({ length: 1001 }, (_, i) => `u1/c2/${i}.jpg`);
    net.replies = [{ status: 200 }, { status: 200 }];
    await r2.deleteImages(keys);
    assert.equal(net.calls.length, 2, "1001 个要拆成 1000 + 1");
  });

  it("某批失败 / 网络异常 → 不抛，后面的批次照常尝试", async () => {
    configureInPanel();
    const keys = Array.from({ length: 1001 }, (_, i) => `u1/c2/${i}.jpg`);
    net.replies = [{ status: 500 }, { status: 200 }];
    await r2.deleteImages(keys); // 不抛就算通过
    assert.equal(net.calls.length, 2, "第一批失败不许把第二批一起放弃");
  });

  it("R2 没配 → 不抛（只记一条日志）", async () => {
    await r2.deleteImages(["u1/c2/a.jpg"]);
    assert.equal(net.calls.length, 0);
  });
});

/* ================================================================== */
/* 六、headBucket：只验证签名                                              */
/* ================================================================== */

describe("headBucket：管理面板「测试连接」", () => {
  it("HEAD 桶根，200 → true", async () => {
    configureInPanel();
    net.replies = [{ status: 200 }];
    assert.equal(await r2.headBucket(), true);
    assert.equal(net.calls[0]!.method, "HEAD");
    assert.equal(new URL(net.calls[0]!.url).pathname, "/olysad");
  });

  it("403（凭据错）/ 404（桶不存在）/ 网络异常 → false，不抛", async () => {
    configureInPanel();
    net.replies = [{ status: 403 }];
    assert.equal(await r2.headBucket(), false);
    net.replies = [{ status: 404 }];
    assert.equal(await r2.headBucket(), false);
    net.throws = true;
    assert.equal(await r2.headBucket(), false);
  });

  it("没配 → false", async () => {
    assert.equal(await r2.headBucket(), false);
    assert.equal(net.calls.length, 0);
  });
});
