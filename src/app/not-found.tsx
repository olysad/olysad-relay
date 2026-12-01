import { shellCss } from "./_components/styles";
import { notFoundCardHtml } from "./_components/notFoundPage";

/*
 * 404 页面（页面级）：Next 自己匹配不到的路径都落到这里，
 * 由根布局自动套上 SiteShell 顶栏。
 *
 * 内容和网关回的那份是**同一个来源**（_components/notFoundPage.ts），
 * 这样从地址栏打错网址、和从站内点到不存在的链接，看到的是同一张卡片。
 * 这里只负责把那段 HTML 装进 React，并带上外壳样式。
 */
export default function NotFound() {
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: shellCss }} />
      <div dangerouslySetInnerHTML={{ __html: notFoundCardHtml }} />
    </>
  );
}
