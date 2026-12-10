import type { NextRequest } from "next/server";
import { statsEnabled } from "@/lib/config";
import { getWaffoWebhookPublicKey, type WaffoEnv } from "@/lib/settings";
import { hitRateLimit } from "@/lib/ratelimit";
import { parseEvent, verifyWebhookSignature } from "@/lib/waffo";
import { saveEvent } from "@/lib/waffoEventStore";
import { creditPendingOrders, processEventCredit } from "@/lib/waffoCredit";

export const dynamic = "force-dynamic";

/**
 * Waffo Pancake Webhook 入口（公开路由，**必须存在**）。
 *
 *   POST /api/pay/waffo/webhook
 *   → 200 已收下并**已处理到底**（`{ ok: true }`，首次与重试都是 200）
 *   → 401 验签不通过 / 缺签名头 / 验过了但钥匙环境与 `mode` 不符
 *   → 400 body 不是合法事件
 *   → 503 两把公钥都没配 / 公钥解析不了 / 落库失败 / **入账失败**（**触发 Waffo 重试**，不是丢事件）
 *   → 429 进程内限流
 *
 * ## 当前阶段（2026-12-10）：收、验、存、**入账**
 *
 * 送达顺序是「验签 → 解析 → **落库去重** → **入账** → 200」。入账那一层在
 * `lib/waffoCredit.ts`：按 `orderMerchantExternalId` 归户，额度只取订单行的
 * `usd_amount`（回调金额只做对账），事务函数 `credit_pay_order` 里 CAS 订单并
 * **仅 prod** 加额度。
 *
 * **`duplicate` 不等于已入账**——这是这条链路上最容易错的一条。重试到达时
 * `saveEvent` 返回 duplicate，但**首次投递的入账可能刚失败过**（那时回的是 503）。
 * 所以入账**无论 saved 还是 duplicate 都要尝试**，判据是事件行自己的
 * `credit_state`，而不是「这是第几次到达」。详见 `waffoCredit.ts` 文件头。
 *
 * 入账抛异常 / 结果需要重试 → **回 503**：事件已经落库，对方重试不会重复落库，
 * 也不会重复入账（事务函数的 CAS + 事件行终态判断）。吞掉回 200 等于「对方认为送达、
 * 我方钱没加、下次没人再推」。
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
 * ## 双环境选钥：从「读环境头」改成「两把都验 + mode 强绑定」（W1，2026-12-10）
 *
 * Waffo 的 Test 与 Production 是**两套平台级密钥**（所有店铺共用一个 Test key、
 * 一个 Prod key）。以前 `relay_settings` 只存了一把（实测是 Test 那把），
 * 于是真实付款（`prod` 推送）必然验签失败——钱付了、事件进不来，而且验签代码
 * 看起来完全正确、无从下手。这就是 W1。现在拆成
 * `waffo_webhook_public_key_test` / `waffo_webhook_public_key_prod` 两个键。
 *
 * **最初的方案是按 `X-Environment` 头选钥匙，这个方案查证后废弃了。**
 * 官方文档 <https://docs.waffo.ai/api-reference/webhooks>「载荷格式 → 请求头」
 * 正式列出的**只有** `Content-Type` / `X-Waffo-Signature` / `X-Waffo-Event`，
 * 并没有 `X-Environment`；该头只出现在「环境隔离」那张表里，主要服务于**出站** API 调用
 * （切换 test/live），而且官方鉴权文档明确说 API Key 鉴权**不需要**这个头。
 * 官方 SDK `verifyWebhook()` 的源码也从不读环境头。
 * 后果推演一下：如果按头缺失就拒绝上线，而真实推送根本不带这个头，
 * 那么**每一笔真实付款都会被我们自己拒掉**——比原来的 bug 严重得多。
 * 所以「读头选钥」这条路整条删掉，不留兜底分支。
 *
 * 现在的做法是**两把都验，再把「验中的是哪把钥匙」和 body 里的 `mode` 强绑定**：
 *
 *   1. 按 `prod` → `test` 的顺序取两把公钥（各自独立读，读不到就是 null）；
 *   2. 两把都没配 → 503（配置问题，Waffo 会重试，事件不丢）；
 *   3. 先拿 prod 公钥验，不通再拿 test 公钥验；仍不通 → 401；
 *   4. 验签通过之后才解析 body，读出 `event.mode`；
 *   5. **验中的那把钥匙所属的环境必须等于 `event.mode`，否则 401**——
 *      prod 钥匙验过但 `mode=test` → 401；test 钥匙验过但 `mode=prod` → 401；
 *      连 `mode` 字段都没有 → 同样 401（缺字段等于声称不清自己是谁，不能当对）。
 *
 * **为什么「两把都验」在这里是安全的，而之前坚决反对**：之前反对的是
 * 「两把里随便哪把验过就放行」，那等于让 Test 私钥签的事件冒充 Prod——
 * 而 Test 是**所有店铺共用**的一套密钥，它的可信范围只到「有人拿 Waffo 测试环境签过」，
 * 够不着「真实付款成功了」。现在多绑了一道 `mode` 一致性：攻击者拿 Test 私钥签一条
 * `mode: "prod"` 的事件，test 公钥确实能验过，但第 5 步会发现「验中的钥匙环境(test)
 * ≠ 声明的环境(prod)」当场 401；他要是老老实实签 `mode: "test"`，那它就只是一条
 * test 事件，Prod 公钥验不过它，落库后 W2 入账时也按 `mode` 区分真假、不入账。
 * **钥匙来源和声明来源必须对得上**，这比只靠请求头选钥更严格：请求头是未签名的，
 * 攻击者可以随便填；`mode` 在签名覆盖的 body 里，改一个字签名就废。
 *
 * 和官方 SDK 的差别也在这里：SDK 是「prod 试不过就试 test，验过就信」，
 * 没有第 5 步。我们之所以能放心地照着它的验签顺序做，全靠自己补上这道绑定。
 *
 * ## 环境头日志：**暂不依赖，仅观测**
 *
 * 下面会打一行 `x-environment` / `x-waffo-environment` 的原值（没有就打 `-`）。
 * 定位是**观测**，不是决策：目的只有一个——用户第一次真付钱时能从 Vercel 日志里
 * 确认 Waffo 到底发不发这个头、什么大小写。
 *
 * 为什么现在一次都不能拿它做判断：上面已经论证过，官方请求头清单里根本没有它；
 * 一旦按它选钥，头不来的那天就是全量 401/400。将来若日志证实在真实推送里它
 * **稳定存在**，再单独讨论要不要收紧——那也是一次有数据支撑的改动，
 * 不是今天凭「文档里有这个头」拍脑袋定的事。有数据和没数据，改法完全不同。
 *
 * ## 唯一约束与「回 200 的时机」
 *
 * 先落库、再入账、最后回 200（见 waffoEventStore.ts 文件头）。重试到达时 insert
 * 撞唯一约束 → 当 duplicate → **照样尝试入账**。落库失败或入账未完成才回 503 让它重试——
 * 这就是「重复投递最多算重复、不能算丢」的全部依靠。
 *
 * 顺序不能反过来：先回 200 再异步入账，入账失败就没人再推第二次，那笔钱会永远悬着。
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

/**
 * 验签顺序：prod 在前。与官方 SDK 的 `// Auto-detect: try prod first, then test` 一致，
 * 日志顺序两边对得上，排障时不用来回换脑子；另外正式环境事件占绝大多数，先验它省一次 RSA。
 */
const VERIFY_ORDER: readonly WaffoEnv[] = ["prod", "test"];

/** 错误响应：**不带 detail**。对方是机器，细节只进服务端日志，不回显给外部 */
function reject(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

/**
 * 验签失败时，把 body 里**能用来定位问题的几个元字段**摘出来打一行。
 *
 * 为什么需要它：Prod 那把钥匙在生产后台**没有免费手段可以预演**（生产模式没有测试推送，
 * 要伪造一条 prod 事件得握有 Waffo 的私钥）。所以第一次真实付款推送往往就是第一次
 * 见到 prod 事件——那一次日志是唯一的诊断材料，必须够用。
 *
 * **只摘元数据，不摘内容**：
 *   - 取 `eventType` / `eventId` / `storeId` / `mode` 四个短字符串，各截到 120 字符；
 *   - **绝不打印 `data`**：里面有买家邮箱、账单地址、金额明细，属于用户个人数据，
 *     不该因为一次验签失败就整份进日志（Vercel 日志的留存与访问面大得多）。
 *   - body 不是合法 JSON 时只打长度和头 80 字符——那种情况本身就要看原始内容才排得了。
 *
 * 注意这是**未验签的内容**，只用于人工排障，任何判断都不能建立在它上面。
 */
function bodyDigest(rawBody: string): string {
  const clip = (v: unknown): string =>
    typeof v === "string" ? JSON.stringify(v.slice(0, 120)) : "?";
  let obj: unknown;
  try {
    obj = JSON.parse(rawBody);
  } catch {
    return `body 非 JSON（${rawBody.length} 字节）：${JSON.stringify(rawBody.slice(0, 80))}`;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return `body 不是对象（${rawBody.length} 字节）`;
  }
  const rec = obj as Record<string, unknown>;
  return (
    `eventType=${clip(rec.eventType)} eventId=${clip(rec.eventId)} ` +
    `storeId=${clip(rec.storeId)} mode=${clip(rec.mode)}`
  );
}

export async function POST(req: NextRequest) {
  const limit = hitRateLimit("waffo:webhook", WEBHOOK_LIMIT, WEBHOOK_WINDOW_MS);
  if (!limit.allowed) {
    console.error("[waffo] webhook 限流拒绝");
    return reject(429, "请求太频繁");
  }

  /*
   * 环境头原值：**只做观测，不参与任何判断**（理由见文件头「环境头日志」一节）。
   * 缺头时打 `-` 而不是 `undefined`：日志里一眼就能看出「这个头根本没来」；
   * 头来了但是空串会原样打成空的，两者仍可区分——这正是将来收紧时最需要分清的一件事。
   */
  console.log(
    `[waffo] webhook 环境头原值：x-environment=${req.headers.get("x-environment") ?? "-"}` +
      ` x-waffo-environment=${req.headers.get("x-waffo-environment") ?? "-"}`,
  );

  // 原始 body **必须**原样读：签名原文是 `${t}.${原始字节}`，先 parse 再 stringify 会恒失败
  const rawBody = await req.text();
  const signature = req.headers.get("x-waffo-signature");

  /*
   * 两把公钥各读各的，**不拼成一个字符串**（见 settings.ts 里 Test 键的注释）。
   * 这里重复调两次 `getWaffoWebhookPublicKey` 而不是让契约层给个「一次取两把」的辅助函数，
   * 是为了让这个文件只依赖已有的公开接口；将来真加了辅助函数再换。
   */
  const keys: Record<WaffoEnv, string | null> = {
    prod: await getWaffoWebhookPublicKey("prod"),
    test: await getWaffoWebhookPublicKey("test"),
  };

  if (!keys.prod && !keys.test) {
    // 一把都没配 ≠ 验签失败。单独 503：管理员一眼能看出「是还没配」，不然会去查签名算法
    console.error(
      "[waffo] 收到 webhook，但 relay_settings.waffo_webhook_public_key_prod 与 " +
        "waffo_webhook_public_key_test 都未配置",
    );
    return reject(503, "Webhook 未配置");
  }

  /** 验中的那把钥匙属于哪个环境；null = 两把都没验过 */
  let matchedEnv: WaffoEnv | null = null;
  /** 每个「本该验却没验过」的失败原因，按环境记下来，最后一起打进日志 */
  const failures: { env: WaffoEnv; reason: string }[] = [];

  for (const env of VERIFY_ORDER) {
    const pem = keys[env];
    // 没配的那一把直接跳过——它不是「验签失败」，只是没有这把钥匙可用
    if (!pem) continue;

    const verified = verifyWebhookSignature(rawBody, signature, pem);
    if (verified.ok) {
      matchedEnv = env;
      break;
    }
    failures.push({ env, reason: verified.reason });
  }

  if (!matchedEnv) {
    /*
     * 公钥本身解析不了（配错了 / 粘贴时截断）：这是**配置问题**，不是签名问题。
     * 两把里只要有一把是「解析不了」，就按 503 处理——否则会被误修成「验签逻辑错了」。
     * 判断放在汇总日志之后，好让日志里两把的 reason 都能看到。
     */
    const unparsable = failures.find((f) => f.reason.startsWith("Webhook 公钥无法解析"));
    /*
     * 两把各自失败的原因**都**打出来。只打最后一条的话，排障时分不清
     * 「prod 钥匙配错了」和「test 钥匙根本没用上」——这两件事的修法完全不同：
     * 前者去后台改配置，后者说明事件本来就该由另一把验。
     */
    console.error(
      `[waffo] 验签失败（两把公钥都没验过）：${failures
        .map((f) => `${f.env}→${f.reason}`)
        .join("；")}｜${bodyDigest(rawBody)}`,
    );
    if (unparsable) return reject(503, "Webhook 未配置");
    return reject(401, "签名不合法");
  }

  // 验签通过之后才解析：在此之前 body 里的任何字段都不可信
  const parsed = parseEvent(rawBody);
  if (!parsed.ok) {
    console.error(`[waffo] 验签通过但事件无法解析：${parsed.reason}`);
    return reject(400, "事件格式不对");
  }
  const event = parsed.event;

  /*
   * 关键一步：**验中的钥匙环境必须严格等于 body 里的 mode**。
   *
   * 这是「两把都验」能安全成立的全部前提。删掉这一行，Test 私钥签的 `mode: "prod"`
   * 事件就会被放行，两把都验立刻退化成「试过就信」（见文件头安全性论证）。
   *
   * **用 `!==` 严格比较，不 trim、不 toLowerCase。** 这条绑定本身就是伪造防护，
   * 宽松等于自己开口子：`parseWaffoEnv()` 那种「大小写不敏感」是为**未签名**的
   * 请求头准备的，而 `mode` 在签名覆盖的 body 里，它说 `"PROD"` 就是在说一件
   * 我们没约定过的事，只能当不符。实测样本里 mode 一直是小写 `test` / `prod`，
   * 严格匹配没有误伤风险；万一哪天对端真改了大写，日志里会明确打出
   * `body.mode="PROD"`，一眼就能看出是格式问题而不是验签问题。
   *
   * `mode` 缺失（undefined）自然也 !== 任何环境，同样 401：事件自己都说不上来
   * 是哪个环境，而下游入账要按 mode 分真假，放过去等于让它带着 undefined 往下流。
   */
  if (event.mode !== matchedEnv) {
    console.error(
      `[waffo] 验签通过但环境不符：eventId=${event.eventId} ` +
        `验中的钥匙=${matchedEnv} body.mode=${JSON.stringify(event.mode)}`,
    );
    return reject(401, "签名不合法");
  }

  // 先留一行日志：线上没登录后台也能在 Vercel 日志里看到「收到了什么」
  console.log(
    `[waffo] 收到 ${event.eventType} eventId=${event.eventId} store=${event.storeId} mode=${event.mode}`,
  );

  if (!statsEnabled()) {
    // 没配 Supabase 就存不了，回 503 让它重试；重试次数用尽后事件会留在 Waffo 后台的投递记录里
    console.error("[waffo] 统计未启用（缺 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY），无法落库");
    return reject(503, "统计未启用");
  }

  let saved: "saved" | "duplicate";
  try {
    saved = await saveEvent(event, rawBody);
    if (saved === "duplicate") {
      console.log(
        `[waffo] 重复投递：${event.eventType} eventId=${event.eventId}` +
          `（落库去重；**入账不因 duplicate 跳过**，继续按事件行的 credit_state 走）`,
      );
    }
  } catch (e) {
    // 落库失败必须回非 2xx，否则 Waffo 认为送达成功、不再重试，事件就丢了
    console.error("[waffo] 事件落库失败：", (e as Error).message);
    return reject(503, "暂存失败");
  }

  /*
   * 入账：**saved 和 duplicate 走完全同一条路**。
   *
   * 「duplicate 时也尝试入账」是本任务的关键点：duplicate 只说明这条事件存过了，
   * 说明不了钱加上了——首次投递的入账可能失败过（并回了 503）。真正的判据在
   * `processEventCredit` 里：读事件行，已经是终态就幂等返回，其余都重新尝试。
   * 所以这里**不许**写 `if (saved === "saved")` 之类的短路。
   *
   * `environment` 直接取 `event.mode`：上面已经强校验过「验中的公钥环境 === body.mode」，
   * 它是**签名覆盖过的可信值**。不用 `waffo_environment` 那个配置开关——那管出站下单，
   * 管不着这条入站事件属于哪个环境（用配置判断会让迟到的 test 事件在切 prod 后动真额度）。
   */
  const outcome = await processEventCredit({
    event,
    environment: event.mode === "prod" ? "prod" : "test",
  });

  console.log(
    `[waffo] 入账结果 ${saved} → state=${outcome.state ?? "-"} action=${outcome.action}` +
      `${outcome.idempotent ? "（幂等命中，未重复入账）" : ""}` +
      `｜${event.eventType} eventId=${event.eventId} mode=${event.mode}`,
  );

  /*
   * 顺手补一次别的待补账事件（**异步、绝不 await**）。
   *
   * 为什么需要它：`awaiting_order` 那条路回的是 200，对方不会再推，而补账入口原先
   * 没有任何人调用——等于「明知没入账却永久 200」。这里让它有个自然触发点：
   * 只要还在收 Webhook，积压就会被消化。**不是 cron 的替代品**，是「有人来就扫一点」。
   *
   * 为什么绝不 await：Waffo 要求 10 秒内回 2xx，而补账是「查库 + 最多 20 次事务 RPC」，
   * 把它放进响应路径会把一次 200 拖成超时，反而触发对方重试、越补越乱。
   *
   * 为什么是 `void ... .catch(...)` 而不是裸 `void creditPendingOrders(...)`：
   * 不带 catch 的话，补账失败会变成一次**未处理的 promise 拒绝**，在 Node 里可能
   * 直接终止进程。带上 catch，失败就只剩一行日志，**不影响本条事件的响应**。
   * 补账自己也是「一遍过、不重试」的：这次没补上的，下一个触发点（下一条 Webhook /
   * 用户刷订单列表 / 管理员手工补账）会再来。
   */
  void creditPendingOrders(20).catch((e) => {
    console.error(`[waffo] 顺带补账失败（不影响本条的响应）：${(e as Error).message}`);
  });

  if (outcome.action === "retry") {
    // 事件已落库：这一趟只是入账没成，让对方重试只会重试入账，不会重复落库
    console.error(`[waffo] 入账未完成，回 503 等 Waffo 重试：eventId=${event.eventId}`);
    return reject(503, "入账暂未完成");
  }

  // 首次和重试都回 200：让对方停止重试
  return Response.json({ ok: true, duplicate: saved === "duplicate" });
}
