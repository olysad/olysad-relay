import { cookies } from "next/headers";
import { createHmac, timingSafeEqual } from "node:crypto";
import { DASHBOARD_PASSWORD } from "./config";

export const COOKIE_NAME = "relay_dash";
const MAX_AGE = 60 * 60 * 24 * 7; // 7 天

/** 用面板口令派生签名密钥，口令换了旧 cookie 自动失效 */
function sign(payload: string): string {
  return createHmac("sha256", DASHBOARD_PASSWORD || "no-password")
    .update(payload)
    .digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** 口令比对，防时序攻击 */
export function passwordMatches(input: string): boolean {
  if (!DASHBOARD_PASSWORD) return true;
  return safeEqual(input, DASHBOARD_PASSWORD);
}

/** 生成 cookie 值：<过期时间戳>.<签名> */
export function issueCookieValue(): string {
  const exp = Date.now() + MAX_AGE * 1000;
  const payload = String(exp);
  return `${payload}.${sign(payload)}`;
}

export function verifyCookieValue(value: string | undefined): boolean {
  if (!value) return false;
  const idx = value.lastIndexOf(".");
  if (idx <= 0) return false;
  const payload = value.slice(0, idx);
  const mac = value.slice(idx + 1);
  if (!safeEqual(mac, sign(payload))) return false;
  const exp = Number(payload);
  return Number.isFinite(exp) && Date.now() < exp;
}

/** 服务端组件里判断是否已登录 */
export async function isLoggedIn(): Promise<boolean> {
  if (!DASHBOARD_PASSWORD) return true; // 没设口令就不拦
  const jar = await cookies();
  return verifyCookieValue(jar.get(COOKIE_NAME)?.value);
}

export const COOKIE_OPTIONS = {
  httpOnly: true,
  sameSite: "lax" as const,
  path: "/",
  maxAge: MAX_AGE,
  secure: true,
};
