/**
 * Cloudflare R2 对象存储（S3 兼容）：网页对话的**图片字节**存这里。
 *
 * ## 这是什么、为什么存在
 *
 * 2026-12-06 之前网页对话只把图片数压成 `[N 张图片]` 写进 `content` 列——
 * 刷新页面后图就没了，追问「我前面发的那张图是什么」模型也答不上来。
 * 现在图落到 R2，`relay_chat_messages.images` 只存 `{key, mime, bytes}`。
 * 完整方案见 `docs/future/R2-CHAT-IMAGES.md`。
 *
 * ## 依赖方向（重要）
 *
 * `r2.ts → settings.ts`，**不做反向**。为什么：本文件要读五个配置项，
 * 而 `settings.ts` 是唯一知道「哪些键要加密」的地方（`SECRET_KEYS`）。
 * 反过来让 settings 认 r2 就成环了——`headers.ts` 和 `settings.ts` 已经
 * 为了同一个理由拆过一次（见 docs/ARCHITECTURE.md 的「依赖必须单向」）。
 *
 * ## 四条不能妥协的规则
 *
 * ### 1. 配置**缺一项就整体关闭**（fail-closed）
 *
 * 四个必填项（account_id / bucket / access_key_id / secret_key）少任何一个，
 * `r2Configured()` 都是 false，所有调用方走「没有图存储」的降级路径。
 * 不要做「缺 account_id 就从 endpoint 里猜」这种宽容解析：配了一半等于没配，
 * 猜出来的东西只会把「没配」变成「配错了」，后者更难排查。
 *
 * endpoint 是唯一的例外：**没填时按 account_id 拼**默认值
 * （`https://<account>.r2.cloudflarestorage.com`）。那不是「猜」，是 Cloudflare
 * 公开的固定规则，面板上留着空也就少填一格。
 *
 * ### 2. 失败的语义分两种，不要混
 *
 *   - `putImage` **抛错**：调用方（`POST /api/chat`）要据此记「这一轮的图没存上」
 *     并返回降级响应头，它需要知道失败了。
 *   - `getImage` **不抛，返回 null**：读图挂在追问答疑链路上，一张图取不到
 *     只是「这一张看不到」，不能让整轮对话挂掉。
 *   - `deleteImages` **不抛，只记日志**：删会话已经删完数据库了，
 *     对象删不掉只是一份用户看不见的孤儿数据（后续按前缀清理），
 *     抛出去反而会让调用方以为「会话没删掉」。
 *
 * ### 3. 对象 key 的第一段必须是 `u<userId>/`
 *
 * 对象存储本身**不做鉴权**，桶是私有的、只走 `/api/img/<key>` 代理。
 * 代理那一层把 key 与 `KEY_SHAPE`（`u<userId>/c<chatId>/<uuid>.<ext>`）
 * 做**整串形状匹配**，再把捕获到的 user id 和会话 id **比数值**判归属——
 * 不是 `startsWith`：前缀判断放得过 `u1/../u12/...` 这类穿越（详见
 * `src/app/api/img/[...key]/route.ts` 的 `ownedByUser()`）。
 * 所以这里的 key 格式就是鉴权契约的一半——改格式前先看那个文件和
 * `src/app/api/chat/r2Images.ts` 的 `isOwnImageKey()`。
 *
 * 中间段 `c<chatId>/` 只是分组（方便人工在桶里按会话找图的来源），
 * **不参与归属判断**。新建会话第一轮落库时 chatId 可能还不存在，此时写 `c0`
 * （契约 1.2），清理按 `u<userId>/` 前缀扫，不受影响。
 *
 * ### 4. 只在服务端 import
 *
 * 里面读 `node:crypto`、碰 `process.env` 和数据库设置。客户端组件
 * （`src/app/chat/`）绝对不许 import 本文件——那会把签名逻辑和配置读取
 * 打进浏览器包（而且读了也用不了）。凭据永远不出服务端。
 *
 * ## 为什么手写 SigV4 而不用 SDK
 *
 * 项目规矩是**不引新依赖**（`@aws-sdk/client-s3` 会带进几十个包、冷启动也变长），
 * 而这里只需要三种操作：PUT 对象、GET 对象、POST 批量删对象。SigV4 的算法短且固定，
 * 手写一个约 80 行，还能顺手写成纯函数被测住（`tests/r2.test.ts`）。
 *
 * 三个必须是这样的细节（PITFALLS / 方案文档都记过）：
 *   - `region` 固定 `auto`、`service` 固定 `s3`——R2 没有真实 region；
 *   - **payload hash 是必填的**：空 body 也要算 `sha256("")`，不能省略；
 *   - `x-amz-content-sha256` 头必须与实际 body 的哈希一致，否则 R2 回 400。
 */

import { createHash, createHmac, randomUUID } from "node:crypto";
import {
  getR2Settings,
  getR2Configured,
  type R2Settings,
} from "./settings";

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

/** R2 没有真实 region，SigV4 里固定写 auto */
const R2_REGION = "auto";
/** S3 兼容接口的服务名 */
const R2_SERVICE = "s3";

/** 单个 S3 请求的超时。图只有几 MB，20 秒足够；卡住不走会让 `/api/chat` 也一起卡 */
const REQUEST_TIMEOUT_MS = 20_000;

/**
 * 批量删一次最多带多少个 key。S3 DeleteObjects 协议上限就是 1000，
 * `deleteImages` 内部按这个数分批。
 */
const DELETE_BATCH = 1000;

/**
 * 支持落库的 mime → 扩展名。
 *
 * **只认这四种**：`/api/chat` 的 `image_url` 也只会出现这四种（前端选图时
 * 用 `File.type`，压缩后统一成 jpeg/png/webp）。不认识的一律不落 R2——
 * 给一个猜出来的扩展名，以后下载 / 预览时会按错的类型解释字节。
 */
const MIME_EXT: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** 扩展名 → mime（`getImage` 走自定义域名拿不到时可拿来兜底） */
const EXT_MIME: Readonly<Record<string, string>> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
};

/** `getImage` 的返回值。key 不在里面——调用方本来就是拿着 key 来查的 */
export interface R2Image {
  bytes: Uint8Array;
  mime: string;
}

/* ------------------------------------------------------------------ */
/* SigV4（纯函数，单测直接喂固定向量）                                  */
/* ------------------------------------------------------------------ */

/** sha256 的小写十六进制。空 body 也走这里：`sha256Hex(new Uint8Array())` */
export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * 现在的 amz 时间戳（`20261206T134652Z`，UTC、精确到秒、固定 16 个字符）。
 *
 * ⚠️ **必须一次去掉小数和 `Z`，不能只 `replace(/\.\d{3}/, "")`**——这里真踩过：
 * `new Date().toISOString()` 是 `2026-12-06T13:46:52.000Z`，只去掉 `.000` 会留下
 * 末尾的 `Z`，于是大约 **千分之一的请求**（毫秒正好是 000 时）发出一个带 `Z` 的
 * `x-amz-date`，和 `StringToSign` 里不带 `Z` 的那份差一个字符 → R2 回
 * `SignatureDoesNotMatch`。症状是「偶尔一张图上传失败」，日志里只有 403，
 * 完全看不出是时间格式的问题。
 *
 * 格式必须**每次都是同样的 16 个字符**：`x-amz-date` 头、`StringToSign` 里的时间、
 * 派生密钥用的日期前缀三者来自同一个字符串，任何一处长度不同就是签名不一致。
 */
export function amzNow(): string {
  /*
   * 先剥小数秒，再按**日期和时间里的分隔符**去符号，最后换成 `T` 并补 `Z`。
   * 分两步写是不让它依赖 `Z` 的具体位置：中间任何一步留下 / 多删一个字符，
   * 都会得到一个「看起来像时间戳」但签名对不上的值。
   */
  const iso = new Date().toISOString(); // 2026-12-06T13:46:52.123Z
  const [datePart, timePart] = iso.slice(0, 19).split("T") as [string, string];
  return `${datePart.replace(/-/g, "")}T${timePart.replace(/:/g, "")}Z`;
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

/**
 * AWS 的 URI 编码规则（RFC 3986 + 额外保留 `-_.~` 不编码）。
 *
 * ⚠️ 不能用 `encodeURIComponent` 直接代替：它**不编码 `!'()*`**，而 S3 要求编码。
 * 图 key 只用 `u/c/<uuid>.jpg` 这类安全字符，正常碰不到；但 `query` 里可能有
 * 这些字符（例如客户端传了奇怪的参数），编码不一致就会 SignatureDoesNotMatch。
 */
export function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * 把一个对象 key 编码成 URL 路径：**逐段编码、保留 `/`**。
 *
 * 整段 `encodeURIComponent` 会把 `/` 编成 `%2F`，S3 会把它当成 key 里的
 * 字面 `%2F`——签名和对端看到的 key 就对不上了。
 */
export function encodeKeyPath(key: string): string {
  return key
    .split("/")
    .map(uriEncode)
    .join("/");
}

/** 规范化查询串：按 key 排序、key/value 都 URI 编码。空对象返回空串 */
export function canonicalQuery(query: Record<string, string>): string {
  const keys = Object.keys(query).sort();
  return keys.map((k) => `${uriEncode(k)}=${uriEncode(query[k] ?? "")}`).join("&");
}

/** 参与签名的一组请求要素。字段名就是 SigV4 文档里的那几个 */
export interface SignedRequest {
  method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE";
  /** 对象 key（已解码的原始字符串，不含桶名、不含前导 `/`）；桶级操作为空串 */
  key: string;
  /** 编码后的查询串（来自 canonicalQuery）；没有就传空串 */
  query: string;
  /** 已经算好的 payload 哈希（空 body 是 sha256("")） */
  payloadHash: string;
  /** 参与签名的业务头（键名会被转小写后参与排序） */
  headers?: Record<string, string>;
  /** 注入点，单测用固定值；生产不传 */
  amzDate?: string;
  /**
   * 凭据作用域里的 region / service，默认就是 R2 的 `auto` / `s3`。
   *
   * **只有测试用**：AWS 官方 sigv4 test suite 的向量是 `us-east-1` / `service`，
   * 参数化之后可以直接拿官方公布的字面量签名去断言，而不是让测试自己再算一遍
   * （那种「两边同构」的断言没有回归价值：两边一起改错仍然全绿）。
   * 生产调用一律不传。
   */
  region?: string;
  service?: string;
}

/** 一次签名的结果：要发给 R2 的头和 URL 查询串 */
export interface SigV4Result {
  /** 必须原样带到请求上的头（含 authorization / x-amz-*） */
  headers: Record<string, string>;
  /** 追加到 URL 的查询串（预签名时非空；普通请求为空串） */
  query: string;
}

/**
 * 生成 SigV4 的请求头签名（Authorization 头方式）。
 *
 * 步骤完全照 AWS 文档，没有做「简化」：
 *
 *   1. **CanonicalRequest** = method \n canonicalURI \n canonicalQuery \n
 *      canonicalHeaders \n signedHeaders \n payloadHash
 *   2. **StringToSign** = `AWS4-HMAC-SHA256` \n amzDate \n scope \n hash(CanonicalRequest)
 *   3. **签名密钥** = HMAC 链：`AWS4`+secret → date → region → service → `aws4_request`
 *   4. **Authorization** = 算法 + Credential=accessKey/scope + SignedHeaders + Signature
 *
 * 以下几个地方容易错，而且错了只报 `SignatureDoesNotMatch`（**不告诉你是哪一步**）：
 *
 *   - **canonicalHeaders 里 `name:value\n` 的冒号后面不能有空格**（S3 的写法；
 *     写成 `name: value` 会得到一个自洽但和服务器不同的签名）；
 *   - **canonicalURI 必须带上桶名**：R2 走路径式访问，桶在 `path` 里
 *     （`/<bucket>/<key>`）。只签 `/<key>` 会得到一个「算得出但和服务端看到的不一样」
 *     的签名，症状恒为 403（这里实测踩过）；
 *   - **canonicalHeaders 里的键必须小写并排序**，值要 trim 掉首尾空白、内部连续空白
 *     压成一个；最后一行也要有 `\n`；
 *   - **`host` 头必须参与签名**（而不是从别的地方另取），因为它会出现在
 *     canonicalHeaders 里；调用方照 `headers` 发就不会错；
 *   - **payloadHash 必须与实际 body 一致**。PUT 空 body 时是 `sha256("")`
 *     = `e3b0c442...`，不是省略、不是 `UNSIGNED-PAYLOAD`（R2 会拒）；
 *   - **`x-amz-date` 必须固定 16 个字符**（`20261206T134742Z`），见 `amzNow()`。
 */
export function signRequest(
  s: SignedRequest,
  settings: Pick<R2Settings, "accountId" | "bucket" | "endpoint" | "accessKeyId" | "secretKey">,
): SigV4Result {
  const amzDate = s.amzDate ?? amzNow();
  const dateStamp = amzDate.slice(0, 8);
  const region = s.region ?? R2_REGION;
  const service = s.service ?? R2_SERVICE;

  const url = new URL(settings.endpoint);
  const host = url.host;

  /*
   * canonicalURI 是**请求路径的编码形式**，也就是 `/<bucket>/<key>`——
   * **桶名要算进去**（R2 用路径式访问，桶名就在 path 里）。漏了它会得到一个
   * 能算出来、但和服务端看到的路径不同的签名：症状恒为 `SignatureDoesNotMatch`。
   * 这里与 `objectUrl()` 共用同一套拼法，保证「签的」和「发的」是同一个路径。
   */
  const canonicalURI = `/${settings.bucket}${s.key ? `/${encodeKeyPath(s.key)}` : ""}`;

  // 业务头 + 三个必需的 x-amz 头，统一小写后排序
  const all: Record<string, string> = { host };
  for (const [k, v] of Object.entries(s.headers ?? {})) all[k.toLowerCase()] = String(v);
  all["x-amz-date"] = amzDate;
  all["x-amz-content-sha256"] = s.payloadHash;

  const names = Object.keys(all).sort();
  const canonicalHeaders = names
    .map((n) => `${n}:${all[n]!.trim().replace(/\s+/g, " ")}\n`)
    .join("");
  const signedHeaders = names.join(";");

  const canonicalRequest = [
    s.method,
    canonicalURI,
    s.query,
    canonicalHeaders,
    signedHeaders,
    s.payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmac(`AWS4${settings.secretKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${settings.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    headers: { authorization, "x-amz-date": amzDate, "x-amz-content-sha256": s.payloadHash },
    query: "",
  };
}

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

/*
 * `r2Configured` 直接转出 settings.ts 的判定，不在这里再判一次——
 * 「配没配」只有一处定义，否则以后改口径（比如加个开关）会漏一处。
 */
export { getR2Configured as r2Configured };

/* ------------------------------------------------------------------ */
/* HTTP 封装                                                           */
/* ------------------------------------------------------------------ */

/** 拼对象 URL：endpoint 后面接「桶名 + 编码后的 key」。路径式风格（R2 只认这个） */
function objectUrl(settings: R2Settings, key: string): URL {
  const u = new URL(settings.endpoint);
  const base = u.pathname.replace(/\/+$/, "");
  const tail = key ? `/${encodeKeyPath(key)}` : "";
  u.pathname = `${base}/${settings.bucket}${tail}`;
  return u;
}

/**
 * 发一个已签名的请求。
 *
 * ⚠️ **发出去的 URL 必须和签名用的 canonicalURI 一致**：key 已经在两边
 * 走同一个 `encodeKeyPath`，这里不要再用 `URL.pathname` 重新拼一遍——
 * `URL` 会把某些字符再转义一次，两边就对不上了。
 */
async function signedFetch(
  settings: R2Settings,
  init: {
    method: SignedRequest["method"];
    key: string;
    body?: Uint8Array;
    headers?: Record<string, string>;
    query?: Record<string, string>;
  },
): Promise<Response> {
  const body = init.body ?? new Uint8Array();
  const payloadHash = sha256Hex(body);
  const query = canonicalQuery(init.query ?? {});
  const sig = signRequest(
    {
      method: init.method,
      key: init.key,
      query,
      payloadHash,
      headers: init.headers,
    },
    settings,
  );

  const url = objectUrl(settings, init.key);
  if (query) url.search = query;

  const headers: Record<string, string> = { ...(init.headers ?? {}), ...sig.headers };
  // 空 body 的 PUT 显式写 0：有些对端看到「没 content-length 的 PUT」会直接拒
  if (init.method === "PUT") headers["content-length"] = String(body.byteLength);

  /*
   * body 只在 PUT / POST 时带：GET / HEAD 带 body 会被对端拒。
   * 用 `body.buffer` 切片而不是直接把 Uint8Array 交给 fetch：后者在 TS 的类型里
   * 不算 BodyInit（`Uint8Array<ArrayBufferLike>` 与 BufferSource 的 ArrayBuffer
   * 对不上），转成 ArrayBuffer 后两边都认，且不会多拷一份。
   */
  const bodyInit =
    init.method === "PUT" || init.method === "POST"
      ? (body.buffer as ArrayBuffer).slice(body.byteOffset, body.byteOffset + body.byteLength)
      : undefined;

  return fetch(url, {
    method: init.method,
    headers,
    body: bodyInit,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

/** 把响应体读成短文本，只用于日志（错误详情要能看见，但不要把整页 XML 塞进日志） */
async function briefError(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.replace(/\s+/g, " ").slice(0, 300);
  } catch {
    return "(读不到响应体)";
  }
}

/* ------------------------------------------------------------------ */
/* 对外接口                                                            */
/* ------------------------------------------------------------------ */

/**
 * 取一份可用的配置；没配齐就返回 null。
 *
 * **`r2Configured()` 和真正发请求用的是同一个判定**（`getR2Configured`），
 * 不让「说配置好了、一用就报缺项」这种情况出现。
 */
async function usableSettings(): Promise<R2Settings | null> {
  if (!(await getR2Configured())) return null;
  return getR2Settings();
}

/**
 * 把一张图写进 R2，返回它的对象 key。
 *
 * key 规则见文件头第 3 条：`u<userId>/c<chatId>/<uuid>.<ext>`。
 *
 * 抛错的情形（调用方必须当「这一轮图没存上」处理）：
 *   - R2 没配；
 *   - mime 不在支持的四类里（落一个类型错误的扩展名比不落更糟）；
 *   - 空字节（多半是上游传来的 data URI 解坏了，存进去只会变成裂图）；
 *   - R2 返回非 2xx / 网络超时。
 *
 * @param bytes 发给上游的**那一份**字节（不做二次压缩、不存缩略图，见方案文档 §3.1）
 */
export async function putImage(
  userId: number,
  chatId: number,
  bytes: Uint8Array,
  mime: string,
): Promise<{ key: string }> {
  const settings = await usableSettings();
  if (!settings) throw new Error("R2 未配置（relay_settings / 环境变量都缺）");

  const ext = MIME_EXT[mime.toLowerCase().trim()];
  if (!ext) throw new Error(`不支持的图片类型：${mime}`);

  if (!Number.isFinite(userId) || userId <= 0) {
    // 归属前缀是鉴权的一半，拼不出合法的 u<id>/ 宁可失败也不落一个谁都能猜的 key
    throw new Error(`非法的 userId：${userId}`);
  }
  if (bytes.byteLength === 0) throw new Error("图片字节为空");

  /*
   * chatId 可能是 0 / null（新建会话第一轮还没建出会话行，契约 1.2 写 `c0`）。
   * 这里**不报错**：中间段只是分组，归属只看 `u<userId>/` 前缀。
   */
  const chatSeg = Number.isFinite(chatId) && chatId > 0 ? chatId : 0;
  const key = `u${userId}/c${chatSeg}/${randomUUID()}.${ext}`;

  const res = await signedFetch(settings, {
    method: "PUT",
    key,
    body: bytes,
    headers: { "content-type": mime },
  });
  if (!res.ok) {
    throw new Error(`R2 上传失败 HTTP ${res.status}：${await briefError(res)}`);
  }
  // 响应体用完即弃：连接要能回收，别把 socket 挂在未读的响应上
  await res.arrayBuffer().catch(() => undefined);
  return { key };
}

/** 从对象 key 的扩展名推 mime；认不出返回 null */
function mimeFromKey(key: string): string | null {
  const ext = key.toLowerCase().split(".").pop() ?? "";
  return EXT_MIME[ext] ?? null;
}

/**
 * 按 key 取一张图。**对象不存在返回 null，不抛。**
 *
 * 为什么这里不抛：它挂在「追问历史图片」的链路上，一张图取不到应当是
 * 「这一张跳过 + 系统里说明」，不是整轮失败。而真正的故障（网络、配置）
 * 也都收敛成 null——调用方对这两种情况的行为一样：跳过。
 * 只有「判不出 mime」这种代码层面的意外才返回 null 之外的兜底：用扩展名推。
 *
 * mime 的来源：R2 在 PUT 时把 `content-type` 存成了元数据，GET 会带回来。
 * 万一对端没回（比如走的是自定义域名且响应头被改写），退回按 key 扩展名推。
 */
export async function getImage(key: string): Promise<R2Image | null> {
  if (!key) return null;
  const settings = await usableSettings();
  if (!settings) return null;

  try {
    const res = await signedFetch(settings, { method: "GET", key });
    if (res.status === 404) {
      // 正常业务分支：key 过期 / 被清理过。不要打日志刷屏
      await res.arrayBuffer().catch(() => undefined);
      return null;
    }
    if (!res.ok) {
      console.error(`[r2] 读对象失败 HTTP ${res.status}：${await briefError(res)}`);
      return null;
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const contentType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    const mime = MIME_EXT[contentType] ? contentType : mimeFromKey(key);
    if (!mime) {
      console.error(`[r2] 判不出对象的图片类型：${key}（content-type=${contentType || "空"}）`);
      return null;
    }
    return { bytes, mime };
  } catch (e) {
    console.error("[r2] 读对象出错：", (e as Error).message);
    return null;
  }
}

/**
 * 批量删对象。**失败只记日志，绝不抛。**
 *
 * 调用时机是「会话的数据库记录已经删完了」（见 `chatStore.deleteChat`）：
 * 这时候对象的存留只影响存储费用，不影响用户看到的东西。抛出去会让
 * 调用方以为删除失败、让用户重试，而重试只会拿到 404。
 *
 * 单个 DeleteObjects 请求最多 1000 个 key，超了分批；某批失败不影响后面的批次
 * ——一批里混了一个坏 key 就整批放弃，剩下的孤儿只能等按前缀清理，不划算。
 */
export async function deleteImages(keys: string[]): Promise<void> {
  // 空数组直接返回：不发请求，也别让调用方为「没有图」多绕一次配置读取
  const unique = [...new Set(keys.filter((k) => typeof k === "string" && k.trim()))];
  if (unique.length === 0) return;

  const settings = await usableSettings();
  if (!settings) {
    console.warn(`[r2] 未配置，跳过删除 ${unique.length} 个对象（只留数据库清理，对象等按前缀清理）`);
    return;
  }

  for (let i = 0; i < unique.length; i += DELETE_BATCH) {
    const batch = unique.slice(i, i + DELETE_BATCH);
    try {
      // DeleteObjects 的请求体是 XML；key 里的 `&<>` 必须转义，否则对端解析失败
      const body = new TextEncoder().encode(
        `<Delete><Quiet>true</Quiet>${batch
          .map((k) => `<Object><Key>${escapeXml(k)}</Key></Object>`)
          .join("")}</Delete>`,
      );
      /*
       * 批量删用的是 POST + `?delete=`：查询串要**同时**进签名和实际 URL。
       * 签名侧传 `query`，发请求时 `signedFetch` 会把同一份查询串拼上 URL——
       * 两边一定是同一个字符串，不会因为编码差异炸成 SignatureDoesNotMatch。
       */
      const res = await signedFetch(settings, {
        method: "POST",
        key: "",
        body,
        headers: { "content-type": "application/xml" },
        query: { delete: "" },
      });
      if (!res.ok) {
        console.error(`[r2] 批量删对象失败 HTTP ${res.status}：${await briefError(res)}`);
      }
      await res.arrayBuffer().catch(() => undefined);
    } catch (e) {
      // 这里**绝不能**把异常往上抛：删会话的主流程已经走完，见函数注释
      console.error("[r2] 批量删对象出错：", (e as Error).message);
    }
  }
}

/** XML 文本转义（只转 Delete 请求体里可能出现的三个，够用且不会过度转义） */
function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * 连通性自检：对桶发一次 `HEAD`（bucket 级、空 body）。**只验证签名，不写任何东西。**
 *
 * 管理面板的「测试连接」按钮用它。`true` = 凭据对、桶存在、签名算法正确。
 *
 * 为什么是 `HEAD` 桶而不是 `GET` 桶（列对象）：`GET /<bucket>` 是
 * `ListObjectsV2`，需要 `ListBucket` 权限；只给了「读写这个桶里对象」的 token
 * 未必有它，但对上传 / 读图完全够用。用 LIST 判会得到一个「其实能用、
 * 却显示测试不通过」的假阴性。`HEAD /<bucket>` 只要桶存在、凭据有效就回 200。
 *
 * 失败一律返回 false（不抛）：它是个给人点的按钮，失败原因进日志就够了。
 * 403 单独说明一句——那多半是凭据或权限配错，而不是网络问题。
 */
export async function headBucket(): Promise<boolean> {
  const settings = await usableSettings();
  if (!settings) {
    console.error("[r2] headBucket：配置不齐");
    return false;
  }
  try {
    // bucket 级请求：路径停在 `/<bucket>`，没有对象 key
    const res = await signedFetch(settings, { method: "HEAD", key: "" });
    if (!res.ok) {
      console.error(`[r2] headBucket 失败 HTTP ${res.status}：${await briefError(res)}`);
      if (res.status === 403) console.error("[r2] 403 通常是 access key / secret / account id 对不上，或 token 没有这个桶的权限");
      return false;
    }
    await res.arrayBuffer().catch(() => undefined);
    return true;
  } catch (e) {
    console.error("[r2] headBucket 出错：", (e as Error).message);
    return false;
  }
}
