import { createHash, randomBytes } from "node:crypto";
import { adminClient } from "./supabase";
import type { Role } from "./types";

/**
 * 转发密钥（sk-oly-*）。
 *
 * 明文只在创建那一刻返回给用户一次，库里存 sha256：
 *   - 库被拖了也拿不到能用的 key；
 *   - 转发时把收到的 token 算一次 sha256 就能直接命中唯一索引，不用逐行比对。
 * 代价是「忘了就找不回」，只能重新发一把——这是对的取舍。
 */

/** 每用户最多几把。跟数据库触发器里的 5 保持一致 */
export const KEY_LIMIT = 5;

const PREFIX = "sk-oly-";

/**
 * 调用方带 relay 密钥的**唯一**请求头。
 *
 * 以前有三条路（Authorization: Bearer / x-relay-token / URL 首段），
 * 结果 Authorization 被当成两用的：既猜是不是 relay 密钥，又是上游密钥，
 * 写入方式一错就报「no key provided」，很像密钥坏了。
 * 现在分工写死：
 *   - relay 自己的密钥 → 只认这个头；
 *   - 上游 AIHubMix 的密钥 → **由服务端从数据库读**，调用方不需要、也不应该带
 *     Authorization（带了也不会转发出去，见 [...path]/route.ts）。
 *
 * 名字按 HTTP 头惯例写成这个大小写。头名本身是大小写无关的（HTTP 规范如此，
 * 运行时也会统一归一化），所以调用方写 x-relay-key / X-RELAY-KEY 都能用——
 * 但只有这一个头，没有第二条路，见下面 readRelayKey 的说明。
 */
export const RELAY_KEY_HEADER = "X-Relay-Key";

export interface ApiKey {
  id: number;
  name: string | null;
  /** sk-oly-xxxxxx，明文开头的一小截 */
  key_prefix: string;
  /** 打码后的展示串，形如 sk-oly-a1b2c3…f9z3；列表里直接显示这个 */
  masked: string;
  status: "active" | "disabled";
  created_at: string;
  last_used_at: string | null;
}

interface KeyRow {
  id: number | string;
  user_id: number | string;
  name: string | null;
  key_prefix: string;
  key_suffix: string | null;
  status: string;
  created_at: string;
  last_used_at: string | null;
}

const COLS = "id,user_id,name,key_prefix,key_suffix,status,created_at,last_used_at";

function toApiKey(row: KeyRow): ApiKey {
  return {
    id: Number(row.id),
    name: row.name ?? null,
    key_prefix: row.key_prefix,
    masked: maskKey(row.key_prefix, row.key_suffix),
    status: row.status === "active" ? "active" : "disabled",
    created_at: String(row.created_at),
    last_used_at: row.last_used_at ? String(row.last_used_at) : null,
  };
}

/**
 * 打码串：sk-oly-a1b2c3…f9z3。
 * 只露头 6 位、尾 4 位——够用户在列表里分清哪把是哪把，
 * 中间缺失的部分（22 位 base36，约 114 bit）依然是猜不出来的。
 */
export function maskKey(keyPrefix: string, keySuffix: string | null | undefined): string {
  return keySuffix ? `${keyPrefix}…${keySuffix}` : `${keyPrefix}…`;
}

/** 明文 token → 库里的查找哈希。统一转小写再算，免得大小写不同查不到 */
export function hashToken(token: string): string {
  return createHash("sha256").update(token.trim(), "utf8").digest("hex");
}

/** 生成明文：sk-oly- + 32 位 base36 随机（约 165 bit 熵）。只用小写字母数字，复制粘贴不会出错 */
export function generateToken(): string {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  const bytes = randomBytes(32);
  let out = "";
  for (let i = 0; i < 32; i++) {
    out += alphabet[bytes[i]! % 36];
  }
  return PREFIX + out;
}

/** 只要 get 就够；NextRequest.headers / Headers 都满足 */
type HeaderSource = { get(name: string): string | null };

/**
 * 读 relay 密钥头（`X-Relay-Key`）。
 *
 * ## 关于「头名严格大小写」这件事（2026-12 的结论）
 *
 * 需求最初是「只有 `X-Relay-Key` 这个写法算数，小写 / 全大写都不认」。
 * 实测**在 Next.js 的 Route Handler 里做不到**，原因在运行时不在本代码：
 *   - `Request.headers` 是标准 `Headers`，它把所有头名归一化成小写，
 *     并把同名头用 ", " 合并成一个值（实测 `X-Relay-Key: a` + `x-relay-key: b`
 *     → `[['x-relay-key', 'a, b']]`）；
 *   - 原始头名只留在 undici 内部的 `HeadersList` 里（它的 inspect 输出还看得见
 *     `'X-Relay-Key'`），但那是 `#private` 字段，没有公开访问器，
 *     Next 也没把原始头透出来。想拿到它只能读私有字段，升级一次就可能静默失效。
 *
 * 所以改成「**只有一种写法、不会歧义**」，同样解决了原来真正的问题——
 * 以前 Authorization 身兼两职（既当 relay 令牌又当上游密钥），拼错就报
 * `no key provided`，看不出是哪个头的错。现在：
 *   - relay 密钥只从这个头取，**完全不看 Authorization**（那个头整个禁用，见路由）；
 *   - 头名写什么大小写都认（HTTP 规范本来就如此），但**没有任何第二条路径**，
 *     把密钥放错头 / 拼错名字就是 401，一眼能看出是头的问题。
 */
export function readRelayKey(req: HeaderSource): string | null {
  const raw = req.get(RELAY_KEY_HEADER);
  if (!raw) return null;
  // 理论上只会有一个值；万一真被合并了，取第一段（多值不是我们的用法）
  const first = raw.split(",")[0]!.trim();
  return first || null;
}

/** 看起来像不像我们发的 key。转发路由先用它快速排除，省一次查库 */
export function looksLikeKey(token: string): boolean {
  return /^sk-oly-[a-z0-9]{32}$/.test(token.trim());
}

/**
 * 某个账号名下的密钥 id 列表。
 *
 * 归这个文件管是因为「relay_keys 表怎么查」只有这里知道。
 * 用量可见范围（usage.ts）和额度统计（quota.ts）都要按「这个人的所有密钥」筛，
 * 以前各自写了一遍 SQL——两边一改就容易只改一处，这种重复正是耦合。
 *
 * 一把都没有返回空数组，调用方必须当「什么都看不到 / 花了 0」处理：
 * 直接拿去 `.in("key_id", [])` 在部分 PostgREST 版本上会变成不过滤。
 */
export async function keyIdsOfUser(userId: number): Promise<number[]> {
  const { data, error } = await adminClient()
    .from("relay_keys")
    .select("id")
    .eq("user_id", userId);
  if (error) throw new Error(error.message);
  return (data ?? [])
    .map((r) => Number(r.id))
    .filter((n) => Number.isFinite(n));
}

/** 我的密钥列表，新的在前。永远不带明文 */
export async function listKeys(userId: number): Promise<ApiKey[]> {
  const { data, error } = await adminClient()
    .from("relay_keys")
    .select(COLS)
    .eq("user_id", userId)
    .order("created_at", { ascending: false });
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => toApiKey(r as KeyRow));
}

export type CreateKeyResult =
  | { ok: true; key: ApiKey; plaintext: string }
  | { ok: false; reason: "limit" };

/**
 * 新建密钥。
 *
 * 上限先在应用层查一次，给个友好提示；真正的强约束在数据库触发器里
 * （并发时两边都数到 4，只有一边能插进去）。触发器抛的 exception 'key_limit'
 * 在这里翻译成同样的「到上限了」。
 */
export async function createKey(userId: number, name: string | null): Promise<CreateKeyResult> {
  const { count, error: countError } = await adminClient()
    .from("relay_keys")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId);
  if (countError) throw new Error(countError.message);
  if ((count ?? 0) >= KEY_LIMIT) return { ok: false, reason: "limit" };

  const plaintext = generateToken();
  const { data, error } = await adminClient()
    .from("relay_keys")
    .insert({
      user_id: userId,
      key_hash: hashToken(plaintext),
      // 头 6 位 + 尾 4 位，拼起来就是列表里的打码串；中间那段永远不落库
      key_prefix: plaintext.slice(0, PREFIX.length + 6),
      key_suffix: plaintext.slice(-4),
      name: name && name.trim() ? name.trim().slice(0, 60) : null,
    })
    .select(COLS)
    .maybeSingle();

  if (error) {
    // 触发器丢出来的 key_limit（P0001 + message），以及抢跑时的并发插入
    if (error.message.includes("key_limit")) return { ok: false, reason: "limit" };
    throw new Error(error.message);
  }
  if (!data) return { ok: false, reason: "limit" };
  return { ok: true, key: toApiKey(data as KeyRow), plaintext };
}

export interface KeyRowOwned extends ApiKey {
  user_id: number;
}

/** 按 id 查（要带 user_id 判断归属，所以单独取原始列） */
export async function getKeyById(id: number): Promise<KeyRowOwned | null> {
  const { data, error } = await adminClient()
    .from("relay_keys")
    .select(COLS)
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  const row = data as KeyRow;
  return { ...toApiKey(row), user_id: Number(row.user_id) };
}

/**
 * 改名字 / 启停。admin 可以动别人的，普通用户只能动自己的。
 * 不属于自己（且不是 admin）返回 null，接口层回 404 —— 不泄露「这把存在但不是你的」。
 */
export async function updateKey(
  actor: { id: number; role: Role },
  id: number,
  patch: { name?: string | null; status?: "active" | "disabled" },
): Promise<ApiKey | null> {
  const existing = await getKeyById(id);
  if (!existing) return null;
  const isAdmin = actor.role === "admin";
  if (!isAdmin && existing.user_id !== actor.id) return null;

  const update: Record<string, unknown> = {};
  if (patch.name !== undefined) {
    const n = typeof patch.name === "string" ? patch.name.trim().slice(0, 60) : "";
    update.name = n || null;
  }
  if (patch.status !== undefined) update.status = patch.status;
  if (!Object.keys(update).length) return existing;

  const { data, error } = await adminClient()
    .from("relay_keys")
    .update(update)
    .eq("id", id)
    .select(COLS)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? toApiKey(data as KeyRow) : null;
}

/**
 * 删密钥。真删，不是禁用：删掉的密钥绝不能再能用，
 * 已有的调用记录靠 relay_usage.key_id 的 on delete set null 保住，不会丢账。
 * 想「暂停」用 status=disabled。
 */
export async function deleteKey(
  actor: { id: number; role: Role },
  id: number,
): Promise<boolean> {
  const existing = await getKeyById(id);
  if (!existing) return false;
  if (actor.role !== "admin" && existing.user_id !== actor.id) return false;
  const { error } = await adminClient().from("relay_keys").delete().eq("id", id);
  if (error) throw new Error(error.message);
  return true;
}

/** 按明文 token 找密钥（不区分状态）。找不到返回 null */
export async function findKeyByToken(token: string): Promise<KeyRowOwned | null> {
  const clean = token.trim();
  if (!clean) return null;
  const { data, error } = await adminClient()
    .from("relay_keys")
    .select(COLS)
    .eq("key_hash", hashToken(clean))
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  const row = data as KeyRow;
  return { ...toApiKey(row), user_id: Number(row.user_id) };
}

/**
 * 转发路由用：验证一个 token。
 * 只有 active 才放行；disabled 跟不存在一样（都回 401），不给探测者区分。
 * 传进来的 token 来源由调用方决定——转发路由只从 X-Relay-Key 取值。
 */
export async function authenticateRelayToken(
  token: string,
): Promise<{ userId: number; keyId: number } | null> {
  const key = await findKeyByToken(token);
  if (!key || key.status !== "active") return null;
  return { userId: key.user_id, keyId: key.id };
}

/**
 * 记一次使用时间。故意不 await：last_used_at 只是给人看的信息，
 * 为了它让转发慢一拍不值得，写失败就当没写。
 */
export function touchKey(keyId: number): void {
  void (async () => {
    try {
      const { error } = await adminClient()
        .from("relay_keys")
        .update({ last_used_at: new Date().toISOString() })
        .eq("id", keyId);
      if (error) console.error("[keys] 更新 last_used_at 失败:", error.message);
    } catch (e) {
      console.error("[keys] 更新 last_used_at 出错:", (e as Error).message);
    }
  })();
}
