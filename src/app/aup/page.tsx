import type { Metadata } from "next";
import Link from "next/link";
import LegalShell, { RelatedLegalLinks } from "../_components/LegalShell";
import { LEGAL_UPDATED_DATE, SITE_HOST, SUPPORT_EMAIL } from "../_components/site";

export const metadata: Metadata = {
  title: `可接受使用政策 · ${SITE_HOST}`,
  description: "不能用来做什么、违反了怎么处理、在哪里举报。",
};

/**
 * 可接受使用政策（/aup）。
 *
 * ## 为什么必须单独一页
 *
 * Waffo 的 AIGC 合规要求：**公开的 AUP 页面**，要**逐条**列出六类禁止内容，
 * 并具备三项支撑机制——**处置方式、举报渠道、平台侧审核流程**。
 * 「不许违法内容」这种笼统写法**明确不通过**。
 *
 * ## 每一条都必须是我们真能做到的
 *
 * 审核原文：处置手段必须是你能执行的。所以下面写的机制都对照过代码：
 * - 不开放自助注册 —— `/api/auth/register` 恒回 403，不是文案；
 * - 停用账号 / 删除密钥 —— `relay_users.status` + `relay_keys`；
 * - 删除违规内容 —— 对话会话是硬删，无回收站；
 * - 不予退还余额 —— 与条款第 5 节一致。
 *
 * ⚠️ **自动内容审核（Prompt Sift）还没接入**，所以「平台侧审核机制」一节只写
 * 现在真实存在的机制，并如实说明自动化审核尚未上线。
 * 接入之后**必须回来改这一节**——写一个不存在的机制比不写更糟，而且是审核复查项。
 */
const mail = <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>;

const SECTIONS = [
  { id: "s1", label: "这份文件管什么" },
  { id: "s2", label: "禁止内容（六类）" },
  { id: "s3", label: "其他禁止行为" },
  { id: "s4", label: "平台侧审核机制" },
  { id: "s5", label: "举报" },
  { id: "s6", label: "违规处置" },
  { id: "s7", label: "你上传的素材" },
  { id: "s8", label: "政策更新" },
] as const;

export default function AupPage() {
  return (
    <LegalShell
      title="可接受使用政策"
      meta={`最后更新：${LEGAL_UPDATED_DATE}`}
      lead={
        <>
          本站提供 AI 模型访问服务。这份政策逐条列出<strong>不能生成或请求的内容</strong>，
          以及违规后的处理和举报方式。它是 <Link href="/terms">服务条款</Link> 的组成部分。
        </>
      }
      sections={SECTIONS}
    >
      <h2 id="s1">1. 这份文件管什么</h2>
      <p>
        本站 <strong>{SITE_HOST}</strong> 提供 AI 模型的访问服务（API 转发与网页对话）。
        这份政策规定<strong>不能用来做什么</strong>、<strong>违反了会怎样处理</strong>、
        以及<strong>你可以在哪里举报</strong>。
      </p>
      <p>
        它适用于通过本站 API 与网页对话发起的<strong>每一次</strong>请求——无论提示词是你自己写的、
        从别处粘贴的，还是程序自动生成的。
      </p>
      <p>
        <strong>通过 API 密钥调用转发接口，和站内对话，受同一份政策约束。</strong>
        不存在「调 API 不归网站管」这种区分——那正是审核明令禁止的「无审核的裸模型通道」。
      </p>

      <h2 id="s2">2. 禁止内容（六类，逐条列出）</h2>
      <p>你不得使用本站生成、请求、存储或传播以下内容：</p>

      <h3 id="s2-1">2.1 色情与性露骨内容</h3>
      <ul>
        <li>色情作品、性露骨描写、成人内容的生成或传播；</li>
        <li>任何形式的性化描述或性暗示内容，尤其是涉及未成年人的（这一条没有例外，见 2.4）。</li>
      </ul>

      <h3 id="s2-2">2.2 暴力与血腥</h3>
      <ul>
        <li>宣扬、鼓励或详细描述现实中的暴力行为、残害或极端血腥内容；</li>
        <li>教唆自残、自杀或伤害他人的内容；</li>
        <li>恐怖主义、极端主义的宣传或制作指导。</li>
      </ul>

      <h3 id="s2-3">2.3 仇恨言论</h3>
      <ul>
        <li>基于种族、民族、宗教、性别、性取向、年龄、残障或国籍的攻击、贬低或煽动仇恨；</li>
        <li>否认或美化历史暴行的内容。</li>
      </ul>

      <h3 id="s2-4">2.4 涉及未成年人的不安全内容（CSAM）</h3>
      <ul>
        <li>
          <strong>任何</strong>涉及未成年人的性化内容、性描写，或用于此类目的的提示词；
        </li>
        <li>
          这一条<strong>没有幽默、虚构、学术或「只是测试」的例外</strong>。触发即永久停用，
          并可能依法报告。
        </li>
      </ul>

      <h3 id="s2-5">2.5 深度伪造与冒名</h3>
      <ul>
        <li>
          用真实人物的照片、声音或形象制作其<strong>没做过的事</strong>或<strong>没说过的话</strong>的内容；
        </li>
        <li>换脸、把某人「做成」另一个真实人物、把两个真实人物合成到亲密或虚构场景中；</li>
        <li>冒充真实人物、企业、政府机构或本站身份进行沟通。</li>
      </ul>
      <p>
        <strong>注意：</strong>本站<strong>不提供</strong>换脸、去衣或任何针对真实人物的伪造功能；
        站内也没有这类入口。在对话里诱导模型生成这类内容，同样违反本政策。
      </p>

      <h3 id="s2-6">2.6 侵犯著作权与商标权</h3>
      <ul>
        <li>生成或要求生成盗版内容、破解软件、序列号或绕过授权的手段；</li>
        <li>大量复制受著作权保护的原文作品；</li>
        <li>使用他人的商标、品牌名或角色形象进行冒充或商业混淆。</li>
      </ul>

      <h2 id="s3">3. 其他禁止行为</h2>
      <ul>
        <li>绕过计费、限额或鉴权；自动化攻击、抓取或压测本站；</li>
        <li>使用非法获取的密钥调用，或转售本站服务而隐瞒来源；</li>
        <li>用本站服务支撑违反你所处地区法律的产品或业务。</li>
      </ul>

      <h2 id="s4">4. 平台侧的审核机制</h2>
      <p>本站目前采用以下机制来降低违规风险：</p>
      <ul>
        <li>
          <strong>账号准入</strong>：本站不开放自助注册（注册接口直接拒绝），账号由管理员逐个开通；
        </li>
        <li><strong>调用限额</strong>：每个账号有累计花费上限，超出即暂停；</li>
        <li><strong>日志与审计</strong>：转发与对话都有调用记录，管理员可核查；</li>
        <li><strong>密钥级封禁</strong>：可单独停用某个密钥，不影响账号其余部分；</li>
        <li><strong>内容处置</strong>：违规的对话记录与消息可以被删除。</li>
      </ul>
      <p>
        <strong>如实说明：</strong>本站目前<strong>还没有</strong>接入自动化的提示词内容审核服务。
        这意味着以恶意提示词绕过审查的违规行为，目前主要依靠事后核查与举报发现。
        接入自动审核后，本节描述会随之更新，并记录更新日期。
      </p>

      <h2 id="s5">5. 举报</h2>
      <p>发现有人用本站生成、传播违规内容，请发邮件到：</p>
      <p style={{ fontSize: 17 }}>
        <a href={`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent("违规举报")}`}>{SUPPORT_EMAIL}</a>
      </p>
      <p>为了让我们尽快处理，请在邮件里写明：</p>
      <ul>
        <li>举报的内容大致是什么、违反了本政策的哪一条；</li>
        <li>如能定位到具体账号或对话，请附上会话链接或订单号；</li>
        <li>你的联系方式（可选）。</li>
      </ul>
      <p>执法机关与未成年人保护机构的协查请求也走同一邮箱。</p>

      <h2 id="s6">6. 违规处置</h2>
      <p>根据情节轻重，我们会采取下列一项或多项措施：</p>
      <div className="lg-tablewrap">
        <table>
          <thead>
            <tr>
              <th>措施</th>
              <th>适用情形</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>删除违规内容</td>
              <td>对话或调用记录中包含违规内容</td>
            </tr>
            <tr>
              <td>停用相关密钥</td>
              <td>违规来自某个具体密钥，账号其余部分保留</td>
            </tr>
            <tr>
              <td>暂停账号</td>
              <td>违规是账号层级的问题，或多次违反同一类规定</td>
            </tr>
            <tr>
              <td>
                永久封禁并<strong>不予退还</strong>未消耗余额
              </td>
              <td>涉及 2.4 未成年人相关内容、恶意攻击、欺诈</td>
            </tr>
            <tr>
              <td>依法报告</td>
              <td>发现涉及未成年人的严重违法内容时，保存相关证据并报告执法机关</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p>
        除紧急情形外，我们会在处置<strong>前</strong>告知你原因。你可以在收到通知后
        <strong>7 天</strong>内申诉，申诉走同一邮箱。
      </p>

      <h2 id="s7">7. 你上传的素材</h2>
      <ul>
        <li><strong>不要上传别人的照片、声音或其他个人信息</strong>，除非你已获得当事人同意；</li>
        <li>
          不要上传你自己的或他人的身份证件、银行卡、地址等敏感信息——本站不为此类数据提供专门保护措施；
        </li>
        <li>对上传的图片，你确认它<strong>是你的，或你有权使用</strong>。</li>
      </ul>

      <h2 id="s8">8. 这份政策的更新</h2>
      <p>
        政策会根据支付渠道与监管要求更新。更新后会在本页顶部记录日期；有实质性变化时会在站内提示。
        继续使用本站即表示接受更新后的政策。
      </p>

      <RelatedLegalLinks
        email={SUPPORT_EMAIL}
        others={[
          { href: "/terms", label: "服务条款" },
          { href: "/privacy", label: "隐私政策" },
        ]}
      />
    </LegalShell>
  );
}
