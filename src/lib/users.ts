import { adminClient } from "./supabase";
import { hashPassword, verifyPassword } from "./auth";
import type { Role, User } from "./types";

/**
 * 账号的读写。
 *
 * 密码只在这里进库（哈希后），别处不要直接写 relay_users.password_hash。
 * 角色只有两种：admin（能改上游密钥 / 单价 / 充值额）和 user（只看自己的东西）。
 */

export type { Role, User } from "./types";

/** 库里的原始行；password_hash 只在本文件内流转，绝不外传 */
interface UserRow {
  id: number | string;
  username: string;
  role: string;
  created_at: string;
  password_hash: string;
}

const COLS = "id,username,role,created_at,password_hash";

function toUser(row: UserRow): User {
  return {
    id: Number(row.id),
    username: String(row.username),
    role: row.role === "admin" ? "admin" : "user",
    created_at: String(row.created_at),
  };
}

export function normalizeUsername(input: unknown): string {
  return typeof input === "string" ? input.trim() : "";
}

/**
 * 用户名规则：3-32 位，字母数字下划线连字符。
 * 不允许中文和空格——用户名会出现在日志、URL、给别人看的地方，
 * 限制在 ASCII 里省掉一堆编码问题。
 */
export function validUsername(name: string): boolean {
  return /^[A-Za-z0-9_-]{3,32}$/.test(name);
}

export function validPassword(pw: string): boolean {
  return pw.length >= 8 && pw.length <= 128;
}

/** 按用户名找（登录用）。带出 password_hash，调用方用完就扔 */
async function findByUsernameWithHash(username: string): Promise<UserRow | null> {
  const { data, error } = await adminClient()
    .from("relay_users")
    .select(COLS)
    .eq("username", username)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as UserRow | null) ?? null;
}

/** 按 id 查用户（会话校验用）。不回密码哈希 */
export async function findUserById(id: number): Promise<User | null> {
  const { data, error } = await adminClient()
    .from("relay_users")
    .select("id,username,role,created_at")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? toUser(data as UserRow) : null;
}

/** 注册用：用户名已存在时返回 null */
export async function findUserByUsername(username: string): Promise<User | null> {
  const { data, error } = await adminClient()
    .from("relay_users")
    .select("id,username,role,created_at")
    .eq("username", username)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? toUser(data as UserRow) : null;
}

export type LoginResult =
  | { ok: true; user: User }
  | { ok: false; reason: "bad_credentials" };

/**
 * 登录校验。
 *
 * 用户不存在和密码不对返回同一个结果：调用方不该能分辨「这个名字有没有注册过」。
 * 用户不存在时也跑一次哈希，让两条路径耗时接近，免得靠响应时间探测用户名。
 */
export async function login(username: string, password: string): Promise<LoginResult> {
  const row = validUsername(username) ? await findByUsernameWithHash(username) : null;
  if (!row) {
    // 空的哈希串走 verifyPassword 会立刻 false，不耗时间；这里垫一个真实哈希运算
    await verifyPassword(password, DUMMY_HASH);
    return { ok: false, reason: "bad_credentials" };
  }
  const good = await verifyPassword(password, row.password_hash);
  if (!good) return { ok: false, reason: "bad_credentials" };
  return { ok: true, user: toUser(row) };
}

/**
 * 用户不存在时用来「白跑一次」的哈希。内容无所谓，只要格式合法、
 * 运算量跟真哈希一样（都是 N=16384）。
 */
const DUMMY_HASH =
  "scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

/** 账号列表，只给管理员看 */
export async function listUsers(): Promise<User[]> {
  const { data, error } = await adminClient()
    .from("relay_users")
    .select("id,username,role,created_at")
    .order("id", { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => toUser(r as UserRow));
}

/* ---------------- 管理员用户管理 ---------------- */

/** 管理员视角的一行：多了「有几把密钥」，方便判断能不能直接删 */
export interface AdminUserRow extends User {
  key_count: number;
}

/**
 * 账号列表 + 每人的密钥数。
 *
 * 不用 N+1：先把用户取回来，再把 relay_keys 的 user_id 全取回来在内存里数。
 * 密钥表按设计每人最多 5 把、全站几百行封顶，这样一次查询最省事也最稳
 * （PostgREST 的 relay_keys(count) 内联聚合要处理嵌套返回，出错更难发现）。
 */
export async function listUsersWithKeyCount(): Promise<AdminUserRow[]> {
  const users = await listUsers();
  const { data, error } = await adminClient().from("relay_keys").select("user_id");
  if (error) throw new Error(error.message);

  const counts = new Map<number, number>();
  for (const row of (data ?? []) as { user_id: number | string }[]) {
    const id = Number(row.user_id);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return users.map((u) => ({ ...u, key_count: counts.get(u.id) ?? 0 }));
}

/** 现有管理员个数。所有「不能删掉 / 降级最后一个管理员」的判断都靠它 */
export async function countAdmins(): Promise<number> {
  const { count, error } = await adminClient()
    .from("relay_users")
    .select("id", { count: "exact", head: true })
    .eq("role", "admin");
  if (error) throw new Error(error.message);
  return count ?? 0;
}

export type AdminCreateResult =
  | { ok: true; user: User }
  | { ok: false; reason: "exists" };

/**
 * 管理员建号——**现在建账号的唯一入口**（自助注册已关闭，见 /api/auth/register）。
 *
 * 角色由管理员自己指定：调用方已经过了 requireApiAdmin，是他自己的判断。
 * 「第一个注册的人自动当 admin」那种按数量判角色的逻辑是提权漏洞，这里和以前都不做。
 *
 * 限额（2026-12-01 起）：**建号时必须定下来**，不传就是 0（= 一律拦）。
 * 以前建号不写这一列，新账号是 null = 不限，等于「忘了设 = 无限花」，
 * 现在单列一条 insert 显式把 0 写进去（不依赖数据库默认值，
 * 免得迁移没跑时又静默变成「不限」）。
 *
 * 所以建号成功后**一定立刻设好限额**，否则这个人一把密钥都调不了。
 */
export async function adminCreateUser(input: {
  username: string;
  password: string;
  role: Role;
  /** 初始限额（美元）；不传 / null = 0（一律拦） */
  limitUsd?: number | null;
}): Promise<AdminCreateResult> {
  const hash = await hashPassword(input.password);
  // 0 和 null 都当「一律拦」；这个数字必须和 quota.ts 的 DEFAULT_LIMIT_USD 一致
  const limitUsd = input.limitUsd == null ? 0 : input.limitUsd;
  const { data, error } = await adminClient()
    .from("relay_users")
    .insert({
      username: input.username,
      password_hash: hash,
      role: input.role,
      credit_limit_usd: limitUsd,
    })
    .select("id,username,role,created_at")
    .maybeSingle();

  if (error) {
    if (error.code === "23505") return { ok: false, reason: "exists" };
    throw new Error(error.message);
  }
  if (!data) return { ok: false, reason: "exists" };
  return { ok: true, user: toUser(data as UserRow) };
}

/**
 * 管理员重置密码。
 *
 * 密码不可逆：库里只有 scrypt 哈希，谁都查不回旧密码，管理员也只能「设一个新的」。
 * 旧密码从下一次登录起立即失效（登录是拿新哈希比对的，会话 Cookie 不受影响）。
 */
export async function adminSetPassword(id: number, password: string): Promise<void> {
  const hash = await hashPassword(password);
  const { error } = await adminClient()
    .from("relay_users")
    .update({ password_hash: hash })
    .eq("id", id)
    .select("id");
  if (error) throw new Error(error.message);
}

/** 改角色。是否允许降级、会不会把最后一个管理员降掉，由调用方（接口层）先判断 */
export async function setUserRole(id: number, role: Role): Promise<User | null> {
  const { data, error } = await adminClient()
    .from("relay_users")
    .update({ role })
    .eq("id", id)
    .select("id,username,role,created_at")
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? toUser(data as UserRow) : null;
}

/**
 * 删账号。
 * 外键已经定好了后果：relay_keys 级联删；relay_usage.key_id 变 null，
 * 也就是调用记录留着，只是不再归属任何人、不会再出现在谁的个人用量里。
 */
export async function deleteUser(id: number): Promise<boolean> {
  const { data, error } = await adminClient()
    .from("relay_users")
    .delete()
    .eq("id", id)
    .select("id");
  if (error) throw new Error(error.message);
  return Boolean(data && data.length);
}
