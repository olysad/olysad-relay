import type { Metadata } from "next";
import Link from "next/link";
import LegalShell, { RelatedLegalLinks } from "../_components/LegalShell";
import {
  LEGAL_EFFECTIVE_DATE,
  MIN_AGE,
  OPERATOR_NAME,
  SITE_HOST,
  SITE_URL,
  SUPPORT_EMAIL,
} from "../_components/site";

export const metadata: Metadata = {
  title: `服务条款 · ${SITE_HOST}`,
  description: "本服务的服务内容、计费方式、退款政策、使用规范与责任限制。",
};

/**
 * 服务条款（/terms）。
 *
 * ## 这页存在的两个理由
 *
 * 1. **Waffo KYB 的硬性要求**：法律页要在页脚可达、**免登录能打开**、内容完整。
 *    所以这里不打门、不读会话，正文是构建时写死的静态 JSX。
 * 2. 用户真会看：充值前想确认「能不能退钱」。
 *
 * ## 写这份条款的三条硬规矩
 *
 * 1. **每句话都必须对应代码里真实的行为。** 写了做不到的承诺，审核能查、用户能投诉。
 *    例：数据清除期那个数字现在还没实现（`site.ts` 的 `RETENTION_DELETED_ACCOUNT_DAYS`
 *    是 null），所以**本页一个字都不提具体天数**——只有 `privacy/page.tsx` 按常量出话，
 *    等清理任务上线、常量填上数字，那边会自动变成带数字的承诺。
 * 2. **不写上游服务商名字**，只写模型系列（Waffo 要求模型披露要具体，
 *    但上游平台是谁不关访客的事，换个上游那句话也不该变成假话）。
 *    收款渠道名（爱发电 / Waffo Pancake）要写——那是实际收钱的一方。
 * 3. **金额口径只指向一处**：费率在 `serviceFee.ts` 与充值页，本页只讲怎么算、去哪看，
 *    不复述具体数字，免得改一次费率要回来改条款。
 */

const SECTIONS = [
  { id: "s1", label: "谁在提供服务" },
  { id: "s2", label: "服务内容" },
  { id: "s3", label: "账号" },
  { id: "s4", label: "价格与计费" },
  { id: "s5", label: "退款与取消" },
  { id: "s6", label: "使用规范" },
  { id: "s7", label: "服务变更与中断" },
  { id: "s8", label: "账号暂停与终止" },
  { id: "s9", label: "知识产权" },
  { id: "s10", label: "免责与责任限制" },
  { id: "s11", label: "隐私" },
  { id: "s12", label: "条款变更" },
  { id: "s13", label: "适用法律与争议解决" },
  { id: "s14", label: "联系方式" },
] as const;

const mail = (
  <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>
);

export default function TermsPage() {
  return (
    <LegalShell
      title="服务条款"
      meta={`生效日期：${LEGAL_EFFECTIVE_DATE} · 适用站点：${SITE_HOST}`}
      lead={
        <>
          这份条款规定你能用本站做什么、不能做什么，以及钱怎么算、怎么退。
          不同意任何一条请停止使用；继续使用即视为同意。有任何疑问，发邮件到 {mail}。
        </>
      }
      sections={SECTIONS}
    >
      <h2 id="s1">1. 谁在提供服务</h2>
      <p>
        本服务 <strong>{SITE_HOST}</strong>（网址 <a href={SITE_URL}>{SITE_URL}</a>，下称「本站」）
        由其运营者 <strong>{OPERATOR_NAME}</strong> 提供。运营者身份信息可凭有效订单号向 {mail} 索取。
      </p>
      <p>使用本站即表示你已阅读并同意本条款。如果你不同意，请停止使用。</p>

      <h2 id="s2">2. 服务内容</h2>
      <p>
        本站提供 <strong>AI 模型的 API 转发服务</strong>和<strong>站内网页对话</strong>。具体地：
      </p>
      <ul>
        <li>
          <strong>API 转发</strong>：你在控制台创建自己的 API 密钥（<code>sk-oly-</code> 开头），
          用标准 <code>Authorization: Bearer</code> 请求头调用本站的 <code>/v1/chat/completions</code> 等接口，
          本站校验密钥后转发给你所请求的模型，并把结果原样返回；
        </li>
        <li><strong>网页对话</strong>：登录后可直接在站内与 AI 模型对话，支持上传图片。</li>
      </ul>
      <p>
        <strong>底层模型如实披露：</strong>本站通过上游 AI 服务商转发。实际可用的模型名单以
        登录后网页对话页面的模型选择器为准，其中包含 DeepSeek、Kimi、GLM、MiniMax、Qwen、
        文心（ERNIE）、Claude 等系列的公开模型。模型可能因上游调整而增减，本站会尽量保持
        页面展示与实际可用一致。
      </p>
      <p>
        <strong>本站不是模型提供方</strong>：不生产、不训练这些模型，也不代表任何模型厂商。
        模型输出的内容由其提供方生成，本站不做编辑。
      </p>

      <h2 id="s3">3. 账号</h2>
      <ul>
        <li>本站<strong>不开放自助注册</strong>，账号由管理员开通；</li>
        <li>
          你须年满 <strong>{MIN_AGE} 周岁</strong>；未满则不得使用。本站不收集出生日期，年龄由你自行保证；
        </li>
        <li>账号归创建者本人使用，<strong>不得转让、出租或共享</strong>给他人；</li>
        <li>
          妥善保管账号密码与 API 密钥。密钥明文只在创建时显示一次，之后本站<strong>无法找回</strong>；
        </li>
        <li>通过你的账号或密钥发起的所有调用，视为你本人的行为。</li>
      </ul>

      <h2 id="s4">4. 价格与计费</h2>
      <h3>4.1 计费方式</h3>
      <p>
        本站按<strong>预充值</strong>收费：先充值一笔美元额度，之后每次调用按实际消耗的 token
        计费，从余额中扣除。
      </p>
      <ul>
        <li>充值金额由<strong>本金</strong>（转为可用额度）与<strong>服务费</strong>（本站收取，覆盖通道与运营成本）两部分组成；</li>
        <li>服务费按<strong>分段累进</strong>计算：金额越大，超出部分适用的费率越低；</li>
        <li>
          具体阶梯费率、最低与最高充值金额，在 <Link href="/pricing">计费说明</Link> 与充值页
          （登录后可见）实时展示，<strong>以展示的为准</strong>；
        </li>
        <li>充值与展示价格以<strong>人民币</strong>计，可用额度以<strong>美元</strong>计，换算汇率在充值下单时确定。</li>
      </ul>
      <h3>4.2 一次性付费，不自动续费</h3>
      <p>
        本站<strong>只提供一次性充值，没有订阅、不会自动扣款、不会自动续费</strong>。
        额度用完后需要你主动再次充值，否则调用会被暂停。
      </p>
      <h3>4.3 额度没有有效期</h3>
      <p>已充值的额度<strong>不设过期时间</strong>，在账号存续期间一直可用。</p>

      <h2 id="s5">5. 退款与取消</h2>
      <p>
        <strong>取消：</strong>本站没有订阅关系，因此不存在「取消续费」这一动作；你随时可以停止使用。
      </p>
      <p><strong>退款：</strong></p>
      <ul>
        <li>
          <strong>尚未消耗的额度可以申请退款。</strong>请用账号绑定的联系方式发邮件到 {mail}，
          说明账号与订单号；
        </li>
        <li><strong>已经消耗的额度不退</strong>（这部分已用于支付上游模型调用）；</li>
        <li><strong>服务费不退</strong>：服务费已随订单支付给支付通道，退款时只退未消耗的本金部分；</li>
        <li>
          退款走<strong>原支付渠道</strong>原路退回，到账时间取决于支付渠道，通常为
          <strong>3–5 个工作日</strong>；
        </li>
        <li>如果资金仍在支付平台的结算期内，退款可能需要等结算完成后再发起，遇此情况我们会先告知你；</li>
        <li>
          因违反<Link href="/aup">可接受使用政策</Link>被停用的账号，未消耗余额可能不予退还。
          这一条不适用于正常申请退款的情形。
        </li>
      </ul>

      <h2 id="s6">6. 使用规范</h2>
      <p>
        你使用本站时必须遵守 <Link href="/aup">可接受使用政策</Link>。该政策是本条款不可分割的一部分，
        逐条列出禁止生成或请求的内容类型、举报渠道和处置方式。
      </p>
      <p>此外，你不得：</p>
      <ul>
        <li>试图绕过本站的计费、限额或鉴权机制；</li>
        <li>试图借助提示词绕过上游模型自带的安全策略；</li>
        <li>对本站进行自动化攻击、扫描、压测或造成服务中断；</li>
        <li>将自己通过本站获得的服务转售给第三方而不告知我们；</li>
        <li>以任何方式暗示本站或某个模型厂商对你的产品提供背书。</li>
      </ul>

      <h2 id="s7">7. 服务变更与中断</h2>
      <ul>
        <li>本站可能因上游模型调整、支付通道变化或维护而暂停、限制或终止部分功能，会尽量提前告知；</li>
        <li>
          本站不承诺服务<strong>永不停机</strong>。因上游故障、网络中断、不可抗力造成的不可用，
          本站不承担赔偿责任；
        </li>
        <li>如果本站决定停止运营，会提前 <strong>30 天</strong>通知，并对未消耗额度安排退款。</li>
      </ul>

      <h2 id="s8">8. 账号暂停与终止</h2>
      <p>出现下列情形时，本站可以暂停或终止你的账号及密钥：</p>
      <ul>
        <li>违反本条款或可接受使用政策；</li>
        <li>欠费、利用漏洞获取额度、或盗用他人账号；</li>
        <li>应支付渠道、监管机构或法律要求。</li>
      </ul>
      <p>
        除紧急情形（如正在进行的欺诈或违法行为）外，我们会先通知你并说明原因；
        你可以在收到通知后 <strong>7 天</strong>内申诉，申诉渠道为 {mail}。
      </p>

      <h2 id="s9">9. 知识产权</h2>
      <ul>
        <li>本站的界面、代码与运营内容归运营者所有；</li>
        <li>
          你提交的对话内容与图片归你所有；你授予本站一项仅为<strong>提供服务所必需</strong>的处理许可
          （包括转交给上游模型和必要的存储）；
        </li>
        <li>
          <strong>AI 生成内容的版权归属依你所在地区的法律而定</strong>，本站不对其主张权利，
          也不保证生成内容可以用于任何特定目的或不受第三方权利主张。
        </li>
      </ul>

      <h2 id="s10">10. 免责与责任限制</h2>
      <ul>
        <li>
          AI 生成的输出<strong>可能不准确、过时或存在错误</strong>，不构成医疗、法律、财务或投资建议。
          涉及重大决定时请自行核实；
        </li>
        <li>本站按「现状」提供服务，不保证模型输出的正确性、连续性或适用性；</li>
        <li>
          在法律允许的最大范围内，本站对间接损失、利润损失、数据损失不承担责任；
          因本站原因造成的直接损失的赔偿责任，以你<strong>过去 12 个月内实际支付</strong>给本站的金额为上限。
        </li>
      </ul>

      <h2 id="s11">11. 隐私</h2>
      <p>
        我们收集哪些信息、如何使用与保存、与谁共享，以及你可以行使哪些数据权利，全部写在{" "}
        <Link href="/privacy">隐私政策</Link>里。本条款与隐私政策共同适用。
      </p>

      <h2 id="s12">12. 条款变更</h2>
      <p>
        本站可能更新本条款。有实质性变更时，会在本页更新「生效日期」，并通过站内提示或邮件告知。
        变更生效后你继续使用本站，视为接受新条款。
      </p>

      <h2 id="s13">13. 适用法律与争议解决</h2>
      <p>
        本条款适用<strong>中华人民共和国法律</strong>。因本条款产生的争议，双方应先友好协商；
        协商不成的，提交运营者所在地有管辖权的人民法院处理。
      </p>

      <h2 id="s14">14. 联系方式</h2>
      <p>任何与本条款有关的问题、退款请求、违规举报或账号申诉，请联系 {mail}。</p>
      <p>我们尽量在 <strong>2 个工作日内</strong>回复。</p>

      <RelatedLegalLinks
        email={SUPPORT_EMAIL}
        others={[
          { href: "/privacy", label: "隐私政策" },
          { href: "/aup", label: "可接受使用政策" },
        ]}
      />
    </LegalShell>
  );
}
