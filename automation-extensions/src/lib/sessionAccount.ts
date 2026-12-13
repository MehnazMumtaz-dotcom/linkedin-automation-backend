// The LinkedIn member whose session the bots use — shown as the avatar in every
// bot's header. Stored in bot_sessions.extra_data.account, tied to the li_at
// hash it was read with, so a replaced session never shows the old person.
import { supabase, getBotSession } from "./supabase";
import { shortSessionHash } from "./sessionHash";
import { forgetCurrentAccount, normalizeAccountUrn } from "./accountScope";

export type AccountSource = "extension" | "inbox";

export type StoredAccount = {
  name: string;
  headline: string;
  publicIdentifier: string;
  profileUrl: string;
  pictureUrl: string;
  /** LinkedIn member URN — the stable key all per-account data is stored under. */
  viewerUrn: string;
  liAtHash: string;
  source: AccountSource;
  updatedAt: string;
};

export type AccountInput = { name?: unknown; headline?: unknown; publicIdentifier?: unknown; profileUrl?: unknown; pictureUrl?: unknown; viewerUrn?: unknown };

export type StoreResult = "saved" | "unchanged" | "mismatch" | "no-session" | "invalid";

/** Bots that run on the one shared LinkedIn session. */
export const BOTS_USING_SESSION = ["Cindy (inbox & replies)", "Scraper", "Ceevee", "Cara"];

const REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;

function cleanText(value: unknown, max: number): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

export function sessionHash(session: any): string | null {
  const h = session?.extra_data?.liAtHash;
  if (typeof h === "string" && /^[a-f0-9]{8}$/i.test(h)) return h;
  return shortSessionHash(session?.raw_cookies ?? session?.extra_data?.rawCookies ?? null);
}

export function profileUrlFor(publicIdentifier: string, fallback: string): string {
  if (publicIdentifier) return `https://www.linkedin.com/in/${encodeURIComponent(publicIdentifier)}/`;
  return /^https:\/\/(www\.)?linkedin\.com\/in\/[^/?#\s]+/i.test(fallback) ? fallback : "";
}

/** The stored account, only if it belongs to the session that is saved right now. */
export function accountForSession(session: any): Omit<StoredAccount, "liAtHash"> | null {
  const stored = session?.extra_data?.account;
  if (!stored || typeof stored.name !== "string" || !stored.name || stored.liAtHash !== sessionHash(session)) return null;
  const publicIdentifier = cleanText(stored.publicIdentifier, 100);
  return {
    name: stored.name,
    headline: cleanText(stored.headline, 300),
    publicIdentifier,
    profileUrl: profileUrlFor(publicIdentifier, cleanText(stored.profileUrl, 500)),
    pictureUrl: cleanText(stored.pictureUrl, 1000),
    viewerUrn: normalizeAccountUrn(stored.viewerUrn) ?? "",
    source: stored.source === "inbox" ? "inbox" : "extension",
    updatedAt: stored.updatedAt,
  };
}

/**
 * Save who is logged in. `browserLiAtHash` is the li_at hash of the browser the
 * details came from; when given it must match the saved session (otherwise the
 * browser is logged in to someone else). Older extensions don't send it — then
 * the details are trusted as coming from the browser that saved the session.
 */
export async function storeSessionAccount(input: AccountInput, browserLiAtHash: string | null, source: AccountSource): Promise<StoreResult> {
  const name = cleanText(input.name, 120);
  if (!name) return "invalid";
  if (browserLiAtHash !== null && !/^[a-f0-9]{8}$/i.test(browserLiAtHash)) return "invalid";
  const session = await getBotSession("cindy");
  if (!session) return "no-session";
  const currentHash = sessionHash(session);
  if (!currentHash) return "no-session";
  if (browserLiAtHash !== null && browserLiAtHash !== currentHash) return "mismatch";

  const pictureUrl = cleanText(input.pictureUrl, 1000);
  const publicIdentifier = cleanText(input.publicIdentifier, 100);
  const previous = session.extra_data?.account;
  const samePerson = previous?.liAtHash === currentHash && previous?.name === name;
  const account: StoredAccount = {
    name,
    headline: cleanText(input.headline, 300) || (samePerson ? cleanText(previous.headline, 300) : ""),
    // A vanity name from /me beats the member-id URL the inbox gives.
    publicIdentifier: publicIdentifier || (samePerson ? cleanText(previous.publicIdentifier, 100) : ""),
    profileUrl: profileUrlFor("", cleanText(input.profileUrl, 500)) || (samePerson ? cleanText(previous.profileUrl, 500) : ""),
    pictureUrl: /^https:\/\/media\.licdn\.com\//.test(pictureUrl) ? pictureUrl : (samePerson ? cleanText(previous.pictureUrl, 1000) : ""),
    viewerUrn: normalizeAccountUrn(input.viewerUrn) ?? (samePerson ? normalizeAccountUrn(previous.viewerUrn) ?? "" : ""),
    liAtHash: currentHash,
    source: samePerson && previous.source === "extension" && source === "inbox" ? "extension" : source,
    updatedAt: new Date().toISOString(),
  };

  // The inbox is read often: skip the write when nothing changed recently.
  if (samePerson && previous.headline === account.headline && previous.pictureUrl === account.pictureUrl
      && (previous.publicIdentifier ?? "") === account.publicIdentifier && (previous.profileUrl ?? "") === account.profileUrl
      && (previous.viewerUrn ?? "") === account.viewerUrn
      && Date.now() - new Date(previous.updatedAt ?? 0).getTime() < REFRESH_AFTER_MS) {
    return "unchanged";
  }

  const { error } = await supabase
    .from("bot_sessions")
    .update({ extra_data: { ...(session.extra_data ?? {}), account } })
    .eq("id", session.id);
  if (error) throw error;
  forgetCurrentAccount();
  return "saved";
}
