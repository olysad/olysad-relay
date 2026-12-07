import { timingSafeEqual } from "node:crypto";

import { getIpTrustMode, getOriginVerifyKey, type IpTrustMode } from "./settings";

/**
 * 取调用方的**可信**客户端 IP。
 *
 * ## 为什么 2026-12-04 重写（真实踩到）
 *
 * 生产 2026-12-04 在前面加了 Cloudflare。旧实现一律取 `x-forwarded-for` 的第一段，
 * 结果在经 CF 的路径上那段是 **CF 节点 IP**，不是客户端 IP：同一台机器连着两次请求，
 * 审计里记成 162.158.14.22 / 162.158.19.23 两个不同的 CF 节点，登录 IP 限流的两条请求
 * 落进了两个不同的桶，等于**彻底失效**。这不是猜的，是扒生产日志看出来的。
 *
 * 实测出来的三个路径（见 docs/ledger/PITFALLS.md 里「CDN 前置后按首段取 IP」那条）：
 *
 *   | 路径              | CF-Connecting-IP | X-Forwarded-For 首段        |
 *   | ----------------- | ---------------- | --------------------------- |
 *   | 经 Cloudflare     | 真实 IP          | CF 节点 IP（每次可能不同）  |
 *   | 绕 CF 直连 Vercel | 不存在           | 真实 IP（Vercel 会覆盖伪造值）|
 *   | 直连且无人写 XFF  | 无               | 无 → null，IP 桶关闭        |
 *
 * 所以「哪个头可信」不是看头本身、更不是看段位，而是**看配置声明**：
 * 部署时在后台把 `ip_trust_mode` 配成实际架构，代码照它取。所有策略都在
 * `resolveFromHeaders` 这一个纯函数里，一眼能看完。
 *
 * ## 为什么 CF 头要过共享密钥
 *
 * `CF-Connecting-IP` 是 CF 写进上游请求的，但**绕过 CF 直连 Vercel 时没人写它**——
 * 这时客户端自己塞一个 `CF-Connecting-IP: 1.2.3.4` 会原样到达。因此
 * `mode=cloudflare` 下**只有** CF Transform Rule 注入的 `X-Relay-Origin-Key`
 * 与库里 `origin_verify_key` 一致时，才认 `CF-Connecting-IP`；
 * 校验不通过就当作「这个请求没走 CF」，退回 XFF（那是 Vercel 写的真实 IP）。
 *
 * ## 拿不到就 fail-closed
 *
 * 配置读库失败、模式没配 / 非法值、头都没有——一律返回 `null`。
 * 调用方（限流、审计）拿 null 就是「IP 不可信」，不能拿它做键。
 * 宁可用户名桶兜着，也不要拿一个可能是攻击者写进来的值去限流。
 *
 * ## 头名大小写
 *
 * 一律用 `headers.get("小写名")`。`Headers` 自己就把头名归一化成小写，
 * 别写成比较大小写（见 docs/ledger/PITFALLS.md「别在 Route Handler 里指望头名严格区分大小写」）。
 */

/** IP 是从哪条路拿到的。`none` = 不可信 / 没拿到。 */
export type IpSource = "cf" | "vercel" | "none";

export interface ResolvedIp {
  ip: string | null;
  source: IpSource;
}

/** 只用到 headers.get，比 NextRequest 窄，测试里给个普通对象也能调 */
type HeaderGetter = { get(name: string): string | null };

/** 没拿到可信 IP 的唯一表示，避免各处写 `{ ip: null, source: "none" }` 写歪 */
const NONE: ResolvedIp = { ip: null, source: "none" };

/** 契约要求：IP 一律 trim 后截到 64 字符（够放 IPv6 带 zone / 端口的形式） */
function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const v = raw.trim().slice(0, 64);
  return v || null;
}

/**
 * 共享密钥的长度上限。取 512：
 *   - 真实密钥（32 字节随机 Base64 约 44 字符，十六进制约 64）远在范围内；
 *   - 挡住「几 MB 的大头把比较开销撑爆」这一类的资源消耗；
 *   - **绝不能用 64**：密钥普遍比 64 长，一旦按 IP 的规矩截断，
 *     截完的 presented 与完整的 expected 永远不等，密钥校验就整个失效了
 *     （2026-12-04 改这一版时就差点这么写，见下方 safeEqual）。
 */
const SECRET_MAX_LEN = 512;

/**
 * 取密钥类头：只 trim，**不做 IP 那种 64 截断**（原因见 SECRET_MAX_LEN）。
 *
 * 超过 SECRET_MAX_LEN 的**直接返回 null**（当作没给 / 不合法），而不是截断后再比较：
 * 截断会让「前 512 字符相同」的两个不同密钥变得相等——把「长度不合法的输入」
 * 变成了「校验通过」，方向正好反了。非法输入一律视为不匹配才是对的。
 */
function readSecretHeader(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const v = raw.trim();
  if (!v || v.length > SECRET_MAX_LEN) return null;
  return v;
}

/**
 * 恒定时间比较两个密钥。
 *
 * 为什么不用 `a === b`：逐字符比较会在「第几个字符开始不同」处提前返回，
 * 理论上能被计时攻击逐字节试出密钥。这里虽然走的是网络往返、噪声很大，
 * 但密钥校验是这道防线的唯一支点，没必要省这个。
 *
 * `timingSafeEqual` 在两边长度不等时**直接抛异常**，所以长度不同必须先返回 false。
 * （长度本身会泄露，这是恒定时间比较的固有代价，密钥是定长随机串，影响可忽略。）
 */
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  try {
    return timingSafeEqual(ba, bb);
  } catch {
    // 理论上走不到（长度已校验）；真出意外就当作不匹配，宁可不信任
    return false;
  }
}

/** XFF 的第一段。没有就 null（不往后面几段找：后面的段更不可信） */
function firstForwarded(headers: HeaderGetter): string | null {
  return normalizeIp(headers.get("x-forwarded-for")?.split(",")[0]);
}

/**
 * **纯判定核心**：不读数据库、不打日志、不抛异常。
 *
 * 由 `resolveClientIp` 把「模式 + 密钥」取出来喂进来，测试直接喂假值，
 * 所以 tests/clientIp.test.ts 不需要连库也能覆盖全部分支。
 *
 * @param mode      生效的信任模式（已由 settings 解析过，非法值不会出现在这里）
 * @param originKey 库里的 CF 共享密钥；`null` / 空串 = 没配
 * @param headers   请求头（用 `headers.get` 取，大小写不敏感由它保证）
 */
export function resolveFromHeaders(
  mode: IpTrustMode,
  originKey: string | null,
  headers: HeaderGetter,
): ResolvedIp {
  // 1) none：明确关闭 / 没配 / 配错。不读任何头，直接不可信。
  // 2) direct：直连部署（没有可信反代），XFF 谁都能写，同样不采信。
  //    这两种都不往下读头——读不到就等于没拿到，行为跟契约一致。
  if (mode !== "cloudflare" && mode !== "vercel") return NONE;

  if (mode === "vercel") {
    // Vercel 会覆盖 XFF，客户端塞的段不会进来；但拿不到还是 null
    const ip = firstForwarded(headers);
    return ip ? { ip, source: "vercel" } : NONE;
  }

  // mode === "cloudflare"
  //
  // ⚠️ 这里退回 XFF，在**当前部署下等于回到 2026-12-04 的原始 bug**：
  //   走 CF 的请求，XFF 首段就是 CF 节点 IP（162.158.14.22 / 162.158.19.23 那种，
  //   同一台机器每次可能不同），IP 桶会按 CF 节点计数、等于**彻底失效**。
  //   只有「绕 CF 直连 Vercel」的请求，这条降级才拿到真实 IP。
  //
  //   所以 `cloudflare` 模式下 `origin_verify_key` **是必配项，不是可选项**。
  //   暂时配不上密钥时，更安全的选择是把 `ip_trust_mode` 设成 `none`
  //   （明确关掉 IP 桶、只按用户名限流），而不是裸跑 cloudflare 让人误以为限流在工作。
  //
  //   不直接「没密钥就拒绝所有」的理由：那样会让全部请求拿不到 IP，行为跟 none 一样，
  //   但会掩盖「配置没做」这件事，运维更难发现。
  const expected = originKey?.trim() ?? "";
  const presented = readSecretHeader(headers.get("x-relay-origin-key"));
  if (expected && presented && safeEqual(presented, expected)) {
    const ip = normalizeIp(headers.get("cf-connecting-ip"));
    if (ip) return { ip, source: "cf" };
    /*
     * 密钥对了却没有 CF-Connecting-IP：正常 CF 出流量一定带这个头，所以这是
     * **配置漂移的信号**（最常见的来源是有人手动用 curl 模拟 CF 请求、或者 CF 侧
     * 规则改成了不注入某个头）。此时退回 XFF，行为与「密钥没配」一致。
     *
     * 为什么仍退回而不是直接判 null：退回至少还能拿到绕 CF 直连请求的真实 IP；
     * 判 null 会让所有请求都丢掉 IP，反而更难定位问题。但**必须留下痕迹**，
     * 否则又一次静默失效——2026-12-04 那次就是这么被瞒了半天的。
     */
    console.warn("[clientIp] 来源密钥校验通过但没有 cf-connecting-ip，退回 X-Forwarded-For");
  }

  // 密钥没配 / 不匹配 / 匹配但没有 CF 头 → 这个请求没经过（可信的）CF，退回 XFF。
  // ⚠️ 走 CF 的情况下这里拿到的是 CF 节点 IP，见上面那段警告。
  const ip = firstForwarded(headers);
  return ip ? { ip, source: "vercel" } : NONE;
}

/**
 * 解析可信客户端 IP。**禁止抛异常**：读配置失败、数据库挂了、头长得离谱，
 * 一律返回 `{ ip: null, source: "none" }`，让限流退回只按用户名。
 *
 * 副作用只有「读配置」这一步，判定全在 `resolveFromHeaders` 里。
 */
export async function resolveClientIp(req: { headers: HeaderGetter }): Promise<ResolvedIp> {
  let mode: IpTrustMode;
  let originKey: string | null;
  try {
    /*
     * 两项配置并行读（而不是先读 mode 再决定要不要读 key）。
     *
     * 理由：这两项都带 60 秒内存缓存，命中时是纯 CPU、开销可忽略；
     * 只有冷启动 / 后台刚改过（invalidateSetting 把缓存清了）那第一个请求会真的查库。
     * 串行的话那个请求要付两次往返；并行只付一次。
     *
     * 代价：none / direct 模式下也会多读一次（缓存命中时约等于免费）。
     * 用 `mode === "cloudflare" ? getOriginVerifyKey() : null` 的写法能省这一下，
     * 但省的是「缓存命中时的一次同步函数调用」，换来的却是「cache miss 时多一次
     * 串行的库往返」——转发主链路对后者敏感得多，所以选并行。
     */
    const [m, k] = await Promise.all([getIpTrustMode(), getOriginVerifyKey()]);
    mode = m;
    originKey = k;
  } catch (e) {
    // 读配置失败 = 不知道部署架构 = 不知道哪个头可信 → 当没有 IP。
    // 这里只记一行，不抛：上游调用方（转发路由）不该因为 IP 拿不到就 500。
    console.error("[clientIp] 读 IP 信任配置失败，本次按不可信处理:", (e as Error)?.message);
    return NONE;
  }
  try {
    return resolveFromHeaders(mode, originKey, req.headers);
  } catch (e) {
    // headers.get 理论上不抛（NextRequest 的 Headers 实现），但这是安全边界：
    // 保底再兜一层，绝不让「取 IP」把请求打挂。
    console.error("[clientIp] 解析请求头失败，本次按不可信处理:", (e as Error)?.message);
    return NONE;
  }
}

/**
 * 兼容层：只要字符串。内部调 resolveClientIp。
 *
 * **2026-12-04 起是 async 了**（要读数据库配置），调用点必须加 await。
 * 忘了 await 拿到的是 Promise，`if (ip)` 永远为真、字符串拼出来是 `[object Promise]`，
 * 这种错很难在测试里撞到——改调用点时逐个核对过。
 */
export async function clientIp(req: { headers: HeaderGetter }): Promise<string | null> {
  return (await resolveClientIp(req)).ip;
}
