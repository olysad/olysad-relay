import type { NextRequest } from "next/server";
import { statsEnabled } from "@/lib/config";
import { getWaffoWebhookPublicKey } from "@/lib/settings";
import { hitRateLimit } from "@/lib/ratelimit";
import { parseEvent, verifyWebhookSignature } from "@/lib/waffo";
import { saveEvent } from "@/lib/waffoEventStore";

export const dynamic = "force-dynamic";

/**
 * Waffo Pancake Webhook 入口（公开路由，**必须存在**）。
 *
 *   POST /api/pay/waffo/webhook
 *   → 200 已收下（`{ ok: true }`，首次与重试都是 200）
 *   → 401 验签不通过 / 缺签名头
 *   → 400 body 不是合法事件
 *   → 503 公钥没配 / 落库失败（**触发 Waffo 重试**，不是丢事件）
 *   → 429 进程内限流
 *
 * ## 当前阶段（2026-12-10）：只收、验、存，**不入账**
 *
 * 送达顺序是「验签 → 解析 → 落库去重 → 200」。入账要等测试推送把字段看全了再写，
 * 方案见 `docs/future/WAFFO.md`。所以这里没有任何「加额度」的动作。
 *
 * ## 为什么这个文件必须存在（不是可选的优化）
 *
 * 兜底路由 `src/app/[...path]/route.ts` 会吃掉所有没人认领的路径。
 * 这条路径要是没有自己的 route：没有 `sk-oly-*` 密钥时它回 401，
 * 带着密钥时它会把 webhook 请求**当成转发请求发给上游**。
 * 爱发电那几条 `/api/pay/afdian/*` 一直没出事，就是因为每条都有专属文件——
 * 这条同理，不能靠兜底路由「碰巧」处理。
 *
 * ## 验签是唯一的一道门
 *
 * 这个接口匿名可达、**不认 Cookie / 不认 API 密钥**（Waffo 不会带这两种东西）。
 * 凡是过了验签的，就等于「Waffo 用测试/正式私钥签过它」；
 * 之后才敢读 `mode`（test/prod）和 `storeId`。验签前解析出来的字段一个都不信。
 *
 * ## 唯一约束与「回 200 的时机」
 *
 * 先落库、后回 200（见 waffoEventStore.ts 文件头）。重试到达时 insert 撞唯一约束
 * → 当 duplicate → 照样 200，对方停止重试。落库失败才回 503 让它重试——
 * 这就是「重复投递最多算重复、不能算丢」的全部依靠。
 */

/**
 * 进程内限流，按固定桶名。
 *
 * 不用共享计数（`hitRateLimitShared`）：被打的时候每次请求都写一行数据库，
 * 等于帮对方放大成数据库攻击，和「无效密钥」那条同理（见 ratelimit.ts 文件头）。
 * 阈值给得比转发宽松：webhook 是低频事件（一笔钱一条），一次重试风暴也就几条；
 * 60 次/分钟足够正常用量，脚本刷也打不穿。
 */
const WEBHOOK_LIMIT = 60;
const WEBHOOK_WINDOW_MS = 60_000;

/** 错误响应：**不带 detail**。对方是机器，细节只进服务端日志，不回显给外部 */
function reject(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export async function POST(req: NextRequest) {
  const limit = hitRateLimit("waffo:webhook", WEBHOOK_LIMIT, WEBHOOK_WINDOW_MS);
  if (!limit.allowed) {
    console.error("[waffo] webhook 限流拒绝");
    return reject(429, "请求太频繁");
  }

  // 原始 body **必须**原样读：签名原文是 `${t}.${原始字节}`，先 parse 再 stringify 会恒失败
  const rawBody = await req.text();
  const signature = req.headers.get("x-waffo-signature");
  const sigDebug = req.headers.get("x-sig-debug") === "1";

  const pem = await getWaffoWebhookPublicKey();
  // 【临时诊断，查完删】把验签失败的**原因**带回来
  if (sigDebug) {
    const v = pem ? verifyWebhookSignature(rawBody, signature, pem) : { ok: false, reason: "pem 为空" };
    return Response.json({ debug: true, pemLen: pem ? pem.length : 0, bodyLen: rawBody.length, sigHead: String(signature).slice(0, 20), reason: (v as any).reason, statsEnabled: statsEnabled() });
  }
  if (!pem) {
    // 没配公钥 ≠ 验签失败。单独 503：管理员一眼能看出「是还没配」，不然会去查签名算法
    console.error("[waffo] 收到 webhook，但 relay_settings.waffo_webhook_public_key 未配置");
    return reject(503, "Webhook 未配置");
  }

  const verified = verifyWebhookSignature(rawBody, signature, pem);
  if (!verified.ok) {
    // 公钥本身解析不了：同样按「配置问题」回 503，否则会被误修成「验签逻辑错了」
    if (verified.reason.startsWith("Webhook 公钥无法解析")) {
      console.error(`[waffo] ${verified.reason}`);
      return reject(503, "Webhook 未配置");
    }
    console.error(`[waffo] 验签失败：${verified.reason}`);
    return reject(401, "签名不合法");
  }

  // 验签通过之后才解析：在此之前 body 里的任何字段都不可信
  const parsed = parseEvent(rawBody);
  if (!parsed.ok) {
    console.error(`[waffo] 验签通过但事件无法解析：${parsed.reason}`);
    return reject(400, "事件格式不对");
  }
  const event = parsed.event;

  // 先留一行日志：线上没登录后台也能在 Vercel 日志里看到「收到了什么」
  console.log(
    `[waffo] 收到 ${event.eventType} eventId=${event.eventId} store=${event.storeId} mode=${event.mode ?? "?"}`,
  );

  if (!statsEnabled()) {
    // 没配 Supabase 就存不了，回 503 让它重试；重试次数用尽后事件会留在 Waffo 后台的投递记录里
    console.error("[waffo] 统计未启用（缺 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY），无法落库");
    return reject(503, "统计未启用");
  }

  try {
    const result = await saveEvent(event, rawBody);
    if (result === "duplicate") {
      console.log(`[waffo] 重复投递已忽略：${event.eventType} eventId=${event.eventId}`);
    }
    // 首次和重试都回 200：让对方停止重试
    return Response.json({ ok: true, duplicate: result === "duplicate" });
  } catch (e) {
    // 落库失败必须回非 2xx，否则 Waffo 认为送达成功、不再重试，事件就丢了
    console.error("[waffo] 事件落库失败：", (e as Error).message);
    return reject(503, "暂存失败");
  }
}
