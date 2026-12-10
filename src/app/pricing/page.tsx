import type { Metadata } from "next";
import Link from "next/link";
import LegalShell, { RelatedLegalLinks } from "../_components/LegalShell";
import { SITE_HOST, SUPPORT_EMAIL } from "../_components/site";
import { parseTiersFromStorage, type ServiceFeeTier } from "@/lib/serviceFee";
import { getServiceFeeTiersRaw } from "@/lib/settings";
import { fetchUsdCnyRate } from "@/lib/afdian";
import { SAMPLE_USD, USD_MAX, USD_MIN, sampleQuotes, tierRows } from "./quote";

export const metadata: Metadata = {
  title: `计费说明 · ${SITE_HOST}`,
  description: "本站的充值方式、服务费阶梯、可用额度与退款政策。免登录可查看。",
};

/**
 * 公开定价页（/pricing）。
 *
 * ## 为什么必须有这一页
 *
 * Waffo KYB 审核清单里「定价完整性」是硬性一条：**免登录**能打开的定价页，
 * 要列清「每个套餐的名字、价格、计费周期（一次性还是订阅）、是否自动续费、包含什么」。
 * 原来站点把定价放在 `/admin`（只有管理员能看），访客与审核员都看不到。
 *
 * ## 为什么价格是**实时算**的，不是写死的
 *
 * 本站没有固定套餐，是「充多少自己填」的动态阶梯（用户 2026-12-10 选定的方案 A）。所以：
 *  - 阶梯表从 `relay_settings.service_fee_tiers` 读（和 `/orders` 同一个来源）；
 *  - 汇率实时取（和 `/orders` 同一个 `fetchUsdCnyRate`）；
 *  - 金额全部走 `calcQuote` —— **全站唯一的取整路径**，
 *    见 `docs/future/WAFFO.md` 的「钱怎么算」。
 *
 * 写死价格的后果：管理员改一次费率，定价页就和实际收费对不上，
 * 而审核员正好是按页面上的数字核价的。
 *
 * ## 汇率拿不到时
 *
 * **不显示假价格**（见 `quote.ts` 文件头）。整段换成「登录后可见准确金额」，
 * 而不是回落到一个过期汇率算出来的数字。
 *
 * ## 本页必须是动态渲染
 *
 * 因为要读数据库（费率）和外部汇率，不能静态化。**但绝不能加服务端鉴权（`requireUser` / 会话读取）**——
 * 这一页存在的意义就是免登录可看。
 */
export const dynamic = "force-dynamic";

/** 汇率数据源，只为显示「哪天的汇率」；失败不影响价格 */
const RATE_DATE_URL = "https://api.frankfurter.app/latest?from=USD&to=CNY";

const money = (n: number) =>
  n.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export default async function PricingPage() {
  // 阶梯：读库失败时 parseTiersFromStorage 回落默认阶梯（和 /orders 行为一致）
  let tiers: ServiceFeeTier[] = [];
  try {
    const { tiers: parsed } = parseTiersFromStorage(await getServiceFeeTiersRaw());
    tiers = parsed;
  } catch {
    tiers = [];
  }

  // 汇率：拿不到就 rate=0，下面整段降级
  let rate = 0;
  try {
    const r = await fetchUsdCnyRate();
    if (Number.isFinite(r.rate) && r.rate > 0) rate = r.rate;
  } catch {
    rate = 0;
  }

  const samples = sampleQuotes(rate, tiers);
  const rows = tierRows(tiers);

  // 汇率日期只是锦上添花，拿不到不影响价格
  let rateDate = "";
  if (rate > 0) {
    try {
      const res = await fetch(RATE_DATE_URL, {
        signal: AbortSignal.timeout(4000),
        cache: "no-store",
        headers: { accept: "application/json" },
        redirect: "follow",
      });
      if (res.ok) {
        const j = (await res.json()) as { date?: string };
        if (j?.date) rateDate = j.date;
      }
    } catch {
      rateDate = "";
    }
  }

  return (
    <LegalShell
      title="计费说明"
      meta="最后更新：2026-12-10 · 价格按实时汇率计算"
      lead={
        <>
          本站按<strong>预充值</strong>计费：先充值一笔美元额度，之后按实际用量扣费。
          <strong>一次性付款，没有订阅，不会自动续费</strong>。
          下面列出服务费阶梯和几个代表金额的实付价格。
        </>
      }
      sections={[
        { id: "p1", label: "怎么计费" },
        { id: "p2", label: "服务费阶梯" },
        { id: "p3", label: "常见金额" },
        { id: "p4", label: "限额与免费额度" },
        { id: "p5", label: "退款" },
      ]}
    >
      <h2 id="p1">1. 怎么计费</h2>
      <ul>
        <li>
          <strong>充值</strong>：你填要充多少美元本金，系统按下面的阶梯加收<strong>服务费</strong>，
          折成人民币支付。本金直接变成可用额度；
        </li>
        <li>
          <strong>调用</strong>：每次调用按模型实际消耗的 token 计费，从额度里扣。
          各模型单价以控制台「模型单价」为准；
        </li>
        <li>
          <strong>一次性付款</strong>：充一次付一次，<strong>没有订阅、不会自动续费</strong>；
        </li>
        <li>
          <strong>额度不过期</strong>：充进去的额度在账号存续期间一直有效。
        </li>
      </ul>

      <h2 id="p2">2. 服务费阶梯</h2>
      <p>服务费按<strong>分段累进</strong>计算：每一段各算各的，加起来才是总服务费。</p>
      {rows.length > 0 ? (
        <div className="lg-tablewrap">
          <table>
            <thead>
              <tr>
                <th>本金区间</th>
                <th>这一段的服务费率</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.range}>
                  <td>{r.range}</td>
                  <td>{r.rate}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p>费率暂时读取不到，请登录后到充值页面查看。</p>
      )}
      <p className="lg-meta">
        举例：充 $30 本金，第一段 $10 收 $1.00，第二段 $20 收 $1.60，合计服务费 $2.60，
        加上本金共需支付等值人民币。
      </p>

      <h2 id="p3">3. 常见金额</h2>
      {rate > 0 ? (
        <>
          <div className="lg-tablewrap">
            <table>
              <thead>
                <tr>
                  <th>本金</th>
                  <th>服务费</th>
                  <th>合计（美元）</th>
                  <th>应付（人民币）</th>
                </tr>
              </thead>
              <tbody>
                {samples.map(({ usd, quote }) =>
                  quote ? (
                    <tr key={usd}>
                      <td>${money(quote.usd)}</td>
                      <td>${money(quote.fee)}</td>
                      <td>${money(quote.total_usd)}</td>
                      <td>
                        <strong>¥{money(quote.cny)}</strong>
                      </td>
                    </tr>
                  ) : null,
                )}
              </tbody>
            </table>
          </div>
          <p className="lg-meta">
            按实时汇率 1 美元 ≈ {rate.toFixed(4)} 人民币{rateDate ? `（${rateDate} 的汇率）` : ""}折算。
            <strong>最终金额以充值页面实时显示为准</strong>，汇率变动会使金额小幅浮动。
          </p>
        </>
      ) : (
        <p>
          实时汇率暂时取不到，因此这里<strong>不显示可能已经过期的价格</strong>。
          登录后到充值页面可以看到按当时汇率计算的准确金额。
        </p>
      )}
      <p>
        除上面几档，你也可以填任意金额：
        <strong>
          最低 ${USD_MIN}，最高 ${USD_MAX.toLocaleString("zh-CN")}
        </strong>
        （美元本金），服务费按阶梯累加。
      </p>

      <h2 id="p4">4. 限额与免费额度</h2>
      <ul>
        <li>
          <strong>没有免费额度</strong>：账号必须充值后才有可用额度；
        </li>
        <li>
          <strong>账号限额</strong>：每个账号有累计花费上限，由管理员设定，超出即暂停；
        </li>
        <li>
          <strong>调用限流</strong>：转发接口与网页对话各自每分钟 300 次，超出返回 429，
          被拒绝的请求不产生费用；
        </li>
        <li>用量、剩余额度与实时单价，登录后在控制台与用量页查看。</li>
      </ul>

      <h2 id="p5">5. 退款</h2>
      <p>
        <strong>未消耗的额度可以申请退款；已消耗的部分与服务费不退。</strong>
        退款走原支付渠道，通常 3–5 个工作日到账。完整规则见{" "}
        <Link href="/terms">服务条款</Link> 第 5 节。
      </p>
      <p>
        对计费有疑问，或需要核对某笔订单，请发邮件到{" "}
        <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>。
      </p>

      <RelatedLegalLinks
        email={SUPPORT_EMAIL}
        others={[
          { href: "/terms", label: "服务条款" },
          { href: "/privacy", label: "隐私政策" },
          { href: "/aup", label: "可接受使用政策" },
        ]}
      />
    </LegalShell>
  );
}
