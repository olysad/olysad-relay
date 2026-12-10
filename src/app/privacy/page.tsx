import type { Metadata } from "next";
import Link from "next/link";
import LegalShell, { RelatedLegalLinks } from "../_components/LegalShell";
import {
  LEGAL_UPDATED_DATE,
  RETENTION_DELETED_ACCOUNT_DAYS,
  SITE_HOST,
  SITE_URL,
  SUPPORT_EMAIL,
} from "../_components/site";

export const metadata: Metadata = {
  title: `隐私政策 · ${SITE_HOST}`,
  description: "本站收集哪些信息、如何使用与保存、与谁共享，以及你可以行使的数据权利。",
};

/**
 * 隐私政策（/privacy）。
 *
 * ## 这份不是模板照抄，是**照着代码的事实写的**
 *
 * Waffo 模板要求「列出你实际收集的每一类数据，删掉用不到的」。下面每一行都对照过写库位置：
 *
 * | 数据 | 来源 |
 * | --- | --- |
 * | 用户名、密码哈希 | `relay_users`（scrypt，不可逆）、`lib/auth.ts` |
 * | 角色、限额、状态、会话版本 | `relay_users` |
 * | API 密钥哈希 | `relay_keys`（sha256，明文只在创建时显示一次）、`lib/keys.ts` |
 * | 调用记录：模型、token、耗时、状态码、客户端 IP、上游错误信息 | `relay_usage`、`lib/forward.ts` |
 * | 审计：登录 / 改密 / 封禁等动作 + IP | `relay_audit_log`、`lib/audit.ts` |
 * | 网页对话的消息正文 | `relay_chat_messages`（`lib/chatStore.ts`） |
 * | 对话里的图片 | Cloudflare R2 私有桶（库存引用不存字节） |
 * | 充值订单 | `relay_afdian_orders` + 支付渠道回传 |
 *
 * ## 没有的东西也必须说清楚
 *
 * - **没有第三方统计 / 广告 / 埋点**（已核对 `package.json` 与源码，无 gtag / umami 之类）；
 * - **不收邮箱**：账号体系里没有邮箱字段，账号由管理员开通；
 * - **不收出生日期**：所以年龄只能靠用户自述，政策里不许假装我们做了年龄核验。
 *
 * ## 数据清除期
 *
 * 由 `site.ts` 的 `RETENTION_DELETED_ACCOUNT_DAYS` 决定措辞：现在是 null（没有自动清理任务），
 * 所以只写「人工确认后处理」。**不要**在这里手写一个天数——那是做不到的承诺。
 */
const deletedAccountLine =
  RETENTION_DELETED_ACCOUNT_DAYS === null
    ? "账号删除后，我们会在人工确认后清除其个人数据，包括 API 密钥、对话会话与消息、图片。"
    : `账号删除后 ${RETENTION_DELETED_ACCOUNT_DAYS} 天内清除其个人数据，包括 API 密钥、对话会话与消息、图片。`;

const SECTIONS = [
  { id: "s1", label: "我们是谁" },
  { id: "s2", label: "收集哪些信息" },
  { id: "s3", label: "如何使用" },
  { id: "s4", label: "与谁共享" },
  { id: "s5", label: "保存多久" },
  { id: "s6", label: "你的权利" },
  { id: "s7", label: "数据安全" },
  { id: "s8", label: "未成年人" },
  { id: "s9", label: "数据存放位置" },
  { id: "s10", label: "政策更新" },
] as const;

const mail = <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>;

export default function PrivacyPage() {
  return (
    <LegalShell
      title="隐私政策"
      meta={`最后更新：${LEGAL_UPDATED_DATE}`}
      lead={
        <>
          简单说：我们只收集提供服务必需的信息，<strong>不买不卖你的数据</strong>，
          对话内容不会用于训练模型。下面逐项说明。
        </>
      }
      sections={SECTIONS}
    >
      <h2 id="s1">1. 我们是谁</h2>
      <p>
        本隐私政策适用于 <strong>{SITE_HOST}</strong>（<a href={SITE_URL}>{SITE_URL}</a>）。
        个人信息的处理者是本站的运营者 <strong>olysad</strong>。
        数据相关的任何问题，请发邮件到 {mail}。
      </p>

      <h2 id="s2">2. 我们收集哪些信息</h2>
      <p>只收集提供服务所必需的信息：</p>
      <div className="lg-tablewrap">
        <table>
          <thead>
            <tr>
              <th>类别</th>
              <th>具体内容</th>
              <th>为什么需要</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>账号信息</td>
              <td>用户名、密码的不可逆哈希、角色、额度上限、账号状态、会话版本号</td>
              <td>
                登录与鉴权。<strong>密码本身我们不保存</strong>，只存无法还原的哈希
              </td>
            </tr>
            <tr>
              <td>API 密钥</td>
              <td>密钥名称、密钥的 sha256 哈希、创建时间、最近使用时间</td>
              <td>
                调用鉴权。<strong>密钥明文只在创建时显示一次</strong>，之后无法找回
              </td>
            </tr>
            <tr>
              <td>调用记录</td>
              <td>模型名、输入/输出 token 数、耗时、状态码、客户端 IP、上游返回的错误信息</td>
              <td>计费、用量统计、限流与故障排查</td>
            </tr>
            <tr>
              <td>网页对话内容</td>
              <td>你发送的消息文本、AI 的回复、上传的图片</td>
              <td>保存会话、重新打开时恢复对话、追问时携带历史</td>
            </tr>
            <tr>
              <td>充值记录</td>
              <td>订单号、金额、状态、支付渠道回传的订单信息</td>
              <td>入账、对账、退款</td>
            </tr>
            <tr>
              <td>操作审计</td>
              <td>登录、改密、改限额、封禁等管理员与账号动作，以及发生时的 IP</td>
              <td>
                安全审计。审计<strong>不记录</strong>密码、密钥和请求头内容
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p>
        <strong>我们不收集：</strong>你的真实姓名、身份证件、出生日期、手机号、通讯录、
        位置信息或设备标识。本站<strong>不放置任何第三方统计、广告或行为追踪代码</strong>。
      </p>

      <h2 id="s3">3. 我们如何使用这些信息</h2>
      <ul>
        <li>验证你是谁、扣减额度、计算费用；</li>
        <li>统计用量并展示在你的控制台与用量页；</li>
        <li>防止滥用：限流、封禁、识别异常调用；</li>
        <li>排查故障与回应你的客服请求。</li>
      </ul>
      <p>我们<strong>不</strong>把你的对话内容或调用记录用于训练任何模型，也不向第三方出售。</p>

      <h2 id="s4">4. 我们与谁共享</h2>
      <p>为提供服务，下列第三方会在必要范围内接触到数据：</p>
      <div className="lg-tablewrap">
        <table>
          <thead>
            <tr>
              <th>处理方</th>
              <th>接触什么</th>
              <th>用途</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <strong>上游 AI 服务商</strong>
              </td>
              <td>你请求的对话内容与图片</td>
              <td>生成回答。内容一经转交，即受该服务商自身条款约束</td>
            </tr>
            <tr>
              <td>
                <strong>Supabase</strong>
              </td>
              <td>第 2 节的账号、调用记录与对话消息</td>
              <td>数据库托管</td>
            </tr>
            <tr>
              <td>
                <strong>Cloudflare R2</strong>
              </td>
              <td>对话中上传的图片</td>
              <td>图片存储（私有桶，不公开）</td>
            </tr>
            <tr>
              <td>
                <strong>爱发电</strong>
                <br />
                <em>（当前充值渠道）</em>
              </td>
              <td>订单号、金额、付款状态与该平台回传的信息</td>
              <td>
                处理充值。<strong>我们不接触你的支付账号或银行卡信息</strong>
              </td>
            </tr>
            <tr>
              <td>
                <strong>Waffo Pancake</strong>
                <br />
                <em>（记录商，接入中）</em>
              </td>
              <td>订单号、金额、账单信息</td>
              <td>
                接入后用作支付处理方。
                <strong>银行卡号等支付信息由支付方直接处理，不经过我们的服务器</strong>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p>
        除上述情形外，我们只在法律要求、或为保护本站与他人权利所必需时披露信息。
        <strong>我们不出售你的个人信息。</strong>
      </p>

      <h2 id="s5">5. 我们保存多久</h2>
      <ul>
        <li><strong>账号存续期间</strong>：账号信息、调用记录、对话内容一直保留，否则控制台和会话无法使用；</li>
        <li>{deletedAccountLine}</li>
        <li>因退款、争议或法律要求必须保留的交易记录，会按法定要求单独保留，不与你的对话内容混在一起。</li>
      </ul>

      <h2 id="s6">6. 你的权利</h2>
      <p>就你的个人信息，你可以随时要求：</p>
      <ul>
        <li><strong>查阅</strong>：账号信息与用量可在控制台查看；</li>
        <li><strong>更正</strong>：账号信息有误可以联系我们修改；</li>
        <li><strong>删除</strong>：可以要求删除账号及关联数据（管理员已在用的功能）；</li>
        <li><strong>导出</strong>：可以要求提供你的对话记录；</li>
        <li><strong>撤回同意 / 限制处理</strong>：停止使用并申请删除。</li>
      </ul>
      <p>
        这些请求请发到 {mail}。为确认是你本人，可能需要你答出账号相关的验证问题。
        我们尽量在 <strong>7 个工作日内</strong>答复。
      </p>

      <h2 id="s7">7. 数据安全</h2>
      <ul>
        <li>密码用 scrypt 单向哈希存储，<strong>任何人（包括管理员）都无法还原</strong>；</li>
        <li>API 密钥只存哈希，明文只在创建时显示一次；</li>
        <li>数据库不对外开放，只有服务端用密钥访问；</li>
        <li>图片存在私有存储桶，只能通过鉴权接口由本人读取。</li>
      </ul>
      <p>
        没有任何系统能保证绝对安全。如果发生可能影响你权益的数据泄露，我们会在
        确认后 <strong>72 小时内</strong>通过站内提示或你提供的联系方式告知。
      </p>

      <h2 id="s8">8. 未成年人</h2>
      <p>
        本站不主动收集未成年人的信息；如果你未满 18 周岁，请不要使用本站。
        如果发现误收集了未成年人的信息，我们会尽快删除。
      </p>

      <h2 id="s9">9. 数据存放位置</h2>
      <p>
        你的数据存储在 Supabase 托管的数据库中，图片存储在 Cloudflare 的存储服务中，
        两者也可能部署在中国大陆以外的地区。这意味着你的数据可能被传输到境外处理。
      </p>

      <h2 id="s10">10. 政策更新</h2>
      <p>
        本政策更新时，我们会修改本页顶部的「最后更新」日期。有实质性变更时，
        会在站内提示或通过邮件告知。继续使用本站即表示接受更新后的政策。
      </p>

      <RelatedLegalLinks
        email={SUPPORT_EMAIL}
        others={[
          { href: "/terms", label: "服务条款" },
          { href: "/aup", label: "可接受使用政策" },
        ]}
      />
    </LegalShell>
  );
}
