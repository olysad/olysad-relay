import { NextRequest } from "next/server";
import { jsonError, requireApiAdmin, serverError, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { hitRateLimit } from "@/lib/ratelimit";
import { listPaybackTasks } from "@/lib/payback";

export const dynamic = "force-dynamic";

/**
 * 拒付 / 争议的待办清单（**仅管理员**）。
 *
 *   GET → { tasks: PaybackTask[], total: number, overdue: number, soon: number }
 *
 * ## 为什么要有这个接口
 *
 * 详见 lib/payback.ts 的文件头。一句话：`deadline` 早就存进库了，
 * 但没有任何入口能让人看见它。告警邮件解决「到达那一刻要通知」，
 * 这个接口解决「过几天想确认还有哪些没处理」——**两者是两条腿**。
 *
 * ## 三条计数
 *
 *   overdue —— 已经过期的（逾期判输 + 拒付费，必须最醒目）
 *   soon    —— 24 小时内到期的（还没过期但快了）
 *   total   —— 清单里一共几条
 *
 * 计数由服务端算好：前端只负责显示，不自己判时间——那样两边的「算不算紧急」
 * 迟早会对不上（时区、时钟偏差都会导致不一致）。
 *
 * ## 限流
 *
 * 10 次/分钟：要读 jsonb 并解析，比普通查询重，但后台是人在点，10 次绰绰有余。
 */
const LIST_LIMIT = 10;

/** 「快到期」的阈值：24 小时 */
const SOON_HOURS = 24;

export async function GET(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiAdmin(req);
  if (error) return error;

  const limit = hitRateLimit(`admin:payback:${user.id}`, LIST_LIMIT, 60_000);
  if (!limit.allowed) {
    return jsonError(429, `查询太频繁，${limit.resetInSeconds} 秒后再试`);
  }

  try {
    const tasks = await listPaybackTasks();
    const overdue = tasks.filter((t) => t.hoursLeft != null && t.hoursLeft < 0).length;
    const soon = tasks.filter(
      (t) => t.hoursLeft != null && t.hoursLeft >= 0 && t.hoursLeft <= SOON_HOURS,
    ).length;
    return Response.json({ tasks, total: tasks.length, overdue, soon });
  } catch (e) {
    return serverError("读取拒付待办失败", e);
  }
}
