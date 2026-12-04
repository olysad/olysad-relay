import { createHash, randomBytes } from "node:crypto";
import { adminClient } from "./supabase";
import { isBanned, toStatus } from "./userStatus";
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
 * 调用方带 relay 密钥的**唯一**请求头：标准的 `Authorization`。
 *
 * 历史（别走回头路）：
 *   - 最早 Authorization 是两用的：既猜是不是 relay 令牌，又是要原样透传给上游的密钥。
 *     因为要把调用方的请求头原样转发，那个头被「占用」了，relay 密钥只好另起一个
 *     自定义头 `X-Relay-Key`（前身还有 x-relay-token / URL 首段）；
 *   - 后来上游密钥改成**由服务端从数据库读**、调用方带来的 Authorization 一律不转发，
 *     那个头就不再被占用，于是 2026-12-01 换回标准写法 `Authorization: Bearer sk-oly-*`。
 *
 * 现在只有这一条路：
 *   - relay 密钥 → 只从 Authorization 取（Bearer 形式，见下面 readRelayKey）；
 *   - 上游密钥 → 服务端配置，鉴权完成后调用方的 Authorization 会被整个丢掉再换掉，
 *     所以「借道别人的上游密钥」依然做不到（见 [...path]/route.ts）。
 *
 * `X-Relay-Key` 已彻底取消，**不保留兼容**：还用旧头的调用方会收到 401。
 */
export const RELAY_KEY_HEADER = "Authorization";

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
 * 从 `Authorization: Bearer <token>` 里取 relay 密钥。
 *
 * 只认标准 Authorization 头，**没有任何第二条路径**：把密钥放错头
 * （比如旧的 `X-Relay-Key`）或者拼错头名，就是 401，一眼能看出是头的问题。
 *
 * 关于头名大小写：`Request.headers` 是标准 `Headers`，会把头名归一化成小写、
 * 同名头用 ", " 合并（实测 `Authorization: a` + `authorization: b` → `"a, b"`），
 * 所以下面按逗号切一段取第一个。这也意味着**不会**因为大小写不同就认不出来——
 * HTTP 规范本来如此，不需要额外处理。
 *
 * 容错：接受不带 `Bearer ` 前缀的裸 token（有些客户端直接填 key）。
 * 两种写法都会原样交给调用方做 `looksLikeKey` / 查库判断，
 * 认不出来一律 401，不会因为多了个前缀就变成另一个语义。
 *
 * 注意这里**只负责取值**：取到的可能是 relay 密钥，这跟「转发给上游的
 * Authorization」是两回事——鉴权完成后那个头会被整个丢掉再换掉，见路由。
 */
export function readRelayKey(req: HeaderSource): string | null {
  const raw = req.get(RELAY_KEY_HEADER);
  if (!raw) return null;
  // 理论上只有一个值；万一被合并了，取第一段（多值不是我们的用法）
  const first = raw.split(",")[0]!.trim();
  if (!first) return null;
  // "Bearer xxx" / "bearer xxx" / "BEARER xxx" 都认（HTTP 认证方案名大小写不敏感）
  const m = /^bearer\s+(\S+)$/i.exec(first);
  return m ? m[1]! : first;
}

/** 看起来像不像我们发的 key。转发路由先用它快速排除，省一次查库 */
export function looksLikeKey(token: string): boolean {
  return /^sk-oly-[a-z0-9]{32}$/.test(token.trim());
}

/**
 * 某个账号名下的密钥 id 列表。
 *
 * 归这个文件管是因为「relay_keys 表怎么查」只有这里知道。
 *
 * ⚠️ **别再拿它做用量可见范围**（2026-12-04 修掉的漏洞就是这条）：
 * 它只返回**现存**的密钥，而 `relay_usage.key_id` 是 `on delete set null`。
 * 用户删掉一把用过的 key，那批记录 `key_id` 就变 null、再也查不到，
 * 表现为「额度照扣、记录消失」。
 * 判断「这些调用是不是这个人的」应该用 `relay_usage.user_id`——
 * 那一列每笔调用都写，跟密钥还在不在无关。见 usage.ts 的 scopeFilterIds。
 *
 * 现在没有调用方（quota.ts 早已改成按 user_id 求和，usage.ts 2026-12-04 也改了）。
 * 保留是因为它仍是「查某人有哪些密钥」的标准实现，新代码要这种列表时用这一个，
 * 别再各写一遍 SQL。**但拿它当权限过滤用是错的。**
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
  // 再校验一次取值：路由层已经挡过非法值，这里守住库不写脏数据
  // （`status` 有 check 约束，写错了会直接报 database error，不如提前拒掉）。
  if (patch.status !== undefined) {
    if (patch.status !== "active" && patch.status !== "disabled") {
      throw new Error(`密钥状态只能是 active 或 disabled，收到：${patch.status}`);
    }
    update.status = patch.status;
  }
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
 * 转发鉴权用的一次性查询：密钥本身 + 它主人的账号状态。
 *
 * 用 PostgREST 的**嵌套 select**（`relay_users(status)`）把两次点查压成一次往返。
 * 它成立的前提是 relay_keys.user_id 上那条外键：
 *   `user_id bigint not null references public.relay_users (id) on delete cascade`
 *   （schema.sql:128 / migrations/20261202_accounts_keys.sql:44）。
 * PostgREST 靠外键推断出两张表的关系才肯给内嵌对象；**外键被删掉的话**这条
 * select 会直接报 400，进而在下面被当成异常抛出（→ route.ts 回 401），
 * 属于「坏得响亮」，不会静默放行。
 *
 * 单独成常量而不是内联，是为了让「鉴权查哪些列」只有这一处定义。
 * 注意**不能**复用上面的 COLS：那是控制台列表用的，跟鉴权需要的列不一样，
 * 两个场景各自的列互相污染过就是这种 bug 的来源。
 */
const AUTH_COLS = `${COLS},relay_users(status)`;

/**
 * 嵌套查询里内嵌的 relay_users。PostgREST 对「多对一」外键给的是**单个对象**，
 * 但不同版本 / 反向关系时可能退化成数组，所以两种都接住，统一成「一行或没有」。
 */
type EmbeddedUser = { status?: string | null } | null | undefined | Array<{ status?: string | null }>;

interface AuthKeyRow extends KeyRow {
  relay_users?: EmbeddedUser;
}

/**
 * 从内嵌结果里取出账号行。取不到（null / 空数组 / 形状不对）一律返回 null → 调用方拒绝。
 *
 * **要求 status 必须是字符串**，不满足就当「没拿到账号」拒绝。为什么卡这么死：
 * 下游 `isBanned` 走的是 `userStatus.toStatus()`，而 `toStatus(undefined)` 刻意返回
 * `"active"`（那是防「迁移没跑 → 全站瘫痪」的设计，见 userStatus.ts 文件头，不能改）。
 * 两条一叠加，如果这里把 `{}` 这种「有对象、没 status」当成有效账号放过去，
 * 就等于**把封禁账号放行**——正好绕过鉴权，是钱的底线。
 *
 * 正常数据走不到这条路（relay_users.status 是 not null default 'active' + check 约束），
 * 这里纯粹是纵深防御：PostgREST 返回畸形对象 / 列被改名 / 权限过滤掉该列时，
 * 结果统一是「拒绝」，而不是「放行」。代价为零——正常请求一次都不会命中。
 */
function pickEmbeddedUser(embedded: EmbeddedUser): { status: string } | null {
  if (!embedded) return null;
  const one = Array.isArray(embedded) ? (embedded.length ? embedded[0] : null) : embedded;
  if (!one || typeof one !== "object") return null;
  const status = (one as { status?: unknown }).status;
  return typeof status === "string" ? { status } : null;
}

/** 转发路由用：验证一个 token。 */
export async function authenticateRelayToken(
  token: string,
): Promise<{ userId: number; keyId: number } | null> {
  const clean = token.trim();
  if (!clean) return null;

  // **一次往返**同时拿到密钥行和它主人的 status（原来是 findKeyByToken + 再查
  // relay_users 两次串行点查；线上慢的原因之一就是这两枪之间的等待）。
  //
  // 为什么不让 findKeyByToken 本身带上这个 join：那个函数还被控制台
  // （用户自己看自己的 key）和 /api/balance 用到，那边不需要也不该关心账号状态，
  // 也不需要为此多付一次关联查询。这里是**另一条查询**，不是改别人的查询。
  //
  // 用 maybeSingle 而不是 single：查不到（假 token / 已删的 key）是正常结果，
  // 不该变成异常；真正的数据库错误才抛。
  const { data, error } = await adminClient()
    .from("relay_keys")
    .select(AUTH_COLS)
    .eq("key_hash", hashToken(clean))
    .maybeSingle();
  // 查库失败**不 catch**，让异常抛出去——route.ts 里 extractToken 的 catch
  // 按「鉴权不通过」处理并回 401。宁可这次调用失败，
  // 也不能让一个可能已被封禁的账号继续花钱。
  if (error) throw new Error(error.message);
  if (!data) return null;

  const row = data as AuthKeyRow;
  // 密钥本身被禁用（软删）：拒绝。这里比的是 relay_keys 自己的 status，
  // 跟「账号封禁」是两件事，所以不能用 isBanned。
  if (row.status !== "active") return null;

  // **账号状态拿不到就必须拒绝**（钱的底线）。
  //
  // 外键是 on delete cascade，理论上「key 在、账号没了」不该出现；但一旦出现
  // （迁移没跑全、外键被误删后重建成可空、PostgREST 版本差异导致内嵌字段缺失…），
  // 放行就等于「一个查不清状态的账号继续花钱」。宁可误拒（用户看到 401 来问），
  // 也不能漏放（被封的人继续白嫖）。isBanned(null) 本身就是 true，
  // 这里显式判空只是让这条取舍一眼可见。
  const owner = pickEmbeddedUser(row.relay_users);
  if (!owner) return null;

  // 判断统一走 isBanned()，不在这里直接比字符串：以后加限时封禁只改那一处。
  if (isBanned({ status: toStatus(owner.status) })) return null;

  return { userId: Number(row.user_id), keyId: Number(row.id) };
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
