import { supabase, isSupabaseConfigured } from "./supabase";
import { resolveSessionAlert } from "./sessionAlert";
import { broadcastSSE } from "./sseEmitter";
import { clearFailedLinkedInSession } from "./sessionState";
import { shortSessionHash } from "./sessionHash";

const g = globalThis as any;

// LinkedIn Automation Suite — only Cindy's LinkedIn session is watched.
const BOT_SUSPENDED_FLAGS: Record<string, string[]> = {
  cindy:  ["cindy_inbox_sessionSuspended"],
};

function storedHash(session: any): string | null {
  const fromExtra = session?.extra_data?.liAtHash;
  if (typeof fromExtra === "string" && /^[a-f0-9]{8}$/i.test(fromExtra)) return fromExtra;
  return shortSessionHash(session?.raw_cookies ?? session?.extra_data?.rawCookies);
}

/** A fingerprint backfill must never look like a newly connected session. */
export function isRealSessionReplacement(payload: any): boolean {
  const next = payload?.new;
  if (!next || next.session_type !== "li_session" || next.status !== "active") return false;
  if (payload?.eventType === "INSERT") return true;
  const previous = payload?.old;
  if (!previous) return false;
  if (previous.status !== "active") return true;
  const beforeHash = storedHash(previous);
  const afterHash = storedHash(next);
  return Boolean(beforeHash && afterHash && beforeHash !== afterHash);
}

export function startSessionWatcher(): void {
  if (g.__sessionWatcherStarted) return;
  if (!isSupabaseConfigured) {
    console.warn("[sessionWatcher] Skipped — Supabase is not configured.");
    return;
  }
  g.__sessionWatcherStarted = true;

  console.log("[sessionWatcher] Starting Supabase Realtime session watcher...");

  const handleSessionChange = async (payload: any) => {
    const newSession = payload.new;
    if (!isRealSessionReplacement(payload)) return;

    const { data: bot } = await supabase
      .from("bots")
      .select("name")
      .eq("id", newSession.bot_id)
      .single();

    if (!bot) return;
    const botName: string = bot.name;
    if (!(botName in BOT_SUSPENDED_FLAGS)) return;
    const flags = BOT_SUSPENDED_FLAGS[botName];

    for (const flag of flags) g[flag] = false;
    clearFailedLinkedInSession(newSession.raw_cookies ?? newSession.extra_data?.rawCookies);
    console.log(`[sessionWatcher] ${botName} session renewed — resolving alert`);
    await resolveSessionAlert(botName);
    broadcastSSE("session-renewed", { botName, sessionType: newSession.session_type });
  };

  supabase
    .channel("bot_sessions_watch")
    .on("postgres_changes" as any, { event: "INSERT", schema: "public", table: "bot_sessions" }, handleSessionChange)
    .on("postgres_changes" as any, { event: "UPDATE", schema: "public", table: "bot_sessions" }, handleSessionChange)
    .subscribe((status: string) => {
      if (status === "SUBSCRIBED") {
        console.log("[sessionWatcher] Realtime subscription active on bot_sessions");
      }
    });
}
