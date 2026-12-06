/**
 * 「部署后旧页面」自愈的**纯判断逻辑**（不含 React / DOM，能被 Node 直接单测）。
 *
 * 拆出来的理由和 `chat/codeLang.ts`、`chat/mermaid.ts` 一样：
 * `node --experimental-strip-types` 跑不了 `.tsx`，逻辑留在组件里就永远测不了。
 *
 * 而这两个判断恰恰最危险：判宽了会把**业务错误**当成资源问题去刷新页面
 * （用户正打字时页面自己刷掉）；判窄了又修不了问题。
 */

/** 同一会话里最多自愈多少次（1 次就够；再失败说明不是版本问题） */
export const MAX_RELOADS = 1;
/** 两个自愈之间的最小间隔，防止极端情况下连环刷新 */
export const MIN_INTERVAL_MS = 10 * 60 * 1000;
export const RELOAD_STORAGE_KEY = "relay-chunk-reload";

/**
 * 这条错误消息是不是「资源拉不下来」，还是普通的业务错误。
 *
 * 只认下面这些标记：
 *   - Webpack 动态 import 失败：`ChunkLoadError` / `Loading chunk ... failed`
 *   - CSS chunk 失败：`Loading CSS chunk`
 *   - 原生 ESM 失败：`Failed to fetch dynamically imported module`
 *   - Safari / 旧版：`Importing a module script failed`
 *
 * ⚠️ **接口 500、渲染 bug、用户自己的业务异常一律返回 false**——
 * 那些应该显示错误提示，绝不能因为一条错误就把用户页面刷掉。
 */
export function looksLikeChunkError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes("chunkloaderror") ||
    m.includes("loading chunk") ||
    m.includes("loading css chunk") ||
    m.includes("failed to fetch dynamically imported module") ||
    m.includes("importing a module script failed")
  );
}

/**
 * 该不该自愈一次。
 *
 * 两条上限：次数（`MAX_RELOADS`）和时间间隔（`MIN_INTERVAL_MS`）。
 * 刷新后如果还是失败，说明**不是版本问题**，再刷只会变成无限刷新——
 * 那比「停在加载中」更糟（用户连页面都打不开了）。
 */
export function shouldSelfHeal(now: number, state: { count: number; at: number }): boolean {
  if (state.count >= MAX_RELOADS) return false;
  if (state.at > 0 && now - state.at < MIN_INTERVAL_MS) return false;
  return true;
}
