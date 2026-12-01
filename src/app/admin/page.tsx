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
 * 上游账单（第一块，2026-12 从 /dashboard 搬过来）：
 *  - 已用 / 充值额 / 估算余额三张卡 + 「记一笔 / 直接调成」+ 充值流水。
 *  - 这块只对管理员存在：普通用户的 /dashboard 已经不再请求账单。
 *  - 打开或点「刷新」会真的去问一次上游，顺带把「待定」金额按差值结掉
 *    （没配单价的调用只有这一步能结算，见 meter.ts 文件头）。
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
import { AdminBoot } from "./AdminBoot";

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

        <section className="bill">
          <div className="billhead">
            <h2>上游账单</h2>
            <button id="bill-refresh" className="ghost" type="button">刷新</button>
          </div>
          <div className="cards">
            <div className="card"><div className="lbl">已用</div><div className="val" id="used">-</div></div>
            <div className="card"><div className="lbl">充值额</div><div className="val" id="charged">-</div></div>
            <div className="card"><div className="lbl">估算余额</div><div className="val" id="remain">-</div></div>
          </div>
          <p id="billnote" className="note" style={{ display: "none" }}></p>

          <div className="adjust">
            <input id="chg-input" type="number" step="0.01" placeholder="金额（美元）" />
            <button id="chg-add" className="primary" type="button">记一笔</button>
            <button id="chg-set" className="ghost" type="button">直接调成</button>
          </div>
          <p className="hint">记一笔：正数=充值、负数=扣减；每条变动都留记录，可以撤回。</p>

          <div id="ledger"><p className="dim">加载中…</p></div>
        </section>

        <section>
          <div className="billhead">
            <h2>上游密钥</h2>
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
              placeholder="粘贴新的上游密钥（sk-…）"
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
            <h2>请求头</h2>
            <span id="hdr-count" className="hdr-count"></span>
          </div>
          <p className="hint" style={{ margin: "0 0 12px" }}>
            这里配的请求头会<b>加进所有发往上游的请求</b>（转发对话、查账单、查模型列表都一样），
            不按路径区分。上游要求额外鉴权头时填这里；不需要就留空。
          </p>

          {/* 行由脚本渲染：每行「名字 + 值 + 删除」，底下「新增一条」 */}
          <div id="hdr-list"><p className="dim">加载中…</p></div>

          <div className="adjust">
            <button id="hdr-add" className="ghost" type="button">+ 新增一条</button>
            <button id="save-hdr" className="primary" type="button">保存</button>
            <button id="clear-hdr" className="ghost danger" type="button">全部清除</button>
          </div>
          <p className="hint">
            已保存的值只会显示掩码（前几位…后几位），页面上看不到明文。
            想保留某条旧值，把那一行<b>原样留着别动</b>即可；改了哪行就整行重填。
            改名、改值都直接保存，点「保存」后立即生效。
          </p>
        </section>

        <section>
          <div className="billhead">
            <h2>用户管理</h2>
          </div>

          {/* 限额总览：改限额前先看还有多少钱能分（后端会硬拦超额分配） */}
          <div id="quota-summary" className="qsum"><span className="dim">加载中…</span></div>

          <div className="hint" style={{ margin: "0 0 12px" }}>
            给朋友新建账号。密码只保存不可逆的哈希，<b>任何人都查不回来</b>——
            忘记密码只能在这里「重置成新密码」。创建后请把账号和密码发给对方，让对方自己留存。
          </div>

          <div className="hint" style={{ margin: "0 0 12px" }}>
            表格里的「已用 / 限额」是这个人<b>名下所有密钥合计</b>的累计花费。
            点某行的「限额」可以给他设一个月度上限：超了会暂停他的服务，不删任何数据，
            把限额调高或取消就立刻恢复。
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
              {/* 建号时就把额度定下来：没有「不限」了，留空 = 0 = 一律拦 */}
              <input
                id="nu-limit"
                className="field"
                type="number"
                min="0"
                step="0.01"
                autoComplete="off"
                spellCheck={false}
                placeholder="额度 $（留空 = 0）"
                style={{ width: 130 }}
              />
              <button id="nu-create" className="primary" type="button">保存</button>
            </div>
            <p className="hint" style={{ margin: "6px 0 0" }}>
              「随机生成」只是把密码填进上面的框，不会创建账号；你可以改掉它、也可以再点一次重新生成。
              满意后再点右边「保存」，账号才会真正建出来。
              <b>额度留空 = $0</b>：账号能建出来、能登录，但所有调用都会被拒绝，之后在下面点「限额」再分配。
            </p>
          </div>

          {/* 用户搜索：紧贴要被筛的那份列表（2026-12-01 从标题行挪下来）。
              之前放在「用户管理」标题旁边，下面还隔着限额总览、两段说明和新账号表单，
              用户会以为它在筛上面那些东西。现在它和列表之间只隔这一行，管的就是下面这份。
              样式和交互复用 /dashboard/pricing 的 .searchwrap/.search/.searchcount：
              按用户名大小写不敏感的前缀 / 中缀 / 后缀匹配，边打字边筛，不发请求。 */}
          <div className="usearchbar">
            <div className="searchwrap">
              <input
                id="usearch"
                className="search"
                type="search"
                placeholder="搜索用户名"
                autoComplete="off"
                aria-label="按用户名搜索账号"
              />
              <span className="searchcount" id="usearchcount"></span>
            </div>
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

        {/*
          限额弹窗：给某个账号设累计花费上限（美元）。
          同样是「放在页面上隐藏、点按钮再显示」的做法，跟 #pw-modal 一个套路。
          已用金额只读展示（它是统计出来的，不是可填的字段），只有限额能改：
            - 填正数 = 设成这个额度；
            - 留空 = 0（不给用），保存前会二次确认。
          2026-12-01 起没有「不限」这一档：留空以前是「取消限额 = 不限」，现在是「停用」。
        */}
        <div id="limit-modal" className="pwmask" style={{ display: "none" }} data-close="1">
          <div className="pwbox">
            <h3>
              限额：<span id="limit-who" className="mono"></span>
            </h3>
            <p className="hint" style={{ margin: "0 0 10px" }}>
              统计的是这个人<b>名下所有密钥</b>的累计总花费（美元）。累计花费一旦超过限额，
              就会<b>暂停对他名下密钥的服务</b>（接口返回 402「额度已用完」），已经花掉的钱照常记账。
              为了不把正在跑的一笔请求拦腰截断，<b>允许最后一笔请求超额</b>——
              所以实际花费会比限额多出最多一笔的量。把限额调高即可立即恢复。
              <b>没有「不限」这一档</b>：留空保存 = 设成 $0，也就是这个人调不动了。
            </p>
            <div className="limrow">
              <span className="limlbl">当前已用</span>
              <span id="limit-spent" className="mono">-</span>
            </div>
            <div className="limrow">
              <span className="limlbl">当前限额</span>
              <span id="limit-cur" className="mono">-</span>
            </div>
            <label className="limlbl limlbl2" htmlFor="limit-input">新的限额（美元，留空 = 0，即不给用）</label>
            <input
              id="limit-input"
              className="field liminput"
              type="number"
              min="0"
              step="0.01"
              autoComplete="off"
              spellCheck={false}
              placeholder="如 5（留空 = 0，不给用）"
            />
            <p id="limit-err" className="err" style={{ minHeight: 18 }}></p>
            <div className="pwacts">
              <button id="limit-cancel" className="ghost" type="button">取消</button>
              <button id="limit-save" className="primary" type="button">保存限额</button>
            </div>
          </div>
        </div>
      </main>
      {/*
        页面脚本：**不能**直接写成 <script dangerouslySetInnerHTML>，
        也不能用 next/script（两条路都被水合搞死，见下面 AdminBoot 的注释）。

        做法：SSR 时把代码放进 `type="text/plain"` 的哑标签——浏览器不会执行它，
        React 也有一个真实节点可以对上，水合不报 #418；
        再由客户端组件 AdminBoot 把它取出来、用 <script> 插入、last-of-type 检查防重复。
      */}
      <script
        id="admin-page-src"
        type="text/plain"
        suppressHydrationWarning
        dangerouslySetInnerHTML={{ __html: script }}
      />
      <AdminBoot />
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
#f-key { font-family: ui-monospace, Menlo, monospace; letter-spacing: .3px; max-width: 100%; }
/* ---- 请求头列表 ---- */
.hdr-count { font-size: 12px; color: #656d76; margin-left: auto; }
.hdr-row { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; flex-wrap: wrap; }
.hdr-row input { border: 1px solid #d8dee4; border-radius: 6px; padding: 7px 10px; font-size: 13px;
                 min-width: 0; }
.hdr-row input:focus { outline: 2px solid #4a7dff; outline-offset: -1px; border-color: transparent; }
.hdr-row .hdr-name { width: 200px; font-family: ui-monospace, Menlo, monospace; }
.hdr-row .hdr-val { flex: 1 1 240px; font-family: ui-monospace, Menlo, monospace; letter-spacing: .3px; }
.hdr-row .hdr-del { flex: none; }
.hdr-row .hdr-tag { font-size: 11px; color: #8b949e; flex: none; }
/* ---- 窄屏阈值（2026-12-01）----
 * 卡片和表格的切换阈值是 640px（跟 dashboard/styles.ts 的 .wide-only 一致），
 * 但下面这组 520px 规则是「更小屏」的额外压缩。两边要分开写：
 * 520 的媒体查询里如果写 display:none 就会在 521~640 这段把卡片藏掉，
 * 而表格那边 640 以下也是 hidden —— 中间会空白一片。
 * 所以「切卡片」放在独立的 640px 块里，520px 只管表单和弹窗。
 */
@media (max-width: 640px) {
  #users .wide-only { display: none; }
  #users .mlist { display: block; }
}
@media (max-width: 520px) {
  .hdr-row { flex-wrap: wrap; }
  .hdr-row .hdr-name, .hdr-row .hdr-val { width: 100%; flex: 1 1 100%; }
  .hdr-row .hdr-del { margin-left: auto; }
}
/* ---- 用户管理：新建账号表单 ---- */
.newuser { margin: 0 0 16px; padding: 12px 14px; background: #fafbfc; border: 1px dashed #d8dee4; border-radius: 8px; }
.newuser .adjust { margin-bottom: 0; }
.pwwrap { display: inline-flex; gap: 8px; align-items: center; max-width: 100%; }
#nu-pw, #pw-new { font-family: ui-monospace, Menlo, monospace; letter-spacing: .3px; }
.admin-select { height: 34px; padding: 0 10px; border: 1px solid #d8dee4; border-radius: 6px;
                background: #fff; font-size: 13px; color: #1f2328; cursor: pointer; }
/* 表格里的操作按钮排一行，窄屏换行 */
/* ---- 用户列表：专门的表格样式，比通用 table 精致一点 ---- */
#users { background: #fff; border: 1px solid #e1e4e8; border-radius: 10px;
         overflow: hidden; box-shadow: 0 1px 2px rgba(27,31,36,.04); }
/* 搜索条：只属于下面那份用户列表，所以贴着 #users 放 */
.usearchbar { margin: 0 0 10px; }
.usearchbar .searchwrap { width: 100%; }
.usearchbar .search { max-width: none; flex: 1 1 auto; height: 38px; }
.usearchbar .searchcount { flex: none; }
/* 卡片模式下给列表方框留内圈 padding（2026-12-01 补）：
   表格有自己的单元格 padding，但卡片是直接铺在 #users 里的，
   不加这层卡片就贴着方框四边，看着像被裁掉一截。
   只给左右和上下留白，卡片之间的分隔线仍然是通栏的——所以上下用 padding 而不是 gap。 */
@media (max-width: 640px) {
  #users { padding: 6px 14px; }
}
#users table { font-size: 13px; }
#users th { background: #f6f8fa; font-size: 11.5px; font-weight: 600; color: #57606a;
            text-transform: uppercase; letter-spacing: .04em; padding: 9px 14px;
            border-bottom: 1px solid #e1e4e8; white-space: nowrap; }
#users td { padding: 11px 14px; border-bottom: 1px solid #f0f2f4; vertical-align: middle; }
#users tr:last-child td { border-bottom: 0; }
#users tbody tr:hover td, #users tr:hover td { background: #fafbfc; }
/* 用户名：等宽更好对齐，自己那一行加个浅色底 */
.uname-cell { font-weight: 600; color: #1f2328; }
.uacts { white-space: nowrap; }
.uacts .link, .uacts .del { font-size: 12px; }
/* 「限额」是这页最常用的操作，做成小实心按钮，跟文字链接拉开主次 */
.uacts .limbtn { display: inline-flex; align-items: center; height: 26px; padding: 0 11px;
                 border: 1px solid #d8dee4; border-radius: 6px; background: #fff;
                 color: #1f2328; font-size: 12px; font-weight: 500; cursor: pointer;
                 margin-right: 6px; transition: background .12s, border-color .12s; }
.uacts .limbtn:hover { background: #f6f8fa; border-color: #c9d1d9; }
.uacts .limbtn.overlim { background: #fff0ef; border-color: #f5c2c0; color: #cf222e; }
.uacts .limbtn.overlim:hover { background: #ffe9e7; }
/* 危险操作和普通操作之间留点距离，避免误点 */
.uacts .del { margin-left: 4px; }
/* 限额按钮：蓝色 link 统一样式，超限时换成红一点的「限额」提醒管理员 */
.uacts .link.overlim { color: #cf222e; font-weight: 600; }
.rolepill { display: inline-block; font-size: 11.5px; border-radius: 999px; padding: 1px 9px; font-weight: 600; }
.rolepill.admin { background: #fff4e5; color: #9a6700; border: 1px solid #f5d9a8; }
.rolepill.user { background: #f3f4f6; color: #57606a; border: 1px solid #d8dee4; }
.me-tag { font-size: 11px; color: #8b949e; margin-left: 6px; }

/* ---- 窄屏用户卡片（2026-12-01 重做） ----
 * 以前是「一行一个账号、额度挤在 meta 那一行」，手机上会挤成一团：
 * 金额和进度条跟「密钥 1 把 · 2026/12/1 · 已用」混在同一行折行，
 * 40px 高的小进度条看不出来是条，超限两个字还把人逼到第二行。
 * 现在改成真正的卡片：第 1 行 用户名 + 角色，第 2 行 用量信息，
 * 第 3 行 额度（数字 + 通栏进度条），第 4 行 操作。每块都占满一行，不再抢位置。
 */
.mlist { display: none; }
.mcard { padding: 12px 2px 14px; border-bottom: 1px solid #f0f2f4; }
.mcard:last-child { border-bottom: 0; }
.mhead { display: flex; align-items: center; gap: 8px; min-width: 0; }
.mname { font-size: 15px; font-weight: 600; color: #1f2328; overflow: hidden;
         text-overflow: ellipsis; white-space: nowrap; }
.mhead .rolepill { flex: none; }
.me-badge { flex: none; font-size: 11px; color: #8b949e; }
.mmeta { margin-top: 3px; font-size: 12px; color: #8b949e; line-height: 1.4; }
.mquo { margin-top: 8px; }
/* 用量数字：已用 / 限额，字大一点好扫，超限整行标红 */
.mqn { display: flex; align-items: baseline; gap: 5px; font-variant-numeric: tabular-nums; }
.mqsp { font-family: ui-monospace, Menlo, monospace; font-size: 14px; font-weight: 600; color: #1f2328; }
.mqsep { color: #d0d7de; font-size: 12px; }
.mqlim { font-family: ui-monospace, Menlo, monospace; font-size: 13px; color: #656d76; }
.mqtip { margin-left: auto; font-size: 11px; font-weight: 600; color: #cf222e; flex: none; }
.mquo.over .mqsp, .mquo.over .mqlim { color: #cf222e; }
/* 通栏进度条：比表格里那根 46px 的内联条清楚得多 */
.mbar { height: 6px; margin-top: 6px; border-radius: 999px; background: #eef0f2; overflow: hidden; }
.mbar > i { display: block; height: 100%; border-radius: 999px; background: #2da44e; }
.mbar > i.warn { background: #d4a72c; }
.mbar > i.over { background: #cf222e; }
/* 零额度：不画条，给一句「还没分配额度」，比画一条满格红条准确 */
.mzero { margin-top: 6px; font-size: 12px; color: #cf222e; }
.macts { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; align-items: center; }
.macts .limbtn { display: inline-flex; align-items: center; height: 32px; padding: 0 14px;
                 border: 1px solid #d8dee4; border-radius: 8px; background: #fff;
                 color: #1f2328; font-size: 13px; font-weight: 500; cursor: pointer; }
.macts .limbtn.overlim { background: #fff0ef; border-color: #f5c2c0; color: #cf222e; }
.macts .link, .macts .del { font-size: 13px; padding: 6px 2px; }
.macts .del { margin-left: auto; }

/* ---- 限额总览 ---- */
.qsum { display: flex; flex-wrap: wrap; gap: 8px 18px; align-items: baseline; font-size: 12.5px;
        color: #57606a; margin: 0 0 10px; padding: 8px 12px; background: #fafbfc;
        border: 1px solid #e1e4e8; border-radius: 8px; }
.qsum b { color: #1f2328; font-variant-numeric: tabular-nums; }
.qsum .over { color: #cf222e; }

/* ---- 重置密码弹窗 ---- */
.pwmask { position: fixed; inset: 0; z-index: 1100; background: rgba(15,23,42,.38);
          display: flex; align-items: center; justify-content: center; padding: 16px; }
.pwbox { background: #fff; border-radius: 12px; padding: 18px 20px; width: 100%; max-width: 420px;
         box-shadow: 0 12px 40px rgba(15,23,42,.22); }
.pwbox h3 { font-size: 15px; margin: 0 0 10px; }
.pwbox .pwwrap { display: flex; width: 100%; }
.pwbox .pwwrap input { flex: 1; min-width: 0; }
.pwacts { display: flex; justify-content: flex-end; gap: 8px; margin-top: 8px; }

/* ---- 限额弹窗（复用 .pwmask/.pwbox 外壳，只补里面几行） ---- */
.limrow { display: flex; align-items: baseline; justify-content: space-between; gap: 10px;
          padding: 6px 0; border-bottom: 1px dashed #eaeef2; font-size: 13px; }
.limrow .limlbl { color: #656d76; flex: none; }
.limlbl2 { display: block; margin: 12px 0 6px; font-size: 12px; color: #656d76; }
.liminput { width: 100%; box-sizing: border-box; font-family: ui-monospace, Menlo, monospace; }
.liminput:focus { outline: 2px solid #4a7dff; outline-offset: -1px; border-color: transparent; }
/* 表格里的「已用 / 限额」一列：窄，不折行；超限整格标红 */
/* 额度单元格：数字一行 + 进度条一行 */
.uq { min-width: 132px; }
.uqn { display: flex; align-items: baseline; gap: 4px; white-space: nowrap;
       font-variant-numeric: tabular-nums; line-height: 1.3; }
.uqsp { font-family: ui-monospace, Menlo, monospace; font-size: 12.5px; color: #1f2328; font-weight: 600; }
.uqsep { color: #d0d7de; font-size: 11px; }
.uqlim { font-family: ui-monospace, Menlo, monospace; font-size: 12px; color: #656d76; }
.uqinf { font-size: 12px; color: #8b949e; }
.uqtip { font-size: 10.5px; color: #cf222e; font-weight: 600; margin-left: 2px; }
.uqbar { height: 4px; border-radius: 2px; background: #eef0f2; margin-top: 4px; overflow: hidden; }
.uqfill { display: block; height: 100%; border-radius: 2px; background: #2da44e;
          transition: width .2s ease; }
.uqfill.warn { background: #d4a72c; }
.uqfill.over { background: #cf222e; }
/* 那组 .umeta/.uqbar 的内联条规则已经随旧的 .recent-list 卡片一起删掉了：
   窄屏现在走 .mcard + .mbar（见上面「窄屏用户卡片」），表格里才用 .uq。 */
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
  /* 新建账号表单：额度输入框占满一行 */
  #nu-limit { width: 100% !important; }
}
`;
