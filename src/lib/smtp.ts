/**
 * 最小 SMTP 客户端——只为「发一封纯文本告警」存在。
 *
 * ## 为什么不用 nodemailer
 *
 * 这个项目依赖很干净。发一封纯文本邮件用不上 nodemailer 的附件、HTML 模板、
 * 连接池、OAuth 那一整套。这里只用 Node 内置的 `net` / `tls`。
 *
 * 代价要说清楚：**覆盖到的边界比 nodemailer 少**，所以只支持这里写明的用法——
 *
 *   - 只走 **465 隐式 TLS**（连上就握手），**不支持 587 STARTTLS**；
 *   - 只发**纯文本 UTF-8**，单个或多个收件人，不抄送不密送；
 *   - 只支持 `AUTH PLAIN` / `AUTH LOGIN`，优先 PLAIN；
 *   - 不用 PIPELINING，逐条问答。
 *
 * 这个函数**会抛异常**，由调用方决定怎么处理。发信是旁路，见 `notify.ts`。
 */

import tls from "node:tls";
import { randomUUID } from "node:crypto";

export interface SmtpConfig {
  host: string;
  port: number;
  /** 登录全名，通常是完整邮箱地址 */
  user: string;
  pass: string;
}

export interface SmtpMessage {
  from: string;
  to: string[];
  subject: string;
  text: string;
  /** `From:` 里显示的名字，可省 */
  fromName?: string;
}

/** 单条命令 + 建连的超时 */
const TIMEOUT_MS = 20_000;

/** 一条 SMTP 应答 */
interface Reply {
  code: number;
  text: string;
}

/**
 * 邮件头的非 ASCII 值（中文主题 / 中文人名）按 RFC 2047 编码，
 * 否则收件端看到乱码或直接拒收。
 */
function encodeHeaderValue(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/** 拼一封完整邮件的 raw 文本 */
export function buildMessage(msg: SmtpMessage): string {
  const from = msg.fromName
    ? `${encodeHeaderValue(msg.fromName)} <${msg.from}>`
    : msg.from;
  const headers = [
    `From: ${from}`,
    `To: ${msg.to.join(", ")}`,
    `Subject: ${encodeHeaderValue(msg.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    // Message-ID 是垃圾邮件判定的一项信号，没有它更容易进垃圾箱
    `Message-ID: <${randomUUID()}@${msg.from.split("@")[1] ?? "localhost"}>`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
  ];
  /*
   * 正文用 base64 而不是 8bit：
   *   1. 中文按 8bit 直发要一路不被转码，实际链路常坏；
   *   2. base64 全是 ASCII，行首不可能出现 `.`，dot-stuffing 的问题一并消失。
   */
  const body = Buffer.from(
    msg.text.replace(/\r\n|\r|\n/g, "\r\n"),
    "utf8",
  )
    .toString("base64")
    .match(/.{1,76}/g)!
    .join("\r\n");
  return headers.join("\r\n") + "\r\n\r\n" + body + "\r\n";
}

/**
 * 一个错误处理得比较规矩的 SMTP 会话。
 *
 * 应答可能**多行**（`250-AUTH PLAIN` 后面还跟 `250 OK`），必须读到第 4 位是空格的
 * 那一行才算结束；只读第一行会让下一条命令和错位的应答配上。
 */
class Session {
  private buf = "";
  /** 已到达的完整应答队列 */
  private queue: Reply[] = [];
  private pending: { resolve: (r: Reply) => void; reject: (e: Error) => void } | null = null;
  private failure: Error | null = null;
  private socket: tls.TLSSocket;

  /*
   * 构造函数参数**不能**写成 `constructor(private socket: ...)`（参数属性）：
   * 项目的测试跑在 Node 的 strip-only 类型剥离上，那种写法它不支持，
   * 会以 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` 直接拒绝加载整个模块。
   * 这里显式声明字段再赋值。
   */
  constructor(socket: tls.TLSSocket) {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buf += chunk;
      this.drain();
    });
    socket.on("error", (e) => this.fail(e));
    socket.on("close", () => this.fail(new Error("SMTP 连接已关闭")));
    socket.on("timeout", () => this.fail(new Error("SMTP 连接超时")));
  }

  private fail(e: Error) {
    if (!this.failure) this.failure = e;
    if (this.pending) {
      const p = this.pending;
      this.pending = null;
      p.reject(this.failure);
    }
  }

  /** 从缓冲区里切出所有完整应答 */
  private drain() {
    // 应答块以 `\r\n` 分隔，逐块判断是否终结（第 4 位是空格）
    for (;;) {
      const idx = this.buf.indexOf("\r\n");
      if (idx < 0) break;
      const line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 2);

      if (this.accum === null) {
        this.accum = line;
      } else {
        this.accum += "\n" + line;
      }

      // 注意 `250-` 是「还有」，`250 ` 才是结束；短于 4 位的行按结束处理
      const finished = line.length < 4 || line[3] === " ";
      if (!finished) continue;

      const code = Number(line.slice(0, 3));
      const reply: Reply = { code, text: this.accum.replace(/\n/g, " | ") };
      this.accum = null;
      this.emit(reply);
    }
  }

  /** 多行应答的累积缓冲 */
  private accum: string | null = null;

  private emit(reply: Reply) {
    if (this.pending) {
      const p = this.pending;
      this.pending = null;
      p.resolve(reply);
    } else {
      this.queue.push(reply);
    }
  }

  /** 读一条完整应答 */
  private read(): Promise<Reply> {
    if (this.failure) return Promise.reject(this.failure);
    const next = this.queue.shift();
    if (next) return Promise.resolve(next);
    return new Promise<Reply>((resolve, reject) => {
      this.pending = { resolve, reject };
      // 兜底超时：服务器一声不吭时不能让请求挂着
      setTimeout(() => {
        if (this.pending?.resolve === resolve) {
          this.pending = null;
          reject(new Error("SMTP 应答超时"));
        }
      }, TIMEOUT_MS).unref?.();
    });
  }

  /** 读一条应答并要求状态码在 expect 里（空数组 = 不校验） */
  async expect(codes: number[], what: string): Promise<Reply> {
    const reply = await this.read();
    if (codes.length > 0 && !codes.includes(reply.code)) {
      throw new Error(`SMTP ${what} 失败：${reply.text}`);
    }
    return reply;
  }

  /** 发一条命令再读应答 */
  async cmd(line: string, codes: number[], what: string): Promise<Reply> {
    this.socket.write(line + "\r\n");
    return this.expect(codes, what);
  }

  close() {
    try {
      this.socket.end();
    } catch {
      // 清理阶段不接受异常：它会把真正的错误盖掉
    }
  }
}

/**
 * 发一封邮件。原生 TCP + TLS 先连服务器、按 AUTH 能力登录、
 * 逐条 `MAIL FROM` / `RCPT TO` / `DATA` 走完。**失败抛异常**。
 */
export async function sendMail(cfg: SmtpConfig, msg: SmtpMessage): Promise<void> {
  const socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
    const s = tls.connect(
      {
        host: cfg.host,
        port: cfg.port,
        servername: cfg.host,
        // 不关证书校验：关了等于把凭据交给中间人
        rejectUnauthorized: true,
      },
      () => resolve(s),
    );
    s.setTimeout(TIMEOUT_MS);
    s.once("error", reject);
  });

  const session = new Session(socket);
  try {
    // 问候语（220）
    await session.expect([220], "问候");

    // EHLO：拿到服务器能力列表，从中选认证方式
    const ehlo = await session.cmd(
      `EHLO ${cfg.host.includes(".") ? "relay.olysad-relay.site" : "localhost"}`,
      [250],
      "EHLO",
    );
    const capabilities = ehlo.text.toUpperCase();

    /*
     * 选认证方式：优先 PLAIN（一次往返），服务器不支持再退回 LOGIN（两段式）。
     * 两个都支持时用 PLAIN——少一次往返，也少一处能出错的交互。
     */
    if (capabilities.includes("AUTH") && capabilities.includes("PLAIN")) {
      const token = Buffer.from(`\0${cfg.user}\0${cfg.pass}`, "utf8").toString("base64");
      await session.cmd(`AUTH PLAIN ${token}`, [235], "认证");
    } else if (capabilities.includes("LOGIN")) {
      await session.cmd("AUTH LOGIN", [334], "认证(1)");
      await session.cmd(Buffer.from(cfg.user, "utf8").toString("base64"), [334], "认证(2)");
      await session.cmd(Buffer.from(cfg.pass, "utf8").toString("base64"), [235], "认证(3)");
    } else {
      throw new Error("SMTP 服务器没有宣告可用的认证方式（AUTH PLAIN / LOGIN 都没有）");
    }

    const fromAddr = msg.from;
    await session.cmd(`MAIL FROM:<${fromAddr}>`, [250], "MAIL FROM");
    for (const rcpt of msg.to) {
      await session.cmd(`RCPT TO:<${rcpt}>`, [250, 251], "RCPT TO");
    }

    await session.cmd("DATA", [354], "DATA");
    // 正文后跟一行单独的 `.` 表示结束；buildMessage 已经保证正文里没有裸的 `.` 行
    await session.cmd(buildMessage(msg) + ".", [250], "正文");

    // QUIT 失败不影响「信已经发出去了」这个事实
    await session.cmd("QUIT", [221], "QUIT").catch(() => undefined);
  } finally {
    session.close();
  }
}
