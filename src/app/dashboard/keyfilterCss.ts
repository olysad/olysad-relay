/**
 * 用量信息 / 调用记录两页共用的补充样式：密钥列标签、额度说明句、顶部「密钥筛选 + 周期切换」条。
 *
 * **本文件绝对不能加 "use client"**：它要在服务端页面里拼进 <style>。之前这段样式放在
 * KeyFilter.tsx（"use client"）里导出，服务端页面 import 到的是 Next 的 client 代理函数，
 * 拼出来的 CSS 变成一段函数源码，`.keybar` 那几条布局规则实际从未生效（2026-12 用
 * .next 产物 + 最小工程实证）。样式是纯字符串，没有任何客户端依赖，放普通模块才能
 * 在服务端拿到真值。
 *
 * 不并进 styles.ts：那个文件是几个页面共用的，别的同事也在追加，另起模块更不容易互相覆盖。
 * 前缀 key / keybar，和 styles.ts 撞车概率极低。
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
