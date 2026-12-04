import { CUSTOM_HEADERS_KEY, getSecret, setSetting } from "./settings";

/**
 * 自定义上游请求头。
 *
 * 原来的「计费请求头」只能配**一条**，而且只加在查账单那个请求上。
 * 2026-12 改成通用的一组：管理员在后台配几条，**不加区分地加进所有发往上游的请求**
 * （转发对话请求、查账单、查模型列表……），不再按路径分流。
 *
 * 为什么单独成模块：转发路由（[...path]/route.ts）和账单（upstream.ts）都要用，
 * 两边不能互相 import（转发路由不该依赖账单链路）。依赖方向：headers → settings，
 * settings 不反向依赖 headers（键名在 settings.ts 里定义）。
 *
 * 存储：relay_settings 里**一条 key 存一个 JSON 数组**，整串加密
 * （这些值通常是密钥，落库要是密文）。老的单条字符串格式会被自动识别并读进来，
 * 所以升级不用手工迁移，管理员下次保存时自然转成数组格式。
 */

/** 库里的键名（定义在 settings.ts，那边要拿它登记进加密集合）。沿用旧名字，老数据原地能读 */
const SETTING_KEY = CUSTOM_HEADERS_KEY;

/** 一条自定义头 */
export interface CustomHeader {
  name: string;
  value: string;
}

/** 最多几条。够用的同时防有人把库塞满 */
export const HEADER_LIMIT = 20;

/** HTTP 头名规则（RFC 7230 token）：不要冒号、空格、中文 */
const NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** 我们自己的头，不许在后台配置——否则会把鉴权搞乱。
 *  authorization 是 relay 密钥的位置（也是上游密钥的位置），由服务端管；
 *  x-relay-key 是已经废弃的旧 auth 头，同名自定义头只会误导人，一并挡掉；
 *  x-relay-origin-key（2026-12-04）是**本站的来源校验凭据**：Cloudflare 用
 *  Transform Rule 把它注入进来，服务端拿它和库里的 origin_verify_key 比对，
 *  判定请求是否真的经过 CF（见 lib/clientIp.ts）。允许在这里配同名头，等于
 *  让管理员一不小心把全站共用的密钥当成上游请求头发出去——泄露后别人就能伪造
 *  「我来自 CF」并用任意 CF-Connecting-IP 绕过登录 IP 桶。所以必须挡掉。 */
const RESERVED = new Set([
  "x-relay-key",
  "x-relay-origin-key",
  "authorization",
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "upgrade",
]);

/** 单条值的长度上限，防止误贴一大段东西进来 */
const VALUE_MAX = 4096;

export type ParseResult = { ok: true; headers: CustomHeader[] } | { ok: false; error: string };

/**
 * 校验并规范化一份头列表。
 * 返回 ok 时 headers 已经 trim 好、名字保留原样、顺序保持不变。
 */
export function normalizeHeaders(input: unknown): ParseResult {
  if (input === null || input === undefined) return { ok: true, headers: [] };
  if (!Array.isArray(input)) return { ok: false, error: "请求头必须是数组" };
  if (input.length > HEADER_LIMIT) return { ok: false, error: `最多 ${HEADER_LIMIT} 条请求头` };

  const out: CustomHeader[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    if (!raw || typeof raw !== "object") return { ok: false, error: "每一条请求头都要有名字和值" };
    const name = String((raw as Record<string, unknown>).name ?? "").trim();
    const value = String((raw as Record<string, unknown>).value ?? "").trim();
    if (!name && !value) continue; // 整条空白：当作用户删掉了，跳过
    if (!name) return { ok: false, error: "请求头名字不能为空" };
    if (!NAME_RE.test(name)) return { ok: false, error: `请求头名字不合法：${name}` };
    if (name.length > 128) return { ok: false, error: `请求头名字太长：${name}` };
    if (RESERVED.has(name.toLowerCase())) return { ok: false, error: `${name} 由本站自己管理，不能在这里配置` };
    if (value.length > VALUE_MAX) return { ok: false, error: `${name} 的值太长（上限 ${VALUE_MAX} 字符）` };
    const key = name.toLowerCase();
    if (seen.has(key)) return { ok: false, error: `请求头 ${name} 重复了` };
    seen.add(key);
    out.push({ name, value });
  }
  return { ok: true, headers: out };
}

/**
 * 把存下来的原始字符串解析成头列表。
 *   - 新格式：JSON 数组；
 *   - 老格式："X-Foo: bar"（单条）—— 读成一条，下次保存自然变成数组；
 *   - 解析不出来：当没有，绝不因为一条脏数据把转发弄崩。
 */
export function parseStored(raw: string | null | undefined): CustomHeader[] {
  const v = (raw ?? "").trim();
  if (!v) return [];
  if (v.startsWith("[") || v.startsWith("{")) {
    try {
      const parsed = JSON.parse(v);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as { headers?: unknown }).headers)
          ? (parsed as { headers: unknown[] }).headers
          : [];
      const r = normalizeHeaders(list);
      return r.ok ? r.headers : [];
    } catch {
      console.error("[headers] 存的请求头不是合法 JSON，已忽略");
      return [];
    }
  }
  // 老格式："Name: value"
  const i = v.indexOf(":");
  if (i <= 0) return [];
  const r = normalizeHeaders([{ name: v.slice(0, i), value: v.slice(i + 1) }]);
  return r.ok ? r.headers : [];
}

/** 读当前生效的自定义头（库里优先，没配再看环境变量兜底的老部署） */
export async function getCustomHeaders(): Promise<CustomHeader[]> {
  const stored = await getSecret(SETTING_KEY);
  if (stored) return parseStored(stored);
  const fromEnv = (process.env.AIHUBMIX_BILLING_HEADER ?? "").trim();
  return parseStored(fromEnv);
}

/**
 * 保存整份头列表（先全删后全写，不是增量）。
 * 传空数组 = 全部清掉。
 */
export async function setCustomHeaders(list: CustomHeader[]): Promise<void> {
  if (!list.length) {
    await setSetting(SETTING_KEY, "");
    return;
  }
  await setSetting(SETTING_KEY, JSON.stringify(list));
}

/** 打码：值只露头尾，页面永远拿不到明文 */
export function maskValue(value: string): string {
  if (!value) return "";
  if (value.length <= 8) return "••••";
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

/**
 * 后台展示用：头名原样给（方便管理多条），值打码。
 * 页面需要这些来渲染表单，所以不能像上游密钥那样整个藏起来。
 */
export function publicHeaders(list: CustomHeader[]): { name: string; preview: string; length: number }[] {
  return list.map((h) => ({ name: h.name, preview: maskValue(h.value), length: h.value.length }));
}
