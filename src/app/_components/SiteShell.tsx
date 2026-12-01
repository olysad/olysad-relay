import { type SessionUser } from "./session";
import { currentUser } from "./session.server";
import { shellCss } from "./styles";
import { SiteMenu } from "./SiteMenu";

/**
 * 站点外壳：给每个页面盖上「左上角菜单按钮 + 侧边栏 + 全局样式」。
 *
 * 现在由根布局统一套上，页面自己不用再写 <SiteShell>；props 留给以后需要
 * 单独关掉顶栏或样式的页面（比如嵌入用的无壳页面）。
 *
 * 为什么在布局层读会话：菜单要显示「当前用户」和「退出登录」。
 * 读会话是服务端的本地工作（验签名 + 一次按 id 查库），跟页面自己的数据请求
 * 可以并行，不影响首屏速度。读失败就当没登录，页面本身照常渲染。
 */
export type { SessionUser };

export default async function SiteShell({
  children,
  topbar = true,
  css = true,
}: {
  children: React.ReactNode;
  /** 是否渲染左上角菜单栏；关掉时也不会去问会话 */
  topbar?: boolean;
  /** 是否注入外壳 css；关掉时由页面自己注入（免得同一份 css 出现两次） */
  css?: boolean;
}) {
  const user = topbar ? await currentUser() : null;

  return (
    <>
      {css && <style dangerouslySetInnerHTML={{ __html: shellCss }} />}
      {/* 顶栏是 fixed 的，用一条占位把页面往下推，不许用 body padding 顶：
          那样页面自己的 body 样式（比如 dashboard/styles.ts 里的 padding）会把间距算重。 */}
      {topbar && <div aria-hidden style={{ height: 56 }} />}
      {topbar && <SiteMenu user={user} />}
      {children}
    </>
  );
}
