/**
 * 部署后旧页面自愈的判断逻辑（`src/app/_components/chunkReload.ts`）。
 *
 * ## 为什么必须钉住
 *
 * 这段代码会**主动刷新用户的页面**。判错的代价是双向的：
 *
 *   - **判宽了**：接口 500、渲染报错也被当成「资源加载失败」→ 用户正打字时
 *     页面自己刷掉，打的内容全丢。这比原问题更让人恼火。
 *   - **判窄了**：真出了 chunk 404 也不修，用户继续卡在「加载中」。
 *   - **不限频**：刷新后还是失败就无限刷，页面彻底打不开。
 *
 * 所以下面三类各钉一组：认哪些消息、拒哪些消息、限频规则。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  MAX_RELOADS,
  MIN_INTERVAL_MS,
  looksLikeChunkError,
  shouldSelfHeal,
} from "../src/app/_components/chunkReload";

describe("🔒 自愈只认「资源加载失败」，绝不碰业务错误", () => {
  it("✅ 认这些（Webpack / ESM / Safari 各自的说法）", () => {
    const real = [
      "ChunkLoadError: Loading chunk app/chat/page failed.",
      "Loading chunk 2909 failed. (error: https://olysad-relay.site/_next/static/chunks/2909-xxx.js)",
      "Loading CSS chunk 7502 failed.",
      "TypeError: Failed to fetch dynamically imported module: https://fastly.jsdelivr.net/npm/mermaid@12.4.1/+esm",
      "Importing a module script failed.",
    ];
    for (const m of real) assert.equal(looksLikeChunkError(m), true, `应当认：${m}`);
  });

  it("🚫 **绝不认业务错误**（认了就会把用户正在写的页面刷掉）", () => {
    const business = [
      "接口 500",
      "Failed to fetch",                        // 普通网络错误，不是 chunk
      "AbortError: The operation was aborted.", // 用户点了停止
      "TypeError: Cannot read properties of undefined (reading 'map')",
      "Error: usage limit exceeded",
      "网络错误，检查一下连接再试",
    ];
    for (const m of business) assert.equal(looksLikeChunkError(m), false, `不该认：${m}`);
  });

  it("大小写不敏感", () => {
    assert.equal(looksLikeChunkError("chunkloaderror"), true);
    assert.equal(looksLikeChunkError("LOADING CHUNK app/x failed"), true);
  });
});

describe("🔒 限频：最多刷一次，不会无限刷新", () => {
  it("第一次允许自愈", () => {
    assert.equal(shouldSelfHeal(Date.now(), { count: 0, at: 0 }), true);
  });

  it("**刷过一次就不再刷**（再失败说明不是版本问题）", () => {
    const now = Date.now();
    assert.equal(shouldSelfHeal(now, { count: MAX_RELOADS, at: 0 }), false);
  });

  it("刚刷完的短时间内不再刷（防连环刷新）", () => {
    const now = Date.now();
    assert.equal(shouldSelfHeal(now, { count: 0, at: now - 1000 }), false);
  });

  it("超过冷却时间后，状态重置才允许再来一次", () => {
    const now = Date.now();
    assert.equal(shouldSelfHeal(now, { count: 0, at: now - MIN_INTERVAL_MS - 1 }), true);
  });

  it("时间常量是合理范围", () => {
    assert.ok(MIN_INTERVAL_MS >= 60_000, "冷却太短会导致刷新风暴");
    assert.equal(MAX_RELOADS, 1, "超过 1 次就会变成「刷不停」的风险");
  });
});
