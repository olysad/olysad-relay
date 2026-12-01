import { NextRequest } from "next/server";
import { jsonError, requireApiUser, statsDisabled } from "@/lib/apiAuth";
import { statsEnabled } from "@/lib/config";
import { KEY_LIMIT, createKey, listKeys } from "@/lib/keys";

export const dynamic = "force-dynamic";

/**
 * 我的密钥。
 *
 *   GET  → { keys, limit }（永远不含明文）
 *   POST { name? } → 201 { key, plaintext }
 *        plaintext 只在这里出现这一次，库里只有哈希，丢了只能重新发一把。
 *        超过上限 → 429
 */

export async function GET(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  try {
    const keys = await listKeys(user.id);
    return Response.json({ keys, limit: KEY_LIMIT });
  } catch (e) {
    return jsonError(500, "读取密钥失败", (e as Error).message);
  }
}

export async function POST(req: NextRequest) {
  if (!statsEnabled()) return statsDisabled();
  const { user, error } = await requireApiUser(req);
  if (error) return error;

  let name: string | null = null;
  try {
    const body = await req.json();
    name = typeof body?.name === "string" ? body.name.trim().slice(0, 60) || null : null;
  } catch {
    // 不带 body 也允许：名字只是备注，取个默认名也行
    name = null;
  }

  try {
    const result = await createKey(user.id, name);
    if (!result.ok) {
      return jsonError(429, `每个账号最多 ${KEY_LIMIT} 把密钥，请先删除不用的`);
    }
    return Response.json({ key: result.key, plaintext: result.plaintext }, { status: 201 });
  } catch (e) {
    return jsonError(500, "创建密钥失败", (e as Error).message);
  }
}
