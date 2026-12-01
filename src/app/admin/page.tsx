/**
 * 管理员设置页（/admin）。
 *
 * 只有 role=admin 能进：非管理员给出明确的「没有权限」提示，不假装 404
 * （免得他找半天）。未登录直接跳 /login。
 *
 * 上游密钥安全约定：
 *  - 页面永远拿不到明文，只能看到后端给的预览掩码（如 sk-ZV…E1F9）。
 *  - 表单里填的是「新的」密钥；留空 = 不修改，提交空串 = 清除（由后端的空串语义决定，
 *    这里对「清除」单独做了二次确认，避免误触）。
 *  - 保存成功后直接用 POST 返回的 settings 刷新页面状态，不额外重查。
 *
 * 用户管理（后半页）：
 *  - 密码不可逆，所有接口都不返回明文，管理员也无从查看，忘记密码只能「重置成新密码」。
 *  - 「随机生成」是纯前端分支：只把生成的密码填进输入框，不发任何请求；
 *    必须再点「保存」才会真正提交。生成出来的密码会顺带复制到剪贴板，方便转给对方。
 *  - 最后一个管理员不能被删除或被降级（后端也会再拦一次）。
 */
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/session";
import { css } from "../dashboard/styles";
import { BODY as ADMIN_SCRIPT } from "./pageScript";

export const metadata: Metadata = { title: "管理员设置 · olysad-relay" };
export const dynamic = "force-dynamic";

export default async function AdminPage() {
  const me = await requireUser();
  if (!me) redirect("/login?next=%2Fadmin");

  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: css + adminCss }} />
      {me.role === "admin" ? <AdminView username={me.username} /> : <NoPermission />}
    </>
  );
}

/** 非管理员：说明清楚 + 回用量信息 */
function NoPermission() {
  return (
    <main>
      <div className="head">
        <div>
          <h1>没有权限</h1>
          <p className="sub">管理员设置页只对管理员账号开放。</p>
        </div>
        <div className="acts">
          <a className="ghost" href="/dashboard">← 返回用量信息</a>
        </div>
      </div>
      <section>
        <p className="dim" style={{ margin: 0 }}>
          需要配置上游密钥的话，请找管理员账号操作。
        </p>
      </section>
    </main>
  );
}

/* ---------------- 管理员视图 ---------------- */

const script = ADMIN_SCRIPT;

function AdminView({ username }: { username: string }) {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: script }} />
      <main>
        <div className="head">
          <div>
            <h1>管理员设置</h1>
            <p className="sub" id="status">
              当前账号：{username} · 管理员
            </p>
          </div>
          <div className="acts">
            <a className="ghost" href="/dashboard">← 返回用量信息</a>
          </div>
        </div>

        <p id="tip" className="tip info" style={{ display: "none" }}></p>

        <section>
          <div className="billhead">
            <h2>上游 AIHubMix 密钥</h2>
          </div>

          <div className="staterow">
            <span className="slbl">当前状态</span>
            <span id="cur-key">
              <span className="dim">加载中…</span>
            </span>
          </div>
          <p className="hint at" id="cur-key-at"></p>

          <div className="adjust">
            <input
              id="f-key"
              className="field"
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              placeholder="粘贴新的 AIHubMix 密钥（sk-…）"
              style={{ width: 320 }}
            />
            <button id="save-key" className="primary" type="button">保存</button>
            <button id="clear-key" className="ghost danger" type="button">清除</button>
          </div>
          <p className="hint">
            这里填的是<b>新的</b>密钥，覆盖旧的；已保存的密钥加密存在数据库里，
            页面上只能看到掩码（前几位…后几位），任何时候都不显示明文。
            改完立即生效，上游用量和账单金额会按新密钥重新查。
          </p>
        </section>

        <section>
          <div className="billhead">
            <h2>计费请求头</h2>
          </div>
          <div className="staterow">
            <span className="slbl">当前状态</span>
            <span id="cur-hdr">
              <span className="dim">加载中…</span>
            </span>
          </div>
          <p className="hint at" id="cur-hdr-at"></p>

          <div className="adjust">
            <input
              id="f-hdr"
              className="field"
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              placeholder="查上游用量时额外带的请求头（可选）"
              style={{ width: 320 }}
            />
            <button id="save-hdr" className="primary" type="button">保存</button>
            <button id="clear-hdr" className="ghost danger" type="button">清除</button>
          </div>
          <p className="hint">
            有些上游在查用量时要求额外的鉴权头，格式 <code>名字: 值</code>，例如
            <code>X-Relay-Token: sk-…</code>。不用就留空。
          </p>
        </section>

        <section>
          <div className="billhead">
            <h2>初始充值额</h2>
          </div>
          <div className="adjust">
            <input
              id="f-initial"
              className="field"
              type="text"
              inputMode="decimal"
              placeholder="美元，例如 20"
              style={{ width: 150 }}
            />
            <button id="save-initial" className="primary" type="button">保存</button>
          </div>
          <p className="hint">
            还没记过任何充值流水时，账单里的「充值额」按这个数兜底计算。平常应在用量信息页
            「记一笔」维护真实充值，这里只是初始值。
          </p>
        </section>

        <section>
          <div className="billhead">
            <h2>用户管理</h2>
          </div>

          <div className="hint" style={{ margin: "0 0 12px" }}>
            给朋友新建账号。密码只保存不可逆的哈希，<b>任何人都查不回来</b>——
            忘记密码只能在这里「重置成新密码」。创建后请把账号和密码发给对方，让对方自己留存。
          </div>

          <div className="newuser">
            <div className="adjust">
              <input
                id="nu-name"
                className="field"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="用户名（3-32 位字母数字 _ -）"
                style={{ width: 220 }}
              />
              <span className="pwwrap">
                <input
                  id="nu-pw"
                  className="field"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="密码（至少 8 位）"
                  style={{ width: 220 }}
                />
                <button id="nu-rand" className="ghost" type="button" title="只填进输入框，不会提交">
                  随机生成
                </button>
              </span>
              <select id="nu-role" className="admin-select" aria-label="角色">
                <option value="user">普通用户</option>
                <option value="admin">管理员</option>
              </select>
              <button id="nu-create" className="primary" type="button">保存</button>
            </div>
            <p className="hint" style={{ margin: "6px 0 0" }}>
              「随机生成」只是把密码填进上面的框，不会创建账号；你可以改掉它、也可以再点一次重新生成。
              满意后再点右边「保存」，账号才会真正建出来。
            </p>
          </div>

          {/* data-me 给脚本用：列表里给自己加「（你）」标记，防止误删自己 */}
          <div id="users" data-me={username}><p className="dim">加载中…</p></div>
        </section>

        {/*
          重置密码弹窗：同样是「随机生成只填框、保存才提交」。
          放页面上隐藏，点按钮再显示，比每次用 prompt() 更好看也更好用。
        */}
        <div id="pw-modal" className="pwmask" style={{ display: "none" }} data-close="1">
          <div className="pwbox">
            <h3>
              重置密码：<span id="pw-who" className="mono"></span>
            </h3>
            <p className="hint" style={{ margin: "0 0 10px" }}>
              旧密码无法找回，只能设一个新的。保存后旧密码立即失效。
            </p>
            <div className="pwwrap">
              <input id="pw-new" className="field" type="text" autoComplete="off" spellCheck={false} placeholder="新密码（至少 8 位）" />
              <button id="pw-rand" className="ghost" type="button">随机生成</button>
            </div>
            <p id="pw-err" className="err" style={{ minHeight: 18 }}></p>
            <div className="pwacts">
              <button id="pw-cancel" className="ghost" type="button">取消</button>
              <button id="pw-save" className="primary" type="button">保存新密码</button>
            </div>
          </div>
        </div>
      </main>
    </>
  );
}

/** 管理页专用样式：全部内联，不动 styles.ts */
const adminCss = `
.staterow { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 6px; }
.staterow .slbl { font-size: 12px; color: #656d76; flex: none; }
.badge.ok-badge { background: #e6f6ea; color: #1a7f37; border: 1px solid #b7e1c0; font-size: 11.5px;
                  padding: 2px 10px; border-radius: 999px; font-weight: 600; }
.badge.off-badge { background: #f3f4f6; color: #656d76; border: 1px solid #d8dee4; font-size: 11.5px;
                   padding: 2px 10px; border-radius: 999px; font-weight: 600; }
.masked { font-family: ui-monospace, Menlo, monospace; font-size: 12.5px; background: #f6f8fa;
          border: 1px solid #e1e4e8; border-radius: 5px; padding: 1px 7px; color: #1f2328; }
.hint.at { margin: 0 0 10px; }
.tip { border-radius: 6px; padding: 9px 12px; font-size: 13px; margin: 0 0 16px; }
.tip.ok { background: #e6f6ea; border: 1px solid #b7e1c0; color: #1a7f37; }
.tip.err { background: #fff0ef; border: 1px solid #f5c2c0; color: #cf222e; }
.tip.info { background: #f0f6ff; border: 1px solid #c8dcff; color: #0969da; }
.ghost.danger { color: #cf222e; border-color: #f5c2c0; }
.ghost.danger:hover { background: #fff5f5; }
.primary:disabled, .ghost:disabled { opacity: .5; cursor: default; }
/* 表单里输入密码类的框：等宽，好核对 */
#f-key, #f-hdr { font-family: ui-monospace, Menlo, monospace; letter-spacing: .3px; }
#f-key, #f-hdr, #f-initial { max-width: 100%; }
/* ---- 用户管理：新建账号表单 ---- */
.newuser { margin: 0 0 16px; padding: 12px 14px; background: #fafbfc; border: 1px dashed #d8dee4; border-radius: 8px; }
.newuser .adjust { margin-bottom: 0; }
.pwwrap { display: inline-flex; gap: 8px; align-items: center; max-width: 100%; }
#nu-pw, #pw-new { font-family: ui-monospace, Menlo, monospace; letter-spacing: .3px; }
.admin-select { height: 34px; padding: 0 10px; border: 1px solid #d8dee4; border-radius: 6px;
                background: #fff; font-size: 13px; color: #1f2328; cursor: pointer; }
/* 表格里的操作按钮排一行，窄屏换行 */
.uacts { white-space: nowrap; }
.uacts .link, .uacts .del { font-size: 12px; }
.rolepill { display: inline-block; font-size: 11.5px; border-radius: 999px; padding: 1px 9px; font-weight: 600; }
.rolepill.admin { background: #fff4e5; color: #9a6700; border: 1px solid #f5d9a8; }
.rolepill.user { background: #f3f4f6; color: #57606a; border: 1px solid #d8dee4; }
.me-tag { font-size: 11px; color: #8b949e; margin-left: 6px; }

/* ---- 重置密码弹窗 ---- */
.pwmask { position: fixed; inset: 0; z-index: 1100; background: rgba(15,23,42,.38);
          display: flex; align-items: center; justify-content: center; padding: 16px; }
.pwbox { background: #fff; border-radius: 12px; padding: 18px 20px; width: 100%; max-width: 420px;
         box-shadow: 0 12px 40px rgba(15,23,42,.22); }
.pwbox h3 { font-size: 15px; margin: 0 0 10px; }
.pwbox .pwwrap { display: flex; width: 100%; }
.pwbox .pwwrap input { flex: 1; min-width: 0; }
.pwacts { display: flex; justify-content: flex-end; gap: 8px; margin-top: 8px; }

@media (max-width: 520px) {
  .pwmask { align-items: flex-end; padding: 0; }
  .pwbox { max-width: none; border-radius: 14px 14px 0 0; padding: 18px 16px calc(18px + env(safe-area-inset-bottom, 0)); }
  .pwacts .primary, .pwacts .ghost { flex: 1; min-height: 40px; }
  .newuser { padding: 10px 10px; }
  .pwwrap { width: 100%; }
  .pwwrap input { flex: 1; min-width: 0; }
  .admin-select { width: 100%; height: 40px; }
  .adjust input { width: 100% !important; }
  .adjust button { flex: 1; }
  .adjust { flex-wrap: wrap; }
}
`;
