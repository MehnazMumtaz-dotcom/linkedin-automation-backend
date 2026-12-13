// Saved Scraper results (profiles and their posts). Each LinkedIn account only sees its own.
import { Router, Request, Response } from "express";
import { supabase } from "../lib/supabase";
import { currentAccountUrn, normalizeAccountUrn } from "../lib/accountScope";

const TABLE = "scraper_results";
const router = Router();

/** Same rule as the frontend: one saved result per scraped profile. */
export function scrapeKey(result: any): string {
  const p = result?.profile ?? {};
  return String(p.vanityName || p.profileUrl || p.name || "").replace(/\/+$/, "").toLowerCase();
}

function sendDbError(res: Response, error: { code?: string; message?: string }): void {
  if (error.code === "PGRST205" || error.code === "42P01") {
    res.status(503).json({ reason: "table-missing", error: "Run supabase/migrations/20261213010000_scraper_results.sql in the Supabase SQL editor." });
    return;
  }
  console.error("[scraper-results] database error:", error.message);
  res.status(500).json({ reason: "db-error", error: "Could not reach the scraper results database." });
}

/** The connected account, or null after replying that it can't be used. */
async function connectedAccount(req: Request, res: Response): Promise<string | null> {
  const urn = await currentAccountUrn();
  if (!urn) {
    res.status(409).json({ reason: "account-unknown", error: "The connected LinkedIn account isn't identified yet." });
    return null;
  }
  // The page says whose results it holds; never file them under a different account.
  const claimed = normalizeAccountUrn(req.method === "POST" ? req.body?.account : req.query.account);
  if (claimed !== urn) {
    res.status(409).json({ reason: "account-changed", error: "The connected LinkedIn account changed. Reload the page." });
    return null;
  }
  return urn;
}

const handle = (fn: (req: Request, res: Response, urn: string) => Promise<void>) =>
  async (req: Request, res: Response): Promise<void> => {
    try {
      const urn = await connectedAccount(req, res);
      if (urn) await fn(req, res, urn);
    } catch (err) {
      sendDbError(res, { message: err instanceof Error ? err.message : String(err) });
    }
  };

export const listResults = handle(async (_req, res, urn) => {
  const { data, error } = await supabase
    .from(TABLE).select("data").eq("account_urn", urn).order("scraped_at", { ascending: false }).limit(200);
  if (error) return sendDbError(res, error);
  res.json({ results: (data ?? []).map((row: any) => row.data) });
});

export const saveResult = handle(async (req, res, urn) => {
  const result = req.body?.result;
  const key = scrapeKey(result);
  const scrapedAt = Date.parse(result?.scrapedAt);
  if (!key || !Array.isArray(result?.posts) || Number.isNaN(scrapedAt)) {
    res.status(400).json({ error: "Not a scrape result" });
    return;
  }
  const { data: existing, error: readError } = await supabase
    .from(TABLE).select("scraped_at").eq("account_urn", urn).eq("profile_key", key).limit(1);
  if (readError) return sendDbError(res, readError);
  // An older copy (e.g. left in another browser) must not replace a newer scrape.
  if (existing?.length && Date.parse((existing[0] as any).scraped_at) > scrapedAt) {
    res.json({ saved: false });
    return;
  }
  const { error } = await supabase.from(TABLE).upsert(
    { account_urn: urn, profile_key: key, data: result, scraped_at: new Date(scrapedAt).toISOString() },
    { onConflict: "account_urn,profile_key" },
  );
  if (error) return sendDbError(res, error);
  res.json({ saved: true });
});

/** The Scraper's Clear button: removes this account's saved results. */
export const clearResults = handle(async (_req, res, urn) => {
  const { error } = await supabase.from(TABLE).delete().eq("account_urn", urn);
  if (error) return sendDbError(res, error);
  res.json({ cleared: true });
});

router.get("/", listResults);
router.post("/", saveResult);
router.delete("/", clearResults);

export default router;
