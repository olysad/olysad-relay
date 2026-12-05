import { getSetting, setSetting } from "./settings";

/**
 * 网页对话的**试点模型白名单**。
 *
 * 为什么需要它：计费按模型名去 `relay_pricing` 查单价，查不到时
 * `estimateCostUsd` 返回 null → `rowCost` 按 0 算 → **这笔钱在限额上等于免费**。
 * 网页版一旦对 C 端开放，用户随手点一个没配单价的模型，就是一条白嫖通道。
 *
 * 所以网页入口**只放行管理员显式配置过的一批模型**，其余一律 400。
 * 这不是「体验上的取舍」，是**成本闸门**：白名单为空时网页对话整个关闭（fail-closed）。
 *
 * 为什么是「试点模式」而不是「全放」：
 * 2026-12 用户定的策略是**先开放一批小规模白名单模型做试点**，看真实用量和转化
 * （见 docs/CHAT-UI.md 的「判断这个方案成不成」），再决定要不要扩。
 *
 * 存储：`relay_settings` 里一条 key 存一个 JSON 字符串数组，**不加密**——
 * 模型名不是秘密，没有必要进 `SECRET_KEYS`（进了反而让管理员读不出来）。
 * 读写复用 `getSetting` / `setSetting`，自动继承它们的 60 秒内存缓存。
 *
 * 依赖方向：本模块 → settings。**不要反向依赖**，也不要把 next/server 引进来——
 * 它要能被纯 Node 直接 import（测试用）。
 */

/** 库里的键名。**不加密**，所以不进 settings.ts 的 SECRET_KEYS */
export const WEB_MODEL_WHITELIST_KEY = "web_model_whitelist";

/**
 * **试点默认名单**：管理员没在后台配过时，网页对话就用这一批。
 *
 * 2026-12-05 用户定的策略：第一阶段**只开放一批热门模型做试点**，不放开全部 500 个。
 * 挑选原则：
 *   1. **必须已在 `relay_pricing` 里配了单价**——这是成本闸门的地基。
 *   2. 覆盖几类典型场景：旗舰思考（pro）、日常快问（flash）、国内开源系
 *      （kimi / glm / minimax / qwen / ernie）、海外代表（claude）。
 *   3. **避开 `*-free` 后缀**：单价是 0，放进来等于白送，试点期不碰。
 *   4. 避开 `coding-*` / `cc-*` 前缀：那是给编辑器插件用的套餐型模型，
 *      不是给普通用户在网页上聊天用的。
 *
 * ⚠️ **改这份名单前必须查单价表**：`glm-5`、`qwen3-max`、`qwen4-max` 这些常见名字
 * 在 `relay_pricing` 里**并不存在**（只有 `glm-5.1`/`glm-5.2`/`glm-5.3`、`qwen-max`）。
 * 名字写错的后果不是报错，而是「模型调不通」，用户只会看到奇怪的失败。
 *
 * ⚠️ **而且查一次可能查漏**（2026-12-05 实录）：这一版最初的名单里写了
 * `ernie-5.5-flash-preview`，当时凭「erine 家族有 flash 档」的印象填的，
 * 实际单价表里**没有这个名字**。交付复核时用脚本逐个比对才发现。
 * 教训：**核对要用脚本对整份名单跑一遍**，不要靠肉眼扫，也不要靠「应该会有」推断；
 * 核对标准是「在 `relay_pricing` 里存在 **且** `prompt_per_mtok > 0`」
 * （零价等于白送，和缺失一样不能放进来）。
 *
 * 🚨 **2026-12-05 线上事故：这份名单整体不可信，别当它能用。**
 *
 * 上线后实测 `deepseek-v4-flash` 一律返回 **HTTP 400**（上游不认这个名字）。
 * 查下来原因很根本：**`relay_pricing` 是从 llm24.net 人工抄的，不是上游的模型列表**
 * （见 `lib/priceSync.ts` 文件头：「AIHubMix 官方 /v1/models 不返回价格，库里那 535 条
 * 是人工从 llm24.net 抄的」）。所以「在单价表里有价」**只证明了我们会算这个模型的钱，
 * 没证明上游肯给我们这个模型**——两件事完全不同。
 *
 * 历史调用记录里，上游真正成功服务过的名字只有
 * `claude-sonnet-5-5`、`gpt-4o-mini`、`gemini-4-hydrogen` 这几个，
 * 下面 18 个**一个都不在其中**。
 *
 * **教训（比代码更重要）**：核对模型名要对着**上游**核，不是对着我们自己的价格表核；
 * 而且「上游认不认」这件事，只有真发一次请求才知道，不能靠任何本地表推出来。
 * 以后加模型：先在上游确认可用，再查单价，再进名单。
 *
 * 这份只是**兜底**：管理员一旦在后台保存过名单（`relay_settings.web_model_whitelist`），
 * 以库里那份为准，本常量就不再参与。改名单不需要发版。
 */
export const WEB_MODEL_WHITELIST_DEFAULT: readonly string[] = [
  // ── DeepSeek 系（主力：便宜 + 稳定）──
  "deepseek-v4-flash",
  "deepseek-v4.1-flash",
  "deepseek-v4-pro",
  "deepseek-v4-pro-0813",
  // ── 国内开源系：Kimi / GLM / MiniMax / Qwen / 文心 ──
  "kimi-k3",
  "kimi-k2.7-code",
  "glm-5.3",
  "glm-4.7",
  "glm-5.3-flash",
  "minimax-m3",
  "minimax-m2.7",
  "qwen-max",
  "qwen-3-235b-a22b-instruct-2507",
  "ernie-5.1",
  "ernie-4.5",
  // ── 海外代表：Claude ──
  "claude-sonnet-5",
  "claude-haiku-4-5",
  "claude-sonnet-4-6",
];

/** 一次最多配多少个模型。防有人把整张单价表塞进来，也防请求体过长 */
export const WEB_MODEL_WHITELIST_MAX = 50;

/** 单个模型名的最大长度（够长的别名也就几十字符） */
const MODEL_NAME_MAX = 128;

/**
 * 校验一条模型名：非空字符串、去首尾空白后仍有内容、不超过长度上限。
 *
 * 大小写**原样保留**：模型名是上游的标识，`DeepSeek-V4.1-Flash` 和
 * `deepseek-v4.1-flash` 在上游可能是同一个模型，也可能不是——
 * 这里不做任何归一化，宁可让管理员两边名字写对，也不要偷偷改一个人的请求。
 */
function normalizeModelName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || s.length > MODEL_NAME_MAX) return null;
  return s;
}

/**
 * 把「读到的原始值」解析成白名单数组。
 *
 * **任何异常都退化成空数组**（= 关闭），不抛错、不部分生效：
 *   - 没配 / 读库失败 → `getSetting` 返 null → 空
 *   - JSON 不是数组 / 解析失败 → 空
 *   - 数组里全是非法项 → 空
 *
 * 为什么宁可「全关」也不「放行剩下的合法项」：这是一个**成本闸门**。
 * 配置写坏的时候两种失败方向不一样——
 *   - 全关：用户看到「网页对话尚未开放」，管理员收到反馈，去改配置；
 *   - 放行残项：可能只剩一个没配单价的模型被放出去，**静默漏钱**。
 * 这个项目一贯的取舍是「宁可少开，不能白花」，所以选全关。
 *
 * 顺带做了去重（保持首次出现的顺序），免得管理员手抖重复配置。
 */
export function parseWebModelWhitelist(raw: string | null | undefined): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    const name = normalizeModelName(item);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= WEB_MODEL_WHITELIST_MAX) break;
  }
  return out;
}

/**
 * 读当前生效的试点白名单。
 *
 * **三级回退，顺序不能乱**：
 *   1. 库里配过（`relay_settings.web_model_whitelist`）→ 用库里的，**连空数组也算数**。
 *      管理员清空名单 = 主动关闭网页对话，不能被下面的默认值又「救活」。
 *   2. 库里没配（返回 null）→ 用 `WEB_MODEL_WHITELIST_DEFAULT`（试点名单）。
 *   3. 读库抛错 → **空数组**（= 关闭）。
 *
 * 第 2 和第 3 的区别是有意的：**「没人配过」≠「读不出来」**。
 * 没人配过时用试点默认值开张；读不出来时宁可关掉，也不拿默认值顶上——
 * 读不出配置往往意味着库在维护 / 表还没建，这时开张可能连单价表都读不到，
 * 那就是**按 0 计费**，等于白送。这一条的取舍和全站「宁可少开，不能白花」一致。
 */
export async function getWebModelWhitelist(): Promise<string[]> {
  let raw: string | null;
  try {
    raw = await getSetting(WEB_MODEL_WHITELIST_KEY);
  } catch {
    // getSetting 正常不抛，这里兜一层：读不到当成「配置不可用」→ 关闭
    return [];
  }
  // 「没配过」→ 回退到代码里的试点名单
  if (raw === null || raw === undefined) {
    return parseWebModelWhitelist(JSON.stringify(WEB_MODEL_WHITELIST_DEFAULT));
  }
  // 「配过」→ 以库为准（包括配成空数组 = 主动关闭）
  return parseWebModelWhitelist(raw);
}

/**
 * 读「原始配置」，用来区分**「管理员配过」和「没配过，正在用默认名单」**。
 *
 * 为什么单独开一个（2026-12-05）：`getWebModelWhitelist()` 把「没配」和「配了空数组」
 * 在返回值上区分不了（前者回默认名单、后者空），但管理界面需要知道当前到底是不是在吃默认值。
 *
 * @returns
 *   - `{ configured: false, models: <默认名单> }` —— 库里没这条配置
 *   - `{ configured: true,  models: <库里的> }`    —— 管理员配过（可能是空 = 主动关闭）
 */
export async function getWebModelWhitelistState(): Promise<{
  configured: boolean;
  models: string[];
  /** 读库失败。true 时 `models` 为空是因为「读不到」而不是「没配」或「配空」 */
  readFailed: boolean;
}> {
  let raw: string | null;
  try {
    raw = await getSetting(WEB_MODEL_WHITELIST_KEY);
  } catch {
    // 读库失败 → 线上行为是「关闭」（`getWebModelWhitelist` 同样返回空）。
    // 但**必须用 readFailed 标出来**（对抗复核 2026-12-05 指出）：
    // 只回 `configured:false, models:[]` 的话，管理界面会显示「未配置 + 名单为空」，
    // 看起来像是管理员自己关的，实际是库读不出来——两种状态要排的故障完全不一样。
    return { configured: false, models: [], readFailed: true };
  }
  if (raw === null || raw === undefined) {
    return {
      configured: false,
      models: parseWebModelWhitelist(JSON.stringify(WEB_MODEL_WHITELIST_DEFAULT)),
      readFailed: false,
    };
  }
  return { configured: true, models: parseWebModelWhitelist(raw), readFailed: false };
}

/**
 * 写白名单。
 *
 * ⚠️ **传空数组 = 删除这条配置 = 回退到 `WEB_MODEL_WHITELIST_DEFAULT`（对话重新开放）。**
 * 也就是说「清空」在结果上是「恢复默认」，**不是「关闭」**。
 *
 * 这个语义保持原样（调用方要清楚），因为：
 *   - 「恢复默认」是有用的操作（管理员试坏了自己搞回来）；
 *   - 真要**关闭**网页对话，配一个不可能命中的模型名（例如 `__disabled__`）即可——
 *     `isModelAllowed` 只做精确匹配，任何真实请求都过不了。
 *
 * 管理端 API 因此在 `web_models: []` 时**直接 400 拒掉**，不让管理员误以为「配了空 = 关了」
 * 结果一保存反而全开。见 `src/app/api/admin/settings/route.ts`。
 *
 * 校验放在这里而不是只放在 API 路由里：管理员可能通过脚本调 `setSetting`
 * 直接写库，落库前必须先过一遍，避免库里出现 `["", null, 123]` 这种脏值。
 *
 * @returns 实际写入的名单（已清洗、去重、截断）
 * @throws  传入的不是数组时抛错（这是调用方的 bug，不该静默吞掉）
 */
export async function setWebModelWhitelist(models: unknown): Promise<string[]> {
  if (!Array.isArray(models)) throw new Error("模型白名单必须是数组");
  const clean = parseWebModelWhitelist(JSON.stringify(models));
  await setSetting(
    WEB_MODEL_WHITELIST_KEY,
    clean.length ? JSON.stringify(clean) : null,
  );
  return clean;
}

/**
 * 这个模型能不能走网页入口。
 *
 * 三条规则，顺序有意义：
 *   1. **名单为空 → 一律拒绝**（fail-closed）。这条是成本闸门的地基，不要改成放行。
 *   2. `model` 不是有效字符串 → 拒绝。请求体里 `model` 缺失 / 是数字 / 是空串
 *      都不能靠「上游会报错」来兜底——上游报错之前，这几类请求会先被记一笔调用。
 *   3. 精确匹配（区分大小写）。
 *
 * 只做精确匹配，不做前缀 / 通配：`deepseek-*` 这种放行等于把整族模型都放出去，
 * 而单价表不一定覆盖全族（`google-vertex/gemini-4-hydrogen` 和
 * `gemini-4-hydrogen` 在单价匹配里是两回事，见 meter.ts 的「前缀剥离」）。
 * 想让某个带前缀的名字也能用，就把它**原样**写进名单。
 */
export function isModelAllowed(list: readonly string[], model: unknown): boolean {
  if (!Array.isArray(list) || list.length === 0) return false;
  const name = normalizeModelName(model);
  if (!name) return false;
  return list.includes(name);
}
