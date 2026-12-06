/**
 * 网页对话的**前端图片处理**（2026-12-06）。
 *
 * ## 为什么要压缩
 *
 * 后端对单张图有 **4MB** 的硬上限（`guard.ts` 的 `IMAGE_MAX_BYTES`），一个 12MB 的
 * 手机原图会被直接 400 拒绝。用户不该为了聊一句话先去别处压图——所以选完图就在
 * 浏览器里压到限制以内再发。
 *
 * ## 为什么放这个文件而不是塞进 `ChatClient`
 *
 * 这里的全是**纯函数**（`File` → data URI），不碰 React、不碰网络，能直接单测。
 * `ChatClient` 已经 1200 行了，再塞压缩逻辑只会更难改。依赖方向：
 * 本文件 → 无依赖；`ChatClient` → 本文件。
 *
 * ## 和后端的分工（两边都要挡，不能只靠一边）
 *
 * | | 前端 | 后端 |
 * | --- | --- | --- |
 * | 作用 | **体验**：帮用户压到能发、选错格式立刻提示 | **安全**：不信任何前端校验 |
 * | 挡什么 | 太大 / 格式不对 | 形状、base64 合法性、张数、体积 |
 *
 * 前端做的检查**不是安全措施**（任何人可以绕过前端直接调接口），
 * 真实防线在 `guard.ts`。这里只是别让用户白等一次失败。
 */

/** 单张图上限，和后端 `IMAGE_MAX_BYTES` 保持一致 */
export const IMAGE_MAX_BYTES = 4 * 1024 * 1024;

/** 一条消息最多几张，和后端 `IMAGE_MAX_PER_MESSAGE` 保持一致 */
export const IMAGE_MAX_PER_MESSAGE = 4;

/**
 * 允许的图片格式，和后端 `IMAGE_ALLOWED_MIME` 一致。
 *
 * 和后端一样是**白名单**：SVG 能带脚本（`<script>` 在 `data:` URI 里也会执行），
 * 所以这里也不收。
 */
export const IMAGE_ALLOWED_MIME: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
];

/** 压缩后保留的最长边（像素）。再大对模型识别没帮助，只会更慢更贵 */
const MAX_EDGE = 1600;

/** 压缩目标质量。0.82 在截图 / 照片上都看不出明显损失 */
const JPEG_QUALITY = 0.82;

/** 文件选择器的 accept 属性：和后端白名单对齐 */
export const IMAGE_ACCEPT = IMAGE_ALLOWED_MIME.join(",");

export interface PickResult {
  ok: true;
  /** 直接可以当 `<img src>` 用、也可以直接发给上游 */
  dataUri: string;
  /** 压缩后的估算字节数（用于提示） */
  bytes: number;
  /** 是否真的压缩过（false = 原图本来就不大，直接用了） */
  compressed: boolean;
}

export type PickError = { ok: false; message: string };

/** base64 字符数 → 原始字节数（忽略填充，误差 ≤2 字节） */
export function base64Bytes(dataUriOrB64: string): number {
  const b64 = dataUriOrB64.includes(",")
    ? dataUriOrB64.slice(dataUriOrB64.indexOf(",") + 1)
    : dataUriOrB64;
  const clean = b64.replace(/=+$/, "");
  return Math.floor((clean.length * 3) / 4);
}

/** 这个文件是不是我们支持的图片类型 */
export function isAllowedImage(file: { type: string }): boolean {
  return IMAGE_ALLOWED_MIME.includes(file.type);
}

/**
 * 把用户选的文件变成可以直接发送的 data URI。
 *
 * 流程：类型检查 → 如果原图已经够小就**直接原样用**（不重编码，保住画质和动图）
 * → 否则用 canvas 压到 `MAX_EDGE` / 质量 0.82 → 仍超 4MB 再降一档质量重试。
 *
 * **GIF 不压缩**：canvas 会把动图压成静态首帧。超限的 GIF 直接报错让用户换图，
 * 比悄悄丢掉动画诚实。
 *
 * `createImageBitmap` 在部分老浏览器没有，退回 `new Image()`。
 */
export async function fileToDataUri(file: File): Promise<PickResult | PickError> {
  if (!isAllowedImage(file)) {
    return { ok: false, message: "只支持 PNG / JPEG / WebP / GIF 格式的图片" };
  }
  if (file.size === 0) {
    return { ok: false, message: "这个文件是空的" };
  }

  // 原图已经够小：原样使用，避免重编码掉画质（也保住 GIF 动图）
  if (file.size <= IMAGE_MAX_BYTES) {
    const dataUri = await readAsDataUri(file);
    return { ok: true, dataUri, bytes: file.size, compressed: false };
  }

  // GIF 压缩会丢动画，直接拒绝并说明
  if (file.type === "image/gif") {
    return {
      ok: false,
      message: `这张动图超过 ${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)} MB，请换一张小一点的`,
    };
  }

  try {
    const dataUri = await compress(file);
    const bytes = base64Bytes(dataUri);
    if (bytes > IMAGE_MAX_BYTES) {
      return {
        ok: false,
        message: `压缩后仍然超过 ${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)} MB，请换一张小一点的图`,
      };
    }
    return { ok: true, dataUri, bytes, compressed: true };
  } catch {
    // 解码失败（损坏文件 / 浏览器不支持该编码）都要有明确提示，不能静默失败
    return { ok: false, message: "这张图片读不出来，可能已损坏，请换一张" };
  }
}

/** File → data URI（不压缩，原样读） */
function readAsDataUri(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("读取失败"));
    reader.readAsDataURL(file);
  });
}

/** 用 canvas 缩放 + 重编码成 JPEG。失败抛错，由调用方翻译成用户能懂的话 */
async function compress(file: File): Promise<string> {
  const bitmap = await loadBitmap(file);
  const { width, height } = bitmap;
  const scale = Math.min(1, MAX_EDGE / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas 不可用");
  /*
   * 白底：PNG 的透明区域转 JPEG 会变黑，铺一层白更像用户预期。
   * 选图 / 截图里透明背景很常见，这一步不能省。
   */
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap as CanvasImageSource, 0, 0, w, h);

  let quality = JPEG_QUALITY;
  let out = canvas.toDataURL("image/jpeg", quality);
  // 大图一次压不够：降质量重试，最多两次。再不行就交给调用方报错。
  for (let i = 0; i < 2 && base64Bytes(out) > IMAGE_MAX_BYTES; i++) {
    quality = Math.max(0.5, quality - 0.18);
    out = canvas.toDataURL("image/jpeg", quality);
  }
  return out;
}

/** 解码图片。优先 createImageBitmap（快、能拿到真实尺寸），老浏览器退回 Image */
async function loadBitmap(file: File): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(file);
    } catch {
      /* 某些浏览器对特定格式会抛，下面用 Image 兜底 */
    }
  }
  const url = URL.createObjectURL(file);
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("解码失败"));
      img.src = url;
    });
  } finally {
    // 及时释放，否则大图会在内存里挂到页面关闭
    URL.revokeObjectURL(url);
  }
}

/**
 * 把「文字 + 图片」拼成发给上游的 `content`。
 *
 * 没有图片时**仍然返回纯字符串**（不是 `[{type:"text"}]`）：
 * 绝大多数消息没有图，纯字符串能让上游走最简单那条路径，
 * 也让 `sent_payload` 更好读。
 */
export function buildContent(text: string, images: string[]): unknown {
  if (images.length === 0) return text;
  const blocks: unknown[] = [];
  if (text.trim()) blocks.push({ type: "text", text });
  for (const url of images) blocks.push({ type: "image_url", image_url: { url } });
  return blocks;
}

/* ------------------------------------------------------------------ */
/* 历史图片（R2，2026-12-06）                                          */
/* ------------------------------------------------------------------ */

/**
 * 历史图片的读图地址：`/api/img/<key>`（契约 3.1）。
 *
 * ## 为什么走这个代理，而不是 R2 的地址
 *
 * 聊天图是私密内容。对象存储本身不做鉴权，直接把 R2 地址给前端等于
 * 「拿到链接谁都能看」；走代理时服务端每次都校验 `key` 的 `u<userId>/` 前缀，
 * 不属于自己的一律 404。代理多花的是我们自己的流量，换的是只有本人能看到自己的图。
 *
 * ## 为什么逐段 `encodeURIComponent`
 *
 * `key` 是 `u1/c7/<uuid>.jpg`，**斜杠要保留**（那是路径分隔符，整体是一个
 * catch-all 路由段）；但每一段的其它字符都必须转义：
 * 这不是为了「好看」，而是因为 `key` 来自服务端返回的 JSON，**它是不可信输入**。
 * 直接拼进 URL 时，一个带 `?` / `#` / `../` 的脏值就能读到别的路径——
 * 转义之后最坏也只是 404。
 */
export function historyImageUrl(key: string): string {
  const segments = key.split("/").map((s) => encodeURIComponent(s));
  return `/api/img/${segments.join("/")}`;
}

/**
 * 响应头 `x-chat-images-degraded` 是不是「这一轮的图没存上」（契约 3.3 第 3 条）。
 *
 * 口径：头存在且值**不是空串 / `0` / `false` / `no`** 就算降级。
 * 服务端写的是 `1` 或一个简短英文原因（`upload-failed`），两种都算；
 * 反过来，任何代理 / 中间件顺手补一个空值不该被当成「图没存上」吓用户一跳。
 *
 * 值本身（原因 token）**不显示给用户**：它是英文内部标记，界面上只需要
 * 「这一轮的图没存上，刷新后会看不到」这一句。
 */
export function isImagesDegraded(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  const v = raw.trim().toLowerCase();
  return v !== "" && v !== "0" && v !== "false" && v !== "no";
}
