/**
 * 联网搜索（本地 tools）的测试。
 *
 * ## 为什么这些必须测
 *
 * 联网是**唯一一个会由服务端主动执行外部动作**的入口：用户点一下，
 * 服务器就真的去 fetch 一个网址。所以三个地方出问题都比普通 bug 严重：
 *   1. **循环不收敛** → 额度被刷穿（每一轮都是一次真实计费）；
 *   2. **网页 HTML 解析越界** → 把页面里的任意文本塞进上下文（提示注入面）；
 *   3. **失败处理成 500** → 一次搜索挂了，整轮对话崩掉。
 *
 * ## 怎么测
 *
 * `webSearch.ts` 零内部依赖（只吃一个可注入的 `fetch`），所以能纯 Node 直接测，
 * 不需要网络、不需要 Next。默认搜索实现那一层用假的 fetch，
 * 不会真的打 DuckDuckGo——**测试不许联网**。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  MAX_TOOL_ROUNDS,
  WEB_SEARCH_MAX_CALLS_PER_ROUND,
  WEB_SEARCH_DAILY_LIMIT,
  WEB_SEARCH_DAILY_WINDOW_MS,
  WEB_SEARCH_MAX_RESULTS,
  WEB_SEARCH_TOOL_NAME,
  duckDuckGoSearch,
  formatSearchResults,
  parseDeepSeekResults,
  parseDuckDuckGoHtml,
  webSearchTool,
  withWebSearchPrompt,
  type SearchOutcome,
} from "../src/lib/webSearch";

/* ------------------------------------------------------------------ */
/* 工具定义                                                            */
/* ------------------------------------------------------------------ */

describe("webSearchTool：声明给模型的工具定义", () => {
  it("名字是 web_search，且必须和常量一致（模型照着这个名回）", () => {
    const t = webSearchTool();
    assert.equal(t.type, "function");
    assert.equal(t.function.name, WEB_SEARCH_TOOL_NAME);
    assert.equal(t.function.name, "web_search");
  });

  it("只有一个必填参数 query，类型是 string", () => {
    const params = webSearchTool().function.parameters;
    assert.deepEqual(params.required, ["query"]);
    assert.equal(params.properties.query.type, "string");
  });

  it("每次调用都返回新对象（不能被上游就地改写后污染下一次）", () => {
    const a = webSearchTool();
    a.function.name = "hacked";
    assert.equal(webSearchTool().function.name, "web_search");
  });
});

/* ------------------------------------------------------------------ */
/* 结果格式化                                                          */
/* ------------------------------------------------------------------ */

describe("formatSearchResults：给模型看的文本", () => {
  const ok = (results: { title: string; url: string; snippet: string }[]): SearchOutcome =>
    ({ ok: true, results });

  it("正常结果带编号、标题、链接、摘要", () => {
    const text = formatSearchResults(
      ok([{ title: "标题一", url: "https://a.example/1", snippet: "摘要一" }]),
    );
    assert.match(text, /\[1\] 标题一/);
    assert.match(text, /https:\/\/a\.example\/1/);
    assert.match(text, /摘要一/);
    assert.match(text, /共 1 条结果/);
  });

  it("失败时明确要求模型「不要编造」——这是联网最危险的失败方式", () => {
    const text = formatSearchResults({ ok: false, results: [], error: "超时" });
    assert.match(text, /搜索失败/);
    assert.match(text, /超时/);
    assert.match(text, /不要编造/);
  });

  it("没有结果时也要求「不要编造」", () => {
    const text = formatSearchResults(ok([]));
    assert.match(text, /没有搜到/);
    assert.match(text, /不要编造/);
  });

  it("超长摘要被截断（不能把几万字网页塞进上下文）", () => {
    const long = "字".repeat(5000);
    const text = formatSearchResults(ok([{ title: "t", url: "u", snippet: long }]));
    assert.ok(text.length < 2500, `应当是截断后的短文本，实际 ${text.length}`);
    assert.match(text, /…/);
  });

  it("结果里的标题带 HTML 也不会原样透出标签（防御性）", () => {
    // 解析层已经去标签了，这里只要保证不会再拼进去新的结构即可
    const text = formatSearchResults(ok([{ title: "<b>x</b>", url: "u", snippet: "s" }]));
    assert.ok(!text.includes("<b>"));
  });
});

/* ------------------------------------------------------------------ */
/* HTML 解析                                                           */
/* ------------------------------------------------------------------ */

describe("parseDuckDuckGoHtml：只抠可信字段，抠不出来返回空", () => {
  const html = `
    <div class="result__body">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa">标题 A</a>
      <a class="result__snippet">摘要 A 内容</a>
    </div>
    <div class="result__body">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fb">标题 B</a>
      <a class="result__snippet">摘要 B 内容</a>
    </div>
    <div class="result__body">
      <a class="result__a" href="//duckduckgo.com/y.js?ad_provider=x">广告</a>
    </div>
  `;

  it("抠出标题 / 真实链接 / 摘要，并解开 DDG 的跳转包装", () => {
    const r = parseDuckDuckGoHtml(html);
    assert.equal(r.length, 2, "广告位应当被丢掉");
    assert.equal(r[0]!.title, "标题 A");
    assert.equal(r[0]!.url, "https://example.com/a");
    assert.match(r[0]!.snippet, /摘要 A/);
    assert.equal(r[1]!.url, "https://example.com/b");
  });

  it("结果数不超过上限", () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      `<div class="result__body"><a class="result__a" href="https://e.com/${i}">t${i}</a></div>`,
    ).join("");
    assert.ok(parseDuckDuckGoHtml(many).length <= WEB_SEARCH_MAX_RESULTS);
  });

  it("HTML 结构变了 / 是验证页 → 返回空数组，不抛错", () => {
    assert.deepEqual(parseDuckDuckGoHtml("<html><body>验证码</body></html>"), []);
    assert.deepEqual(parseDuckDuckGoHtml(""), []);
  });

  it("实体被解码、标签被去掉", () => {
    const r = parseDuckDuckGoHtml(
      `<div class="result__body"><a class="result__a" href="https://e.com/x">A &amp; B <b>加粗</b></a></div>`,
    );
    assert.equal(r[0]!.title, "A & B 加粗");
  });
});

/* ------------------------------------------------------------------ */
/* 搜索实现：失败一律优雅降级                                          */
/* ------------------------------------------------------------------ */

describe("duckDuckGoSearch：任何失败都变成「没搜到」，绝不抛错", () => {
  it("HTTP 非 200 → ok:false（不能把整轮对话搞挂）", async () => {
    const fake = (async () =>
      new Response("blocked", { status: 429 })) as unknown as typeof fetch;
    const r = await duckDuckGoSearch("x", fake);
    assert.equal(r.ok, false);
    assert.match(r.error!, /429/);
  });

  it("fetch 抛错（超时 / DNS）→ ok:false", async () => {
    const fake = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const r = await duckDuckGoSearch("x", fake);
    assert.equal(r.ok, false);
    assert.match(r.error!, /network down/);
  });

  it("正常返回时解析出结果", async () => {
    const body = `<div class="result__body"><a class="result__a" href="https://e.com/1">T</a><a class="result__snippet">S</a></div>`;
    const fake = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
    const r = await duckDuckGoSearch("x", fake);
    assert.equal(r.ok, true);
    assert.equal(r.results.length, 1);
    assert.equal(r.results[0]!.url, "https://e.com/1");
  });

  it("查询词被 URL 编码（防注入到 URL 结构里）", async () => {
    let seen = "";
    const fake = (async (u: string) => {
      seen = u;
      return new Response("", { status: 200 });
    }) as unknown as typeof fetch;
    await duckDuckGoSearch("a&b=c?d#e", fake);
    assert.ok(!seen.includes("a&b=c?d#e"), "原始特殊字符不该直接进 URL");
    assert.match(seen, /q=a%26b%3Dc%3Fd%23e/);
  });
});

/* ------------------------------------------------------------------ */
/* system prompt 合并                                                  */
/* ------------------------------------------------------------------ */

describe("withWebSearchPrompt：联网规则只在开了联网时追加", () => {
  it("没有 system 时单独插一条", () => {
    const out = withWebSearchPrompt([{ role: "user", content: "hi" }]);
    assert.equal(out.length, 2);
    assert.equal((out[0] as { role: string }).role, "system");
    assert.match((out[0] as { content: string }).content, /web_search/);
  });

  it("已有 system 时**追加到末尾**，不覆盖原人格", () => {
    const out = withWebSearchPrompt([
      { role: "system", content: "你是助手" },
      { role: "user", content: "hi" },
    ]);
    assert.equal(out.length, 2, "不能多出一条 system");
    const sys = out[0] as { content: string };
    assert.match(sys.content, /^你是助手/);
    assert.match(sys.content, /web_search/);
  });

  it("不就地改入参（原数组和原对象都不动）", () => {
    const input = [{ role: "system", content: "原样" }, { role: "user", content: "hi" }];
    const backup = JSON.stringify(input);
    withWebSearchPrompt(input);
    assert.equal(JSON.stringify(input), backup);
  });

  it("规则里包含「搜不到就说搜不到、不要编造」和「注明来源」", () => {
    const sys = (withWebSearchPrompt([])[0] as { content: string }).content;
    assert.match(sys, /不要编造/);
    assert.match(sys, /来源链接/);
    assert.match(sys, /没有查到/);
  });
});

/* ------------------------------------------------------------------ */
/* 轮数上限                                                            */
/* ------------------------------------------------------------------ */

describe("轮数上限是成本闸门", () => {
  it("上限是个小的正数（>0 才有意义，太大等于没有）", () => {
    assert.ok(Number.isInteger(MAX_TOOL_ROUNDS));
    assert.ok(MAX_TOOL_ROUNDS >= 1 && MAX_TOOL_ROUNDS <= 5, `当前 ${MAX_TOOL_ROUNDS}`);
  });
});

/* ------------------------------------------------------------------ */
/* 每日搜索额度（站长出钱，必须有硬上限）                              */
/* ------------------------------------------------------------------ */

describe("每日搜索额度：站长付钱，必须有硬上限", () => {
  it("上限是个合理的正整数", () => {
    assert.ok(Number.isInteger(WEB_SEARCH_DAILY_LIMIT));
    assert.ok(WEB_SEARCH_DAILY_LIMIT > 0, "0 等于全关");
    assert.ok(WEB_SEARCH_DAILY_LIMIT <= 200, "太大就等于没有闸门");
  });

  it("窗口是 24 小时", () => {
    assert.equal(WEB_SEARCH_DAILY_WINDOW_MS, 24 * 60 * 60 * 1000);
  });

  it("/api/chat 里：额度检查必须**在工具循环之前**", () => {
    // 进来了再判等于已经承诺要搜了；而且中间轮次每轮都花钱。
    const src = readFileSync(fileURLToPath(new URL("../src/app/api/chat/route.ts", import.meta.url)), "utf8");
    const iQuota = src.indexOf("websearch:user:");
    const iLoop = src.indexOf("for (;;)");
    assert.ok(iQuota > 0, "必须按用户计数");
    assert.ok(iLoop > 0, "必须有工具循环");
    assert.ok(iQuota < iLoop, "额度检查必须在工具循环之前");
    assert.match(src, /hitRateLimitShared\(/, "必须走共享计数（多实例一致）");
    assert.match(src, /429/, "超额应当回 429");
  });

  it("计数按用户隔离（不是全站共用一个桶）", () => {
    const src = readFileSync(fileURLToPath(new URL("../src/app/api/chat/route.ts", import.meta.url)), "utf8");
    assert.match(src, /websearch:user:\$\{user\.id\}/, "桶名必须带用户 id");
  });
});

/* ------------------------------------------------------------------ */
/* 对抗审查后的回归钉（2026-12-06）                                     */
/* ------------------------------------------------------------------ */

describe("🔒 回归钉：审查抓到的具体 bug，改回去就红", () => {
  const routeSrc = readFileSync(
    fileURLToPath(new URL("../src/app/api/chat/route.ts", import.meta.url)),
    "utf8",
  );

  it("搜索 Key 必须用 getSecret 读（getSetting 不解密，会把 v1: 密文当 Bearer）", () => {
    // 这是 code-quality 抓到的真 P0：webSearchKey 登记在 SECRET_KEYS 里，
    // getSetting 读原始值，拿它拼 Authorization 必然 401。
    assert.match(routeSrc, /getSecret\(SETTING_KEYS\.webSearchKey\)/);
    assert.ok(
      !/getSetting\(SETTING_KEYS\.webSearchKey\)/.test(routeSrc),
      "不许再用 getSetting 读加密项",
    );
  });

  it("超限跳过的 call 必须补 tool 消息（否则上游 400）", () => {
    // OpenAI 兼容协议：assistant.tool_calls[].id 必须都有对应的 role:"tool"
    assert.match(routeSrc, /skippedIds/);
    assert.match(routeSrc, /skippedIds\.map/, "必须为跳过的 id 生成 tool 消息");
  });

  it("本地合成的 SSE 必须自己落库（它不走 forward，onStreamText 不会触发）", () => {
    // code-quality 抓到的 P0 回归：sseFromJson 是 new Response，绕过 forward，
    // 三条落库分支全落空，联网时整轮对话丢失。
    assert.match(routeSrc, /localAnswer/, "必须把本地响应里的正文带出来");
    assert.match(routeSrc, /needsStreamHook/, "落库判定不能只看 isEventStream");
  });

  it("单批工具调用数有硬上限（防一次回复要几十个搜索）", () => {
    assert.match(routeSrc, /WEB_SEARCH_MAX_CALLS_PER_ROUND/);
    assert.ok(WEB_SEARCH_MAX_CALLS_PER_ROUND >= 1 && WEB_SEARCH_MAX_CALLS_PER_ROUND <= 3);
  });
});

describe("🔒 回归钉：搜索结果里不可信的 URL", () => {
  it("只收 http/https，javascript: / data: 一律丢掉", () => {
    const r = parseDeepSeekResults({
      results: [
        { title: "a", url: "javascript:alert(1)" },
        { title: "b", url: "data:text/html,<script>" },
        { title: "c", url: "https://ok.example/x" },
      ],
    });
    assert.equal(r.length, 1);
    assert.equal(r[0]!.url, "https://ok.example/x");
  });

  it("超长 url 被截断（不可信输入不能挤占上下文）", () => {
    const long = "https://e.example/" + "a".repeat(2000);
    const text = formatSearchResults({ ok: true, results: [{ title: "t", url: long, snippet: "s" }] });
    assert.ok(!text.includes(long), "完整超长 url 不该原样进上下文");
    assert.match(text, /…/);
  });
});

describe("🔒 回归钉：数组型 system 不能被吞掉", () => {
  it("多模态 system（数组 content）要保留，联网规则另加一条", () => {
    const out = withWebSearchPrompt([
      { role: "system", content: [{ type: "text", text: "原人格" }] },
      { role: "user", content: "hi" },
    ]);
    // 原 system 原样保留
    assert.deepEqual((out[0] as { content: unknown }).content, [{ type: "text", text: "原人格" }]);
    // 联网规则是**新增**的一条，不是替换
    assert.equal(out.length, 3);
    assert.match((out[2] as { content: string }).content, /web_search/);
  });
});
