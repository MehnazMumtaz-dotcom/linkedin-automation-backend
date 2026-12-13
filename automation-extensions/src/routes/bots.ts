import { Router, Request, Response } from "express";
import { supabase, getBotSession, getCronIntervals, saveCronIntervals, saveLinkedInSession } from "../lib/supabase";
import { requireApiKey } from "../middleware/auth";
import { resolveSessionAlert } from "../lib/sessionAlert";
import { broadcastSSE } from "../lib/sseEmitter";
import { normalizeSessionFingerprint } from "../lib/fingerprint";
import { clearFailedLinkedInSession } from "../lib/sessionState";
import { shortSessionHash } from "../lib/sessionHash";
import { accountForSession, BOTS_USING_SESSION, storeSessionAccount } from "../lib/sessionAccount";

const router = Router();

// Maps the legacy collection name (used by Chrome extension) → bot name + session_type
// LinkedIn Automation Suite — only the LinkedIn session (owned by Cindy) is supported.
const COLLECTION_TO_BOT: Record<string, { botName: string; sessionType: string }> = {
  cindy_config:  { botName: "cindy",  sessionType: "li_session" },
};

const VALID_COLLECTIONS = new Set(Object.keys(COLLECTION_TO_BOT));

// GET /api/bots — list all bots and their session status
router.get("/", async (_req: Request, res: Response): Promise<void> => {
  try {
    const { data: sessions } = await supabase
      .from("bot_sessions")
      .select("bot_id, status, session_type, saved_at, extra_data, bots(name)")
      .eq("session_type", "li_session")
      .eq("status", "active");

    const results: Record<string, any> = {
      cindy:  { status: "inactive" },
    };

    for (const session of sessions ?? []) {
      const botName: string = (session as any).bots?.name;
      if (!botName || !(botName in results)) continue;
      results[botName] = {
        status: "active",
        name: (session as any).extra_data?.name ?? botName,
        savedAt: session.saved_at,
        type: session.session_type,
      };
    }

    res.json({ success: true, bots: results });
  } catch (err) {
    console.error("[Bots] GET failed:", err);
    res.status(500).json({ error: "Failed to fetch bot statuses" });
  }
});

// ── Connected LinkedIn account (shown as the avatar in every bot's header) ──
// The details come from the user's own Chrome — the extension's LinkedIn /me
// lookup, or the viewer's own entry in the inbox Cindy already reads — and are
// tied to the saved session's li_at hash (see lib/sessionAccount.ts).

// GET /api/bots/account
router.get("/account", async (_req: Request, res: Response): Promise<void> => {
  try {
    const session = await getBotSession("cindy");
    if (!session) {
      res.json({ success: true, connected: false, account: null, usedBy: BOTS_USING_SESSION });
      return;
    }
    res.json({ success: true, connected: true, savedAt: session.saved_at, account: accountForSession(session), usedBy: BOTS_USING_SESSION });
  } catch (err) {
    console.error("[Bots] GET account failed:", err);
    res.status(500).json({ error: "Failed to read the connected account" });
  }
});

// POST /api/bots/account — body comes from the extension's LI_ACCOUNT answer
router.post("/account", async (req: Request, res: Response): Promise<void> => {
  try {
    const body = req.body ?? {};
    const liAtHash = typeof body.liAtHash === "string" ? body.liAtHash : "";
    if (!/^[a-f0-9]{8}$/i.test(liAtHash) || !(typeof body.name === "string" && body.name.trim())) {
      res.status(400).json({ error: "name and liAtHash are required." });
      return;
    }
    const result = await storeSessionAccount(body, liAtHash, "extension");
    if (result === "no-session") { res.status(404).json({ error: "No LinkedIn session is connected." }); return; }
    if (result === "mismatch") {
      res.status(409).json({ error: "browser-account-differs", message: "The LinkedIn account open in this browser is not the one saved for the bots." });
      return;
    }
    if (result === "invalid") { res.status(400).json({ error: "name and liAtHash are required." }); return; }
    res.json({ success: true });
  } catch (err) {
    console.error("[Bots] POST account failed:", err);
    res.status(500).json({ error: "Failed to save the connected account" });
  }
});

// PATCH /api/bots/:collection/update-session
// Called by the Chrome bot-auth-manager extension — collection name kept for backward compat
router.patch(
  "/:collection/update-session",
  requireApiKey,
  async (req: Request, res: Response): Promise<void> => {
    const { collection } = req.params;

    if (!VALID_COLLECTIONS.has(collection)) {
      res.status(404).json({ error: `Unknown collection: ${collection}` });
      return;
    }

    const { cookies, fetchedAt, status, passcode, fingerprint } = req.body as {
      cookies: Record<string, string | null>;
      fetchedAt?: string;
      status?: string;
      passcode?: string;
      fingerprint?: unknown;
    };

    if (!cookies || typeof cookies !== "object") {
      res.status(400).json({ error: "Missing or invalid 'cookies' field in request body" });
      return;
    }

    try {
      const { botName, sessionType } = COLLECTION_TO_BOT[collection];

      // Strip null/empty values and anything that cannot be sent in a Cookie header
      const cookieFields: Record<string, string> = {};
      for (const [k, v] of Object.entries(cookies)) {
        if (typeof v !== "string") continue;
        const name = k.trim();
        const value = v.trim();
        if (!name || !value || /[;\r\n]/.test(name) || /[;\r\n]/.test(value)) continue;
        cookieFields[name] = value;
      }

      // Check the required cookies BEFORE doing any network/database work.
      if (!cookieFields.li_at || !cookieFields.JSESSIONID) {
        res.status(400).json({ error: "LinkedIn cookies li_at and JSESSIONID are required. Make sure you are logged in to linkedin.com." });
        return;
      }

      const rawCookies = Object.entries(cookieFields)
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");
      const sessionFingerprint = normalizeSessionFingerprint(fingerprint, cookieFields.li_at);

      // The normal Cindy path is the Chrome extension relay. Copying the
      // browser session into Node merely for validation can itself revoke it,
      // so raw server validation is opt-in for isolated debugging only.
      let name = "LinkedIn User";
      let verified = false;
      if (process.env.ALLOW_SERVER_LINKEDIN === "true") {
        try {
          const { validateCookie } = await import("../lib/linkedin");
          const vResult = await Promise.race([
            validateCookie(rawCookies, sessionFingerprint),
            new Promise<{ valid: false }>((resolve) => setTimeout(() => resolve({ valid: false }), 30_000)),
          ]);
          if (vResult.valid) {
            verified = true;
            name = vResult.name ?? "LinkedIn User";
          }
        } catch (vErr) {
          console.warn("[BotAuth] Cookie validation skipped:", vErr instanceof Error ? vErr.message : vErr);
        }
      }

      // rawCookies always included so all consumers (Python Cindy cron, auth GET
      // fallback, scraper / Ceevee / Cara routes) read the same session.
      const extra: Record<string, any> = {
        name,
        passcode: passcode ?? "1122",
        rawCookies,
        verified,
        // Captured by the extension. Old clients receive a deterministic,
        // session-bound fallback instead of a new random identity per request.
        fingerprint: sessionFingerprint,
      };

      const parsedFetchedAt = fetchedAt ? new Date(fetchedAt) : null;
      const savedAt = parsedFetchedAt && !Number.isNaN(parsedFetchedAt.getTime())
        ? parsedFetchedAt.toISOString()
        : new Date().toISOString();

      const previous = await getBotSession(botName);
      const previousHash = shortSessionHash(previous?.extra_data?.rawCookies ?? previous?.raw_cookies);
      const wasActive = previous?.status === "active";
      // Same li_at saved again ("Replace in DB" on an unchanged login): keep the
      // account details, which belong to this exact session.
      if (previousHash && previousHash === shortSessionHash(rawCookies) && previous?.extra_data?.account) {
        extra.account = previous.extra_data.account;
      }

      // Replace the stored LinkedIn session (single row, see saveLinkedInSession)
      const sessionId = await saveLinkedInSession({ rawCookies, extra, savedAt, status: status ?? "active" });
      const replaced = !wasActive || previousHash !== shortSessionHash(rawCookies);
      if (replaced) {
        clearFailedLinkedInSession(rawCookies);
        await resolveSessionAlert(botName);
        const g = globalThis as any;
        g.cindy_inbox_sessionSuspended = false;
        broadcastSSE("session-renewed", { botName, sessionType });
      } else if ((status ?? "active") === "active") {
        // The user just confirmed this login is live: clear any stale
        // "session expired" banner even though the cookie didn't change.
        await resolveSessionAlert(botName);
      }

      res.json({ success: true, message: verified ? `LinkedIn session saved for ${name}` : "LinkedIn session saved (could not verify it with LinkedIn from the server — it will be checked on first use)", id: sessionId, verified });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown database error";
      console.error("[BotAuth] DB update failed:", { message });
      const isSafeSupabaseError = message.startsWith("Supabase ");
      res.status(500).json({ error: isSafeSupabaseError ? message : "Database update failed" });
    }
  }
);

// GET /api/bots/cron-intervals — Fetch current cron intervals
router.get("/cron-intervals", async (_req: Request, res: Response): Promise<void> => {
  try {
    const stored = await getCronIntervals();

    const intervals = {
      cindy: Math.max(300, Number(stored?.cindy) || 300),
    };

    res.json({ success: true, intervals });
  } catch (err) {
    console.error("[Bots] GET intervals failed:", err);
    res.status(500).json({ error: "Failed to fetch cron intervals" });
  }
});

// PATCH /api/bots/cron-intervals — Update cron intervals
router.patch("/cron-intervals", async (req: Request, res: Response): Promise<void> => {
  try {
    const cindy = Number(req.body?.cindy);
    if (!Number.isFinite(cindy) || cindy < 300) {
      res.status(400).json({ error: "cindy interval (seconds, >= 300) is required" });
      return;
    }
    await saveCronIntervals({ cindy });

    // Update global state immediately (Python reads the DB value on next start)
    (globalThis as any)._cindy_interval_cfg = cindy;

    res.json({ success: true, message: "Cron intervals updated" });
  } catch (err) {
    console.error("[Bots] PATCH intervals failed:", err);
    res.status(500).json({ error: "Failed to update cron intervals" });
  }
});

export default router;
