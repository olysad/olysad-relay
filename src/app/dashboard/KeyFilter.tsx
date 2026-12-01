/**
 * 密钥筛选器：顶部那个「全部密钥 ▾」按钮 + 模态下拉。
 *
 * 设计要点：
 *  - 选中的密钥记在地址栏的 ?key_id= 上，不是记在内存里。好处：
 *    刷新、分享链接、从记录页返回都能保持同一把密钥的视角；
 *    页面重新加载时也天然按新密钥重新查一遍所有数据。
 *  - 列表来自 GET /api/keys，只返回当前用户自己的密钥，且只有掩码没有明文：
 *    字段是 { id, name, key_prefix, masked, status }，显示时优先用后端拼好的 masked。
 *  - 接口不通时安静降级成「只有全部密钥一项」，不弹错误——
 *    筛选器坏掉不该挡住整个用量页。
 *  - 手机上模态改成底部抽屉（bottom sheet）：拇指够得着，也方便点。
 *
 * 样式全部内联在本组件的 <style> 里（前缀 kf-），不往 styles.ts 里加，
 * 免得和同事改同一个文件打架。
 */
"use client";

import { useCallback, useEffect, useState } from "react";

interface KeyItem {
  id: number;
  name: string | null;
  /** 裸前缀，形如 sk-oly-abcd（后端字段 key_prefix） */
  key_prefix?: string | null;
  /** 后端拼好的完整掩码，形如 sk-oly-abcd……wxyz */
  masked?: string | null;
  status?: string | null;
}

/** 取给人看的掩码：优先用后端的 masked，没有就用 key_prefix 补点 */
function maskText(k: KeyItem): string {
  const masked = String(k.masked ?? "").trim();
  if (masked) return masked.length > 24 ? masked.slice(0, 21) + "…" : masked;
  const raw = String(k.key_prefix ?? "").trim();
  if (!raw) return "••••";
  return (raw.length > 16 ? raw.slice(0, 16) : raw) + "••••";
}

/** 名称没填的密钥显示「未命名密钥」；重名时靠旁边的掩码区分 */
function keyLabel(k: KeyItem): string {
  return (k.name ?? "").trim() || "未命名密钥";
}

/** 从地址栏读当前选中的密钥 id；null = 全部密钥 */
function readUrlKey(): number | null {
  const raw = new URLSearchParams(window.location.search).get("key_id");
  const n = Number(raw);
  return raw && Number.isFinite(n) && n > 0 ? n : null;
}

export function KeyFilter() {
  const [keys, setKeys] = useState<KeyItem[]>([]);
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState<number | null>(null);
  /** 密钥列表拉过了没（没拉到就只显示「全部密钥」） */
  const [ready, setReady] = useState(false);

  // 首次挂载：先读地址栏，再拉密钥列表
  useEffect(() => {
    setCurrent(readUrlKey());
    let alive = true;
    (async () => {
      try {
        const res = await fetch("/api/keys", { cache: "no-store" });
        if (res.ok) {
          const d = await res.json();
          if (alive && Array.isArray(d?.keys)) setKeys(d.keys as KeyItem[]);
        }
      } catch {
        // 网络错误：静默降级成「只有全部密钥」
      } finally {
        if (alive) setReady(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  // 打开时锁住页面滚动；Esc 关掉。
  // 注意：内联脚本渲染的页面没有 hydration，React 合成事件不生效，
  // 所以关闭动作全用「原生监听」挂，别指望 onClick 兜底。
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    // 点遮罩空白处关闭：挂 document 上，不依赖合成事件冒泡
    const onBackdrop = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      if (t.dataset && t.dataset.close === "1") setOpen(false);
    };
    document.addEventListener("click", onBackdrop);
    return () => {
      document.body.style.overflow = prev;
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("click", onBackdrop);
    };
  }, [open]);

  /**
   * 选一项：改地址栏（replaceState，不刷历史）→ 派发 relay:keyfilter，
   * 页面里的原生脚本收到后按新密钥重新拉全部数据。
   * 脚本还没接管（启动瞬间点到）时 120ms 后兜底整页刷新，保证状态一定对得上。
   */
  const select = useCallback((id: number | null) => {
    setOpen(false);
    setCurrent(id);
    const url = new URL(window.location.href);
    if (id === null) url.searchParams.delete("key_id");
    else url.searchParams.set("key_id", String(id));
    window.history.replaceState(null, "", url.pathname + (url.search || "") + url.hash);

    window.dispatchEvent(new CustomEvent("relay:keyfilter", { detail: { keyId: id } }));
    setTimeout(() => {
      const w = window as unknown as { __relayKeyFilterBound?: boolean };
      if (!w.__relayKeyFilterBound) window.location.reload();
    }, 120);
  }, []);

  const currentKey = current === null ? null : keys.find((k) => k.id === current) ?? null;

  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: keyFilterCss }} />
      <span className="kf-wrap">
        <button
          type="button"
          className={"kf-btn" + (current !== null ? " on" : "")}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen(true)}
        >
          <span className="kf-dot" aria-hidden="true" />
          <span className="kf-text">{currentKey ? keyLabel(currentKey) : "全部密钥"}</span>
          <span className="kf-caret" aria-hidden="true">▾</span>
        </button>
        {/* 选中某把密钥后，按钮旁边再挂一个掩码：确认「就是这把」 */}
        {currentKey && (
          <button
            type="button"
            className="kf-mask mono"
            title="当前筛选的密钥，点开可切换"
            onClick={() => setOpen(true)}
          >
            {maskText(currentKey)}
          </button>
        )}
      </span>

      {open && (
        <div className="kf-overlay" data-close="1">
          <div className="kf-sheet" role="dialog" aria-modal="true" aria-label="选择要查看的密钥">
            <div className="kf-sheet-head">
              <h3>查看哪把密钥的用量</h3>
              <button type="button" className="kf-close" aria-label="关闭" onClick={() => setOpen(false)}>
                ✕
              </button>
            </div>

            <div className="kf-list">
              <button
                type="button"
                className={"kf-item" + (current === null ? " sel" : "")}
                onClick={() => select(null)}
              >
                <span className="kf-item-main">
                  <span className="kf-item-name">全部密钥</span>
                  <span className="kf-item-sub">账号下所有密钥合在一起统计</span>
                </span>
                <span className="kf-check" aria-hidden="true">{current === null ? "✓" : ""}</span>
              </button>

              {keys.map((k) => {
                const off = (k.status ?? "active") !== "active";
                return (
                  <button
                    key={k.id}
                    type="button"
                    className={"kf-item" + (current === k.id ? " sel" : "") + (off ? " off" : "")}
                    onClick={() => select(k.id)}
                  >
                    <span className="kf-item-main">
                      <span className="kf-item-name">{keyLabel(k)}</span>
                      <span className="kf-item-sub mono">{maskText(k)}</span>
                    </span>
                    {off && <span className="kf-tag">已停用</span>}
                    <span className="kf-check" aria-hidden="true">{current === k.id ? "✓" : ""}</span>
                  </button>
                );
              })}

              {ready && keys.length === 0 && (
                <p className="kf-empty">
                  还没有建过密钥。到 <a href="/console">控制台</a> 新建一把后，这里就能按密钥分开看用量。
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/** 筛选器自己的样式，前缀 kf-。桌面是居中面板，手机是底部抽屉 */
const keyFilterCss = `
.kf-wrap { display: inline-flex; align-items: center; gap: 8px; max-width: 100%; }
.kf-btn { display: inline-flex; align-items: center; gap: 7px; max-width: 100%;
          border: 1px solid #d8dee4; background: #fff; border-radius: 999px;
          padding: 6px 12px 6px 11px; font-size: 13px; color: #1f2328; cursor: pointer;
          font-family: inherit; }
.kf-btn.on { border-color: #4a7dff; background: #f0f6ff; }
.kf-btn:active { background: #eef1f4; }
.kf-btn .kf-dot { width: 8px; height: 8px; border-radius: 50%; background: #c4ccd4; flex: none; }
.kf-btn.on .kf-dot { background: #4a7dff; }
.kf-btn .kf-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 170px; }
.kf-btn .kf-caret { color: #8b949e; font-size: 11px; flex: none; }
.kf-btn:focus-visible { outline: 2px solid #4a7dff; outline-offset: 2px; }
.kf-mask { border: 0; background: none; padding: 0; font-size: 11.5px; color: #8b949e;
           cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
           max-width: 150px; }
.kf-mask:hover { color: #1f2328; text-decoration: underline; }

.kf-overlay { position: fixed; inset: 0; z-index: 1000; background: rgba(15, 23, 42, .38);
              display: flex; align-items: center; justify-content: center; padding: 16px;
              animation: kf-fade .14s ease-out; }
.kf-sheet { background: #fff; border-radius: 12px; width: 100%; max-width: 420px;
            box-shadow: 0 12px 40px rgba(15, 23, 42, .22); overflow: hidden;
            display: flex; flex-direction: column; max-height: min(76vh, 560px);
            animation: kf-pop .16s ease-out; }
.kf-sheet-head { display: flex; align-items: center; justify-content: space-between;
                 gap: 10px; padding: 14px 16px 10px; border-bottom: 1px solid #f0f2f4; }
.kf-sheet-head h3 { font-size: 15px; margin: 0; font-weight: 600; }
.kf-close { border: 0; background: #f3f4f6; color: #57606a; border-radius: 6px;
            width: 28px; height: 28px; line-height: 1; font-size: 13px; cursor: pointer; flex: none; }
.kf-close:hover { background: #e9ecef; color: #1f2328; }
.kf-list { overflow-y: auto; -webkit-overflow-scrolling: touch; padding: 6px; }
.kf-item { display: flex; align-items: center; gap: 10px; width: 100%; text-align: left;
           border: 0; background: none; border-radius: 8px; padding: 11px 10px;
           cursor: pointer; font: inherit; color: #1f2328; }
.kf-item:hover { background: #f6f8fa; }
.kf-item.sel { background: #f0f6ff; }
.kf-item-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.kf-item-name { font-size: 14px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kf-item-sub { font-size: 11.5px; color: #8b949e; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kf-item-sub.mono, .kf-mask.mono { font-family: ui-monospace, Menlo, monospace; }
.kf-item.off .kf-item-name { color: #8b949e; }
.kf-tag { flex: none; font-size: 11px; color: #8a6d3b; background: #fff6e0;
          border: 1px solid #f0d58c; border-radius: 999px; padding: 1px 8px; }
.kf-check { flex: none; width: 18px; text-align: center; color: #4a7dff; font-weight: 700; font-size: 14px; }
.kf-empty { font-size: 12.5px; color: #656d76; line-height: 1.6; margin: 8px 10px 12px; }
.kf-empty a { color: #0969da; }

@keyframes kf-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes kf-pop { from { transform: translateY(6px) scale(.98); opacity: 0; }
                    to { transform: none; opacity: 1; } }
@keyframes kf-up { from { transform: translateY(24px); opacity: .6; }
                   to { transform: none; opacity: 1; } }

/* 手机：底部抽屉，从下往上滑出；列表项加高，拇指好点 */
@media (max-width: 520px) {
  .kf-overlay { align-items: flex-end; padding: 0; }
  .kf-sheet { max-width: none; border-radius: 14px 14px 0 0; max-height: 82vh;
              padding-bottom: env(safe-area-inset-bottom, 0);
              animation: kf-up .18s ease-out; }
  .kf-sheet-head { padding: 16px 16px 12px; }
  .kf-sheet-head h3 { font-size: 15.5px; }
  .kf-item { padding: 13px 10px; }
  .kf-item-name { font-size: 15px; }
  .kf-btn { padding: 7px 14px 7px 12px; font-size: 14px; }
  .kf-btn .kf-text { max-width: 130px; }
  .kf-mask { display: none; }
}
`;

/**
 * 页面上给「用量信息」这一族页面补的几条样式：全部内联 inject 在这几个组件的 <style> 里，
 * 不改 styles.ts（那文件同事也在追加）。前缀 key / keybar，撞概率极低。
 */
export const extraCss = `
/* 密钥列的小标签：sk-oly- 后面的 4 位，一眼能看出是哪把 */
.keytag { display: inline-block; font-family: ui-monospace, Menlo, monospace; font-size: 11px;
          color: #57606a; background: #f3f4f6; border-radius: 4px; padding: 1px 6px; }
/* 账单区块：普通用户看不到调整控件，只留一句淡色说明 */
.billowner { margin: 2px 0 0; padding: 8px 12px; background: #f6f8fa; border-radius: 6px;
             font-size: 12.5px; color: #656d76; }
/* 用量页顶部：密钥筛选 + 周期切换。手机上分两行，各自铺满，指头好点 */
.keybar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 14px; margin-bottom: 18px; }
.keybar .tabs { margin: 0; }
@media (max-width: 520px) {
  .keybar { flex-direction: column; align-items: stretch; gap: 10px; }
  .keybar > * { width: 100%; }
  .keybar .kf-wrap { flex-wrap: wrap; }
  .keybar .kf-btn { flex: 1 1 auto; justify-content: space-between; }
  .keybar .tabs button { flex: 1; padding: 8px 0; font-size: 14px; }
}
`;
