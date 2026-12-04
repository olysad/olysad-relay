import { adminClient } from "./supabase";
import { hashPassword, verifyPassword } from "./auth";
import { isBanned, toStatus } from "./userStatus";
import type { Role, User, UserStatus } from "./types";

/**
 * 账号的读写。
 *
 * 密码只在这里进库（哈希后），别处不要直接写 relay_users.password_hash。
 * 角色只有两种：admin（能改上游密钥 / 单价 / 充值额）和 user（只看自己的东西）。
 */

export type { Role, User, UserStatus } from "./types";
// 状态判断的实现已经搬到 userStatus.ts（避免 keys.ts ↔ users.ts 互相耦合）。
// 这里转出一份，老的 import 路径（from "./users"）继续可用，不用改所有调用方。
export { isBanned, toStatus } from "./userStatus";

/** 库里的原始行；password_hash 只在本文件内流转，绝不外传 */
interface UserRow {
  id: number | string;
  username: string;
  role: string;
  /** 账号状态；老库还没跑迁移时这个字段读不到，按 active 处理 */
  status?: string | null;
  /** 会话版本；老库还没跑迁移时读不到，按 0 处理 */
  session_version?: number | string | null;
  created_at: string;
  password_hash: string;
}

const COLS = "id,username,role,status,session_version,created_at,password_hash";

/** 库里的 session_version → 数字；缺失 / 非法一律当 0（兼容没跑迁移的库） */
function toSessionVersion(raw: unknown): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

/** 库里的行 → 对外形状。status 走 userStatus.ts 的归一化，规则只有一份 */
function toUser(row: UserRow): User {
  return {
    id: Number(row.id),
    username: String(row.username),
    role: row.role === "admin" ? "admin" : "user",
    status: toStatus(row.status),
    sessionVersion: toSessionVersion(row.session_version),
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
    .select("id,username,role,status,session_version,created_at")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? toUser(data as UserRow) : null;
}

/** 注册用：用户名已存在时返回 null */
export async function findUserByUsername(username: string): Promise<User | null> {
  const { data, error } = await adminClient()
    .from("relay_users")
    .select("id,username,role,status,session_version,created_at")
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
  // 封禁账号：密码对也不让进。
  //
  // 返回的是同一个 bad_credentials，**故意不告诉对方「你被封了」**——
  // 和上面「用户不存在 / 密码错」不区分的理由一样：能分辨就给了探测者信号。
  // 真正的提示放在登录页的通用文案里，被封的人由管理员线下告知。
  //
  // 注意这一句放在密码校验**之后**：放前面的话，封禁账号的响应会明显更快，
  // 靠计时就能判断出「这个用户名被封了」，等于把状态泄露了。
  const user = toUser(row);
  if (isBanned(user)) return { ok: false, reason: "bad_credentials" };
  return { ok: true, user };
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
    .select("id,username,role,status,session_version,created_at")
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

/**
 * 管理员个数。
 *
 * `activeOnly` 决定算不算已封禁的管理员。**「能不能把最后一个管理员弄没」的判定一律用 true**
 * （2026-12-04 改：删号 / 降级也改成 true 了，见下）。
 *
 *   - **封禁**（`activeOnly: true`）：只能算「还能用的」。否则 A 把 B 封了之后，
 *     A 自己再被封时仍会被算成「还有 2 个管理员」而放行，结果全员封死、没人能解封。
 *   - **删号 / 降级**（也是 `activeOnly: true`，2026-12-04 起）：
 *     原来用 false 的理由是「降级或删除一个**已封禁**的管理员不会让能管后台的人变少」，
 *     这话本身没错，但它只对**操作别人**成立。同一个判断还兼着「管理员把自己降级」
 *     这个场景，而那时用 false 会漏判：A 活跃 + B 已封禁、A 把自己降级时数出来是 2、
 *     放行，降完可用管理员是 0，谁也进不去。已封禁的管理员救不了场。
 *     所以统一按「可用管理员」算。
 *
 *     ⚠️ 调用方必须自己先判断「目标是不是**可用**管理员」再调这个函数：
 *     目标已封禁时，删/降级他根本不减少可用数量，不该因为「全站只剩 1 个可用管理员」
 *     就把删除操作拒掉（那是 users 表里另一条设计意图）。见
 *     `api/admin/users/[id]/route.ts` 的 PATCH / DELETE 两处检查。
 *
 * 两个计数合到一个函数里而不是写两遍：除了这一个 `eq` 条件，查询和
 * 出错处理完全一样，分开写迟早会有一边漏掉错误处理或者写法走样。
 */
export async function countAdmins(activeOnly = false): Promise<number> {
  let q = adminClient()
    .from("relay_users")
    .select("id", { count: "exact", head: true })
    .eq("role", "admin");
  if (activeOnly) q = q.eq("status", "active");
  const { count, error } = await q;
  if (error) throw new Error(error.message);
  return count ?? 0;
}

/** 目标账号的「角色 + 状态」里，判断「弄得没管理员」要用的那部分 */
export interface AdminTarget {
  role: Role;
  status: UserStatus;
}

/**
 * 「这次改动会不会把全站最后一个可用管理员弄没」——**纯函数**，不查库。
 *
 * 抽出来单独成函数的原因（2026-12-04）：这条判定原来是写在
 * `api/admin/users/[id]/route.ts` 里的两个 if，靠调用方各自记得
 * 「先判目标是不是可用管理员、再数可用管理员」，写完没人能单测它——
 * 而它正是「A 活跃 + B 已封禁，A 把自己降级 → 全站零可用管理员」那个漏洞所在。
 * 现在判定只有这一处，调用方（PATCH / DELETE）只管把 `activeAdmins` 查出来。
 *
 * 参数：
 *   - `target`：**改动之前**的目标账号。传改前的状态——这正是漏洞的根因：
 *     先前用改后的语义也能骗过检查。
 *   - `activeAdmins`：全站**可用**管理员数（`countAdmins(true)` 的结果），**含目标本人**。
 *   - `action`：这次要做的事，只影响返回的文案。
 *
 * 返回 null = 放行；返回字符串 = 拒绝理由（直接回给前端）。
 */
export function lastAdminGuard(
  target: AdminTarget,
  activeAdmins: number,
  action: "demote" | "delete",
): string | null {
  // 目标必须是「可用管理员」才需要保护：
  //   - 普通用户（role=user）：删/降级他都不影响管理员数量；
  //   - 已封禁的管理员：他本来就用不了后台，弄掉他也不会让可用管理员变少。
  // 这两种情况一律放行——注意这是**有意**放行的，别因为「全站只剩 1 个可用管理员」
  // 就把「删一个已封禁的管理员」也拒掉（那是另一条设计意图，见 countAdmins 注释）。
  if (target.role !== "admin" || target.status !== "active") return null;

  // 目标是可用管理员：全站可用管理员只剩他一个时，弄没他就等于没人能管后台。
  // 注意 `activeAdmins` 含目标本人，所以「只剩 1 个」= 就是他自己。
  if (activeAdmins > 1) return null;

  return action === "demote"
    ? "这是最后一个可用的管理员，不能降级；否则没人能再管理后台"
    : "这是最后一个可用的管理员，不能删除；否则没人能再管理后台";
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
    .select("id,username,role,status,session_version,created_at")
    .maybeSingle();

  if (error) {
    if (error.code === "23505") return { ok: false, reason: "exists" };
    throw new Error(error.message);
  }
  if (!data) return { ok: false, reason: "exists" };
  return { ok: true, user: toUser(data as UserRow) };
}

/** 读一个账号的当前会话版本；账号不存在返回 null（读失败照常抛） */
async function readSessionVersion(id: number): Promise<number | null> {
  const { data, error } = await adminClient()
    .from("relay_users")
    .select("session_version")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  return toSessionVersion((data as { session_version?: unknown }).session_version);
}

/**
 * 管理员重置密码。
 *
 * 密码不可逆：库里只有 scrypt 哈希，谁都查不回旧密码，管理员也只能「设一个新的」。
 * 旧密码从下一次登录起立即失效（登录是拿新哈希比对的）。
 *
 * **改密 = 踢掉所有旧会话**：同一次更新里把 session_version + 1。
 * 只换哈希的话，已经登录的设备（包括可能泄露的 Cookie）还能继续用到 7 天过期；
 * 版本一加，所有旧 Cookie 回库比对时对不上，下一秒就作废。
 */
export async function adminSetPassword(id: number, password: string): Promise<void> {
  const hash = await hashPassword(password);
  // 「读当前版本 → 写当前+1」必须带**版本条件**（乐观锁）：只按 id 更新的话，
  // 并发强制下线把版本从 5 推到 7 时，这里可能把 6 写回去，让版本号回退、
  // 某些旧会话又「复活」。条件不满足就重读重试，绝不写回旧值。
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await readSessionVersion(id);
    // 账号不存在：保留以前「静默 no-op」的行为（update 本来也不会命中）
    if (current === null) return;

    const { data, error } = await adminClient()
      .from("relay_users")
      .update({ password_hash: hash, session_version: current + 1 })
      .eq("id", id)
      .eq("session_version", current)
      .select("id");
    if (error) throw new Error(error.message);
    // 命中 = 密码和新版本一起写成功
    if (data && data.length) return;
    // 0 行 = 版本被并发改过；重读再试
  }
  throw new Error("会话版本更新冲突，请重试");
}

/**
 * 会话版本 +1：让这个账号**所有已签发的会话立即作废**。
 *
 * 用途：管理员强制下线（/api/admin/users/[id]/sessions）/
 * 用户自己「退出所有设备」（/api/auth/logout-all）。
 * 账号不存在返回 false；调用方据此回 404。
 *
 * 同样用「读 + 条件更新」的乐观锁：并发两次强制下线时，谁先写中谁生效，
 * 没写中的重读再 +1——**版本号只能往前走，不能因为并发写回旧值**。
 */
export async function bumpSessionVersion(id: number): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await readSessionVersion(id);
    if (current === null) return false;

    const { data, error } = await adminClient()
      .from("relay_users")
      .update({ session_version: current + 1 })
      .eq("id", id)
      .eq("session_version", current)
      .select("id");
    if (error) throw new Error(error.message);
    if (data && data.length) return true;
  }
  throw new Error("会话版本更新冲突，请重试");
}

/** 改角色。是否允许降级、会不会把最后一个管理员降掉，由调用方（接口层）先判断 */
export async function setUserRole(id: number, role: Role): Promise<User | null> {
  const { data, error } = await adminClient()
    .from("relay_users")
    .update({ role })
    .eq("id", id)
    .select("id,username,role,status,session_version,created_at")
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? toUser(data as UserRow) : null;
}

/**
 * 封禁 / 解封一个账号（永久，暂无期限）。
 *
 * **不改 relay_keys**：key 本身保持 active 不动，失效是靠鉴权时多查一道
 * isBanned() 实现的。这样解封之后那些 key 自动恢复能用，用户不用重新发密钥。
 *
 * 要不要允许封「最后一个管理员」，由接口层先判断——和降级、删除同一个道理。
 *
 * 【预留】以后做限时封禁：这个函数多接一个 until 参数写进 banned_until，
 * 再把 isBanned() 里加一句时间比较即可，调用方（接口 / 面板）不用改结构。
 */
export async function setUserStatus(id: number, status: UserStatus): Promise<User | null> {
  const { data, error } = await adminClient()
    .from("relay_users")
    .update({ status })
    .eq("id", id)
    .select("id,username,role,status,session_version,created_at")
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? toUser(data as UserRow) : null;
}

/**
 * 删账号。
 * 外键已经定好了后果：relay_keys 级联删；relay_usage.key_id 变 null，
 * 也就是调用记录留着，只是不再归属任何人、不会再出现在谁的个人用量里。
 *
 * 「删号后名下 key 立即失效」由 relay_keys.user_id 的 on delete cascade 保证：
 * 账号一删，那些 key 行跟着消失，鉴权查不到自然就拒了，不需要额外代码。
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
