/**
 * src/lib/stream.ts → usageFromJson 的纯函数测试。
 *
 * 为什么值得单独测：转发路由是 catch-all，上游可能是 OpenAI / Anthropic / Gemini
 * 三种 usage 形状。少认一种，那次调用的 token 就是 0，金额直接漏掉。
 *
 * 导入说明：stream.ts 没有任何外部依赖，用相对路径直接导入即可。
 * 路径不写 .ts 扩展名 —— 一是 tsc（moduleResolution: "bundler"）认这种写法，
 * 二是与 src/lib 内部相互导入的风格一致（那些也是无扩展名的）。
 * Node 原生 ESM 解析不了无扩展名的相对导入，所以 package.json 的 "test"
 * 会先 --import ./tests/register-ts.mjs，注册 tests/resolve-ts.mjs 里那个
 * 只做扩展名补全的解析钩子；类型本身由 Node 内置的 type stripping 处理，
 * 不依赖 tsx / ts-node / jest。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { usageFromJson } from "../src/lib/stream";

describe("usageFromJson：三种上游形状", () => {
  it("OpenAI 非流式：usage.prompt_tokens / completion_tokens / total_tokens", () => {
    const u = usageFromJson({
      usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
    });
    assert.ok(u, "有 usage 容器就不该返回 null");
    assert.equal(u.seen, true);
    assert.equal(u.prompt_tokens, 12);
    assert.equal(u.completion_tokens, 3);
    assert.equal(u.total_tokens, 15);
  });

  it("Anthropic 非流式：usage.input_tokens / output_tokens（没有 total）", () => {
    const u = usageFromJson({ usage: { input_tokens: 7, output_tokens: 2 } });
    assert.ok(u);
    assert.equal(u.seen, true);
    assert.equal(u.prompt_tokens, 7);
    assert.equal(u.completion_tokens, 2);
    assert.equal(u.total_tokens, undefined, "Anthropic 不回 total，不该被填成 0");
  });

  it("Anthropic 流式：message.usage.input_tokens", () => {
    const u = usageFromJson({ message: { usage: { input_tokens: 5 } } });
    assert.ok(u);
    assert.equal(u.seen, true);
    assert.equal(u.prompt_tokens, 5);
    assert.equal(u.completion_tokens, undefined);
    assert.equal(u.total_tokens, undefined);
  });

  it("Gemini：usageMetadata.promptTokenCount / candidatesTokenCount / totalTokenCount", () => {
    const u = usageFromJson({
      usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, totalTokenCount: 13 },
    });
    assert.ok(u);
    assert.equal(u.seen, true);
    assert.equal(u.prompt_tokens, 9);
    assert.equal(u.completion_tokens, 4);
    assert.equal(u.total_tokens, 13);
  });

  it("同一个 usage 里两套字段都在时，OpenAI 字段优先", () => {
    const u = usageFromJson({
      usage: { prompt_tokens: 1, completion_tokens: 2, input_tokens: 7, output_tokens: 9 },
    });
    assert.ok(u);
    assert.equal(u.prompt_tokens, 1);
    assert.equal(u.completion_tokens, 2);
  });

  it("usage 与 usageMetadata 同时存在时，usage 优先，缺的字段才由 usageMetadata 补", () => {
    const u = usageFromJson({
      usage: { prompt_tokens: 1 },
      usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, totalTokenCount: 13 },
    });
    assert.ok(u);
    assert.equal(u.prompt_tokens, 1, "usage 已经有正数，不能被 usageMetadata 覆盖");
    assert.equal(u.completion_tokens, 4);
    assert.equal(u.total_tokens, 13);
  });
});

describe("usageFromJson：没有可识别的 usage 容器 → null", () => {
  const noContainer: [string, unknown][] = [
    ["空对象", {}],
    ["只有业务字段", { id: "chatcmpl-1", choices: [{ message: { content: "hi" } }] }],
    ["usage 是 null", { usage: null }],
    ["usage 是数组（不算容器）", { usage: [{ prompt_tokens: 1 }] }],
    ["usage 是标量", { usage: 15 }],
    ["message 里没有 usage", { message: { id: "msg_1", role: "assistant" } }],
    ["message 是数组", { message: [{ usage: { input_tokens: 5 } }] }],
    ["usageMetadata 是 null", { usageMetadata: null }],
    ["顶层是 null", null],
    ["顶层是 undefined", undefined],
    ["顶层是字符串", '{"usage":{"prompt_tokens":1}}'],
    ["顶层是数组", [{ usage: { prompt_tokens: 1 } }]],
  ];

  for (const [name, input] of noContainer) {
    it(name, () => {
      assert.equal(usageFromJson(input), null);
    });
  }

  it("返回 null 意味着调用方应当把 seen 记成 false（不会误判成「有 usage」）", () => {
    // 这条不是新行为，只是把 null 的语义钉住：路由靠它区分「上游没回 usage」
    // 和「回了但解析不出来」，前者才走字节数估算。
    assert.equal(usageFromJson({}), null);
  });
});

describe("usageFromJson：0 / 非正数不算有效 token", () => {
  it("全 0 的 usage：容器在（seen=true），但三个字段都是 undefined", () => {
    const u = usageFromJson({
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
    assert.ok(u);
    assert.equal(u.seen, true);
    assert.equal(u.prompt_tokens, undefined);
    assert.equal(u.completion_tokens, undefined);
    assert.equal(u.total_tokens, undefined);
  });

  it("0 不会占住位置：后面那个容器里的正数仍然生效", () => {
    const u = usageFromJson({
      usage: { prompt_tokens: 0, completion_tokens: 0 },
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 },
    });
    assert.ok(u);
    assert.equal(u.prompt_tokens, 4);
    assert.equal(u.completion_tokens, 2);
    assert.equal(u.total_tokens, 6);
  });

  it("Anthropic 侧 0 值同样被丢弃，不会退化成 0 覆盖", () => {
    const u = usageFromJson({ usage: { input_tokens: 0, output_tokens: 0 } });
    assert.ok(u);
    assert.equal(u.prompt_tokens, undefined);
    assert.equal(u.completion_tokens, undefined);
  });

  it("负数 / NaN / Infinity / 字符串数字都不是有效 token", () => {
    const u = usageFromJson({
      usage: {
        prompt_tokens: -3,
        completion_tokens: Number.NaN,
        total_tokens: Number.POSITIVE_INFINITY,
      },
    });
    assert.ok(u);
    assert.equal(u.prompt_tokens, undefined);
    assert.equal(u.completion_tokens, undefined);
    assert.equal(u.total_tokens, undefined);

    const asString = usageFromJson({ usage: { prompt_tokens: "12", total_tokens: "15" } });
    assert.ok(asString);
    assert.equal(asString.prompt_tokens, undefined, "字符串数字不被接受（上游不该这么回）");
    assert.equal(asString.total_tokens, undefined);
  });

  it("空的 usage / usageMetadata 容器：seen=true，字段全空", () => {
    // 有些上游会先发一个空 usage 占位帧，这一帧要算「见过 usage」，但不能带来任何数值。
    const empty = usageFromJson({ usage: {} });
    assert.ok(empty);
    assert.equal(empty.seen, true);
    assert.deepEqual(
      { ...empty },
      { seen: true, prompt_tokens: undefined, completion_tokens: undefined, total_tokens: undefined },
    );

    const emptyGemini = usageFromJson({ usageMetadata: {} });
    assert.ok(emptyGemini);
    assert.equal(emptyGemini.seen, true);
    assert.equal(emptyGemini.prompt_tokens, undefined);
  });

  it("正的小数被接受（posNum 只要求 > 0 且有限，不做取整）", () => {
    const u = usageFromJson({ usage: { prompt_tokens: 1.5, total_tokens: 2.25 } });
    assert.ok(u);
    assert.equal(u.prompt_tokens, 1.5);
    assert.equal(u.total_tokens, 2.25);
  });
});
