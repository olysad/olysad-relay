/**
 * `src/app/chat/sse.ts` 的纯函数测试：SSE 解析、错误分支、增量缓冲（A4）、
 * 响应头解析（契约 3.5）、会话存储辅助、模型记忆校验（A6）、旧 localStorage 清理（A3）。
 *
 * ## 为什么不测 React 组件
 *
 * 项目没有 jsdom / testing-library（`package.json` 里就是 node:test + 类型剥离），
 * 也不会为了「测一个组件」引一整套 DOM 模拟。所以这里测的是**真正容易错、又最难肉眼验证**
 * 的那几层纯逻辑——组件只是把它们接到界面上：
 *   - SSE 的半行被 chunk 切断（手写流解析最常见的 bug）；
 *   - 增量合并的「一帧一次」和「一个字都不能丢」；
 *   - 响应头是不可信输入时怎么退化成「没有」；
 *   - 模型记忆在白名单变了之后会不会停在一个已经不能发的值上。
 *
 * 组件的接线（`ChatClient` / `SiteMenu`）由 `npx tsc --noEmit` 保证类型，
 * 行为靠人工点验，这里不假装测过。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import rehypeHighlight from "rehype-highlight";
import rehypeSanitize from "rehype-sanitize";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

/*
 * 这里刻意**引用内部符号**（而不是只用门面 markdownRenderer）：
 * 测试是白盒的，要逐个验证「阈值是多少」「sanitize 有没有把类名洗掉」这些实现细节。
 * 组件则只走门面——所以内部实现可以随便改，只要门面字段的语义不变，组件不受影响。
 */
import {
  HIGHLIGHT_OPTIONS,
  MAX_HIGHLIGHT_CODE_CHARS,
  buildSanitizeSchema,
  collectClassNames,
  isAllowedClassName,
  markdownPipeline,
  markdownRenderer,
  rehypeSkipLargeCode,
  renderHast,
  shouldSkipHighlight,
} from "../src/app/chat/markdownPipeline";
import {
  CATCH_UP_CHARS_PER_FRAME,
  DEFAULT_CATCH_UP_THRESHOLD,
  DEFAULT_CHARS_PER_FRAME,
  DeltaBuffer,
  LEGACY_HISTORY_KEY,
  MODEL_KEY,
  SSELineParser,
  TypewriterBuffer,
  buildOutgoing,
  clearLegacyHistory,
  describeFailure,
  displayTitle,
  loadRememberedModel,
  normalizeStoredMessages,
  parseChatIdHeader,
  parseSSEFrame,
  parseSSELine,
  progressText,
  parseTruncatedHeader,
  rememberModel,
  textFromChunk,
  textFromCompletionJson,
  type ChatFailure,
  type ChatMessage,
} from "../src/app/chat/sse";

/* ------------------------------------------------------------------ */
/* 一个假的 Storage：只为测「读 / 写 / 删 / 抛异常」，不依赖浏览器      */
/* ------------------------------------------------------------------ */

class FakeStorage implements Storage {
  private map = new Map<string, string>();
  /** 设成 true 后所有操作都抛（模拟 Safari 隐私模式） */
  throwOnWrite = false;
  /** 设成 true 后 getItem 也抛 */
  throwOnRead = false;

  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    if (this.throwOnRead) throw new Error("SecurityError");
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    if (this.throwOnWrite) throw new Error("SecurityError");
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    if (this.throwOnWrite) throw new Error("SecurityError");
    this.map.set(key, value);
  }
  /** 测试用：直接塞一个键（不经 setItem 的异常开关） */
  seed(key: string, value: string): void {
    this.map.set(key, value);
  }
}

/* ------------------------------------------------------------------ */
/* 1. SSE 解析                                                         */
/* ------------------------------------------------------------------ */

describe("parseSSELine：一行 data: 里取出增量", () => {
  it("OpenAI 形状：choices[0].delta.content", () => {
    const line = 'data: {"choices":[{"delta":{"content":"你好"}}]}';
    assert.deepEqual(parseSSELine(line), { text: "你好" });
  });

  it("Anthropic 形状：delta.text", () => {
    assert.deepEqual(parseSSELine('data: {"delta":{"text":"hi"}}'), { text: "hi" });
  });

  it("补全接口老形状：choices[0].text", () => {
    assert.deepEqual(parseSSELine('data: {"choices":[{"text":"old"}]}'), { text: "old" });
  });

  it("CRLF 结尾能处理（有些上游用 \\r\\n）", () => {
    assert.deepEqual(parseSSELine('data: {"choices":[{"delta":{"content":"a"}}]}\r'), {
      text: "a",
    });
  });

  it("[DONE]、空 data、注释、非 data 行一律 null", () => {
    assert.equal(parseSSELine("data: [DONE]"), null);
    assert.equal(parseSSELine("data:"), null);
    assert.equal(parseSSELine(": keep-alive"), null);
    assert.equal(parseSSELine("event: message"), null);
    assert.equal(parseSSELine(""), null);
    assert.equal(parseSSELine("id: 42"), null);
  });

  it("坏 JSON 返回 null 而不是抛（单个坏帧不该作废整段回答）", () => {
    assert.equal(parseSSELine("data: {not json"), null);
    assert.equal(parseSSELine("data: null"), null);
    assert.equal(parseSSELine("data: 42"), null);
  });

  it("空增量（content 为空串 / 缺失 / 不是字符串）返回 null", () => {
    assert.equal(parseSSELine('data: {"choices":[{"delta":{"content":""}}]}'), null);
    assert.equal(parseSSELine('data: {"choices":[{"delta":{}}]}'), null);
    assert.equal(parseSSELine('data: {"choices":[{"delta":{"content":42}}]}'), null);
  });

  it("多模态数组形状的 content 不拼、不降级（只接受 string）", () => {
    const line = 'data: {"choices":[{"delta":{"content":[{"type":"text","text":"x"}]}}]}';
    assert.equal(parseSSELine(line), null);
  });
});

describe("textFromChunk：宽容的正文提取", () => {
  it("三处都认，但只接受 string", () => {
    assert.equal(textFromChunk({ choices: [{ delta: { content: "a" } }] }), "a");
    assert.equal(textFromChunk({ delta: { text: "b" } }), "b");
    assert.equal(textFromChunk({ choices: [{ text: "c" }] }), "c");
    assert.equal(textFromChunk(null), "");
    assert.equal(textFromChunk([1, 2]), "");
    assert.equal(textFromChunk({ choices: [] }), "");
  });
});

describe("SSELineParser：跨 chunk 的半行必须由它保管", () => {
  it("一帧被切成两半也能拼回来", () => {
    const p = new SSELineParser();
    assert.deepEqual(p.push('data: {"choices":[{"delta":{"cont'), []);
    assert.deepEqual(p.push('ent":"你"}}]}\n'), ["你"]);
  });

  it("一个 chunk 里有多帧：按顺序全吐出来", () => {
    const p = new SSELineParser();
    const chunk =
      'data: {"choices":[{"delta":{"content":"a"}}]}\n' +
      'data: {"choices":[{"delta":{"content":"b"}}]}\n';
    assert.deepEqual(p.push(chunk), ["a", "b"]);
  });

  it("末尾没有换行的那一帧要 flush 出来", () => {
    const p = new SSELineParser();
    assert.deepEqual(p.push('data: {"choices":[{"delta":{"content":"尾"}}]}'), []);
    assert.deepEqual(p.flush(), ["尾"]);
  });

  it("flush 之后是空的（不会重复吐同一帧）", () => {
    const p = new SSELineParser();
    p.push('data: {"choices":[{"delta":{"content":"x"}}]}');
    p.flush();
    assert.deepEqual(p.flush(), []);
  });

  it("含 emoji / 汉字的帧被切成两半也能拼回来（按码点位置切，别劈开代理对）", () => {
    // 这里模拟的是「解码之后」的字符串被切开；**字节级**切分（一个汉字 / emoji
    // 被切在两个 chunk 之间）由 api.ts 的 decoder.decode(value, { stream: true })
    // 保证，不在纯函数层的测试范围——这里只证明「拼回去」这一步是对的。
    const p = new SSELineParser();
    const line = 'data: {"choices":[{"delta":{"content":"🙂好"}}]}';
    // 从 "🙂" 前切开：前半帧里没有换行、也没有完整的 JSON，必须先攒着
    const cut = line.indexOf("🙂");
    assert.deepEqual(p.push(line.slice(0, cut)), []);
    assert.deepEqual(p.push(line.slice(cut) + "\n"), ["🙂好"]);
  });

  it("UTF-8 字节被切开的场景由 TextDecoder(stream:true) 兜底，这里验证解出来的串能拼回正文", () => {
    // 用真实解码器切一个汉字的 UTF-8 字节序列（3 字节），模拟网络 chunk 边界
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const bytes = encoder.encode('data: {"choices":[{"delta":{"content":"中"}}]}\n');
    const parserP = new SSELineParser();
    const got: string[] = [];
    for (let i = 0; i < bytes.length; i += 2) {
      got.push(...parserP.push(decoder.decode(bytes.slice(i, i + 2), { stream: true })));
    }
    got.push(...parserP.push(decoder.decode()));
    got.push(...parserP.flush());
    assert.deepEqual(got, ["中"]);
  });

  it("整段带 [DONE] 的流：正文照收，DONE 被丢掉", () => {
    const p = new SSELineParser();
    const chunk =
      'data: {"choices":[{"delta":{"content":"a"}}]}\n' +
      "data: [DONE]\n";
    assert.deepEqual(p.push(chunk), ["a"]);
    assert.deepEqual(p.flush(), []);
  });
});

/* ------------------------------------------------------------------ */
/* 2. 错误分支                                                         */
/* ------------------------------------------------------------------ */

/** 取 `kind: "error"` 那一分支的文案（其它分支没有 `text` 字段，断言前先确认） */
function errorText(f: ChatFailure): string {
  assert.equal(f.kind, "error", `期望 kind=error，实际 ${f.kind}`);
  return f.kind === "error" ? f.text : "";
}

describe("describeFailure：状态码 → 一句话", () => {
  it("401 一律当登录问题（调用方跳登录页，不显示错误）", () => {
    assert.deepEqual(describeFailure(401, null), { kind: "login" });
  });

  it("402 照抄后端 detail，并带上「去充值」标记", () => {
    const f = describeFailure(402, { error: "usage limit exceeded", detail: "已用 $5.00 / 限额 $5.00" });
    assert.deepEqual(f, { kind: "quota", text: "已用 $5.00 / 限额 $5.00", needOrders: true });
  });

  it("402 没有 detail 时退回一句兜底（仍然 needOrders）", () => {
    const f = describeFailure(402, null);
    assert.equal(f.kind, "quota");
    if (f.kind === "quota") assert.equal(f.needOrders, true);
  });

  it("503 当「对话未开放」", () => {
    assert.deepEqual(describeFailure(503, { detail: "上游密钥未配置" }), {
      kind: "closed",
      text: "上游密钥未配置",
    });
  });

  it("400 各分支翻译成中文（不回显原始 error 代码）", () => {
    assert.deepEqual(describeFailure(400, { error: "model not allowed" }), {
      kind: "error",
      text: "该模型不在试点范围内",
    });
    assert.equal(describeFailure(400, { error: "unsupported content" }).kind, "error");
    assert.equal(describeFailure(400, { error: "unsupported feature" }).kind, "error");
    assert.equal(describeFailure(400, { error: "invalid messages" }).kind, "error");
  });

  it("429 用后端算好的「N 秒后」", () => {
    assert.deepEqual(describeFailure(429, { detail: "请求太频繁，12 秒后再试" }), {
      kind: "error",
      text: "请求太频繁，12 秒后再试",
    });
  });

  it("403 CSRF 拒绝：固定文案，不解释差哪个头", () => {
    assert.deepEqual(describeFailure(403, { detail: "x" }), {
      kind: "error",
      text: "请求来源异常，请刷新页面重试",
    });
  });

  it("其它状态码：有 detail 用 detail，没有就报状态码", () => {
    assert.equal(errorText(describeFailure(500, { detail: "上游返回 500" })), "上游返回 500");
    assert.equal(errorText(describeFailure(502, null)), "请求失败（HTTP 502）");
  });

  it("detail 只有空白时当作没有", () => {
    assert.equal(errorText(describeFailure(500, { detail: "   " })), "请求失败（HTTP 500）");
  });
});

describe("textFromCompletionJson：非流式 JSON 里取正文", () => {
  it("OpenAI message.content", () => {
    assert.equal(
      textFromCompletionJson({ choices: [{ message: { content: "你好" } }] }),
      "你好",
    );
  });

  it("Anthropic content 数组：只拼 type=text 的块", () => {
    const obj = {
      content: [
        { type: "text", text: "a" },
        { type: "image", source: {} },
        { type: "text", text: "b" },
      ],
    };
    assert.equal(textFromCompletionJson(obj), "ab");
  });

  it("取不到就返回空串", () => {
    assert.equal(textFromCompletionJson(null), "");
    assert.equal(textFromCompletionJson({}), "");
    assert.equal(textFromCompletionJson({ choices: [{ message: { content: 1 } }] }), "");
  });
});

/* ------------------------------------------------------------------ */
/* 3. DeltaBuffer（A4 的核心）                                          */
/* ------------------------------------------------------------------ */

/**
 * 一个**手动驱动**的帧调度器：真实浏览器里是 requestAnimationFrame，
 * 这里替换成一个「等测试说跑才跑」的队列。这是 DeltaBuffer 的
 * `schedule` / `cancel` 钩子存在的唯一理由——生产用 rAF，测试用手动驱动。
 */
function makeScheduler() {
  let seq = 1;
  const queue = new Map<number, () => void>();
  return {
    schedule: (fn: () => void) => {
      const id = seq++;
      queue.set(id, fn);
      return id;
    },
    cancel: (id: number) => {
      queue.delete(id);
    },
    /** 跑掉当前排队的全部回调（= 一帧到了） */
    tick() {
      const fns = [...queue.values()];
      queue.clear();
      for (const fn of fns) fn();
    },
    get pending() {
      return queue.size;
    },
  };
}

describe("DeltaBuffer：一帧只交一次，一个字都不能丢", () => {
  it("同一帧里的多个 delta 合并成一次 onCommit", () => {
    const sched = makeScheduler();
    const commits: string[] = [];
    const buf = new DeltaBuffer({ schedule: sched.schedule, cancel: sched.cancel, onCommit: (s) => commits.push(s) });

    buf.push("你");
    buf.push("好");
    buf.push("！");

    // 还没到帧：一次都没交，缓冲区里有 3 个字
    assert.deepEqual(commits, []);
    assert.equal(buf.pending, 3);
    assert.equal(sched.pending, 1); // 只排了一帧，不是三帧

    sched.tick();
    assert.deepEqual(commits, ["你好！"]); // 一次交完
    assert.equal(buf.pending, 0);
  });

  it("连续两帧 → 两次 onCommit，顺序和内容都不丢", () => {
    const sched = makeScheduler();
    const commits: string[] = [];
    const buf = new DeltaBuffer({ schedule: sched.schedule, cancel: sched.cancel, onCommit: (s) => commits.push(s) });

    buf.push("第一");
    sched.tick();
    buf.push("第二");
    buf.push("部分");
    sched.tick();

    assert.deepEqual(commits, ["第一", "第二部分"]);
    assert.equal(commits.join(""), "第一第二部分");
  });

  it("flush 立刻结算，不用等帧；没有待结算内容时不会调 onCommit('')", () => {
    const sched = makeScheduler();
    const commits: string[] = [];
    const buf = new DeltaBuffer({ schedule: sched.schedule, cancel: sched.cancel, onCommit: (s) => commits.push(s) });

    buf.push("尾部");
    buf.flush();
    assert.deepEqual(commits, ["尾部"]);
    // 已经排好的那一帧被取消了，不会在 tick 时再交一次
    assert.equal(sched.pending, 0);
    sched.tick();
    assert.deepEqual(commits, ["尾部"]);

    buf.flush();
    assert.deepEqual(commits, ["尾部"]);
  });

  it("dispose 之后 push 无效、flush 不交（卸载 / 切换会话时）", () => {
    const sched = makeScheduler();
    const commits: string[] = [];
    const buf = new DeltaBuffer({ schedule: sched.schedule, cancel: sched.cancel, onCommit: (s) => commits.push(s) });

    buf.push("a");
    buf.dispose();
    assert.equal(sched.pending, 0);
    buf.push("b");
    buf.flush();
    sched.tick();
    assert.deepEqual(commits, []);
    assert.equal(buf.pending, 0);
  });

  it("空串 push 不排帧（不制造无意义的渲染）", () => {
    const sched = makeScheduler();
    const commits: string[] = [];
    const buf = new DeltaBuffer({ schedule: sched.schedule, cancel: sched.cancel, onCommit: (s) => commits.push(s) });

    buf.push("");
    assert.equal(sched.pending, 0);
    buf.push("x");
    buf.push("");
    sched.tick();
    assert.deepEqual(commits, ["x"]);
  });

  it("2 秒 staleness 兜底：rAF 在后台标签页不跑时，push 直接同步结算", () => {
    // 可控时钟：一开始 t=0；构造时 lastCommit=0
    let now = 0;
    const sched = makeScheduler();
    const commits: string[] = [];
    const buf = new DeltaBuffer({
      schedule: sched.schedule,
      cancel: sched.cancel,
      now: () => now,
      onCommit: (s) => commits.push(s),
    });

    // 第一帧在 t=0 排上队（离构造时 t=0 只差 0ms，不会触发兜底）
    buf.push("a");
    assert.equal(sched.pending, 1);
    assert.deepEqual(commits, []);

    // 模拟后台标签页：3 秒过去，这一帧**还没跑**，新增量又来了
    now = 3000;
    buf.push("b");
    // 超过 STALL_MS(2000) → 不等帧，直接把「ab」结掉（一个字都没丢）
    assert.deepEqual(commits, ["ab"]);
    assert.equal(buf.pending, 0);

    // 排队的那个 rAF 回调**迟到执行**（后台标签页里它可能在十几秒后才跑）：
    // 缓冲已经空，什么都不该再交
    sched.tick();
    assert.deepEqual(commits, ["ab"]);

    // 之后（帧已执行、handle 已清）再来增量：重新排一帧，**帧合并照常生效**——
    // 兜底不能把「一帧一次」变成「每段一次」，那等于回到 A4 之前的卡法
    now = 5500;
    buf.push("c");
    buf.push("d");
    assert.deepEqual(commits, ["ab"]); // 还没到帧，不交
    assert.equal(sched.pending, 1);
    sched.tick();
    assert.deepEqual(commits, ["ab", "cd"]);
  });

  it("STALL_MS 常量就是 2000 毫秒（文档和实现对齐）", () => {
    assert.equal(DeltaBuffer.STALL_MS, 2000);
  });
});

/* ------------------------------------------------------------------ */
/* 4. 契约 3.5 的两个响应头（不可信输入）                              */
/* ------------------------------------------------------------------ */

describe("parseChatIdHeader：x-chat-id 只认安全正整数", () => {
  it("正常值", () => {
    assert.equal(parseChatIdHeader("12"), 12);
    assert.equal(parseChatIdHeader(" 12 "), 12);
  });

  it("缺头 / 空串 / 0 / 负数 / 小数 / 乱码 → null（= 这一轮没存上）", () => {
    for (const v of [null, undefined, "", " ", "0", "-1", "1.5", "12abc", "abc", "1e3", "+5"]) {
      assert.equal(parseChatIdHeader(v as string | null | undefined), null, `输入 ${JSON.stringify(v)}`);
    }
  });

  it("超出安全整数范围 → null（真到这个量级说明这个头不可信）", () => {
    assert.equal(parseChatIdHeader(String(Number.MAX_SAFE_INTEGER + 1)), null);
    assert.equal(parseChatIdHeader("99999999999999999999999"), null);
  });
});

describe("parseTruncatedHeader：x-chat-truncated", () => {
  it("缺头 / 空串 / 0 → 0（契约：0 或省略 = 没裁）", () => {
    assert.equal(parseTruncatedHeader(null), 0);
    assert.equal(parseTruncatedHeader(""), 0);
    assert.equal(parseTruncatedHeader("0"), 0);
  });

  it("正整数照收", () => {
    assert.equal(parseTruncatedHeader("7"), 7);
    assert.equal(parseTruncatedHeader(" 40 "), 40);
  });

  it("负数 / 小数 / 乱码 / 超大数 → 0（不显示假数据）", () => {
    for (const v of ["-3", "2.5", "abc", "9e9"]) {
      assert.equal(parseTruncatedHeader(v), 0, `输入 ${v}`);
    }
    assert.equal(parseTruncatedHeader("99999999999999999999999"), 0);
  });
});

/* ------------------------------------------------------------------ */
/* 5. 会话存储的辅助                                                   */
/* ------------------------------------------------------------------ */

describe("normalizeStoredMessages：库里读回来的消息洗成前端认识的形状", () => {
  it("只保留 user / assistant，system 不显示", () => {
    const raw = [
      { role: "system", content: "你是助手" },
      { role: "user", content: "你好" },
      { role: "assistant", content: "你好呀" },
    ];
    assert.deepEqual(normalizeStoredMessages(raw), [
      { role: "user", content: "你好" },
      { role: "assistant", content: "你好呀" },
    ]);
  });

  it("content 不是 string / 空串 / 角色非法的条目丢掉", () => {
    const raw = [
      { role: "user", content: [{ type: "text", text: "x" }] }, // 多模态形状
      { role: "user", content: "" },
      { role: "tool", content: "x" },
      { role: "user" },
      null,
      "字符串",
      [1, 2],
      { role: "assistant", content: "保留" },
    ];
    assert.deepEqual(normalizeStoredMessages(raw), [{ role: "assistant", content: "保留" }]);
  });

  it("不是数组 → 空数组（不让页面因为脏数据白屏）", () => {
    assert.deepEqual(normalizeStoredMessages(null), []);
    assert.deepEqual(normalizeStoredMessages({ role: "user" }), []);
    assert.deepEqual(normalizeStoredMessages("x"), []);
  });

  it("顺序保持原样（seq 由后端排好，前端不再排）", () => {
    const raw = [
      { role: "user", content: "1" },
      { role: "assistant", content: "2" },
      { role: "user", content: "3" },
    ];
    assert.deepEqual(
      normalizeStoredMessages(raw).map((m) => m.content),
      ["1", "2", "3"],
    );
  });
});

describe("buildOutgoing：这一轮发出去的上下文", () => {
  const hist: ChatMessage[] = [
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
  ];

  it("历史原样 + 最后追加用户这句", () => {
    assert.deepEqual(buildOutgoing(hist, "q2"), [
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "q2" },
    ]);
  });

  it("丢掉 system（人格 / 规则不是用户和 AI 的对话，也不该被用户看见）", () => {
    const withSystem: ChatMessage[] = [{ role: "system", content: "规则" }, ...hist];
    assert.deepEqual(buildOutgoing(withSystem, "q2").map((m) => m.role), [
      "user",
      "assistant",
      "user",
    ]);
  });

  it("丢掉空内容（历史上失败轮次留下的空气泡不该被发出去）", () => {
    const withEmpty: ChatMessage[] = [
      { role: "user", content: "q1" },
      { role: "assistant", content: "" },
    ];
    assert.deepEqual(buildOutgoing(withEmpty, "q2"), [
      { role: "user", content: "q1" },
      { role: "user", content: "q2" },
    ]);
  });

  it("不改动入参（纯函数）", () => {
    const before = JSON.stringify(hist);
    buildOutgoing(hist, "q2");
    assert.equal(JSON.stringify(hist), before);
  });
});

describe("displayTitle：侧边栏标题兜底", () => {
  it("空 / 非字符串 / 全空白 → 新对话", () => {
    assert.equal(displayTitle(""), "新对话");
    assert.equal(displayTitle("   "), "新对话");
    assert.equal(displayTitle(null), "新对话");
    assert.equal(displayTitle(42), "新对话");
  });

  it("多行压平、超长截断（和 chatLimits.chatTitleFrom 同一套规则）", () => {
    assert.equal(displayTitle("第一行\n第二行"), "第一行 第二行");
    const long = "字".repeat(80);
    const out = displayTitle(long);
    assert.ok(out.length <= 31, `标题应被截断，实际 ${out.length}`);
    assert.ok(out.endsWith("…"));
  });
});

/* ------------------------------------------------------------------ */
/* 6. A6 模型记忆                                                      */
/* ------------------------------------------------------------------ */

describe("loadRememberedModel：恢复前必须校验仍在白名单里", () => {
  const models = ["deepseek-v4-flash", "claude-sonnet-5", "kimi-k3"];

  it("存过且还在名单里 → 原样恢复", () => {
    const s = new FakeStorage();
    s.seed(MODEL_KEY, "claude-sonnet-5");
    assert.equal(loadRememberedModel(s, models), "claude-sonnet-5");
  });

  it("键名就是 relay-chat-model-v1（文档里写的那个）", () => {
    assert.equal(MODEL_KEY, "relay-chat-model-v1");
  });

  it("存过但**已经不在白名单** → null（由调用方回退名单第一个）", () => {
    const s = new FakeStorage();
    s.seed(MODEL_KEY, "已经被下架的模型");
    assert.equal(loadRememberedModel(s, models), null);
  });

  it("没存过 / 存的是空串 → null", () => {
    assert.equal(loadRememberedModel(new FakeStorage(), models), null);
    const s = new FakeStorage();
    s.seed(MODEL_KEY, "   ");
    assert.equal(loadRememberedModel(s, models), null);
  });

  it("白名单为空 → null（没有可选范围，记忆没有意义）", () => {
    const s = new FakeStorage();
    s.seed(MODEL_KEY, "claude-sonnet-5");
    assert.equal(loadRememberedModel(s, []), null);
  });

  it("没有存储（隐私模式 / SSR）→ null，不抛", () => {
    assert.equal(loadRememberedModel(null, models), null);
  });

  it("存储读的时候抛异常 → null，不抛", () => {
    const s = new FakeStorage();
    s.throwOnRead = true;
    assert.equal(loadRememberedModel(s, models), null);
  });

  it("精确匹配：大小写不同 / 前后有空格都不认（白名单就是精确匹配）", () => {
    const s = new FakeStorage();
    s.seed(MODEL_KEY, "Claude-Sonnet-5");
    assert.equal(loadRememberedModel(s, models), null);
    s.seed(MODEL_KEY, " claude-sonnet-5 ");
    // 前后空格会被 trim 掉（用户手滑 / 旧数据），但大小写不做归一
    assert.equal(loadRememberedModel(s, models), "claude-sonnet-5");
  });
});

describe("rememberModel：写失败也绝不打断对话", () => {
  it("正常写入，能被 loadRememberedModel 读回来", () => {
    const s = new FakeStorage();
    rememberModel(s, "kimi-k3");
    assert.equal(s.getItem(MODEL_KEY), "kimi-k3");
    assert.equal(loadRememberedModel(s, ["kimi-k3"]), "kimi-k3");
  });

  it("空模型名不写（不会用空串覆盖上一次的选择）", () => {
    const s = new FakeStorage();
    s.seed(MODEL_KEY, "claude-sonnet-5");
    rememberModel(s, "   ");
    assert.equal(s.getItem(MODEL_KEY), "claude-sonnet-5");
  });

  it("写的时候抛异常（配额满 / 隐私模式）→ 静默吞掉", () => {
    const s = new FakeStorage();
    s.throwOnWrite = true;
    assert.doesNotThrow(() => rememberModel(s, "claude-sonnet-5"));
  });

  it("没有存储 → 什么都不做", () => {
    assert.doesNotThrow(() => rememberModel(null, "claude-sonnet-5"));
  });
});

/* ------------------------------------------------------------------ */
/* 7. A3：旧 localStorage 历史（只清不写）                              */
/* ------------------------------------------------------------------ */

describe("clearLegacyHistory：旧键只删不读（用户拍板：不迁移）", () => {
  it("键名就是 relay-chat-history-v1", () => {
    assert.equal(LEGACY_HISTORY_KEY, "relay-chat-history-v1");
  });

  it("有残留就删掉", () => {
    const s = new FakeStorage();
    s.seed(LEGACY_HISTORY_KEY, '[{"role":"user","content":"旧对话"}]');
    assert.equal(clearLegacyHistory(s), true);
    assert.equal(s.getItem(LEGACY_HISTORY_KEY), null);
  });

  it("没有残留也返回 true（本来就是干净的）", () => {
    assert.equal(clearLegacyHistory(new FakeStorage()), true);
  });

  it("**不碰模型记忆的键**（清理残留不能顺手把 A6 的功能删了）", () => {
    const s = new FakeStorage();
    s.seed(LEGACY_HISTORY_KEY, "[]");
    s.seed(MODEL_KEY, "claude-sonnet-5");
    clearLegacyHistory(s);
    assert.equal(s.getItem(MODEL_KEY), "claude-sonnet-5");
  });

  it("不碰其它键（别的东西不是我们该删的）", () => {
    const s = new FakeStorage();
    s.seed("someone-else", "keep");
    s.seed(LEGACY_HISTORY_KEY, "[]");
    clearLegacyHistory(s);
    assert.equal(s.getItem("someone-else"), "keep");
  });

  it("存储被禁（removeItem 抛）→ false，不抛", () => {
    const s = new FakeStorage();
    s.throwOnWrite = true;
    assert.equal(clearLegacyHistory(s), false);
  });

  it("没有存储 → false，不抛", () => {
    assert.equal(clearLegacyHistory(null), false);
  });

  it("旧历史读不读得出来都不影响清理：坏数据也照删", () => {
    const s = new FakeStorage();
    s.seed(LEGACY_HISTORY_KEY, "{这不是 JSON");
    assert.equal(clearLegacyHistory(s), true);
    assert.equal(s.getItem(LEGACY_HISTORY_KEY), null);
  });
});

/* ------------------------------------------------------------------ */
/* 8. Markdown 高亮的**安全接线**（最容易静默失败的地方）                */
/* ------------------------------------------------------------------ */

/**
 * 这一组测的是「装了但没效果」这类不报错的故障：
 *
 *   - `rehype-sanitize` 的默认 schema 会剥掉 `hljs-*` 类 → 高亮看着有 DOM、实际没颜色；
 *   - 插件顺序写反 → 同上，但更难查；
 *   - 没标语言的块被 `highlightAuto` 猜成乱码。
 *
 * 这里跑的是**和组件完全相同**的插件链（`markdownPipeline()`），所以测试通过 =
 * 页面上就是这个效果。
 */
describe("Markdown 高亮：sanitize 不能把 hljs class 洗掉", () => {
  it("标了语言的代码块：`hljs` + `hljs-*` + `language-*` 都还在", () => {
    const tree = renderHast("```js\nconst a = 1;\n```\n");
    const classes = collectClassNames(tree);
    assert.ok(classes.includes("hljs"), `缺 hljs，实际 ${JSON.stringify(classes)}`);
    assert.ok(classes.includes("language-js"), `缺 language-js，实际 ${JSON.stringify(classes)}`);
    // 真的上色了：至少有一个 hljs-* 的 token 类
    assert.ok(
      classes.some((c) => c.startsWith("hljs-") && c !== "hljs-"),
      `没有任何 hljs-* token，实际 ${JSON.stringify(classes)}`,
    );
  });

  it("白名单只放行我们认可的前缀（不是「任意 className」）", () => {
    assert.equal(isAllowedClassName("hljs-keyword"), true);
    assert.equal(isAllowedClassName("hljs"), true);
    assert.equal(isAllowedClassName("language-js"), true);
    assert.equal(isAllowedClassName("no-highlight"), true);
    // 这些不属于我们放行的范围，必须仍然是 false
    assert.equal(isAllowedClassName("evil-class"), false);
    assert.equal(isAllowedClassName("hljsx"), false);
    assert.equal(isAllowedClassName(""), false);
    assert.equal(isAllowedClassName(42), false);
  });

  it("**关键对照**：高亮先跑、白名单不放行 hljs 时，类会被洗掉（证明这条测试真的能抓到问题）", () => {
    // 模拟「插件顺序写反 + 白名单没配 hljs」：highlight 在前，只放行 language-* 的 sanitize 在后。
    // ⚠️ **不能**在同一管线里先跑我们的 schema 再跑严格 schema ——
    // 前面那个已经把 hljs-* 放过去了，后一个只是再确认一遍，洗不掉（第一版测试就这样写错了）。
    const strict = unified()
      .use(remarkParse)
      .use(remarkRehype, { allowDangerousHtml: false })
      .use(rehypeHighlight, HIGHLIGHT_OPTIONS) // 先上色
      .use(rehypeSanitize, {
        // 后清洗，且只放行 language-*（= 没配 hljs 白名单）
        attributes: {
          code: [["className", /^language-[\w+#.-]+$/]],
          span: [],
        },
      });
    const tree = strict.runSync(strict.parse("```js\nconst a = 1;\n```\n"));
    const classes = collectClassNames(tree);
    assert.ok(!classes.includes("hljs"), `被洗掉后不该再有 hljs，实际 ${JSON.stringify(classes)}`);
    assert.ok(!classes.some((c) => c.startsWith("hljs-")), "hljs-* token 也该被洗掉");
  });

  it("源文里的原始 HTML 不会变成节点（<script> / <img onerror> 都被丢掉）", () => {
    const tree = renderHast('<img src="x" onerror="alert(1)">\n\n<script>alert(1)</script>\n');
    const json = JSON.stringify(tree);
    assert.ok(!json.includes("onerror"), "事件属性不该出现");
    assert.ok(!json.includes("<script"), "script 文本不该成为 HTML 节点");
    // 原始 HTML 被当作文本处理（skipHtml 效果），不会出现 img 节点
    assert.ok(!json.includes('"tagName":"img"'), "img 不该被解析成元素");
  });

  it("`javascript:` 链接被 sanitize 剥成空 href", () => {
    const tree = renderHast("[点我](javascript:alert(1))");
    const json = JSON.stringify(tree);
    assert.ok(!json.includes("javascript:"), `javascript: 协议不该保留，实际 ${json}`);
  });

  it("表格 / 列表这些正常排版仍然保留（白名单没有收得过头）", () => {
    const tree = renderHast("| a | b |\n| - | - |\n| 1 | 2 |\n\n- x\n- y\n");
    const tags: string[] = [];
    const walk = (n: unknown) => {
      if (typeof n !== "object" || n === null) return;
      const o = n as { tagName?: string; children?: unknown[] };
      if (o.tagName) tags.push(o.tagName);
      for (const c of o.children ?? []) walk(c);
    };
    walk(tree);
    for (const t of ["table", "thead", "tbody", "tr", "th", "td", "ul", "li"]) {
      assert.ok(tags.includes(t), `缺 ${t}，实际 ${tags.join(",")}`);
    }
    // `input`（任务列表的 checkbox）被故意去掉
    assert.ok(!tags.includes("input"));
  });
});

describe("Markdown 高亮：没标语言 / 超大代码块的处理", () => {
  it("**没标语言的代码块不高亮**（不猜，避免高亮成乱码）", () => {
    const classes = collectClassNames(renderHast("```\nplain text code\n```\n"));
    assert.equal(classes.length, 0, `不该有任何高亮类，实际 ${JSON.stringify(classes)}`);
  });

  it("标了不认识的语言：不产生高亮 token（没有颜色），语言标记保留（角标显示原文）", () => {
    const classes = collectClassNames(renderHast("```not-a-real-lang\nx\n```\n"));
    // rehype-highlight 遇到未注册语言会报一条 vfile 消息并跳过，但**会**先给 code 加 `hljs`。
    // 真正决定「有没有颜色」的是 hljs-* token 的 <span>——这里必须没有。
    assert.ok(
      !classes.some((c) => c.startsWith("hljs-") && c !== "hljs-"),
      `不该产生高亮 token，实际 ${JSON.stringify(classes)}`,
    );
    assert.ok(classes.includes("language-not-a-real-lang"));
  });

  it("超大代码块跳过高亮（阈值 4KB），套 no-highlight 让 rehype-highlight 原样跳过", () => {
    const big = "```js\n" + "const x = 1;\n".repeat(400) + "```\n"; // ≈ 5200 字符
    assert.equal(shouldSkipHighlight(big.slice(9, -4)), true);
    const classes = collectClassNames(renderHast(big));
    assert.ok(classes.includes("no-highlight"), `缺 no-highlight，实际 ${JSON.stringify(classes)}`);
    assert.ok(!classes.includes("hljs"), "超大块不该被高亮");
  });

  it("恰好等于阈值的高亮、超过一个字符的跳过（边界）", () => {
    assert.equal(shouldSkipHighlight("a".repeat(MAX_HIGHLIGHT_CODE_CHARS)), false);
    assert.equal(shouldSkipHighlight("a".repeat(MAX_HIGHLIGHT_CODE_CHARS + 1)), true);
  });

  it("阈值是 4096（文档里写的那个数）", () => {
    assert.equal(MAX_HIGHLIGHT_CODE_CHARS, 4096);
  });
});

/* ------------------------------------------------------------------ */
/* 9. 前端**不发** system（默认 system prompt 由服务端注入）             */
/* ------------------------------------------------------------------ */

describe("buildOutgoing：前端绝不往 messages 里塞 system", () => {
  it("历史里带 system 也只发 user / assistant（双份 prompt 的源头在这里被切断）", () => {
    const hist: ChatMessage[] = [
      { role: "system", content: "前端不该发的" },
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
    ];
    const out = buildOutgoing(hist, "q2");
    assert.ok(!out.some((m) => m.role === "system"), "发出去的消息里不该有 system");
    assert.deepEqual(out.map((m) => m.content), ["q1", "a1", "q2"]);
  });

  it("接口类型上也没给前端塞 system 的位置：最后一条一定是用户这句", () => {
    const out = buildOutgoing([], "只有一句");
    assert.equal(out.length, 1);
    assert.deepEqual(out[0], { role: "user", content: "只有一句" });
  });
});

describe("normalizeStoredMessages：界面上不显示 system 气泡", () => {
  it("库里存了 system（服务端注入的快照）也不显示", () => {
    const shown = normalizeStoredMessages([
      { role: "system", content: "你是 AI 助手" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ]);
    assert.deepEqual(
      shown.map((m) => m.role),
      ["user", "assistant"],
      "system 不该出现在消息列表里",
    );
  });
});

/* ================================================================== */
/* TypewriterBuffer：上游成块推送 → 摊平成一个字一个字                  */
/* ================================================================== */

describe("TypewriterBuffer：把上游的「一块」摊成「逐字」", () => {
  /** 手动驱动的帧调度器：不自动跑，测试自己决定什么时候「下一帧」 */
  function manualFrames() {
    // 用手柄 -> 回调的 Map，让 cancel 像真浏览器一样真的能取消
    const queue = new Map<number, () => void>();
    let next = 1;
    return {
      schedule: (fn: () => void) => {
        const h = next++;
        queue.set(h, fn);
        return h;
      },
      cancel: (h: number) => {
        queue.delete(h);
      },
      /** 跑最早那一帧 */
      tick: () => {
        const first = queue.entries().next();
        if (first.done) return;
        const [h, fn] = first.value;
        queue.delete(h);
        fn();
      },
      pendingFrames: () => queue.size,
    };
  }

  it("一次收到一大块 → 每帧只吐 charsPerFrame 个字", () => {
    const frames = manualFrames();
    const out: string[] = [];
    const tw = new TypewriterBuffer({ ...frames, onTick: (p) => out.push(p), charsPerFrame: 3 });
    tw.push("一二三四五六七八九十");
    assert.equal(out.length, 0, "push 本身不该立刻吐");
    frames.tick();
    assert.equal(out.join(""), "一二三");
    frames.tick();
    assert.equal(out.join(""), "一二三四五六");
    assert.equal(tw.pending, 4);
  });

  it("默认每帧 1 个字、追平阈值 200、加速档 6（常量没被改坏）", () => {
    // 2026-12-05 用户反馈「出字太快」：原来 3 字/帧（≈180 字/秒）太快，降到 1。
    assert.equal(DEFAULT_CHARS_PER_FRAME, 1);
    assert.equal(DEFAULT_CATCH_UP_THRESHOLD, 200);
    assert.equal(CATCH_UP_CHARS_PER_FRAME, 6);
  });

  it("积压超过阈值 → **加速但仍逐帧**，不是一次吐完", () => {
    // 这一条 2026-12-05 改过：原来的行为是「超过阈值直接 emitAll 全吐」，
    // 结果上游一发 17KB 就整段蹦出来——那正是用户说的「一下子全爆」的一半原因。
    // 现在超过阈值只提高每帧吐字量，仍然一帧一帧地出。
    const frames = manualFrames();
    const out: string[] = [];
    const tw = new TypewriterBuffer({
      ...frames,
      onTick: (p) => out.push(p),
      catchUpThreshold: 10,
      charsPerFrame: 1,
    });
    tw.push("x".repeat(30));
    assert.equal(out.length, 0, "push 之后一个字都还不该吐");

    frames.tick();
    assert.equal(out.join("").length, CATCH_UP_CHARS_PER_FRAME, "超过阈值时按加速档吐");
    assert.ok(tw.pending > 0, "还有积压，不能一次吐完");

    // 一路跑完，总字数必须一个不少
    for (let i = 0; i < 100 && tw.pending > 0; i++) frames.tick();
    assert.equal(out.join(""), "x".repeat(30));
  });

  it("没超过阈值时按正常档（1 字/帧）吐", () => {
    const frames = manualFrames();
    const out: string[] = [];
    const tw = new TypewriterBuffer({ ...frames, onTick: (p) => out.push(p) });
    tw.push("abcdef");
    frames.tick();
    assert.equal(out.join(""), "a", "默认每帧只吐 1 个字");
  });

  it("flush：立刻吐完剩余，且之后不再排帧", () => {
    const frames = manualFrames();
    const out: string[] = [];
    const tw = new TypewriterBuffer({ ...frames, onTick: (p) => out.push(p), charsPerFrame: 2 });
    tw.push("abcdef");
    frames.tick(); // abc -> 吐 ab
    assert.equal(out.join(""), "ab");
    tw.flush();
    assert.equal(out.join(""), "abcdef");
    assert.equal(frames.pendingFrames(), 0, "flush 之后不该再有排队的帧");
  });

  it("按码点切，不把 emoji 劈成半个", () => {
    const frames = manualFrames();
    const out: string[] = [];
    const tw = new TypewriterBuffer({ ...frames, onTick: (p) => out.push(p), charsPerFrame: 1 });
    tw.push("😀😀😀");
    frames.tick();
    assert.equal(out[0], "😀", "不能吐出代理对的一半");
    assert.ok(!out[0]!.includes("\uFFFD"));
  });

  it("dispose：丢掉还没吐的字，之后 push 无效", () => {
    const frames = manualFrames();
    const out: string[] = [];
    const tw = new TypewriterBuffer({ ...frames, onTick: (p) => out.push(p), charsPerFrame: 1 });
    tw.push("abcdef");
    tw.dispose();
    tw.push("后面来的");
    assert.equal(out.length, 0, "dispose 之后一个字都不该吐");
    assert.equal(tw.pending, 0);
  });

  it("空串 push 不排帧", () => {
    const frames = manualFrames();
    const tw = new TypewriterBuffer({ ...frames, onTick: () => {}, charsPerFrame: 3 });
    tw.push("");
    assert.equal(frames.pendingFrames(), 0);
  });
});

/* ================================================================== */
/* KaTeX：数学公式（2026-12-05 用户报 bug）                             */
/* ================================================================== */

describe("TeXD 数学公式：$...$ 和 $$...$$ 必须上，不能留成纯文本", () => {
  it("行内公式 → 产出 katex 类名", () => {
    const tree = renderHast("$E = mc^2$");
    const classes = collectClassNames(tree);
    assert.ok(classes.includes("katex"), `应当有 katex 类名，实际：${JSON.stringify(classes)}`);
  });

  it("块级公式 → 产出 katex-display（公式独占一行、居中）", () => {
    // ⚠️ 块级公式的 $$ 必须**各自独占一行**（`$$` 换行 → 内容 → 换行 `$$`），
    // 否则 remark-math 按行内公式处理。这是 Markdown 的规矩，不是 bug。
    const tree = renderHast("\n$$\n\\int_{-\\infty}^{\\infty} e^{-x^2} dx = \\sqrt{\\pi}\n$$\n");
    const classes = collectClassNames(tree);
    assert.ok(classes.includes("katex-display"), `块级公式应当有 katex-display，实际：${JSON.stringify(classes.slice(0, 20))}`);
  });

  it("公式不会被 sanitize 洗掉：KaTeX 的输出在 sanitize **之后**跑", () => {
    // 这条是防「装了但没效果」的关键：如果把 rehypeKatex 挪到 sanitize 之前，
    // 它的 katex-* 类名会被白名单全部删掉，公式变成一堆无样式的字。
    const tree = renderHast("$a^2 + b^2 = c^2$");
    const classes = collectClassNames(tree);
    assert.ok(
      classes.some((c) => c.startsWith("katex")),
      "sanitize 之后必须还能看到 katex-* 类名，否则公式是坏",
    );
  });

  it("普通文本里的 $ 不被误判成公式（没有闭合的 $ 保持原样）", () => {
    const tree = renderHast("这个价格是 100$，不是公式");
    const classes = collectClassNames(tree);
    assert.ok(!classes.includes("katex"), "没有配对的 $ 不该被当成公式");
  });

  it("公式里的尖括号被转义成文本，不会变成真标签", () => {
    // KaTeX 会把公式里的 < > 渲染成自己的符号（\lt / \gt 或字符实体），
    // 这里确认 HAST 里没有生成 script 元素——有的话就是 XSS 入口。
    const tree = renderHast("$a < b$");
    const json = JSON.stringify(tree);
    assert.ok(!json.includes('"script"'), "公式里不该出现 script 元素");
    // 而且它仍然被当成公式渲染了（不是被静默丢弃）
    assert.ok(json.includes("katex"), "带尖括号的合法公式仍要渲染");
  });
});

describe("配置单一来源：组件用的插件列表 和 测试管线 必须等价", () => {
  // 这一条防的是「两份配置走偏」：组件走 markdownRenderer 的门面，
  // renderHast 走 markdownPipeline()。两边是分别写的，语义必须一致。
  const SAMPLES = [
    "**粗体** 和 `行内代码`",
    "| a | b |\n| - | - |\n| 1 | 2 |",
    "```js\nconst x = 1;\n```",
    "$E = mc^2$",
    "\n$$\nx^2\n$$\n",
    "> 引用\n\n- 列表",
  ];

  for (const src of SAMPLES) {
    it(`样例「${src.replace(/\n/g, "\\n").slice(0, 20)}」两边产出的类名一致`, () => {
      const a = collectClassNames(renderHast(src)).sort();
      const b = collectClassNames(
        markdownPipeline().runSync(markdownPipeline().parse(markdownRenderer.normalize(src))),
      ).sort();
      assert.deepEqual(b, a, "门面配置和渲染管线算出来的结构应当一致");
    });
  }

  it("门面上的插件数组是冻结的（调用方改不坏）", () => {
    assert.ok(Object.isFrozen(markdownRenderer.remarkPlugins));
    assert.ok(Object.isFrozen(markdownRenderer.rehypePlugins));
  });
});

/* ------------------------------------------------------------------ */
/* 🔒 联网搜索的进度帧（2026-12-06）                                    */
/* ------------------------------------------------------------------ */
describe("🔒 进度帧：搜索时先告诉用户「在搜」，别让他干等", () => {
  const searching = 'data: {"x_relay":{"status":"searching","round":1}}';
  const thinking = 'data: {"x_relay":{"status":"thinking","round":2}}';
  const answer = 'data: {"choices":[{"index":0,"delta":{"content":"答案"}}]}';

  it("进度帧不算正文（老的 parseSSELine 必须照旧返回 null）", () => {
    // 这条防的是「加了进度把正文解析弄坏」——旧调用点一个都不能受影响
    assert.equal(parseSSELine(searching), null);
    assert.equal(parseSSELine(thinking), null);
  });

  it("parseSSEFrame 能认出进度帧和正文帧", () => {
    assert.deepEqual(parseSSEFrame(searching), { type: "progress", status: "searching", round: 1 });
    assert.deepEqual(parseSSEFrame(thinking), { type: "progress", status: "thinking", round: 2 });
    assert.deepEqual(parseSSEFrame(answer), { type: "delta", text: "答案" });
  });

  it("解析器把进度交回调、把正文交返回值，两者不串", () => {
    const seen: string[] = [];
    const p = new SSELineParser((status, round) => seen.push(`${status}:${round}`));
    const out = p.push(`${searching}\n\n${answer}\n\n`);
    assert.deepEqual(out, ["答案"], "正文只能从返回值出来");
    assert.deepEqual(seen, ["searching:1"], "进度只能走回调");
  });

  it("**没有进度回调时绝不报错**（老调用点零改动）", () => {
    const p = new SSELineParser();
    const out = p.push(`${searching}\n\n${answer}\n\n`);
    assert.deepEqual(out, ["答案"]);
  });

  it("最后一帧（没有换行）的进度也不能丢", () => {
    // push/flush 走同一条解析路径才保证这条；以前两处各写一遍会漏
    const seen: string[] = [];
    const p = new SSELineParser((s, r) => seen.push(`${s}:${r}`));
    p.push(searching);
    p.flush();
    assert.deepEqual(seen, ["searching:1"]);
  });

  it("进度文案：第一轮和第二轮要说人话", () => {
    assert.equal(progressText("searching", 1), "正在联网搜索中…");
    assert.equal(progressText("searching", 2), "正在联网搜索中（第 2 轮）…");
    assert.equal(progressText("thinking", 1), "正在整理搜索结果…");
    // 服务端以后加新状态、前端没跟上时，给一句不撒谎的通用话
    assert.equal(progressText("something-new", 1), "正在处理…");
  });

  it("形状不对的 x_relay 当没有进度，不影响正文", () => {
    assert.equal(parseSSEFrame('data: {"x_relay":{"status":""}}'), null);
    assert.equal(parseSSEFrame('data: {"x_relay":null}'), null);
    assert.equal(parseSSEFrame('data: {"x_relay":"str"}'), null);
  });
});
