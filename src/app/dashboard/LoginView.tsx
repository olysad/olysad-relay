/**
 * 面板登录视图。面板页和记录页共用，样式由父页面注入 styles.ts 里的 css。
 */
export function LoginView() {
  return (
    <main className="center">
      <form id="login" className="card">
        <h1>用量面板</h1>
        <p className="sub">输入访问口令</p>
        <input id="pw" type="password" placeholder="口令" autoComplete="current-password" required />
        <button type="submit">进入</button>
        <p id="msg" className="err"></p>
        <a className="back" href="/">← 返回主页</a>
      </form>
      <script
        dangerouslySetInnerHTML={{
          __html: `
document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('login');
  const pw = document.getElementById('pw');
  const msg = document.getElementById('msg');
  pw.focus();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    msg.textContent = '';
    const btn = form.querySelector('button');
    btn.disabled = true;
    try {
      const res = await fetch('/api/dashboard-login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: pw.value }),
      });
      if (res.ok) { location.reload(); return; }
      const j = await res.json().catch(() => ({}));
      msg.textContent = j.error || '登录失败';
    } catch {
      msg.textContent = '网络错误，稍后再试';
    }
    btn.disabled = false;
  });
});
`,
        }}
      />
    </main>
  );
}
