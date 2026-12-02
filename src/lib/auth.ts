import { cookies } from "next/headers";
import {
  createHash,
  createHmac,
  randomBytes,
  scrypt,
  timingSafeEqual,
  type ScryptOptions,
} from "node:crypto";
import { SUPABASE_SERVICE_KEY } from "./config";
import type { SessionUser } from "./types";

export type { SessionUser } from "./types";

/**
 * 密码哈希 + 会话签发/校验。**只做这两件事**。
 *
 * 用 node:crypto 自带的 scrypt，不引 bcrypt / argon2：
 * 那些要编译原生模块，手机和 Vercel 上装起来都容易出问题，scrypt 够用了。
 *
 * 会话不用 JWT 库，自己签一个 HMAC 令牌塞进 httpOnly Cookie：
 * 内容只有用户 id / 用户名 / 角色 / 过期时间，签名密钥在服务端。
 *
 * 这里不认识 relay_users 表（不 import users.ts）：users.ts 要这里的哈希函数，
 * 反过来这里再要 users.ts 就成环了。需要「拿会话去库里查最新用户」的
 * 编排逻辑在 session.ts，方向是 session → auth + users 的单向依赖。
 * 页面 / 接口要「当前登录用户」请 import from "@/lib/session"。
 */

/*
 * ---- scrypt 参数 ----
 * N=16384 是 OWASP 给「交互式登录」的推荐值，单次约 50~100ms；
 * r/p 用库默认的 8/1。参数写进哈希串里，以后调高也能认旧密码。
 * maxmem 要显式放大：Node 默认上限 32MB，N=16384 大约要 16MB，留够余量更稳。
 */
const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

/** 包一层 Promise，参数走 options 重载，免得每次自己拼回调 */
function scryptRun(
  password: string,
  salt: Buffer,
  N: number,
  r: number,
  p: number,
  keylen: number,
): Promise<Buffer> {
  const options: ScryptOptions = { N, r, p, maxmem: SCRYPT_MAXMEM };
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

/**
 * 哈希格式：scrypt$N$r$p$盐(base64)$哈希(base64)
 * 带前缀和参数是为了以后换算法 / 调参数时，老密码还能照原参数验。
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptRun(password, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P, SCRYPT_KEYLEN);
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64")}$${key.toString("base64")}`;
}

function safeEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** 校验密码。哈希串格式不对 / 算法不认识一律当「不对」，不抛异常 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p)) return false;

  const salt = Buffer.from(parts[4], "base64");
  const expected = Buffer.from(parts[5], "base64");
  if (!salt.length || !expected.length) return false;

  try {
    const actual = await scryptRun(password, salt, N, r, p, expected.length);
    return safeEqual(actual, expected);
  } catch {
    return false;
  }
}

/* ---------------- 会话 ---------------- */

export const SESSION_COOKIE = "relay_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 天

/**
 * 签名密钥来自 SESSION_SECRET。
 *
 * 没配的时候用「service role key」派生：它已经在环境里、是服务端专用的秘密，
 * 至少不会让所有人共用一把公开的固定密钥（那样谁都能自己签一个 admin cookie）。
 * 两者都没有（没连 Supabase）就退回每次启动随机生成，并警告一句——
 * 这对单实例没问题，多实例会互相不认对方的 cookie。
 */
let warnedRandomSecret = false;
let randomSecret: Buffer | null = null;

function sessionSecret(): Buffer {
  const configured = (process.env.SESSION_SECRET ?? "").trim();
  if (configured) return Buffer.from(configured, "utf8");
  if (SUPABASE_SERVICE_KEY) {
    return createHash("sha256").update(`olysad-relay-session:${SUPABASE_SERVICE_KEY}`).digest();
  }
  if (!randomSecret) {
    if (!warnedRandomSecret) {
      console.warn(
        "[auth] 没有 SESSION_SECRET 也没有 SUPABASE_SERVICE_ROLE_KEY，会话签名用本次启动的随机值；" +
          "重启后所有人要重新登录，多实例部署时 Cookie 互不认。正式部署请配 SESSION_SECRET。",
      );
      warnedRandomSecret = true;
    }
    randomSecret = randomBytes(32);
  }
  return randomSecret;
}

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

function mac(tokenPayload: string): string {
  return b64url(createHmac("sha256", sessionSecret()).update(tokenPayload).digest());
}

/** 签一个会话令牌：base64url(JSON).签名。只有服务端能验，客户端改一字节就失效 */
export function signSession(user: SessionUser): string {
  const payload = {
    id: user.id,
    username: user.username,
    role: user.role,
    // 会话版本号：库里对不上就让这张令牌作废（改密 / 强制下线时 +1）。
    // 字段名用 v 而不是 sessionVersion，纯粹是让 Cookie 短一点。
    v: user.sessionVersion,
    exp: Date.now() + SESSION_TTL_MS,
  };
  const tokenPayload = b64url(Buffer.from(JSON.stringify(payload), "utf8"));
  return `${tokenPayload}.${mac(tokenPayload)}`;
}

/** 验令牌并取出用户信息；签名不对 / 过期 / 解析失败一律 null */
export function verifySession(value: string | undefined | null): SessionUser | null {
  if (!value) return null;
  const idx = value.lastIndexOf(".");
  if (idx <= 0) return null;
  const tokenPayload = value.slice(0, idx);
  const sig = value.slice(idx + 1);
  const expected = mac(tokenPayload);
  if (!safeEqual(Buffer.from(sig), Buffer.from(expected))) return null;

  try {
    const obj = JSON.parse(Buffer.from(tokenPayload, "base64url").toString("utf8")) as {
      id?: unknown;
      username?: unknown;
      role?: unknown;
      v?: unknown;
      exp?: unknown;
    };
    const id = Number(obj.id);
    const exp = Number(obj.exp);
    const role = obj.role === "admin" ? "admin" : "user";
    if (!Number.isInteger(id) || id <= 0) return null;
    if (!Number.isFinite(exp) || Date.now() >= exp) return null;
    if (typeof obj.username !== "string") return null;
    // 老 Cookie 里没有 v：按 0 处理。这样上线时已有的登录不会被一刀切掉，
    // 等库里 session_version 变成 1（改密 / 强制下线）后它们才会失效。
    const rawV = Number(obj.v);
    const sessionVersion = Number.isInteger(rawV) && rawV >= 0 ? rawV : 0;
    return { id, username: obj.username, role, sessionVersion };
  } catch {
    return null;
  }
}

/**
 * Cookie 属性。Secure 只在 HTTPS 下加：
 * 本地用 http://IP:端口 测试时，带 Secure 的 Cookie 会被浏览器直接丢弃，
 * 表现成「登录成功又跳回登录页」。
 */
export function sessionCookieOptions(req?: Request) {
  let isHttps = false;
  if (req) {
    const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
    isHttps = proto ? proto === "https" : new URL(req.url).protocol === "https:";
  }
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/",
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
    secure: isHttps,
  };
}

/**
 * 把 cookie 选项拼成 Set-Cookie 的属性串。
 * Route Handler 里手写响应头要用（Response.json 不认 cookies() 的写入）。
 */
export function serializeCookie(opts: ReturnType<typeof sessionCookieOptions>): string {
  const parts = [`Path=${opts.path}`, `Max-Age=${opts.maxAge}`, "HttpOnly", "SameSite=Lax"];
  if (opts.secure) parts.push("Secure");
  return parts.join("; ");
}

/** 服务端写会话 Cookie（Server Action / Route Handler 用） */
export async function setSession(user: SessionUser): Promise<void> {
  const jar = await cookies();
  jar.set(SESSION_COOKIE, signSession(user), sessionCookieOptions());
}

/** 清掉会话 Cookie */
export async function clearSession(): Promise<void> {
  const jar = await cookies();
  jar.set(SESSION_COOKIE, "", { ...sessionCookieOptions(), maxAge: 0 });
}
