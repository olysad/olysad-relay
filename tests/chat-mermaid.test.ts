/**
 * Mermaid 识别与安全判定的测试（`src/app/chat/mermaid.ts`）。
 *
 * ## 测什么
 *
 * 全是**纯字符串逻辑**：识别图类型、判断流式是否写完、危险指令粗筛。
 * 真实渲染要 DOM + 1.5MB 的 mermaid，纯 Node 跑不了，那部分靠真机验。
 *
 * ## 为什么这些必须钉住
 *
 * 1. **流式判定错了**，用户会看到一连串渲染错误或闪烁；
 * 2. **危险指令漏了**，模型输出里的 `click ... href="javascript:..."` 就能变成
 *    可点的钓鱼链接——`securityLevel: "strict"` 是第二道，这里是第一道。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { checkMermaidSource, looksComplete } from "../src/app/chat/mermaid";

describe("checkMermaidSource：只认流程图和时序图", () => {
  it("✅ 流程图（graph / flowchart 两种写法）", () => {
    for (const src of ["graph TD;\n  A-->B", "flowchart LR\n A-->B", "  graph TD\nA-->B"]) {
      const r = checkMermaidSource(src);
      assert.equal(r.ok, true, `${src} 应当识别为流程图`);
      if (r.ok) assert.equal(r.kind, "flowchart");
    }
  });

  it("✅ 时序图", () => {
    const r = checkMermaidSource("sequenceDiagram\n  A->>B: hi");
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.kind, "sequence");
  });

  it("🚫 其他图类型不渲染（但也不算错，安静降级成代码块）", () => {
    for (const src of ["pie\n title x", "classDiagram\n A<|--B", "gantt\n section A", "stateDiagram-v2"]) {
      assert.equal(checkMermaidSource(src).ok, false, `${src} 不该渲染`);
    }
  });

  it("🚫 空内容", () => {
    assert.equal(checkMermaidSource("").ok, false);
    assert.equal(checkMermaidSource("   \n  ").ok, false);
  });

  it("🚫 大小写不当关键字（graph 与 GRAPH 的区别：flowchart 前缀是大小写不敏感的，别误伤）", () => {
    // graph / flowchart 用 i 标志匹配是刻意的：模型常写 Graph TD
    assert.equal(checkMermaidSource("Graph TD\n A-->B").ok, true);
  });
});

describe("🚨 危险指令粗筛（第一道防线）", () => {
  const dangerous = [
    ["%%{init: {'securityLevel':'loose'}}%%\ngraph TD\n A-->B", "init 指令块"],
    ["graph TD\n A-->B\n click A href \"javascript:alert(1)\"", "click + javascript"],
    ["sequenceDiagram\n A->>B: javascript:alert(1)", "正文里的 javascript:"],
    ["graph TD\n A-->B\n click A call x()", "click call"],
  ] as const;

  for (const [src, why] of dangerous) {
    it(`🚫 ${why} → 拒绝渲染`, () => {
      const r = checkMermaidSource(src);
      assert.equal(r.ok, false, `${why} 应当被拒`);
    });
  }

  it("正常的流程图不会被误伤", () => {
    const ok = [
      "graph TD\n A[开始] --> B{判断}\n B -->|是| C[结束]",
      "sequenceDiagram\n participant A\n participant B\n A->>B: 你好\n B-->>A: 收到",
    ];
    for (const src of ok) assert.equal(checkMermaidSource(src).ok, true, `${src} 不该被拒`);
  });
});

describe("looksComplete：流式中判断写完了没有", () => {
  it("❌ 只有一行（什么都没画）", () => {
    assert.equal(looksComplete("graph TD"), false);
  });

  it("❌ 停在连接符上（目标节点还没写）", () => {
    assert.equal(looksComplete("graph TD\n  A-->"), false);
    assert.equal(looksComplete("sequenceDiagram\n  A->>"), false);
    assert.equal(looksComplete("graph TD\n  A ---"), false);
  });

  it("❌ 括号 / 引号没闭合", () => {
    assert.equal(looksComplete('graph TD\n  A["未闭合'), false);
    assert.equal(looksComplete("graph TD\n  A(未闭合"), false);
  });

  it("✅ 两行以上且结构闭合", () => {
    assert.equal(looksComplete("graph TD\n  A-->B"), true);
    assert.equal(looksComplete('graph TD\n  A["开始"] --> B["结束"]'), true);
    assert.equal(looksComplete("sequenceDiagram\n  A->>B: hello\n  B-->>A: ok"), true);
  });

  it("空内容不算写完", () => {
    assert.equal(looksComplete(""), false);
    assert.equal(looksComplete("   "), false);
  });
});
