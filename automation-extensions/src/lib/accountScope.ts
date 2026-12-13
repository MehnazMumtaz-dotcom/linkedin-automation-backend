// Per-account data. Every conversation, escalation, follow-up and Cara persona
// belongs to the LinkedIn account (member profile URN) whose session was
// connected when it was created; lists only ever show the connected account's
// rows. Rows from before account separation (account_urn NULL) stay hidden
// until LinkedIn proves they belong to the account (see claimInboxThreads).
import { supabase, getBotSession } from "./supabase";

export const SCOPED_TABLES = ["conversations", "escalations", "follow_up_records", "cara_personas", "cara_simulation_sessions"] as const;

const URN_RE = /^urn:li:fsd_profile:[A-Za-z0-9_-]+$/;

export function normalizeAccountUrn(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (URN_RE.test(v)) return v;
  if (v.startsWith("urn:li:fs_miniProfile:")) return `urn:li:fsd_profile:${v.slice("urn:li:fs_miniProfile:".length)}`;
  return null;
}

// ── Has the account_urn migration been applied? ──────────────────────────────
let ready: boolean | null = null;
let readyCheckedAt = 0;

export async function accountScopeReady(): Promise<boolean> {
  if (ready === true) return true;
  if (ready === false && Date.now() - readyCheckedAt < 60_000) return false;
  readyCheckedAt = Date.now();
  const { error } = await supabase.from("conversations").select("account_urn").limit(1);
  ready = !error;
  if (error) console.warn("[accountScope] account_urn column missing — run supabase/migrations/20261211000000_account_scope.sql");
  return ready;
}

/** Test hook. */
export function _resetAccountScopeCache(): void { ready = null; readyCheckedAt = 0; cachedUrn = null; cachedAt = 0; }

// ── Which account is connected right now? ────────────────────────────────────
let cachedUrn: { urn: string | null; hash: string | null } | null = null;
let cachedAt = 0;

/**
 * Profile URN of the connected account, from the session's stored account
 * details (filled by the extension's /me lookup or the inbox relay). null when
 * no session is saved or the account hasn't been identified yet.
 */
export async function currentAccountUrn(): Promise<string | null> {
  if (cachedUrn && Date.now() - cachedAt < 10_000) return cachedUrn.urn;
  const session = await getBotSession("cindy");
  const account = session?.extra_data?.account;
  const urn = normalizeAccountUrn(account?.viewerUrn);
  cachedUrn = { urn, hash: account?.liAtHash ?? null };
  cachedAt = Date.now();
  return urn;
}

export function forgetCurrentAccount(): void { cachedUrn = null; cachedAt = 0; }

export type Scope =
  | { mode: "account"; urn: string }   // filter rows to this account
  | { mode: "none" };                   // nothing can be shown (unknown account or migration missing)

/** What to tell the user when per-account data can't be used yet. */
export function scopeMessage(reason: "migration-missing" | "account-unknown" | undefined): string {
  return reason === "migration-missing"
    ? "Per-account data needs a one-time database update: run supabase/migrations/20261211000000_account_scope.sql in the Supabase SQL editor."
    : "The connected LinkedIn account isn't identified yet — open Cindy's inbox once (or reload the LinkedIn Session Manager extension), then try again.";
}

/** How list queries should be filtered right now. */
export async function listScope(): Promise<Scope & { reason?: "migration-missing" | "account-unknown" }> {
  if (!(await accountScopeReady())) return { mode: "none", reason: "migration-missing" };
  const urn = await currentAccountUrn();
  return urn ? { mode: "account", urn } : { mode: "none", reason: "account-unknown" };
}

/** Value to store in account_urn for a new row, or {} when the column isn't there yet. */
export async function ownerFields(explicitUrn?: string | null): Promise<{ account_urn?: string }> {
  if (!(await accountScopeReady())) return {};
  const urn = normalizeAccountUrn(explicitUrn) ?? (await currentAccountUrn());
  return urn ? { account_urn: urn } : {};
}

/** Thread id shared by both LinkedIn URN forms of a 1:1 conversation. */
export function threadKey(urn: string): string | null {
  const conv = urn.match(/^urn:li:msg_conversation:\(urn:li:fsd_profile:[A-Za-z0-9_-]+,([^)]+)\)$/);
  if (conv) return conv[1];
  const legacy = urn.match(/^urn:li:messagingThread:(.+)$/);
  return legacy ? legacy[1] : null;
}

/**
 * Give unowned (pre-separation) rows to `accountUrn` when their LinkedIn thread
 * is in that account's own inbox — LinkedIn only lists an account's own
 * conversations, so this is proof of ownership. Escalations and follow-ups
 * follow their conversation.
 */
export async function claimInboxThreads(accountUrn: string, conversationUrns: string[]): Promise<number> {
  const owner = normalizeAccountUrn(accountUrn);
  if (!owner || !conversationUrns.length || !(await accountScopeReady())) return 0;
  const keys = new Set(conversationUrns.map(threadKey).filter((k): k is string => Boolean(k)));
  if (!keys.size) return 0;

  const { data: unowned, error } = await supabase
    .from("conversations").select("id, external_conversation_id").is("account_urn", null).limit(1000);
  if (error || !unowned?.length) return 0;
  const mine = unowned.filter((c: any) => { const k = threadKey(String(c.external_conversation_id ?? "")); return k !== null && keys.has(k); });
  if (!mine.length) return 0;
  const ids = mine.map((c: any) => c.id);
  const urns = mine.map((c: any) => c.external_conversation_id);
  await supabase.from("conversations").update({ account_urn: owner }).in("id", ids).is("account_urn", null);
  await supabase.from("escalations").update({ account_urn: owner }).in("conversation_id", ids).is("account_urn", null);
  await supabase.from("follow_up_records").update({ account_urn: owner }).in("user_id", urns).is("account_urn", null);
  console.info(`[accountScope] ${mine.length} earlier conversation(s) matched this account's inbox and were assigned to it`);
  return mine.length;
}
