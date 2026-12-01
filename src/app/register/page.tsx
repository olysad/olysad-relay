import { currentUser } from "../_components/session.server";
import { safeNext } from "../_components/session";
import { shellCss } from "../_components/styles";

export const metadata = { title: "注册已关闭 · olysad-relay" };
export const dynamic = "force-dynamic";

/**
 * 注册说明页。
 *
 * 这里**不是**注册表单：本服务不开放自助注册，账号一律由管理员开通，
 * 所以页面上只有一个「去登录」按钮，没有任何可提交的表单，
 * 也不去调 POST /api/auth/register（那个接口对未登录请求一律拒绝）。
 *
 * 保留 /register 这个路由（而不是改成 404）是有意的：
 *  - 老的书签、别人转发的链接点进来，看到的是「怎么拿到账号」，不是莫名其妙的 404；
 *  - 也可以当「联系管理员」的固定地址写进文档。
 */
export default async function RegisterPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const { next } = await searchParams;
  const user = await currentUser();
  const target = safeNext(next);

  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: shellCss }} />
      <main className="auth-wrap">
        <div className="auth-card">
          <a className="auth-back" href="/">← 回首页</a>

          <h1>注册已关闭</h1>
          <p className="sub">
            本服务不开放自助注册，账号由管理员统一开通。
          </p>

          <div className="auth-note">
            <p style={{ margin: "0 0 8px" }}>想使用本服务？</p>
            <p style={{ margin: 0, color: "#57606a", fontSize: 13.5, lineHeight: 1.6 }}>
              请联系管理员，说明你想用的账号名，由管理员为你开通后再登录。
            </p>
          </div>

          <a
            className="auth-submit"
            href={target ? `/login?next=${encodeURIComponent(target)}` : "/login"}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              textDecoration: "none",
              boxSizing: "border-box",
              marginTop: 18,
            }}
          >
            {user ? "已经登录，去登录页看看" : "去登录"}
          </a>

          <p className="auth-alt">已经有账号了？直接登录即可。</p>
        </div>
      </main>
    </>
  );
}
