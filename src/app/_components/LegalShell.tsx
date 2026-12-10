import Link from "next/link";
import type { ReactNode } from "react";
import { legalCss } from "./legalStyles";

/**
 * 法律页的**共用外壳**：样式注入 + 标题 + 元信息 + 导语 + 目录 + 正文 + 兜底联系方式。
 *
 * 为什么单独一个组件（2026-12-10）：条款 / 隐私 / AUP 三页的结构一模一样，
 * 三份复制粘贴的结果就是「改一处样式要改三处、漏一处没人发现」。
 * 正文本身仍留在各自的 `page.tsx` 里（**不单独拆成字符串文件**）：
 * 一是保持仓库现有写法，二是审核自检测试读得到页面源码就够了。
 *
 * 三个页面必须满足的硬约束（审核会查，`tests/legal-pages.test.ts` 钉住）：
 *  1. **不打门**——不 import `requireUser`、不读会话，未登录访问必须 200；
 *  2. **无客户端脚本**——纯服务端渲染，没有 fetch、没有交互动效；
 *  3. 目录里的每个 `id` 都能在正文里找到同名的 `<h2>`。
 */
export default function LegalShell({
  title,
  meta,
  lead,
  sections,
  children,
}: {
  /** 页面大标题 */
  title: string;
  /** 标题下面那行小字（生效日期 / 最后更新） */
  meta: string;
  /** 导语卡片：一段话说清这份文件管什么 */
  lead: ReactNode;
  /** 目录：id 必须与正文里的 `<h2 id>` 一一对应 */
  sections: ReadonlyArray<{ id: string; label: string }>;
  /** 正文 */
  children: ReactNode;
}) {
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: legalCss }} />
      <main className="lg-wrap">
        <h1>{title}</h1>
        <p className="lg-meta">{meta}</p>
        <p className="lg-lead">{lead}</p>

        <nav className="lg-toc" aria-label={`${title}目录`}>
          {sections.map((s) => (
            <a key={s.id} href={`#${s.id}`}>
              {s.label}
            </a>
          ))}
        </nav>

        <article>{children}</article>
      </main>
    </>
  );
}

/** 页尾那行「相关文件」：三份法律文件互链，不用每页各写一遍 */
export function RelatedLegalLinks({
  email,
  others,
}: {
  email: string;
  others: ReadonlyArray<{ href: string; label: string }>;
}) {
  return (
    <p className="lg-meta" style={{ marginTop: 36 }}>
      联系方式：<a href={`mailto:${email}`}>{email}</a>。相关文件：
      {others.map((o, i) => (
        <span key={o.href}>
          {i > 0 ? " · " : " "}
          <Link href={o.href}>{o.label}</Link>
        </span>
      ))}
      。
    </p>
  );
}
