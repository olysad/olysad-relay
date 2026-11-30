import { relayTarget, statsEnabled } from "@/lib/config";

export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json({
    ok: true,
    target: relayTarget(),
    stats: statsEnabled() ? "enabled" : "disabled",
    time: new Date().toISOString(),
  });
}
