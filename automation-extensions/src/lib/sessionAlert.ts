import { supabase, getBotId } from "./supabase";
import { broadcastSSE, broadcastCronStatus } from "./sseEmitter";

export async function createSessionAlert(botName: string, platform: string): Promise<void> {
  try {
    const botId = await getBotId(botName);

    const { data: existing } = await supabase
      .from("session_alerts")
      .select("id")
      .eq("bot_id", botId)
      .eq("status", "pending")
      .maybeSingle();

    if (!existing) {
      const { error } = await supabase.from("session_alerts").insert({
        bot_id: botId,
        platform,
        status: "pending",
      });
      if (error) console.error(`[sessionAlert] Could not store alert for ${botName}:`, error.message);
    }
  } catch (err) {
    console.error(`[sessionAlert] Failed to create alert for ${botName}:`, err);
  }

  console.warn(`[sessionAlert] ${botName} session marked expired — broadcasting session-expired`);
  broadcastSSE("session-expired", { botId: botName, platform });
  broadcastCronStatus();
}

export async function resolveSessionAlert(botName: string): Promise<void> {
  try {
    const botId = await getBotId(botName);
    await supabase
      .from("session_alerts")
      .update({ status: "resolved", resolved_at: new Date().toISOString() })
      .eq("bot_id", botId)
      .eq("status", "pending");
  } catch (err) {
    console.error(`[sessionAlert] Failed to resolve alert for ${botName}:`, err);
  }

  broadcastSSE("session-restored", { botId: botName });
  broadcastCronStatus();
}

export type LiveSessionAlert = { botId: string; platform: string };

/**
 * The session alerts the UI should show right now: a pending alert counts only
 * while the bot has no active session. Shared by the SSE snapshot and
 * GET /api/session-alert/state so every check uses the same rule. Throws on a
 * database error — callers must treat that as "unknown", never as "expired".
 */
export async function currentSessionState(): Promise<{ sessionActive: boolean; alerts: LiveSessionAlert[] }> {
  const cindyId = await getBotId("cindy");
  const [rawAlerts, cindySession] = await Promise.all([
    supabase.from("session_alerts").select("bot_id, platform").eq("bot_id", cindyId).eq("status", "pending"),
    supabase.from("bot_sessions").select("id").eq("bot_id", cindyId).eq("session_type", "li_session").eq("status", "active").limit(1).maybeSingle(),
  ]);
  if (rawAlerts.error) throw new Error(`session_alerts: ${rawAlerts.error.message}`);
  if (cindySession.error) throw new Error(`bot_sessions: ${cindySession.error.message}`);
  const sessionActive = Boolean(cindySession.data);
  const alerts = sessionActive
    ? []
    : (rawAlerts.data ?? []).slice(0, 1).map((a: any) => ({ botId: "cindy", platform: (a.platform as string) || "LinkedIn" }));
  return { sessionActive, alerts };
}
