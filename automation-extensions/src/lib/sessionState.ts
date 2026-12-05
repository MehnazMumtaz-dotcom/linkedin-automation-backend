import { getBotId, supabase } from "./supabase";
import { createSessionAlert } from "./sessionAlert";
import { shortSessionHash } from "./sessionHash";

const g = globalThis as typeof globalThis & { __cindyFailedLiAtHash?: string | null };

export function rememberFailedLinkedInSession(rawCookies: string | null | undefined): void {
  g.__cindyFailedLiAtHash = shortSessionHash(rawCookies);
}

export function rememberFailedLinkedInSessionHash(hash: unknown): void {
  g.__cindyFailedLiAtHash = typeof hash === "string" && /^[a-f0-9]{8}$/i.test(hash) ? hash : null;
}

export function clearFailedLinkedInSession(nextRawCookies?: string | null): void {
  const nextHash = shortSessionHash(nextRawCookies);
  if (!nextHash || g.__cindyFailedLiAtHash !== nextHash) g.__cindyFailedLiAtHash = null;
}

export function isKnownFailedLinkedInSession(rawCookies: string | null | undefined): boolean {
  const current = shortSessionHash(rawCookies);
  return Boolean(current && g.__cindyFailedLiAtHash && current === g.__cindyFailedLiAtHash);
}

/** The one canonical response to a confirmed LinkedIn authentication rejection. */
export async function expireCindyLinkedInSession(rawCookies: string | null | undefined): Promise<void> {
  if (rawCookies) rememberFailedLinkedInSession(rawCookies);
  try {
    const botId = await getBotId("cindy");
    await supabase
      .from("bot_sessions")
      .update({ status: "expired" })
      .eq("bot_id", botId)
      .eq("session_type", "li_session")
      .eq("status", "active");
  } finally {
    await createSessionAlert("cindy", "LinkedIn");
  }
}
