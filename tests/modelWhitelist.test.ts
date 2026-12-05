import test from "node:test";
import assert from "node:assert/strict";

import {
  WEB_MODEL_WHITELIST_MAX,
  isModelAllowed,
  parseWebModelWhitelist,
} from "../src/lib/modelWhitelist";

test("parseWebModelWhitelist：正常数组原样读出来", () => {
  assert.deepEqual(parseWebModelWhitelist('["a","b"]'), ["a", "b"]);
});

test("parseWebModelWhitelist：没配 / 空串 / null 都退化成空数组", () => {
  assert.deepEqual(parseWebModelWhitelist(null), []);
  assert.deepEqual(parseWebModelWhitelist(undefined), []);
  assert.deepEqual(parseWebModelWhitelist(""), []);
  assert.deepEqual(parseWebModelWhitelist("   "), []);
});

test("parseWebModelWhitelist：JSON 坏了退化成空数组，不抛错", () => {
  assert.deepEqual(parseWebModelWhitelist("{not json"), []);
  assert.deepEqual(parseWebModelWhitelist('"a"'), []);
  assert.deepEqual(parseWebModelWhitelist("123"), []);
  assert.deepEqual(parseWebModelWhitelist("null"), []);
});

test("parseWebModelWhitelist：过滤非法项，保留合法项", () => {
  const raw = JSON.stringify(["ok", "", "  ", 123, null, { a: 1 }, "  trimmed  "]);
  assert.deepEqual(parseWebModelWhitelist(raw), ["ok", "trimmed"]);
});

test("parseWebModelWhitelist：去重且保持首次出现顺序", () => {
  assert.deepEqual(parseWebModelWhitelist('["b","a","b","c","a"]'), ["b", "a", "c"]);
});

test("parseWebModelWhitelist：超过上限时截断到上限", () => {
  const many = Array.from({ length: WEB_MODEL_WHITELIST_MAX + 10 }, (_, i) => `m${i}`);
  const out = parseWebModelWhitelist(JSON.stringify(many));
  assert.equal(out.length, WEB_MODEL_WHITELIST_MAX);
  assert.equal(out[0], "m0");
  assert.equal(out.at(-1), `m${WEB_MODEL_WHITELIST_MAX - 1}`);
});

test("parseWebModelWhitelist：大小写原样保留，不做归一化", () => {
  assert.deepEqual(parseWebModelWhitelist('["DeepSeek-V4.1-Flash"]'), [
    "DeepSeek-V4.1-Flash",
  ]);
});

test("isModelAllowed：空名单一律拒绝（fail-closed）", () => {
  assert.equal(isModelAllowed([], "any-model"), false);
  assert.equal(isModelAllowed([], ""), false);
});

test("isModelAllowed：名单里有就放行（精确匹配）", () => {
  const list = ["deepseek-v4.1-flash", "glm-4.6"];
  assert.equal(isModelAllowed(list, "deepseek-v4.1-flash"), true);
  assert.equal(isModelAllowed(list, "glm-4.6"), true);
});

test("isModelAllowed：不在名单里 → 拒绝", () => {
  const list = ["deepseek-v4.1-flash"];
  assert.equal(isModelAllowed(list, "gpt-5"), false);
  assert.equal(isModelAllowed(list, "deepseek-v4.1"), false);
});

test("isModelAllowed：区分大小写", () => {
  const list = ["DeepSeek-V4.1-Flash"];
  assert.equal(isModelAllowed(list, "DeepSeek-V4.1-Flash"), true);
  assert.equal(isModelAllowed(list, "deepseek-v4.1-flash"), false);
});

test("isModelAllowed：不做前缀 / 通配匹配", () => {
  const list = ["deepseek-*"];
  assert.equal(isModelAllowed(list, "deepseek-v4.1-flash"), false);
});

test("isModelAllowed：model 不是有效字符串 → 拒绝", () => {
  const list = ["deepseek-v4.1-flash"];
  for (const bad of [null, undefined, 123, "", "   ", {}, [], true]) {
    assert.equal(isModelAllowed(list, bad), false, `应当拒绝: ${String(bad)}`);
  }
});

test("isModelAllowed：模型名前后空白被裁掉后再比", () => {
  const list = ["deepseek-v4.1-flash"];
  assert.equal(isModelAllowed(list, "  deepseek-v4.1-flash  "), true);
});

test("isModelAllowed：超长模型名被拒绝", () => {
  const long = "x".repeat(200);
  assert.equal(isModelAllowed([long], long), false);
});

// ── 试点默认名单 ──────────────────────────────────────────────────────
test("WEB_MODEL_WHITELIST_DEFAULT：非空，且不超过上限", async () => {
  const { WEB_MODEL_WHITELIST_DEFAULT } = await import("../src/lib/modelWhitelist");
  assert.ok(WEB_MODEL_WHITELIST_DEFAULT.length > 0, "试点名单不能为空");
  assert.ok(
    WEB_MODEL_WHITELIST_DEFAULT.length <= WEB_MODEL_WHITELIST_MAX,
    "试点名单不能超过上限",
  );
});

test("WEB_MODEL_WHITELIST_DEFAULT：没有重复项", async () => {
  const { WEB_MODEL_WHITELIST_DEFAULT } = await import("../src/lib/modelWhitelist");
  const seen = new Set(WEB_MODEL_WHITELIST_DEFAULT);
  assert.equal(seen.size, WEB_MODEL_WHITELIST_DEFAULT.length, "名单里有重复模型名");
});

test("WEB_MODEL_WHITELIST_DEFAULT：不含 *-free 后缀（单价为 0，等于白送）", async () => {
  const { WEB_MODEL_WHITELIST_DEFAULT } = await import("../src/lib/modelWhitelist");
  const free = WEB_MODEL_WHITELIST_DEFAULT.filter((m) => m.endsWith("-free"));
  assert.deepEqual(free, [], `试点名单不该包含免费模型: ${free.join(", ")}`);
});

test("WEB_MODEL_WHITELIST_DEFAULT：不含 coding-/cc- 前缀（套餐型，不是给网页聊天用的）", async () => {
  const { WEB_MODEL_WHITELIST_DEFAULT } = await import("../src/lib/modelWhitelist");
  const bad = WEB_MODEL_WHITELIST_DEFAULT.filter(
    (m) => m.startsWith("coding-") || m.startsWith("cc-"),
  );
  assert.deepEqual(bad, [], `试点名单不该包含套餐型模型: ${bad.join(", ")}`);
});

test("WEB_MODEL_WHITELIST_DEFAULT：每一项都能通过 isModelAllowed 自校验", async () => {
  const { WEB_MODEL_WHITELIST_DEFAULT, isModelAllowed } = await import(
    "../src/lib/modelWhitelist"
  );
  const list = [...WEB_MODEL_WHITELIST_DEFAULT];
  for (const m of list) {
    assert.equal(isModelAllowed(list, m), true, `名单里的模型自己都过不了: ${m}`);
  }
});

// ── 模型名 trim 一致性（对抗复核 2026-12-05 抓到的漏钱路径）───────────────
test("带前后空格的模型名能过白名单 —— 所以上游必须归一化，不能只靠这里", () => {
  const list = ["deepseek-v4-flash"];
  // 这就是漏钱路径的入口：白名单放行了，但如果记账那边查不到单价，这笔就免费
  assert.equal(isModelAllowed(list, "  deepseek-v4-flash  "), true);
});
