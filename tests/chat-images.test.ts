/**
 * 前端图片处理的测试：选图（`src/app/chat/images.ts`）+ 历史图（R2，2026-12-06）。
 *
 * ## 能测什么、不能测什么
 *
 * 被测的是**纯逻辑**：体积换算、类型白名单、内容拼装；以及历史图的
 * **读图地址**、**降级头判定**、**库里 `images` 列洗成 `imageRefs`**、
 * **`images` 与 `imageRefs` 的优先级**。
 *
 * `fileToDataUri` 里的 canvas 压缩需要真实浏览器环境（`document` / `createImageBitmap`），
 * 纯 Node 里没有，所以**这里不测压缩**，只测它前面的分支——
 * 类型不对、空文件、GIF 超限这些**不碰 canvas 就能给出结论**的路径。
 * 压缩本身要靠手工验（真机选一张大图）。
 *
 * `ChatClient.tsx` 的渲染 / memo 比较也**不在这里测**：项目没有 jsdom，
 * 那部分由 `tsc --noEmit` 保证类型，行为靠人工点验（见 `tests/chat-sse.test.ts` 文件头同样的口径）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  IMAGE_ALLOWED_MIME,
  IMAGE_MAX_BYTES,
  IMAGE_MAX_PER_MESSAGE,
  base64Bytes,
  buildContent,
  fileToDataUri,
  historyImageUrl,
  isAllowedImage,
  isImagesDegraded,
} from "../src/app/chat/images";
import { buildOutgoing, normalizeStoredMessages, type ImageRef } from "../src/app/chat/sse";

describe("base64Bytes：字符数换算成原始字节", () => {
  it("标准 base64（带填充）算得准", () => {
    // "abc" → 3 字节 → "YWJj" 无填充
    assert.equal(base64Bytes("YWJj"), 3);
    // "ab" → 2 字节 → "YWI=" 带填充
    assert.equal(base64Bytes("YWI="), 2);
    // "a" → 1 字节 → "YQ==" 带两个填充
    assert.equal(base64Bytes("YQ=="), 1);
  });

  it("带 data: 前缀也能算", () => {
    assert.equal(base64Bytes("data:image/png;base64,YWJj"), 3);
  });

  it("空串 → 0", () => {
    assert.equal(base64Bytes(""), 0);
    assert.equal(base64Bytes("data:image/png;base64,"), 0);
  });

  it("和真实字节数一致（对照 Buffer 真解码）", () => {
    // 用随机字节造一份 base64，和 Node 的解码结果对比，确认公式没错
    for (const n of [1, 2, 3, 100, 1000]) {
      const buf = Buffer.alloc(n, 7);
      const b64 = buf.toString("base64");
      assert.equal(
        base64Bytes(b64),
        n,
        `${n} 字节的 base64 应当算出 ${n}（填充不能算进字节数）`,
      );
    }
  });
});

describe("图片类型白名单", () => {
  it("四种允许的格式都通过", () => {
    for (const m of ["image/png", "image/jpeg", "image/webp", "image/gif"]) {
      assert.ok(isAllowedImage({ type: m }), `${m} 应当允许`);
    }
  });

  it("SVG / HTML / 视频一律拒绝（SVG 能带脚本）", () => {
    for (const m of ["image/svg+xml", "text/html", "video/mp4", "application/pdf", ""]) {
      assert.ok(!isAllowedImage({ type: m }), `${m} 不该允许`);
    }
  });

  it("前后端白名单是同一份内容（写死在测试里，改一边就红）", () => {
    // 前端（这里）和后端 guard.ts 的 IMAGE_ALLOWED_MIME 必须一致，
    // 否则会出现「前端能选、后端拒收」的诡异组合。
    assert.deepEqual([...IMAGE_ALLOWED_MIME].sort(), [
      "image/gif",
      "image/jpeg",
      "image/png",
      "image/webp",
    ]);
  });
});

describe("限制系数必须和后端一致", () => {
  it("单张 4MB", () => {
    assert.equal(IMAGE_MAX_BYTES, 4 * 1024 * 1024);
  });
  it("每条 4 张", () => {
    assert.equal(IMAGE_MAX_PER_MESSAGE, 4);
  });
});

describe("fileToDataUri：不碰 canvas 就能判定的失败路径", () => {
  /** 假的 File：只需要 type / size 就能走到我们关心的分支 */
  const fakeFile = (type: string, size: number) => ({ type, size }) as File;

  it("类型不在白名单 → 明确拒绝，不抛错", async () => {
    const r = await fileToDataUri(fakeFile("image/svg+xml", 100));
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.message, /PNG|JPEG|WebP|GIF/);
  });

  it("空文件 → 拒绝", async () => {
    const r = await fileToDataUri(fakeFile("image/png", 0));
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.message, /空/);
  });

  it("超限的 GIF → 拒绝且说明是动图（压缩会丢动画，不能悄悄压）", async () => {
    const r = await fileToDataUri(fakeFile("image/gif", IMAGE_MAX_BYTES + 1));
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.message, /动图|MB/);
  });
});

describe("buildContent：拼成上游要的形状", () => {
  it("没有图片 → 纯字符串（不走数组，省得上游多一层解析）", () => {
    assert.equal(buildContent("你好", []), "你好");
  });

  it("只有图片没有文字 → 只给 image_url 块，不塞空 text 块", () => {
    const c = buildContent("   ", ["data:image/png;base64,AAA"]) as unknown[];
    assert.equal(c.length, 1);
    assert.deepEqual(c[0], { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } });
  });

  it("文字 + 多张图 → text 在前，图按顺序跟在后面", () => {
    const c = buildContent("看图", ["u1", "u2"]) as Array<Record<string, unknown>>;
    assert.equal(c.length, 3);
    assert.deepEqual(c[0], { type: "text", text: "看图" });
    assert.deepEqual(c[1], { type: "image_url", image_url: { url: "u1" } });
    assert.deepEqual(c[2], { type: "image_url", image_url: { url: "u2" } });
  });

  it("文字里有前后空格也不丢内容（不 trim 正文）", () => {
    const c = buildContent("  hi  ", ["u1"]) as Array<Record<string, unknown>>;
    assert.equal(c[0]!.text, "  hi  ");
  });
});

/* ================================================================== */
/* 占位文字已经删除（2026-12-06）                                      */
/* ================================================================== */

describe("「[N 张图片]」占位已经去掉", () => {
  /*
   * 为什么用**源码契约**而不是行为测试：
   * 生成占位的两个函数（后端 `userTextForDb`、前端 `imagePlaceholder`）都不导出，
   * 纯行为测试碰不到它们——我第一版测试写成了「buildOutgoing 不产生占位」，
   * 实测把 `imagePlaceholder` 改回占位后测试**仍然绿**（buildOutgoing 根本不走那条路），
   * 那样的测试是摆设。这里改成直接读源码断言，变异一次就能抓到。
   */
  const read = (rel: string): string =>
    readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8");
  /** 去掉注释行，只看真正会执行的代码 */
  const codeOnly = (src: string): string =>
    src
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n");

  it("后端 userTextForDb 不再拼「[N 张图片]」（只发图时写空格）", () => {
    const code = codeOnly(read("app/api/chat/route.ts"));
    assert.doesNotMatch(code, /张图片/, "后端不能再生成「[N 张图片]」占位");
  });

  it("前端 imagePlaceholder 返回空白，不是「[N 张图片]」", () => {
    const code = codeOnly(read("app/chat/api.ts"));
    assert.doesNotMatch(code, /张图片/, "前端不许再拼「[N 张图片]」占位");
    assert.match(code, /function imagePlaceholder/, "兜底函数还在（接口契约要求 content 非空）");
  });

  it("历史图消息发送时 content 里不出现「[N 张图片]」", async () => {
    const { buildOutgoing } = await import("../src/app/chat/sse");
    const out = buildOutgoing(
      [{ role: "user", content: " ", imageRefs: [ref("u1/c7/0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.jpg")] }],
      "继续",
    );
    for (const m of out) {
      assert.doesNotMatch(String(m.content), /\[\d+ 张图片\]/, "不能再出现「[N 张图片]」");
    }
  });
});

/* ================================================================== */
/* 历史图片（R2，2026-12-06，契约 1.3 / 3.1 / 3.3）                    */
/* ================================================================== */

/** 一张典型的落库引用（形状取自契约 1.1） */
const ref = (key: string, bytes = 182344): ImageRef => ({ key, mime: "image/jpeg", bytes });

describe("historyImageUrl：历史图走服务端代理", () => {
  it("拼成 /api/img/<key>，斜杠保留（它是 catch-all 路由的路径分隔符）", () => {
    assert.equal(
      historyImageUrl("u1/c7/0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.jpg"),
      "/api/img/u1/c7/0193c1a2-3f4e-7a8b-9c0d-1e2f3a4b5c6d.jpg",
    );
  });

  it("key 是**不可信输入**：每段都转义，`?` / `#` 不能改变请求的路径和查询串", () => {
    // 不转义的话 `?` 之后的部分会被浏览器当成查询串，`#` 之后整段被丢掉，
    // 后端实际收到的 key 和库里存的不是同一个。
    assert.equal(historyImageUrl("u1/a?b.jpg"), "/api/img/u1/a%3Fb.jpg");
    assert.equal(historyImageUrl("u1/a#b.jpg"), "/api/img/u1/a%23b.jpg");
    assert.equal(historyImageUrl("u1/a b.jpg"), "/api/img/u1/a%20b.jpg");
  });

  it("中文 / 特殊字符同样转义（key 里本来不该有，但绝不能让它原样进 URL）", () => {
    assert.equal(historyImageUrl("u1/图片.jpg"), "/api/img/u1/%E5%9B%BE%E7%89%87.jpg");
    assert.equal(historyImageUrl("u1/a&b=c.jpg"), "/api/img/u1/a%26b%3Dc.jpg");
  });

  it("**段数不会被 key 里的 `/` 改变**：key 自带几个斜杠就拼几个，多出来的都是数据", () => {
    // 真实 key 恒为 `u<id>/c<id>/<uuid>.<ext>` 三段（契约 1.2）。这里用四段验证
    // 实现是「按 `/` 切、逐段转义、再拼回去」——不多不少，不受脏值影响。
    assert.equal(historyImageUrl("u1/c7/x/y.jpg"), "/api/img/u1/c7/x/y.jpg");
    // 首尾空段同样被转义成空串，整体仍是 `/api/img/` 前缀下的一个 key
    assert.equal(historyImageUrl("u1//a.jpg"), "/api/img/u1//a.jpg");
  });
});

describe("isImagesDegraded：响应头 x-chat-images-degraded", () => {
  it("没有这个头 → 不算降级", () => {
    assert.equal(isImagesDegraded(null), false);
    assert.equal(isImagesDegraded(undefined), false);
  });

  it("`1` 和原因 token 都算降级（契约 3.3：值可以写简短英文 token）", () => {
    assert.equal(isImagesDegraded("1"), true);
    assert.equal(isImagesDegraded("upload-failed"), true);
    assert.equal(isImagesDegraded(" 1 "), true);
  });

  it("空串 / `0` / `false` / `no` 不算（中间件顺手补的空值不能吓用户一跳）", () => {
    for (const v of ["", "  ", "0", "false", "no", "FALSE"]) {
      assert.equal(isImagesDegraded(v), false, `"${v}" 不该算降级`);
    }
  });
});

describe("normalizeStoredMessages：库里的 images 列洗成 imageRefs", () => {
  it("库里带 images → 消息上出现 imageRefs，字段完整保留", () => {
    const raw = [
      {
        seq: 1,
        role: "user",
        content: "[1 张图片]",
        images: [{ key: "u1/c7/a.jpg", mime: "image/jpeg", bytes: 1234 }],
      },
      { seq: 2, role: "assistant", content: "看到了" },
    ];
    assert.deepEqual(normalizeStoredMessages(raw), [
      {
        role: "user",
        content: "[1 张图片]",
        imageRefs: [{ key: "u1/c7/a.jpg", mime: "image/jpeg", bytes: 1234 }],
      },
      { role: "assistant", content: "看到了" },
    ]);
  });

  it("老数据（images 为 null / 缺省）→ 没有 imageRefs 这个键，界面还是 [N 张图片]", () => {
    const raw = [
      { role: "user", content: "[2 张图片]", images: null },
      { role: "user", content: "纯文字" },
    ];
    const out = normalizeStoredMessages(raw);
    assert.deepEqual(out, [
      { role: "user", content: "[2 张图片]" },
      { role: "user", content: "纯文字" },
    ]);
    // 键不存在而不是 undefined：`"imageRefs" in msg` 为 false，和「没有图」一致
    assert.equal("imageRefs" in out[0]!, false);
  });

  it("**不能**把 key 洗进 images**（那个字段是 data URI，混进去就是裂图）", () => {
    const out = normalizeStoredMessages([
      { role: "user", content: "[1 张图片]", images: [{ key: "u1/c7/a.jpg", mime: "image/jpeg", bytes: 1 }] },
    ]);
    assert.equal(out[0]!.images, undefined);
  });

  it("单个坏项逐项丢，其余照显示（和契约第四节「取回失败跳过那张」同口径）", () => {
    const raw = [
      {
        role: "user",
        content: "[3 张图片]",
        images: [
          { key: "u1/c7/a.jpg", mime: "image/jpeg", bytes: 1 },
          { key: "", mime: "image/jpeg", bytes: 2 }, // key 空 → 丢
          { mime: "image/jpeg", bytes: 3 }, // 没有 key → 丢
          null,
          "字符串",
          { key: "u1/c7/d.jpg", mime: 42, bytes: "很多" }, // 类型不对 → mime/bytes 给默认值，图保留
        ],
      },
    ];
    const out = normalizeStoredMessages(raw);
    assert.deepEqual(out[0]!.imageRefs, [
      { key: "u1/c7/a.jpg", mime: "image/jpeg", bytes: 1 },
      { key: "u1/c7/d.jpg", mime: "", bytes: 0 },
    ]);
  });

  it("images 不是数组 / 全部不合法 → 没有 imageRefs（不抛错，一条脏数据不能弄挂整个会话）", () => {
    for (const bad of ["x", 42, {}, [], [null, 1, "s"]]) {
      const out = normalizeStoredMessages([{ role: "user", content: "[1 张图片]", images: bad }]);
      assert.equal(out.length, 1);
      assert.equal("imageRefs" in out[0]!, false, `images=${JSON.stringify(bad)} 不该产出 imageRefs`);
    }
  });

  it("assistant 行即使带着 images 也不认（图片只可能挂在用户消息上）", () => {
    const out = normalizeStoredMessages([
      { role: "assistant", content: "回答", images: [{ key: "u1/c7/a.jpg", mime: "image/jpeg", bytes: 1 }] },
    ]);
    assert.equal("imageRefs" in out[0]!, false);
  });
});

describe("buildOutgoing：历史图带出去，但只有 data URI 由前端拼块", () => {
  it("历史消息的 imageRefs 原样带上（服务端据此去 R2 取回，契约 3.3 第 4 条）", () => {
    const out = buildOutgoing(
      [{ role: "user", content: "[1 张图片]", imageRefs: [ref("u1/c7/a.jpg")] }],
      "这张图里是什么",
    );
    assert.deepEqual(out[0]!.imageRefs, [ref("u1/c7/a.jpg")]);
    assert.equal(out[0]!.images, undefined);
    // 用户这句本身不带图
    assert.equal(out[1]!.images, undefined);
    assert.equal(out[1]!.imageRefs, undefined);
  });

  it("images 优先：两种字段同时有值时只带 images（字节已经在手上，不必再请求）", () => {
    const out = buildOutgoing(
      [
        {
          role: "user",
          content: "看图",
          images: ["data:image/png;base64,AAA"],
          imageRefs: [ref("u1/c7/a.jpg")],
        },
      ],
      "继续",
    );
    assert.deepEqual(out[0]!.images, ["data:image/png;base64,AAA"]);
    assert.equal(out[0]!.imageRefs, undefined);
  });

  it("assistant 上的图片字段一律不带到发出去的上下文里", () => {
    // 防御性：后端 guard 的 assistant 消息没有图，但历史里万一混进脏数据，
    // 不能让它变成「模型自己的回答里带了一张图」这种上游不认的形状。
    const out = buildOutgoing(
      [{ role: "assistant", content: "回答", imageRefs: [ref("u1/c7/a.jpg")] }],
      "继续",
    );
    assert.equal(out[0]!.imageRefs, undefined);
    assert.equal(out[0]!.images, undefined);
  });

  it("空 imageRefs 数组不挂字段（免得每次比较都造一个空数组引用）", () => {
    const out = buildOutgoing([{ role: "user", content: "文字", imageRefs: [] }], "继续");
    assert.equal("imageRefs" in out[0]!, false);
  });

  it("不改动入参（纯函数）", () => {
    const hist = [{ role: "user" as const, content: "[1 张图片]", imageRefs: [ref("u1/c7/a.jpg")] }];
    const before = JSON.stringify(hist);
    buildOutgoing(hist, "继续");
    assert.equal(JSON.stringify(hist), before);
  });
});
