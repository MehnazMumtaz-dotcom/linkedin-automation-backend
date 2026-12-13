// Saved Ceevee research reports. Each LinkedIn account only sees its own.
import { Router, Request, Response } from "express";
import { supabase } from "../lib/supabase";
import { currentAccountUrn, normalizeAccountUrn } from "../lib/accountScope";

const TABLE = "ceevee_reports";
const router = Router();

/** Same rule as the frontend: one report per researched profile. */
export function reportKey(report: any): string {
  const p = report?.profile ?? {};
  return String(p.vanityName || p.profileUrl || p.name || "").replace(/\/+$/, "").toLowerCase();
}

function sendDbError(res: Response, error: { code?: string; message?: string }): void {
  if (error.code === "PGRST205" || error.code === "42P01") {
    res.status(503).json({ reason: "table-missing", error: "Run supabase/migrations/20261213000000_ceevee_reports.sql in the Supabase SQL editor." });
    return;
  }
  console.error("[ceevee-history] database error:", error.message);
  res.status(500).json({ reason: "db-error", error: "Could not reach the research history database." });
}

/** The connected account, or null after replying that it can't be used. */
async function connectedAccount(req: Request, res: Response): Promise<string | null> {
  const urn = await currentAccountUrn();
  if (!urn) {
    res.status(409).json({ reason: "account-unknown", error: "The connected LinkedIn account isn't identified yet." });
    return null;
  }
  // The page says whose report it holds; never file it under a different account.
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

export const listReports = handle(async (_req, res, urn) => {
  const { data, error } = await supabase
    .from(TABLE).select("data").eq("account_urn", urn).order("generated_at", { ascending: false }).limit(100);
  if (error) return sendDbError(res, error);
  res.json({ reports: (data ?? []).map((row: any) => row.data) });
});

export const saveReport = handle(async (req, res, urn) => {
  const report = req.body?.report;
  const key = reportKey(report);
  const generatedAt = Date.parse(report?.meta?.generatedAt);
  if (!key || !report?.report || Number.isNaN(generatedAt)) {
    res.status(400).json({ error: "Not a research report" });
    return;
  }
  const { data: existing, error: readError } = await supabase
    .from(TABLE).select("generated_at").eq("account_urn", urn).eq("profile_key", key).limit(1);
  if (readError) return sendDbError(res, readError);
  // An older copy (e.g. left in another browser) must not replace a newer report.
  if (existing?.length && Date.parse((existing[0] as any).generated_at) > generatedAt) {
    res.json({ saved: false });
    return;
  }
  const { error } = await supabase.from(TABLE).upsert(
    { account_urn: urn, profile_key: key, data: report, generated_at: new Date(generatedAt).toISOString() },
    { onConflict: "account_urn,profile_key" },
  );
  if (error) return sendDbError(res, error);
  res.json({ saved: true });
});

export const deleteReport = handle(async (req, res, urn) => {
  const key = String(req.query.key || "");
  if (!key) {
    res.status(400).json({ error: "key is required" });
    return;
  }
  const { error } = await supabase.from(TABLE).delete().eq("account_urn", urn).eq("profile_key", key);
  if (error) return sendDbError(res, error);
  res.json({ deleted: true });
});

router.get("/", listReports);
router.post("/", saveReport);
router.delete("/", deleteReport);

export default router;
