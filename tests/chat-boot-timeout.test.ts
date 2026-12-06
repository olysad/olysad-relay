/**
 * 首屏请求超时的回归钉（2026-12-06）。
 *
 * ## 钉的是什么故障
 *
 * 用户实测：Edge 里打开 `/chat` **永远停在「加载中…」**，X 浏览器正常。
 *
 * 根因：`fetchModels()` / `fetchQuota()` 的 `fetch` 没有超时。移动网络下出现过
 * 「TCP 连接建立了，但响应永远不来」——这时 `fetch` **既不 resolve 也不 reject**，
 * `loadModels` 永远 `await` 在那里，`phase` 卡在 `loading`，整页只有一句话。
 *
 * ⚠️ 这不是「慢」：慢会在几秒后返回；挂住是永远不返回。所以必须靠超时兜住。
 *
 * ## 怎么测（不连网、不碰浏览器）
 *
 * `withTimeout()` 是纯编排函数（收一个「拿 signal 干活」的回调），
 * 用「永不 resolve」的假任务就能复现挂起，用假计时器之外的短超时验证 abort。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { BOOT_FETCH_TIMEOUT_MS, withTimeout } from "../src/app/chat/api";

describe("🔒 首屏请求超时：不能永远转圈", () => {
  it("超时常量是合理范围（太短会误判慢网，太长等于没超时）", () => {
    assert.equal(typeof BOOT_FETCH_TIMEOUT_MS, "number");
    assert.ok(BOOT_FETCH_TIMEOUT_MS >= 5000, `太短：${BOOT_FETCH_TIMEOUT_MS}ms`);
    assert.ok(BOOT_FETCH_TIMEOUT_MS <= 60000, `太长：${BOOT_FETCH_TIMEOUT_MS}ms`);
  });

  it("**任务挂住时，超时会 abort 并抛 AbortError**（这就是本次故障的形态）", async () => {
    const neverFinishes = (signal: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        // 模拟「连接建立但没有回包」：只有 abort 能让它结束
        signal.addEventListener("abort", () =>
          reject(new DOMException("The operation was aborted.", "AbortError")),
        );
      });

    const t0 = Date.now();
    await assert.rejects(
      () => withTimeout(neverFinishes, 40),
      (e: unknown) => e instanceof DOMException && e.name === "AbortError",
    );
    // 真的在超时附近结束，而不是立刻 / 永远
    assert.ok(Date.now() - t0 < 2000, "应当在超时后很快结束");
  });

  it("任务正常返回时，原样透传结果，不多等", async () => {
    const out = await withTimeout(async () => "ok", 5000);
    assert.equal(out, "ok");
  });

  it("任务自己抛的错原样抛出（不会被超时包装成别的东西）", async () => {
    await assert.rejects(
      () =>
        withTimeout(async () => {
          throw new Error("接口 500");
        }, 5000),
      /接口 500/,
    );
  });
});
