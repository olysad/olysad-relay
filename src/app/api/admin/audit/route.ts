import { NextRequest } from "next/server";
import { badRequest, jsonError, requireApiAdmin, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { adminClient } from "@/lib/supabase";
import { isAuditAction, type AuditAction } from "@/lib/audit";

export const dynamic = "force-dynamic";

/**
 * 管理操作审计日志查询（仅管理员）。
 *
 *   GET /api/admin/audit?limit=50&offset=0&action=user.ban
 *     → { total: number, rows: AuditRow[] }
 *
 * 分页：
 *   - limit 默认 50，范围 1..200。**超范围钳到边界**（不是报错）：翻页脚本传大一点
 *     不该整个请求失败；但如果传了个非整数（"abc" / 1.5），说明调用方写法有问题，直接 400。
 *   - offset 默认 0，负数 / 非整数同上处理（负数钳成 0）。
 *   - 排序固定 created_at desc, id desc：同一秒内写入的多条按自增 id 兜底，
 *     保证翻页不会因为时间戳相同而出现重复 / 遗漏。
 *   - total 用 count: "exact", head: true 单独查（只回计数、不取行），
 *     并且**带同一个 action 过滤**——否则筛选后的页数会按全表算，翻出去全是空页。
 *
 * action 过滤：
 *   - 不传 / 空串 = 不过滤；
 *   - 只接受 lib/audit.ts 里 AUDIT_ACTIONS 白名单内的值，其余一律 400。
 *     不做「白名单外忽略」——静默忽略会让调用方以为筛成功了，实际拿到的是全量。
 *
 * 返回行直接是表字段（snake_case），不在这里改写字段名：
 * 前端 / 导出脚本拿到的就是库里的结构，少一层映射就少一处对不上的地方。
 */

export interface AuditRow {
  id: number;
  created_at: string;
  actor_id: number | null;
  actor_username: string | null;
  action: AuditAction;
  target_type: string | null;
  target_id: string | null;
  /** JSON 字符串；解析失败（历史数据 / 被截断）由前端自己兜 */
  detail: string | null;
  client_ip: string | null;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

/** 解析 limit：不传默认 50；非整数 400；越界钳到 1..200 */
function parseLimit(raw: string | null): number | "invalid" {
  if (raw == null || raw.trim() === "") return DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n)) return "invalid";
  return Math.min(MAX_LIMIT, Math.max(1, n));
}

/** 解析 offset：不传默认 0；非整数 400；负数钳成 0 */
function parseOffset(raw: string | null): number | "invalid" {
  if (raw == null || raw.trim() === "") return 0;
  const n = Number(raw);
  if (!Number.isInteger(n)) return "invalid";
  return Math.max(0, n);
}

export async function GET(req: NextRequest) {
  // 先判统计是否启用：没配 Supabase 时查表只会得到一个难懂的底层错误
  if (!statsEnabled()) return statsDisabled();
  const { error } = await requireApiAdmin(req);
  if (error) return error;

  const sp = req.nextUrl.searchParams;

  const limit = parseLimit(sp.get("limit"));
  if (limit === "invalid") return badRequest("limit 必须是整数（1-200）");
  const offset = parseOffset(sp.get("offset"));
  if (offset === "invalid") return badRequest("offset 必须是整数（>=0）");

  const actionRaw = sp.get("action");
  let action: AuditAction | null = null;
  if (actionRaw != null && actionRaw.trim() !== "") {
    const a = actionRaw.trim();
    if (!isAuditAction(a)) return badRequest("action 不在允许的审计动作范围内");
    action = a;
  }

  try {
    const client = adminClient();

    // 计数和取行并行：两边条件必须一致（尤其是 action），否则 total 和 rows 会对不上
    const countQuery = client
      .from("relay_audit_log")
      .select("id", { count: "exact", head: true });
    if (action) countQuery.eq("action", action);

    const rowsQuery = client
      .from("relay_audit_log")
      .select("*")
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(offset, offset + limit - 1);
    if (action) rowsQuery.eq("action", action);

    const [countRes, rowsRes] = await Promise.all([countQuery, rowsQuery]);
    if (countRes.error) throw new Error(countRes.error.message);
    if (rowsRes.error) throw new Error(rowsRes.error.message);

    // 显式逐字段映射：一是把 supabase 的 any 收窄成 AuditRow，
    // 二是顺便保证时间 / 文本都落成字符串，不把库里的原始对象直接丢给前端。
    const rows: AuditRow[] = (rowsRes.data ?? []).map((r) => ({
      id: Number(r.id),
      created_at: String(r.created_at),
      actor_id: r.actor_id == null ? null : Number(r.actor_id),
      actor_username: (r.actor_username as string | null) ?? null,
      action: String(r.action) as AuditAction,
      target_type: (r.target_type as string | null) ?? null,
      target_id: (r.target_id as string | null) ?? null,
      detail: (r.detail as string | null) ?? null,
      client_ip: (r.client_ip as string | null) ?? null,
    }));

    return Response.json({ total: countRes.count ?? 0, rows });
  } catch (e) {
    return jsonError(500, "读取审计日志失败", (e as Error).message);
  }
}
