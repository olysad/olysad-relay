import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { SUPABASE_SERVICE_KEY, SUPABASE_URL } from "./config";

let cached: SupabaseClient | null = null;

/**
 * 用 service role key 创建客户端，仅有服务端能拿到。
 * 这个 key 绕过 RLS，绝不能出现在客户端代码里。
 */
export function adminClient(): SupabaseClient {
  if (!cached) {
    cached = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return cached;
}
