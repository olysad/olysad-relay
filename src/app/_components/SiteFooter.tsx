/**
 * 全站页脚：法律页入口 + 客服邮箱。
 *
 * ## 为什么是服务端组件
 *
 * 内容全是静态文字和链接，没有任何交互；放服务端渲染，页面里一行 JS 都不用。
 *
 * ## 为什么这里必须出现在「几乎所有」页面
 *
 * Waffo 审核要求条款 / 隐私政策在**站脚（footer）**可达、**免登录能打开**、
 * 且不跳转到无关第三方站。所以链接全部指向本站路由，邮箱是 `mailto:`。
 *
 * ## 怎么挂的：不逐页复制
 *
 * 这个组件由 `PageFooter.tsx` 统一决定挂不挂（`/chat` 不挂），`PageFooter` 又由
 * 根布局统一渲染——**页面自己一行都不用写**。不要把 `<SiteFooter />` 手写进任何页面：
 * 那正是用户否掉的做法，复制到每个页面的东西迟早会漏。
 *
 * ⚠️ 客服邮箱和 KYB 提交的 Contact Email 必须逐字一致，所以只从 `site.ts` 取，
 * 这个组件里**不写邮箱字面量**。
 */
import Link from "next/link";
import { LEGAL_UPDATED_DATE, SITE_HOST, SUPPORT_EMAIL } from "./site";

/** 页脚里那一排链接。加一项就加一行，页面里不用再写第二条 */
const LINKS = [
  { href: "/", label: "首页" },
  { href: "/terms", label: "服务条款" },
  { href: "/privacy", label: "隐私政策" },
  { href: "/aup", label: "可接受使用政策" },
  { href: "/pricing", label: "计费说明" },
] as const;

export default function SiteFooter() {
  return (
    <footer className="sh-footer">
      <nav className="links" aria-label="站点与法律说明">
        {LINKS.map((l) => (
          <Link key={l.href} href={l.href}>
            {l.label}
          </Link>
        ))}
      </nav>
      <p className="contact">
        客服：
        <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>
      </p>
      <p className="copy">
        © {SITE_HOST} · 条款与政策最后更新 {LEGAL_UPDATED_DATE}
      </p>
    </footer>
  );
}
