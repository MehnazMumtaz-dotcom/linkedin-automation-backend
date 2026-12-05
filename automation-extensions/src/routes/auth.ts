import { Router, Request, Response } from "express";
import { validateCookie, extractLiAt, extractJsessionId } from "../lib/linkedin";
import { resolveSessionAlert } from "../lib/sessionAlert";
import { supabase, getBotId, getBotSession, saveLinkedInSession } from "../lib/supabase";
import { broadcastSSE } from "../lib/sseEmitter";
import { normalizeSessionFingerprint } from "../lib/fingerprint";
import { shortSessionHash } from "../lib/sessionHash";
import { clearFailedLinkedInSession } from "../lib/sessionState";

const router = Router();

const COOKIE_MAX_AGE = 60 * 60 * 24 * 7; // 7 days in seconds

// POST /api/auth — validate and store LinkedIn cookies
router.post("/", async (req: Request, res: Response): Promise<void> => {
  try {
    const body = req.body;
    const rawCookie: string = (body.cookieString ?? body.cookie ?? "").trim();

    if (!rawCookie) {
      res.status(400).json({ error: "Cookie string is required" });
      return;
    }
    if (!rawCookie.includes("li_at=")) {
      res.status(400).json({ error: 'Cookie string must contain "li_at=". Please copy the full Cookie header.' });
      return;
    }
    if (!rawCookie.includes("JSESSIONID=")) {
      res.status(400).json({ error: 'Cookie string must contain "JSESSIONID=". Please copy the full Cookie header (not just li_at).' });
      return;
    }

    const liAt = extractLiAt(rawCookie);
    const jsessionId = extractJsessionId(rawCookie);
    if (!liAt || !jsessionId) {
      res.status(400).json({ error: "Could not parse li_at or JSESSIONID from the cookie string." });
      return;
    }

    const fingerprint = normalizeSessionFingerprint({ userAgent: req.get("user-agent") ?? "" }, liAt);
    // The normal transport is the extension in the user's Chrome profile. Do
    // not validate pasted browser cookies from a server-side HTTP client unless
    // an operator explicitly opts into legacy diagnostics.
    let name = "LinkedIn User";
    if (process.env.ALLOW_SERVER_LINKEDIN === "true") {
      const result = await validateCookie(rawCookie, fingerprint);
      if (!result.valid) {
        res.status(401).json({ error: "LinkedIn rejected these cookies. They may be expired. Please copy fresh cookies from your browser." });
        return;
      }
      name = result.name ?? name;
    }

    const cookieOpts = {
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict" as const,
      path: "/",
      maxAge: COOKIE_MAX_AGE * 1000, // Express uses milliseconds
    };

    res.cookie("li_session", rawCookie, { ...cookieOpts, httpOnly: true });
    res.cookie("li_name", name, { ...cookieOpts, httpOnly: false });

    // Persist to DB
    try {
      // Manual paste does not have userAgentData/screen details. Preserve a
      // stable fallback based on the submitting browser's User-Agent instead
      // of inventing a fresh identity on every use.
      const previous = await getBotSession("cindy");
      const replaced = previous?.status !== "active" || shortSessionHash(previous?.extra_data?.rawCookies ?? previous?.raw_cookies) !== shortSessionHash(rawCookie);
      await saveLinkedInSession({ rawCookies: rawCookie, extra: { name, fingerprint } });
      if (replaced) {
        clearFailedLinkedInSession(rawCookie);
        await resolveSessionAlert("cindy");
        const _g = globalThis as any;
        _g.cindy_inbox_sessionSuspended = false;
        broadcastSSE("session-renewed", { botName: "cindy", sessionType: "li_session" });
      }
    } catch (dbErr) {
      console.error("[auth] Failed to save LinkedIn session to DB:", dbErr);
    }

    res.json({ success: true, name });
  } catch (err) {
    console.error("Auth POST error:", err);
    res.status(500).json({ error: "Server error during authentication" });
  }
});

// GET /api/auth — check session status
// The database is the source of truth (the extension, the login page and the
// Cindy cron all write there). The browser cookie is only a fallback for when
// the DB is unavailable or has never stored a session — previously the cookie
// was checked first, so the UI kept saying "connected" after the session had
// expired and showed an empty inbox instead of asking for a new session.
router.get("/", async (req: Request, res: Response): Promise<void> => {
  const cookieSession = req.cookies?.li_session as string | undefined;
  const cookieName = req.cookies?.li_name as string | undefined;

  const cookieOpts = {
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict" as const,
    path: "/",
    maxAge: COOKIE_MAX_AGE * 1000,
  };

  try {
    const cindyId = await getBotId("cindy");
    const { data: rows, error } = await supabase
      .from("bot_sessions")
      .select("extra_data, status, raw_cookies")
      .eq("bot_id", cindyId)
      .eq("session_type", "li_session")
      .order("saved_at", { ascending: false })
      .limit(1);
    if (error) throw new Error(error.message);

    const doc = rows?.[0];
    const dbSession = (doc?.extra_data?.rawCookies ?? (doc as any)?.raw_cookies) as string | undefined;

    if (doc && doc.status === "active" && dbSession) {
      const dbName = (doc.extra_data?.name as string) ?? "LinkedIn User";
      res.cookie("li_session", dbSession, { ...cookieOpts, httpOnly: true });
      res.cookie("li_name", dbName, { ...cookieOpts, httpOnly: false });
      res.json({ authenticated: true, name: dbName });
      return;
    }

    if (doc && doc.status !== "active") {
      // Session explicitly expired / logged out — the old browser cookie is stale.
      res.clearCookie("li_session");
      res.clearCookie("li_name");
      res.json({ authenticated: false, expired: true });
      return;
    }
  } catch (err) {
    console.error("[auth GET] DB session check failed — falling back to browser cookie:", err instanceof Error ? err.message : err);
  }

  if (cookieSession) {
    res.json({ authenticated: true, name: cookieName ?? "LinkedIn User" });
    return;
  }

  res.json({ authenticated: false });
});

// DELETE /api/auth — logout
router.delete("/", async (_req: Request, res: Response): Promise<void> => {
  res.clearCookie("li_session");
  res.clearCookie("li_name");

  try {
    const cindyId = await getBotId("cindy");
    await supabase.from("bot_sessions").update({ status: "expired" }).eq("bot_id", cindyId).eq("session_type", "li_session");
  } catch (dbErr) {
    console.error("[auth] Failed to expire LinkedIn session in DB:", dbErr);
  }

  res.json({ success: true });
});

export default router;
