/**
 * 前端图片处理的测试（`src/app/chat/images.ts`）。
 *
 * ## 能测什么、不能测什么
 *
 * 被测的是**纯逻辑**：体积换算、类型白名单、内容拼装。
 * `fileToDataUri` 里的 canvas 压缩需要真实浏览器环境（`document` / `createImageBitmap`），
 * 纯 Node 里没有，所以**这里不测压缩**，只测它前面的分支——
 * 类型不对、空文件、GIF 超限这些**不碰 canvas 就能给出结论**的路径。
 * 压缩本身要靠手工验（真机选一张大图）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  IMAGE_ALLOWED_MIME,
  IMAGE_MAX_BYTES,
  IMAGE_MAX_PER_MESSAGE,
  base64Bytes,
  buildContent,
  fileToDataUri,
  isAllowedImage,
} from "../src/app/chat/images";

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
