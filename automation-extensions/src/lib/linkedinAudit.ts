import { appendFile, readFile, rename, stat } from "fs/promises";
import path from "path";
import { shortSessionHash } from "./sessionHash";

export type LinkedInAuditEntry = {
  timestamp: string;
  client: "node" | "python-cron" | "python-scrape" | "extension";
  caller: string;
  method: string;
  path: string;
  status: number | null;
  liAtDeleted: boolean;
  authRedirect: boolean;
  diagnostic?: "conversation" | "mailbox" | "tracking" | "csrf" | "message" | "page-context" | "unknown";
  liAtHash: string | null;
};

const MAX_LINES = 2000;
const AUDIT_FILE = path.resolve(process.cwd(), "..", "linkedin-audit.log");
const DIAGNOSTICS = new Set(["conversation", "mailbox", "tracking", "csrf", "message", "page-context", "unknown"]);

function safePath(url: string): string {
  try { return new URL(url).pathname; } catch { return url.split("?")[0] || "/"; }
}

async function trimAuditFile(): Promise<void> {
  try {
    const content = await readFile(AUDIT_FILE, "utf8");
    const lines = content.split(/\r?\n/).filter(Boolean);
    if (lines.length <= MAX_LINES) return;
    const temp = `${AUDIT_FILE}.next`;
    await appendFile(temp, `${lines.slice(-MAX_LINES).join("\n")}\n`, "utf8");
    await rename(temp, AUDIT_FILE);
  } catch {
    // Audit logging must never affect Cindy's request path.
  }
}

/** Records redacted request facts only: never cookies, headers, or message bodies. */
export async function writeLinkedInAudit(entry: Omit<LinkedInAuditEntry, "timestamp" | "path" | "liAtHash"> & { url: string; rawCookies?: string | null }): Promise<void> {
  const record: LinkedInAuditEntry = {
    timestamp: new Date().toISOString(),
    client: entry.client,
    caller: entry.caller,
    method: entry.method.toUpperCase(),
    path: safePath(entry.url),
    status: entry.status,
    liAtDeleted: entry.liAtDeleted,
    authRedirect: entry.authRedirect,
    diagnostic: DIAGNOSTICS.has(entry.diagnostic ?? "") ? entry.diagnostic : undefined,
    liAtHash: shortSessionHash(entry.rawCookies),
  };
  console.info("[linkedin-audit]", JSON.stringify(record));
  try {
    await appendFile(AUDIT_FILE, `${JSON.stringify(record)}\n`, "utf8");
    const info = await stat(AUDIT_FILE);
    if (info.size > 512 * 1024) await trimAuditFile();
  } catch {
    // Console output remains available when the local audit file cannot be written.
  }
}

/** Accepts only an already-redacted audit record from the extension relay. */
export async function writeRedactedLinkedInAudit(input: Partial<LinkedInAuditEntry>): Promise<void> {
  const client = input.client === "extension" || input.client === "node" || input.client === "python-cron" || input.client === "python-scrape" ? input.client : "extension";
  const record: LinkedInAuditEntry = {
    timestamp: typeof input.timestamp === "string" && !Number.isNaN(Date.parse(input.timestamp)) ? input.timestamp : new Date().toISOString(),
    client,
    caller: typeof input.caller === "string" ? input.caller.slice(0, 64) : "unknown",
    method: typeof input.method === "string" ? input.method.toUpperCase().slice(0, 12) : "GET",
    path: typeof input.path === "string" ? safePath(input.path).slice(0, 512) : "/",
    status: typeof input.status === "number" && Number.isFinite(input.status) ? Math.trunc(input.status) : null,
    liAtDeleted: input.liAtDeleted === true,
    authRedirect: input.authRedirect === true,
    diagnostic: typeof input.diagnostic === "string" && DIAGNOSTICS.has(input.diagnostic) ? input.diagnostic as LinkedInAuditEntry["diagnostic"] : undefined,
    liAtHash: typeof input.liAtHash === "string" && /^[a-f0-9]{8}$/i.test(input.liAtHash) ? input.liAtHash : null,
  };
  console.info("[linkedin-audit]", JSON.stringify(record));
  try {
    await appendFile(AUDIT_FILE, `${JSON.stringify(record)}\n`, "utf8");
    const info = await stat(AUDIT_FILE);
    if (info.size > 512 * 1024) await trimAuditFile();
  } catch { /* console remains the fallback */ }
}

export async function readLinkedInAudit(limit = 200): Promise<LinkedInAuditEntry[]> {
  const boundedLimit = Math.max(1, Math.min(Number.isFinite(limit) ? Math.floor(limit) : 200, MAX_LINES));
  try {
    const text = await readFile(AUDIT_FILE, "utf8");
    return text.split(/\r?\n/).filter(Boolean).slice(-boundedLimit).flatMap((line) => {
      try { return [JSON.parse(line) as LinkedInAuditEntry]; } catch { return []; }
    });
  } catch {
    return [];
  }
}
