import { Router, Request as ExRequest, Response as ExResponse } from "express";
import OpenAI from "openai";
import { randomUUID, randomBytes } from "crypto";
import { supabase, getBotId, getKnowledgeBase, findOrCreateEscalation, getOrCreateConversation, appendMessage, markMessageProcessed, isMessageProcessed, getBotSettings, mergeBotSettings, getCronIntervals } from "../lib/supabase";
import { planReply, type MessagePart } from "../lib/approval";
import { applyFollowUpSent, dueFollowUps, markFollowUpsReplied, markReadRepliesReplied, shouldStartFollowUp, startFollowUpChain } from "../lib/followUps";
import { extractJsessionId, parseCookieString, getLinkedInCookies } from "../lib/linkedin";
import { broadcastCronStatus, broadcastSSE } from "../lib/sseEmitter";
import { buildStableLinkedInHeaders, getSessionFingerprint } from "../lib/fingerprint";
import { expireCindyLinkedInSession, isKnownFailedLinkedInSession, rememberFailedLinkedInSessionHash } from "../lib/sessionState";
import { writeLinkedInAudit } from "../lib/linkedinAudit";
import { inboxConversationUrns, inboxViewerAccount, parseUnread } from "../lib/cindyInbox";
import { storeSessionAccount } from "../lib/sessionAccount";
import { claimInboxThreads, currentAccountUrn, listScope, normalizeAccountUrn } from "../lib/accountScope";
import { inTurn, triageUnread } from "../lib/triage";
import { requireApiKey } from "../middleware/auth";

const router = Router();

const serverLinkedInAllowed = (): boolean => process.env.ALLOW_SERVER_LINKEDIN === "true";
const pythonCindyEnabled = (): boolean => process.env.CINDY_ENGINE === "python";
// The extension's alarm runs no more frequently than every five minutes. Keep
// a small grace window so an active relay cannot briefly make the Python engine
// eligible between normal alarm ticks.
const RELAY_HEARTBEAT_MAX_AGE_MS = 7 * 60 * 1000;

function relayActive(): boolean {
  const last = (globalThis as any).cindy_relay_lastHeartbeat as number | undefined;
  return typeof last === "number" && Date.now() - last < RELAY_HEARTBEAT_MAX_AGE_MS;
}

// ── Extension-relay cron state ────────────────────────────────────────────────
// The Activity Log, "Replies Sent" counter and Last Check on the Cron tab used
// to come only from the Python engine, so with the extension engine they were
// always empty and the cron looked dead. The relay now records them here.
type RelayLogType = "info" | "success" | "error" | "warning";
type RelayLogEntry = { time: string; message: string; type: RelayLogType };
const RELAY_LOG_LIMIT = 100;
// Safety caps per run, so a big backlog of old unread threads is answered
// gradually instead of in one burst that LinkedIn could flag as spam.
const MAX_REPLIES_PER_RUN = Math.max(1, Number(process.env.CINDY_MAX_REPLIES_PER_RUN) || 5);
const MAX_FOLLOWUPS_PER_RUN = Math.max(1, Number(process.env.CINDY_MAX_FOLLOWUPS_PER_RUN) || 5);

function relayGlobals(): { cindy_relay_logs: RelayLogEntry[]; cindy_relay_sentCount: number; [key: string]: any } {
  const g = globalThis as any;
  if (!Array.isArray(g.cindy_relay_logs)) g.cindy_relay_logs = [];
  if (typeof g.cindy_relay_sentCount !== "number") g.cindy_relay_sentCount = 0;
  return g;
}

export function relayLog(message: string, type: RelayLogType = "info"): void {
  const logs = relayGlobals().cindy_relay_logs;
  logs.push({ time: new Date().toISOString(), message: String(message).slice(0, 300), type });
  if (logs.length > RELAY_LOG_LIMIT) logs.splice(0, logs.length - RELAY_LOG_LIMIT);
}

/** Cron on/off is stored in bot_settings so it survives a backend restart. */
async function loadRelayCronEnabled(): Promise<boolean> {
  const g = relayGlobals();
  if (typeof g.cindy_relay_cron_enabled === "boolean") return g.cindy_relay_cron_enabled;
  try {
    const settings = await getBotSettings("cindy");
    g.cindy_relay_cron_enabled = settings?.cindy_relay_cron?.enabled === true;
  } catch {
    return false; // DB unreachable — try again on the next call
  }
  return g.cindy_relay_cron_enabled;
}

async function saveRelayCronEnabled(enabled: boolean): Promise<void> {
  relayGlobals().cindy_relay_cron_enabled = enabled;
  await mergeBotSettings("cindy", { cindy_relay_cron: { enabled, updatedAt: new Date().toISOString() } });
}

async function cronIntervalSeconds(): Promise<number> {
  try {
    const stored = await getCronIntervals();
    return Math.max(300, Number(stored?.cindy) || 300);
  } catch {
    return 300;
  }
}

// ─── Python backend base URL ──────────────────────────────────────────────────
function getPythonBase(): string {
  return process.env.PYTHON_BACKEND_URL || "http://127.0.0.1:8000";
}

/** Never run a raw Node LinkedIn request alongside the Playwright cron tick. */
async function pythonTickRunning(): Promise<boolean> {
  try {
    const response = await fetch(`${getPythonBase()}/cindy/inbox/cron`, {
      headers: { "ngrok-skip-browser-warning": "true" },
      signal: AbortSignal.timeout(3000),
    });
    const status = await response.json() as { tickRunning?: unknown };
    return status.tickRunning === true;
  } catch {
    // Do not block the existing UI path when Python is offline; its normal
    // backend-unreachable handling remains responsible for that case.
    return false;
  }
}

// ─── Startup: sync Cindy's Python-side cron state into Node.js globals ────────
// Without this, SSE broadcasts "Cindy running=false" until the first GET poll.
setTimeout(async () => {
  if (!pythonCindyEnabled()) {
    if (await loadRelayCronEnabled()) broadcastCronStatus();
    return;
  }
  try {
    const r = await fetch(`${getPythonBase()}/cindy/inbox/cron`, {
      headers: { "ngrok-skip-browser-warning": "true" },
      signal: AbortSignal.timeout(5000),
    });
    const data = await r.json() as any;
    const g = globalThis as any;
    g.cindy_inbox_running = !!data.running;
    g.cindy_inbox_sessionSuspended = !!data.sessionSuspended;
    g.cindy_inbox_lastRun = data.lastRun ?? null;
    if (data.running) {
      broadcastCronStatus();
      console.log(`[cindy-cron-proxy] startup sync: running=${data.running}, interval=${data.intervalSeconds}s`);
    }
  } catch {
    // Python backend may not be up yet — first GET poll will sync it
  }
}, 3000);

const LINKEDIN_VIEWER_URL = "https://www.linkedin.com/voyager/api/me";
const LINKEDIN_INBOX_API_BASE = "https://www.linkedin.com/voyager/api/voyagerMessagingGraphQL/graphql";
const LINKEDIN_INBOX_QUERY_ID = "messengerConversations.0d5e6781bbee71c3e51c8843c6519f48";

// "forbidden" = HTTP 403. LinkedIn returns it for CSRF/JSESSIONID mismatches and
// rate limiting as well as for dead sessions, so it must NOT expire the stored
// session on its own (that is what made the inbox go blank after a good login).
type CindyFetchFailure = "network" | "authentication" | "forbidden" | "unexpected_response";
type CindyFetchResult =
  | { response: Response; failure?: never; networkCode?: never }
  | { response: null; failure: CindyFetchFailure; networkCode?: string };

type ViewerLookupFailure = CindyFetchFailure | "upstream_http" | "invalid_response";
type ViewerLookupResult =
  | { profileUrn: string; failure?: never; networkCode?: never; httpStatus?: never }
  | { profileUrn: null; failure: ViewerLookupFailure; networkCode?: string; httpStatus?: number };

function buildInboxUrl(profileUrn: string): string {
  return `${LINKEDIN_INBOX_API_BASE}?queryId=${LINKEDIN_INBOX_QUERY_ID}&variables=(mailboxUrn:${encodeURIComponent(profileUrn)})`;
}

// ── Human-like LinkedIn header helpers ───────────────────────────────────────

async function buildLinkedInHeaders(cookieString: string, csrfToken: string, accept = "application/graphql") {
  const fingerprint = await getSessionFingerprint(cookieString);
  return buildStableLinkedInHeaders(
    cookieString,
    csrfToken,
    fingerprint,
    accept,
    "https://www.linkedin.com/messaging/",
  );
}

async function buildSendHeaders(cookieString: string, csrfToken: string) {
  const headers = await buildLinkedInHeaders(cookieString, csrfToken, "application/json");
  headers["Content-Type"] = "text/plain;charset=UTF-8";
  headers["x-li-sync"] = "=true";
  headers.origin = "https://www.linkedin.com";
  return headers;
}

function humanDelay(min = 500, max = 2500): Promise<void> {
  return new Promise((r) => setTimeout(r, Math.floor(Math.random() * (max - min + 1)) + min));
}

const CINDY_AUTH_PATHS = ["/login", "/authwall", "/checkpoint", "/challenge", "/platform-change", "/uas/"];
function isCindyAuthUrl(url: string): boolean {
  return CINDY_AUTH_PATHS.some(p => url.includes(p));
}

function getSafeNetworkCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const err = error as { code?: unknown; cause?: { code?: unknown } };
  const code = err.cause?.code ?? err.code;
  return typeof code === "string" && /^[A-Z0-9_-]{1,64}$/i.test(code) ? code : undefined;
}

function networkFailure(error: unknown): CindyFetchResult {
  const networkCode = getSafeNetworkCode(error);
  console.warn("[cindy][inbox] LinkedIn transport failure", { code: networkCode ?? "unknown" });
  return { response: null, failure: "network", networkCode };
}

/**
 * True when LinkedIn answers with Set-Cookie that deletes li_at — its way of
 * saying "this session is logged out/expired". It does that on a 302 back to
 * the same URL, so following the redirect loops until fetch gives up with
 * "redirect count exceeded" — which used to be reported as a NETWORK error, so
 * the UI showed an empty inbox instead of "session expired".
 */
export function linkedInDeletedSession(res: Response): boolean {
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  return cookies.some((c) => /^li_at=/i.test(c.trim()) && /(delete me|max-age=0|expires=thu, 01[- ]jan[- ]1970)/i.test(c));
}

function isRedirectLoop(error: unknown): boolean {
  const cause = (error as { cause?: { message?: unknown } })?.cause;
  return typeof cause?.message === "string" && /redirect count exceeded/i.test(cause.message);
}

/** A createMessage POST must never be followed/replayed after a redirect. */
export function mayFollowLinkedInRedirect(method: string | undefined): boolean {
  return (method ?? "GET").toUpperCase() === "GET";
}

async function safeFetch(
  url: string,
  options: RequestInit = {},
  caller = "unknown",
  rawCookies = "",
): Promise<CindyFetchResult> {
  const method = (options.method ?? "GET").toUpperCase();
  try {
    const res = await fetch(url, { ...options, redirect: "manual", signal: AbortSignal.timeout(45000) });
    const liAtDeleted = linkedInDeletedSession(res);
    const authRedirect = isCindyAuthUrl(res.headers.get("location") || "");
    void writeLinkedInAudit({ client: "node", caller, method, url, status: res.status, liAtDeleted, authRedirect, rawCookies });
    if (res.status >= 300 && res.status < 400) {
      if (liAtDeleted || authRedirect) {
        console.warn("[cindy][inbox] LinkedIn invalidated the session (li_at deleted / auth redirect)");
        return { response: null, failure: "authentication" };
      }
      if (!mayFollowLinkedInRedirect(method)) return { response: res };
      await new Promise(r => setTimeout(r, Math.floor(Math.random() * 1500) + 800));
      try {
        const retry = await fetch(url, { ...options, redirect: "follow", signal: AbortSignal.timeout(45000) });
        const finalUrl = retry.url || "";
        void writeLinkedInAudit({
          client: "node", caller, method, url, status: retry.status,
          liAtDeleted: linkedInDeletedSession(retry), authRedirect: isCindyAuthUrl(finalUrl), rawCookies,
        });
        if (isCindyAuthUrl(finalUrl) || retry.status === 401) {
          return { response: null, failure: "authentication" };
        }
        if (retry.status === 403) return { response: null, failure: "forbidden" };
        const ct = retry.headers.get("content-type") || "";
        if (retry.ok && !ct.includes("json") && !ct.includes("graphql")) {
          return { response: null, failure: "unexpected_response" };
        }
        return { response: retry };
      } catch (error) {
        // An endless redirect means LinkedIn keeps rejecting the cookies.
        if (isRedirectLoop(error)) return { response: null, failure: "authentication" };
        return networkFailure(error);
      }
    }
    if (res.status === 401) {
      return { response: null, failure: "authentication" };
    }
    if (res.status === 403) return { response: null, failure: "forbidden" };
    return { response: res };
  } catch (error) {
    void writeLinkedInAudit({ client: "node", caller, method, url, status: null, liAtDeleted: false, authRedirect: false, rawCookies });
    return networkFailure(error);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function normalizeProfileUrn(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.startsWith("urn:li:fsd_profile:")) return value;
  if (value.startsWith("urn:li:fs_miniProfile:")) {
    return `urn:li:fsd_profile:${value.slice("urn:li:fs_miniProfile:".length)}`;
  }
  if (value.startsWith("urn:li:fs_profile:")) {
    return `urn:li:fsd_profile:${value.slice("urn:li:fs_profile:".length)}`;
  }
  return null;
}

function profileUrnFromViewerPayload(payload: unknown): string | null {
  const root = asRecord(payload);
  const firstData = asRecord(root?.data);
  const secondData = asRecord(firstData?.data);
  const candidates = [root, firstData, secondData].filter((candidate): candidate is Record<string, unknown> => !!candidate);

  for (const candidate of candidates) {
    const miniProfile = asRecord(candidate.miniProfile);
    const profile = asRecord(candidate.profile);
    for (const urn of [
      candidate.profileUrn,
      candidate.entityUrn,
      miniProfile?.profileUrn,
      miniProfile?.entityUrn,
      profile?.profileUrn,
      profile?.entityUrn,
    ]) {
      const normalized = normalizeProfileUrn(urn);
      if (normalized) return normalized;
    }
  }

  for (const candidate of candidates) {
    const miniProfile = asRecord(candidate.miniProfile);
    const profile = asRecord(candidate.profile);
    for (const id of [candidate.plainId, candidate.id, miniProfile?.plainId, miniProfile?.id, profile?.plainId, profile?.id]) {
      if (typeof id === "string" && /^[A-Za-z0-9_-]{4,128}$/.test(id)) {
        return `urn:li:fsd_profile:${id}`;
      }
    }
  }

  return null;
}

async function resolveAuthenticatedViewer(cookieString: string, csrfToken: string, caller: string): Promise<ViewerLookupResult> {
  const viewerResult = await safeFetch(LINKEDIN_VIEWER_URL, {
    headers: await buildLinkedInHeaders(cookieString, csrfToken, "application/json"),
  }, caller, cookieString);
  if (!viewerResult.response) {
    return { profileUrn: null, failure: viewerResult.failure, networkCode: viewerResult.networkCode };
  }
  if (!viewerResult.response.ok) {
    return { profileUrn: null, failure: "upstream_http", httpStatus: viewerResult.response.status };
  }

  try {
    const profileUrn = profileUrnFromViewerPayload(await viewerResult.response.json());
    return profileUrn
      ? { profileUrn }
      : { profileUrn: null, failure: "invalid_response" };
  } catch {
    return { profileUrn: null, failure: "invalid_response" };
  }
}

function inboxPaginationAvailability(collection: Record<string, unknown>): { available: boolean; mechanism: "next_link" | "sync_token" | "none" } {
  const paging = asRecord(collection.paging);
  const hasNextLink = Array.isArray(paging?.links) && paging.links.some((link) => {
    const record = asRecord(link);
    return record?.rel === "next" && typeof record.href === "string";
  });
  if (hasNextLink) return { available: true, mechanism: "next_link" };

  const metadata = asRecord(collection.metadata);
  const syncToken = collection.syncToken ?? metadata?.syncToken;
  if (typeof syncToken === "string" && syncToken.length > 0) {
    return { available: true, mechanism: "sync_token" };
  }
  return { available: false, mechanism: "none" };
}

async function getKnowledgeContext(entries?: any[]): Promise<string> {
  try {
    entries = entries ?? await getKnowledgeBase("cindy");
    if (!entries.length) return "";
    return "\n\nCOMPANY KNOWLEDGE BASE:\n" + entries.map((e: any) => `[${e.type.toUpperCase()}] ${e.title}:\n${e.content}`).join("\n\n");
  } catch { return ""; }
}

async function createEscalation(params: { conversationId: string; senderName: string; lastMessage: string; reason: string }): Promise<void> {
  // The reply is generated before it is sent (and before /relay/sent stores
  // the conversation), so make sure the conversation row exists first —
  // otherwise the escalation was saved with conversation_id = null and the
  // Escalations tab could not link it to the chat.
  const conversationId = await getOrCreateConversation("cindy", params.conversationId, "", params.senderName || "Unknown");
  // Keep the questions already waiting, so a newer one does not replace them.
  const { data: open } = await supabase.from("escalations").select("last_message")
    .eq("conversation_id", conversationId).in("status", ["pending", "reminded"])
    .order("created_at", { ascending: false }).limit(1);
  const lines = `${open?.[0]?.last_message ?? ""}\n${params.lastMessage}`.split("\n").filter((line) => line.trim());
  await findOrCreateEscalation("cindy", params.conversationId, {
    platform: "LinkedIn",
    senderName: params.senderName,
    lastMessage: [...new Set(lines)].join("\n"),
    reason: params.reason,
  });
}

type SendLinkedInMessageResult = { sent: boolean; authenticationFailure: boolean };

async function sendLinkedInMessage(
  cookieString: string,
  csrfToken: string,
  viewerProfileUrn: string,
  conversationUrn: string,
  replyText: string
): Promise<SendLinkedInMessageResult> {
  const fullConversationUrn = conversationUrn.startsWith("urn:li:msg_conversation:")
    ? conversationUrn
    : `urn:li:msg_conversation:(${viewerProfileUrn},${conversationUrn.replace("urn:li:messagingThread:", "")})`;
  const sendBody = JSON.stringify({
    message: { body: { attributes: [], text: replyText }, renderContentUnions: [], conversationUrn: fullConversationUrn, originToken: randomUUID() },
    mailboxUrn: viewerProfileUrn,
    trackingId: randomBytes(16).toString("binary"),
    dedupeByClientGeneratedToken: false,
  });
  const sendResult = await safeFetch(
    "https://www.linkedin.com/voyager/api/voyagerMessagingDashMessengerMessages?action=createMessage",
    { method: "POST", headers: await buildSendHeaders(cookieString, csrfToken), body: sendBody },
    "send",
    cookieString,
  );
  return {
    sent: !!sendResult.response?.ok,
    authenticationFailure: sendResult.failure === "authentication",
  };
}

/** Decides what to answer and what to hand over, using the AI for ordinary messages. */
export async function planCindyReply(parts: MessagePart[], senderName: string) {
  const openaiKey = process.env.OPENAI_API_KEY;
  if (!openaiKey) throw new Error("OPENAI_API_KEY not configured.");
  const knowledge = await getKnowledgeBase("cindy");
  const knowledgeCtx = await getKnowledgeContext(knowledge);
  const systemPrompt =
    "You are Cindy, a professional LinkedIn assistant for Ammar Sharif at SparkoSol. Reply briefly, warmly and professionally. Keep replies under 3 sentences. No emojis.\n\n"
    + knowledgeCtx
    + "\n\n--- ESCALATION RULES (READ CAREFULLY) ---\n"
    + "RULE 1 — SOCIAL CHAT: For greetings, small talk, pleasantries, or clearly personal/casual questions — respond naturally WITHOUT ##ESCALATE##.\n\n"
    + "RULE 1B — GENERAL INTEREST: If they say they are still interested, ask to know more or for more details, ask what the service does or how to get started, answer from the Knowledge Base (what the platform does, and that they start by connecting their LinkedIn account) and ask what they would like to know. Do NOT use ##ESCALATE## and do not promise that the team will follow up.\n\n"
    + "RULE 2 — KB SAYS ESCALATE: If a Knowledge Base entry for the topic says anything like 'Send Notification for Human Approval', 'notify', 'escalate', 'human review', or 'get back to you' — you MUST include ##ESCALATE## at the end: \"<your warm reply> ##ESCALATE## <short reason>\"\n\n"
    + "RULE 3 — SPECIFIC UNKNOWN REQUEST: Only when they ask for a specific fact, commitment or action that the Knowledge Base does not contain (a meeting or demo, a guarantee, a custom feature, a deadline) — reply: \"Let me confirm this for you — our team will follow up shortly. ##ESCALATE## <short reason>\"\n\n"
    + "RULE 4 — KNOWN, NO ESCALATION: For business questions the Knowledge Base answers completely (no escalation instruction) — answer using KB content, no ##ESCALATE## needed.\n\n"
    + "IMPORTANT: ##ESCALATE## is stripped before sending — the prospect never sees it. Escalate only when rule 2 or rule 3 clearly applies.";

  const plan = await planReply(parts, knowledge, async (text) => {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${openaiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 220, messages: [{ role: "system", content: systemPrompt }, { role: "user", content: text.includes("\n")
        ? `Write one reply that answers all of these LinkedIn messages from ${senderName}:\n${text}`
        : `Reply to this LinkedIn message from ${senderName}: ${text}` }] }),
    });
    const data = await response.json() as any;
    const answer = data.choices?.[0]?.message?.content?.trim() as string | undefined;
    // Sending a filler reply would be worse than trying again on the next run.
    if (!response.ok || !answer) throw new Error(`OpenAI gave no reply (HTTP ${response.status})`);
    return answer;
  });
  return { ...plan, reply: plan.reply.replace(/"/g, "'").replace(/\n/g, " ").replace(/\r/g, "") };
}

/** Well-formed {messageId, text} entries of a request body. */
function messageParts(value: unknown): MessagePart[] {
  return (Array.isArray(value) ? value : [])
    .filter((part: any) => typeof part?.messageId === "string" && typeof part?.text === "string" && part.text.trim());
}

const joinText = (parts: MessagePart[]): string => parts.map((part) => part.text).join("\n");

// ── Routes ────────────────────────────────────────────────────────────────────

// GET /api/cindy — list profiles
router.get("/", async (req: ExRequest, res: ExResponse): Promise<void> => {
  try {
    const cookieString = await getLinkedInCookies(req);
    if (!cookieString) { res.status(401).json({ error: "Not authenticated." }); return; }
    const { data: profiles } = await supabase.from("profiles").select("*").order("last_updated", { ascending: false });
    res.json({ success: true, profiles: profiles ?? [] });
  } catch (err) { if (!res.headersSent && !res.destroyed) res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" }); }
});

// POST /api/cindy/generate — generate AI reply (UI-triggered, stays in Node.js)
router.post("/generate", async (req: ExRequest, res: ExResponse): Promise<void> => {
  try {
    const cookieString = await getLinkedInCookies(req);
    if (!cookieString) { res.status(401).json({ error: "Not authenticated." }); return; }

    const { profile, prospectMessage } = req.body;
    if (!profile) { res.status(400).json({ error: "Profile data is required." }); return; }
    if (!prospectMessage) { res.status(400).json({ error: "Prospect message is required." }); return; }

    const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    const knowledgeContext = await getKnowledgeContext();

    const prompt = `You are Cindy, professional Customer Service and Sales Support Bot for Devs Colab.\n\n${knowledgeContext}\n\nProspect Message: "${prospectMessage}"\nProfile: ${profile.name} - ${profile.headline || "N/A"}\n\nRULES:\n- SOCIAL CHAT: For greetings, small talk, pleasantries, casual questions — respond naturally. Set needsEscalation false.\n- KB ESCALATION: If a Knowledge Base entry for the topic says 'Send Notification for Human Approval', 'notify', 'escalate', or 'human review' — set needsEscalation true with the reason.\n- UNKNOWN BUSINESS QUESTION: For business questions (pricing, services, discounts, technical details) NOT in the Knowledge Base at all — set needsEscalation true.\n- KNOWN, NO ESCALATION: For business questions the KB fully answers (with no escalation instruction) — answer from KB content, set needsEscalation false.\n- Never invent prices, commitments, or technical details.\n\nReturn JSON: { "reply": "...", "needsEscalation": false, "escalationReason": "" }`;

    const completion = await openai.chat.completions.create({ model: "gpt-4o-mini", messages: [{ role: "system", content: prompt }], response_format: { type: "json_object" }, temperature: 0.7, max_tokens: 700 });
    const data = JSON.parse(completion.choices[0]?.message?.content || "{}");
    res.json({ success: true, reply: data.reply, needsEscalation: data.needsEscalation === true, escalationReason: data.escalationReason || "" });
  } catch (err) { if (!res.headersSent && !res.destroyed) res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" }); }
});

// GET /api/cindy/inbox — fetch unread conversations (Node.js, used by UI)
router.get("/inbox", async (req: ExRequest, res: ExResponse): Promise<void> => {
  try {
    if (!serverLinkedInAllowed()) {
      res.status(409).json({ error: "LinkedIn inbox access is provided by the Chrome extension relay. Keep the extension enabled in this browser." });
      return;
    }
    const cookieString = await getLinkedInCookies(req);
    if (!cookieString) { res.status(401).json({ error: "Not authenticated." }); return; }
    if (isKnownFailedLinkedInSession(cookieString)) {
      res.status(401).json({ error: "Reconnect LinkedIn before making another server request." });
      return;
    }
    if (await pythonTickRunning()) {
      res.status(409).json({ error: "Cindy is checking the inbox. Try again once the current tick finishes." });
      return;
    }

    const csrfToken = extractJsessionId(cookieString) || "";
    if (!csrfToken) { res.status(400).json({ error: "Could not extract JSESSIONID from cookies." }); return; }

    const viewer = await resolveAuthenticatedViewer(cookieString, csrfToken, "inbox-get-viewer");
    if (!viewer.profileUrn) {
      if (viewer.failure === "authentication") {
        await expireCindyLinkedInSession(cookieString);
        res.status(401).json({ error: "LinkedIn rejected the saved session." });
      } else if (viewer.failure === "network") {
        res.status(503).json({ error: "Unable to reach LinkedIn. The saved session was not changed." });
      } else if (viewer.failure === "forbidden") {
        res.status(502).json({ error: "LinkedIn refused the request (403). The session was kept — refresh it from the extension (Replace in DB) if this keeps happening." });
      } else {
        res.status(502).json({ error: "Could not determine the authenticated LinkedIn account." });
      }
      return;
    }

    console.info("[cindy][inbox] Authenticated viewer resolved");
    const inboxFetch = await safeFetch(buildInboxUrl(viewer.profileUrn), { headers: await buildLinkedInHeaders(cookieString, csrfToken) }, "inbox-get", cookieString);
    if (!inboxFetch.response) {
      if (inboxFetch.failure === "network") {
        res.status(503).json({ error: "Unable to reach LinkedIn. The saved session was not changed." });
        return;
      }
      if (inboxFetch.failure === "authentication") {
        await expireCindyLinkedInSession(cookieString);
        res.status(401).json({ error: "LinkedIn rejected the saved session." });
        return;
      }
      if (inboxFetch.failure === "forbidden") {
        res.status(502).json({ error: "LinkedIn refused the inbox request (403). The session was kept — refresh it from the extension (Replace in DB) if this keeps happening." });
        return;
      }
      res.status(502).json({ error: "LinkedIn returned an unexpected inbox response." });
      return;
    }

    const apiRes = inboxFetch.response;
    if (!apiRes.ok) { res.status(apiRes.status === 401 ? 401 : 502).json({ error: `LinkedIn API returned ${apiRes.status}` }); return; }

    let data: unknown;
    try {
      data = await apiRes.json();
    } catch {
      res.status(502).json({ error: "LinkedIn returned an unreadable inbox response." });
      return;
    }

    const parsedUnread = parseUnread(data, viewer.profileUrn);
    console.info("[cindy][inbox] Structural summary", parsedUnread.summary);
    res.json({ success: true, unread: parsedUnread.unread, awaitingReply: parsedUnread.awaitingReply, totalFetched: parsedUnread.unread.length, checkedAt: new Date().toISOString(), summary: parsedUnread.summary });
    return;

    const root = asRecord(data);
    const responseData = asRecord(root?.data);
    if (Array.isArray(root?.errors) || Array.isArray(responseData?.errors)) {
      res.status(502).json({ error: "LinkedIn returned an inbox query error." });
      return;
    }

    const maybeCollection = asRecord(responseData?.messengerConversationsBySyncToken ?? root?.messengerConversationsBySyncToken);
    if (!maybeCollection || !Array.isArray(maybeCollection?.elements)) {
      res.status(502).json({ error: "LinkedIn returned an unexpected inbox response." });
      return;
    }

    const collection = maybeCollection as Record<string, any>;
    const elements = collection.elements as any[];
    const pagination = inboxPaginationAvailability(collection);
    const excluded = {
      invalidConversation: 0,
      notUnreadOrRead: 0,
      missingLatestMessage: 0,
      ownLatestMessage: 0,
      emptyLatestMessage: 0,
    };
    let unreadConversationCount = 0;
    const unread = elements.map((value: any) => {
      const conv: any = asRecord(value);
      if (!conv) {
        excluded.invalidConversation += 1;
        return null;
      }
      // A conversation is unread when LinkedIn says read === false OR it has an
      // unread counter. The old check required BOTH unreadCount > 0 and read !== true,
      // so threads marked "unread" manually (unreadCount 0, read false) and
      // payloads without unreadCount were silently dropped.
      const unreadCount = Number(conv.unreadCount ?? 0);
      const isUnread = conv.read === false || unreadCount > 0;
      if (!isUnread) {
        excluded.notUnreadOrRead += 1;
        return null;
      }
      unreadConversationCount += 1;
      const messages = [...(conv.messages?.elements || [])].sort((a: any, b: any) => (b.deliveredAt || 0) - (a.deliveredAt || 0));
      const isOwn = (m: any) => normalizeProfileUrn(m?.actor?.hostIdentityUrn || m?.sender?.hostIdentityUrn || "") === viewer.profileUrn;
      if (!messages[0]) {
        excluded.missingLatestMessage += 1;
        return null;
      }
      // We already answered — the newest message in the thread is ours.
      if (isOwn(messages[0])) {
        excluded.ownLatestMessage += 1;
        return null;
      }
      const latest = messages[0];
      const senderUrn = latest.actor?.hostIdentityUrn || latest.sender?.hostIdentityUrn || "";
      // Text messages only carry body.text; attachments/InMail subjects may not.
      const messageText = latest.body?.text || latest.subject || conv.lastMessage?.body?.text || "";
      if (!messageText.trim()) {
        excluded.emptyLatestMessage += 1;
        return null;
      }
      return {
        conversationUrn: conv.backendUrn || conv.entityUrn,
        unreadCount,
        messageText,
        senderName: `${latest.actor?.participantType?.member?.firstName?.text || "there"} ${latest.actor?.participantType?.member?.lastName?.text || ""}`.trim(),
        senderUrn,
        deliveredAt: latest.deliveredAt || Date.now(),
        status: "unread",
      };
    }).filter(Boolean);

    console.info("[cindy][inbox] Structural summary", {
      conversationsReceived: elements.length,
      unreadConversations: unreadConversationCount,
      returnedUnread: unread.length,
      excluded,
      paginationAvailable: pagination.available,
      paginationMechanism: pagination.mechanism,
    });

    res.json({ success: true, unread, totalFetched: unread.length, checkedAt: new Date().toISOString() });
  } catch (err) { if (!res.headersSent && !res.destroyed) res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" }); }
});

// POST /api/cindy/inbox — generate + send AI reply (UI-triggered, stays in Node.js)
router.post("/inbox", async (req: ExRequest, res: ExResponse): Promise<void> => {
  try {
    const allowServerLinkedIn = serverLinkedInAllowed();
    const cookieString = allowServerLinkedIn ? await getLinkedInCookies(req) : null;
    if (allowServerLinkedIn && !cookieString) { res.status(401).json({ error: "Not authenticated." }); return; }
    if (allowServerLinkedIn && cookieString && isKnownFailedLinkedInSession(cookieString)) {
      res.status(401).json({ success: false, sent: false, error: "Reconnect LinkedIn before making another server request." });
      return;
    }
    if (allowServerLinkedIn && await pythonTickRunning()) {
      res.status(409).json({ success: false, sent: false, error: "Cindy is checking the inbox. Try again once the current tick finishes." });
      return;
    }

    const csrfToken = cookieString ? extractJsessionId(cookieString) || "" : "";
    if (allowServerLinkedIn && !csrfToken) { res.status(400).json({ error: "Could not extract JSESSIONID from cookies." }); return; }

    const { conversationUrn, messageText, senderName, autoSend } = req.body;
    if (!conversationUrn || !messageText) { res.status(400).json({ error: "conversationUrn and messageText are required." }); return; }

    const openaiKey = process.env.OPENAI_API_KEY;
    if (!openaiKey) { res.status(500).json({ error: "OPENAI_API_KEY not configured." }); return; }

    const sentParts = messageParts(req.body.parts);
    const plan = await planCindyReply(sentParts.length ? sentParts : [{ messageId: "", text: messageText }], senderName || "LinkedIn User");
    if (plan.escalated.length) {
      await createEscalation({ conversationId: conversationUrn, senderName: senderName || "LinkedIn User", lastMessage: joinText(plan.escalated), reason: plan.reason });
    }
    if (!plan.answered.length) {
      res.json({ success: true, escalated: true, reason: plan.reason, reply: "", sent: false });
      return;
    }
    const replyText = plan.reply;

    // The default flow only generates text here. The extension relays the actual
    // browser-tab send and then calls /relay/sent to persist the result.
    if (autoSend === false || !allowServerLinkedIn) {
      res.json({ success: true, reply: replyText, sent: false, requiresRelay: !allowServerLinkedIn, conversationUrn, answered: plan.answered, escalatedCount: plan.escalated.length });
      return;
    }

    const viewer = await resolveAuthenticatedViewer(cookieString!, csrfToken, "inbox-post-viewer");
    if (!viewer.profileUrn) {
      if (viewer.failure === "authentication") {
        await expireCindyLinkedInSession(cookieString);
        res.status(401).json({ success: false, reply: replyText, sent: false, error: "LinkedIn rejected the saved session." });
      } else if (viewer.failure === "network") {
        res.status(503).json({ success: false, reply: replyText, sent: false, error: "Unable to reach LinkedIn. The saved session was not changed." });
      } else {
        res.status(502).json({ success: false, reply: replyText, sent: false, error: "Could not determine the authenticated LinkedIn account." });
      }
      return;
    }

    const sendResult = await sendLinkedInMessage(cookieString!, csrfToken, viewer.profileUrn, conversationUrn, replyText);
    if (!sendResult.sent) {
      if (sendResult.authenticationFailure) {
        await expireCindyLinkedInSession(cookieString);
        res.status(401).json({ success: false, reply: replyText, sent: false, error: "LinkedIn rejected the saved session." });
      } else {
        res.json({ success: false, reply: replyText, sent: false, error: "LinkedIn rejected the send request." });
      }
      return;
    }

    try {
      const convId = await getOrCreateConversation("cindy", conversationUrn, "", senderName || "Unknown");
      await appendMessage(convId, "prospect", messageText, "linkedin_inbox");
      await appendMessage(convId, "cindy", replyText, "cindy_auto");
    } catch { /* non-fatal */ }

    res.json({ success: true, reply: replyText, sent: true, conversationUrn, sentAt: new Date().toISOString() });
  } catch (err) { if (!res.headersSent && !res.destroyed) res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" }); }
});

// ── Inbox cron — fully delegated to Python Playwright backend ─────────────────
// ── Extension relay ─────────────────────────────────────────────────────────
// The relay submits data that the user's real LinkedIn tab already fetched.
// These endpoints never make a LinkedIn request.
router.post("/relay/auth-failed", requireApiKey, async (req: ExRequest, res: ExResponse): Promise<void> => {
  rememberFailedLinkedInSessionHash(req.body?.liAtHash);
  relayLog("LinkedIn is logged out in the extension's Chrome — log in to LinkedIn there, then press Replace in DB.", "error");
  await expireCindyLinkedInSession(null);
  res.status(401).json({ success: false, error: "LinkedIn session expired — log in to LinkedIn in this browser." });
});

router.post("/relay/heartbeat", requireApiKey, (_req: ExRequest, res: ExResponse): void => {
  const g = globalThis as any;
  const wasActive = relayActive();
  g.cindy_relay_lastHeartbeat = Date.now();
  // Push only on a state change: the extension now pings every minute.
  if (!wasActive) broadcastCronStatus();
  res.json({ success: true, relayActive: true });
});

router.post("/relay/log", requireApiKey, (req: ExRequest, res: ExResponse): void => {
  const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
  const type = ["info", "success", "error", "warning"].includes(req.body?.type) ? req.body.type as RelayLogType : "info";
  if (!message) { res.status(400).json({ error: "message is required." }); return; }
  relayLog(message, type);
  res.json({ success: true });
});

/**
 * Whose inbox this is (the viewer's own participant entry — no extra LinkedIn
 * request) and, when it belongs to the saved session, store it as the
 * connected account shown in every bot's header.
 */
async function rememberInboxOwner(rawInbox: unknown, viewerUrn: string, browserLiAtHash: unknown) {
  const viewer = inboxViewerAccount(rawInbox, viewerUrn);
  if (!viewer) return null;
  try {
    const hash = typeof browserLiAtHash === "string" && browserLiAtHash ? browserLiAtHash : null;
    const result = await storeSessionAccount({ ...viewer, viewerUrn }, hash, "inbox");
    if (result !== "mismatch") {
      // Earlier (pre-separation) conversations that are in this inbox belong to this account.
      await claimInboxThreads(viewerUrn, inboxConversationUrns(rawInbox)).catch(() => 0);
    }
    return { ...viewer, sessionMatch: result !== "mismatch" };
  } catch (err) {
    console.warn("[cindy][relay] could not store the inbox owner:", err instanceof Error ? err.message : "unknown error");
    return { ...viewer, sessionMatch: true };
  }
}

/** Conversation URNs that have an escalation still waiting for a person. */
async function openEscalationThreads(): Promise<Set<string>> {
  const { data, error } = await supabase
    .from("escalations")
    .select("conversations(external_conversation_id)")
    .eq("bot_id", await getBotId("cindy"))
    .in("status", ["pending", "reminded"]);
  if (error) throw new Error(`Could not read open escalations: ${error.message}`);
  return new Set((data ?? []).map((row: any) => row.conversations?.external_conversation_id).filter(Boolean));
}

/** Puts messages that need a person into Escalations and marks them handled. */
async function handOver(message: { conversationUrn: string; senderName: string; senderUrn: string }, escalated: MessagePart[], reason: string): Promise<void> {
  await createEscalation({ conversationId: message.conversationUrn, senderName: message.senderName, lastMessage: joinText(escalated), reason });
  const conversationId = await getOrCreateConversation("cindy", message.conversationUrn, message.senderUrn, message.senderName);
  for (const part of escalated) {
    if (await markMessageProcessed("cindy", part.messageId, message.conversationUrn)) {
      await appendMessage(conversationId, "prospect", part.text, "linkedin_inbox");
    }
  }
}

/** Unread messages already judged safe to auto-reply (until the server restarts). */
const answerableMessages = new Set<string>();

router.post("/relay/inbox", requireApiKey, async (req: ExRequest, res: ExResponse): Promise<void> => {
  try {
    const rawInbox = req.body?.rawInbox;
    const viewerUrn = typeof req.body?.viewerUrn === "string" ? req.body.viewerUrn : "";
    if (!rawInbox || !viewerUrn) { res.status(400).json({ error: "rawInbox and viewerUrn are required." }); return; }
    const parsed = parseUnread(rawInbox, viewerUrn);
    console.info("[cindy][relay] Structural summary", parsed.summary);
    const viewer = await rememberInboxOwner(rawInbox, viewerUrn, req.body?.liAtHash);
    if (req.query.preview === "1" || req.body?.preview === true) {
      // Escalate straight away, so the inbox shows it before anyone clicks Auto-Reply.
      // Only for the account the bots are connected to.
      let unread = parsed.unread;
      if (normalizeAccountUrn(viewerUrn) === (await currentAccountUrn())) {
        try {
          unread = await inTurn(() => triageUnread<(typeof parsed.unread)[number]>(parsed.unread, {
            isProcessed: (id) => isMessageProcessed("cindy", id),
            plan: planCindyReply,
            handOver,
            openThreads: openEscalationThreads,
            onError: (name, err) => relayLog(`Could not check ${name}'s message: ${err instanceof Error ? err.message : "unknown error"}`, "error"),
          }, answerableMessages));
        } catch (err) {
          console.warn("[cindy][relay] triage failed:", err instanceof Error ? err.message : err);
        }
      }
      res.json({ success: true, unread, awaitingReply: parsed.awaitingReply, totalFetched: unread.length, checkedAt: new Date().toISOString(), summary: parsed.summary, viewer });
      return;
    }

    // ── Cron run (alarm or "Run now") ──
    const g = relayGlobals();
    g.cindy_relay_lastRun = new Date().toISOString();
    broadcastCronStatus();
    const trigger = req.body?.trigger === "manual" ? "manual run" : "scheduled run";

    // A prospect who wrote again has replied: stop their follow-up chain.
    await markFollowUpsReplied("cindy", parsed.unread.flatMap((m) => [m.conversationUrn, m.senderUrn]));
    // Also when the reply was already opened on LinkedIn.
    for (const name of await markReadRepliesReplied("cindy", parsed.awaitingReply)) {
      relayLog(`${name} replied — follow-ups stopped.`, "info");
    }

    const pending: typeof parsed.unread = [];
    for (const message of parsed.unread) {
      // Only what has not been answered or escalated before.
      const parts: MessagePart[] = [];
      for (const part of message.parts.slice(-10)) {
        if (!(await isMessageProcessed("cindy", part.messageId))) parts.push(part);
      }
      if (parts.length) pending.push({ ...message, parts });
    }
    const batch = pending.slice(0, MAX_REPLIES_PER_RUN);
    const toSend: Array<{ conversationUrn: string; messageId: string; messageText: string; senderName: string; senderUrn: string; replyText: string; parts: MessagePart[] }> = [];
    // Unread messages already handed to a person on an earlier run.
    const openThreads = await openEscalationThreads();
    const answeringNow = new Set(pending.map((m) => m.conversationUrn));
    const waiting = new Set(parsed.unread.filter((m) => !answeringNow.has(m.conversationUrn) && openThreads.has(m.conversationUrn)).map((m) => m.senderName));
    const partly: string[] = [];
    for (const message of batch) {
      // Skipped messages stay unprocessed, so the next run tries them again.
      try {
        // Read again here: opening the inbox may have escalated a part meanwhile.
        const plan = await inTurn(async () => {
          const parts: MessagePart[] = [];
          for (const part of message.parts) {
            if (!(await isMessageProcessed("cindy", part.messageId))) parts.push(part);
          }
          if (!parts.length) return { answered: [] as MessagePart[], escalated: [] as MessagePart[], reply: "", reason: "" };
          const planned = await planCindyReply(parts, message.senderName);
          if (planned.escalated.length) await handOver(message, planned.escalated, planned.reason);
          return planned;
        });
        if (!plan.answered.length) { waiting.add(message.senderName); continue; }
        if (plan.escalated.length) {
          partly.push(`${message.senderName}: ${plan.escalated.length} message(s) need human approval (see Escalations), replying to the other ${plan.answered.length}.`);
        }
        toSend.push({ ...message, messageId: plan.answered[plan.answered.length - 1].messageId, messageText: joinText(plan.answered), parts: plan.answered, replyText: plan.reply });
      } catch (err) {
        relayLog(`Could not prepare a reply for ${message.senderName}: ${err instanceof Error ? err.message : "unknown error"}`, "error");
      }
    }

    // Due follow-ups, except for people who are being answered in this run.
    const answering = new Set(parsed.unread.flatMap((m) => [m.conversationUrn, m.senderUrn]));
    const followUps = await dueFollowUps("cindy", MAX_FOLLOWUPS_PER_RUN, answering);

    const deferred = pending.length - batch.length;
    relayLog(
      `Inbox checked (${trigger}): `
        + (parsed.unread.length ? `${parsed.unread.length} unread, ${toSend.length} to answer` : "no unread messages — nothing to reply to")
        + (deferred > 0 ? `, ${deferred} left for the next run` : "")
        + (followUps.length ? `, ${followUps.length} follow-up(s) due` : ""),
      "info",
    );
    for (const line of partly) relayLog(line, "info");
    if (waiting.size) {
      relayLog(`Waiting for human approval: ${[...waiting].join(", ")}. Cindy will not reply to this — see the Escalations tab.`, "info");
    }
    res.json({ success: true, toSend, followUps, summary: parsed.summary });
  } catch (err) {
    relayLog(`Could not prepare replies: ${err instanceof Error ? err.message : "unknown error"}`, "error");
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : "Could not prepare relay replies." });
  }
});

router.post("/relay/sent", requireApiKey, async (req: ExRequest, res: ExResponse): Promise<void> => {
  try {
    const { conversationUrn, messageId, messageText, replyText, senderName, senderUrn } = req.body ?? {};
    if (![conversationUrn, messageId, messageText, replyText].every((value) => typeof value === "string" && value.trim())) {
      res.status(400).json({ error: "conversationUrn, messageId, messageText, and replyText are required." });
      return;
    }
    const newlyProcessed = await markMessageProcessed("cindy", messageId, conversationUrn);
    if (!newlyProcessed) { res.json({ success: true, duplicate: true }); return; }
    const g = relayGlobals();
    g.cindy_relay_sentCount += 1;
    relayLog(`Replied to ${senderName || "a prospect"}`, "success");

    const conversationId = await getOrCreateConversation("cindy", conversationUrn, senderUrn || "", senderName || "Unknown");
    const parts = messageParts(req.body.parts);
    for (const part of parts) {
      if (part.messageId !== messageId) await markMessageProcessed("cindy", part.messageId, conversationUrn);
    }
    for (const text of parts.length ? parts.map((part) => part.text) : [messageText]) {
      await appendMessage(conversationId, "prospect", text, "linkedin_inbox");
    }
    await appendMessage(conversationId, "cindy", replyText, "cindy_auto");

    // The prospect wrote, so any earlier chain is answered; then start a new
    // one only when the follow-up rules ask for it (same as the Python engine).
    let followUp: string = "not-needed";
    try {
      await markFollowUpsReplied("cindy", [conversationUrn, senderUrn]);
      if (await shouldStartFollowUp("cindy", replyText, [messageText])) {
        followUp = await startFollowUpChain("cindy", conversationUrn, senderName || "Unknown", replyText, messageId);
        relayLog(`Follow-up chain ${followUp} for ${senderName || "prospect"}`, "info");
      }
    } catch (err) {
      console.warn("[cindy][relay] follow-up registration failed:", err instanceof Error ? err.message : err);
    }
    res.json({ success: true, duplicate: false, followUp, persistedAt: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : "Could not persist relay result." });
  }
});

router.post("/relay/followup-sent", requireApiKey, async (req: ExRequest, res: ExResponse): Promise<void> => {
  try {
    const recordId = req.body?.recordId;
    const followUpNumber = Number(req.body?.followUpNumber);
    if (!recordId || !Number.isInteger(followUpNumber)) { res.status(400).json({ error: "recordId and followUpNumber are required." }); return; }
    const { data: row } = await supabase.from("follow_up_records").select("*").eq("id", recordId).maybeSingle();
    if (!row) { res.status(404).json({ error: "Record not found." }); return; }
    // Idempotent: only the expected next number advances the record.
    if ((row.follow_ups_sent ?? 0) + 1 !== followUpNumber) { res.json({ success: true, duplicate: true }); return; }
    const { isLast } = await applyFollowUpSent(row, followUpNumber);
    relayLog(`Follow-up #${followUpNumber} sent to ${row.user_name || "prospect"}${isLast ? " (final)" : ""}`, "success");
    broadcastSSE("followup-sent", { botId: "cindy", userName: row.user_name, followUpNumber, isFinal: isLast });
    res.json({ success: true, followUpNumber, isFinal: isLast });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : "Could not record the follow-up." });
  }
});

// The legacy cron tick, cookie management, message sending, follow-ups run in
// Python using a Playwright browser context (mirrors the Scraper bot approach).

// GET /api/cindy/inbox/cron — proxy status from Python
router.get("/inbox/cron", async (_req: ExRequest, res: ExResponse): Promise<void> => {
  if (!pythonCindyEnabled()) {
    const g = relayGlobals();
    const enabled = await loadRelayCronEnabled();
    res.json({
      running: enabled,
      relayActive: relayActive(),
      relayLastSeen: typeof g.cindy_relay_lastHeartbeat === "number" ? new Date(g.cindy_relay_lastHeartbeat).toISOString() : null,
      relayCronEnabled: enabled,
      engine: "extension",
      intervalSeconds: await cronIntervalSeconds(),
      sessionSuspended: false,
      tickRunning: false,
      lastRun: g.cindy_relay_lastRun ?? null,
      logs: g.cindy_relay_logs,
      processedCount: g.cindy_relay_sentCount,
    });
    return;
  }
  try {
    const pyBase = getPythonBase();
    console.log(`[cindy-cron-proxy] GET status → ${pyBase}/cindy/inbox/cron`);
    const r = await fetch(`${pyBase}/cindy/inbox/cron`, {
      headers: { "ngrok-skip-browser-warning": "true" },
      signal: AbortSignal.timeout(10000),
    });
    const data = await r.json() as any;

    // Sync Node.js globals so SSE broadcasts the correct Cindy status
    const g = globalThis as any;
    const wasRunning = !!g.cindy_inbox_running;
    g.cindy_inbox_running = !!data.running;
    g.cindy_inbox_sessionSuspended = !!data.sessionSuspended;
    g.cindy_inbox_lastRun = data.lastRun ?? null;
    if (wasRunning !== g.cindy_inbox_running) {
      broadcastCronStatus();
    }

    res.json(data);
  } catch (err) {
    console.error("[cindy-cron-proxy] GET error:", err);
    res.status(502).json({ running: false, sessionSuspended: false, lastRun: null, logs: [], processedCount: 0, error: "Python backend unreachable" });
  }
});

// POST /api/cindy/inbox/cron — proxy actions to Python
router.post("/inbox/cron", async (req: ExRequest, res: ExResponse): Promise<void> => {
  const { action, conversationUrn, messageText, senderName } = req.body;
  console.log(`[cindy-cron-proxy] POST action=${action}`);

  if (!pythonCindyEnabled()) {
    const g = relayGlobals();
    if (action === "clear_logs") {
      g.cindy_relay_logs.length = 0;
      res.json({ success: true });
      return;
    }
    if (action !== "start" && action !== "stop") {
      res.status(409).json({ success: false, engine: "extension", error: "With the Chrome extension engine, use the 'Run now' button — the extension performs the inbox check." });
      return;
    }
    try {
      await saveRelayCronEnabled(action === "start");
    } catch (err) {
      // Still applies until the backend restarts; just not remembered.
      console.warn("[cindy-cron] could not persist relay cron state:", err instanceof Error ? err.message : err);
    }
    relayLog(action === "start"
      ? (relayActive()
        ? "Auto-reply cron started — the extension checks the inbox at the set interval."
        : "Auto-reply cron started, but the Chrome extension has not checked in yet. Keep Chrome open with the extension enabled.")
      : "Auto-reply cron stopped.", action === "start" && !relayActive() ? "warning" : "info");
    broadcastCronStatus();
    res.json({
      success: true,
      running: action === "start",
      relayActive: relayActive(),
      engine: "extension",
    });
    return;
  }
  if (relayActive() && action === "start") {
    res.status(409).json({ success: false, error: "Chrome extension relay is active; Python Cindy cron is disabled to prevent parallel LinkedIn clients." });
    return;
  }

  try {
    const pyBase = getPythonBase();
    const r = await fetch(`${pyBase}/cindy/inbox/cron`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "ngrok-skip-browser-warning": "true" },
      body: JSON.stringify({ action, conversationUrn, messageText, senderName }),
      signal: AbortSignal.timeout(60000), // allow time for Playwright warm-up on send_followup
    });
    const data = await r.json() as any;

    // Keep Node.js globals in sync so SSE reflects the latest Cindy state
    if (action === "start" || action === "stop") {
      const g = globalThis as any;
      g.cindy_inbox_running = action === "start";
      broadcastCronStatus();
    }

    res.json(data);
  } catch (err) {
    console.error("[cindy-cron-proxy] POST error:", err);
    // For send_followup, return the expected shape
    if (action === "send_followup") {
      res.json({ sent: false, error: "Python backend unreachable" });
    } else {
      res.status(502).json({ success: false, error: "Python backend unreachable" });
    }
  }
});

// GET /api/cindy/conversations — fetch stored conversation history from Supabase
router.get("/conversations", async (_req: ExRequest, res: ExResponse): Promise<void> => {
  try {
    const botId = await getBotId("cindy");
    // Only the connected LinkedIn account's own conversations.
    const scope = await listScope();
    if (scope.mode !== "account") { res.json({ success: true, conversations: [], scope: scope.reason }); return; }
    const { data: conversations } = await supabase
      .from("conversations")
      .select("*, messages(*)")
      .eq("bot_id", botId)
      .eq("account_urn", scope.urn)
      .order("last_activity", { ascending: false })
      .limit(50);
    res.json({ success: true, conversations: conversations ?? [] });
  } catch (err) {
    if (!res.headersSent && !res.destroyed) res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

export default router;
