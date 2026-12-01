import { LoginForm } from "../_components/LoginForm";
import { safeNext } from "../_components/session";
import { currentUser } from "../_components/session.server";
import { shellCss } from "../_components/styles";

export const metadata = { title: "登录 · olysad-relay" };
// 要读会话 Cookie，不能静态化
export const dynamic = "force-dynamic";

/**
 * 登录页。
 *
 * 顶栏：根布局统一套了 SiteShell，所以左上角菜单按钮在这里也有——
 * 做成了「所有页面都可见」的超集，而且从菜单点「去登录」会带上当前地址的 ?next=。
 * 没登录的人点开菜单只会看到「去登录」，不会干扰这一页。
 * 这里只负责页面内容本身。
 */
export default async function LoginPage({
  searchParams,
}: {
  // Next 15：searchParams 是 Promise
  searchParams: Promise<{ next?: string; msg?: string }>;
}) {
  const { next } = await searchParams;
  const user = await currentUser();

  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: shellCss }} />
      <main className="auth-wrap">
        <div className="auth-card">
          <a className="auth-back" href="/">
            ← 回首页
          </a>
          <LoginForm user={user} next={safeNext(next)} />
        </div>
      </main>
    </>
  );
}
