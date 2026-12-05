import { Router, Request, Response, NextFunction } from "express";
import { parseCookieString, extractJsessionId, getLinkedInCookies } from "../lib/linkedin";
import { buildStableLinkedInHeaders, getSessionFingerprint } from "../lib/fingerprint";
import { requireApiKey } from "../middleware/auth";
import { readLinkedInAudit, writeLinkedInAudit, writeRedactedLinkedInAudit } from "../lib/linkedinAudit";
import { isKnownFailedLinkedInSession } from "../lib/sessionState";

const router = Router();

function requireDevelopment(_req: Request, res: Response, next: NextFunction): void {
  if (process.env.NODE_ENV === "production") {
    res.status(404).json({ error: "Debug audit is available only in development." });
    return;
  }
  next();
}

router.get("/linkedin-audit", requireApiKey, requireDevelopment, async (req: Request, res: Response): Promise<void> => {
  const requested = Number(req.query.limit ?? 200);
  res.json({ entries: await readLinkedInAudit(requested) });
});

router.post("/linkedin-audit", requireApiKey, requireDevelopment, async (req: Request, res: Response): Promise<void> => {
  await writeRedactedLinkedInAudit(req.body ?? {});
  res.status(202).json({ success: true });
});

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#x2F;/g, "/")
    .replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function extractCodeBlocks(html: string): string[] {
  const results: string[] = [];
  const blocks = html.match(/<code[^>]*>([\s\S]*?)<\/code>/gi) ?? [];
  for (const block of blocks) {
    let inner = block.replace(/<code[^>]*>/i, "").replace(/<\/code>/i, "").trim();
    if (inner.startsWith("<!--")) inner = inner.replace(/^<!--\s*/, "").replace(/\s*-->$/, "").trim();
    inner = decodeHtmlEntities(inner);
    if (!inner.startsWith("{") && !inner.startsWith("[")) continue;
    results.push(inner);
  }
  return results;
}

async function debugLinkedInFetch(url: string, init: RequestInit, rawCookies: string): Promise<globalThis.Response> {
  const response = await fetch(url, init);
  const location = response.headers.get("location") || response.url || "";
  const deleted = response.headers.getSetCookie?.().some((cookie) => /^li_at=/i.test(cookie.trim()) && /(delete me|max-age=0)/i.test(cookie)) ?? false;
  void writeLinkedInAudit({ client: "node", caller: "profile", method: (init.method ?? "GET").toUpperCase(), url, status: response.status, liAtDeleted: deleted, authRedirect: /\/(login|authwall|checkpoint|challenge|platform-change|uas\/)/.test(location), rawCookies });
  return response;
}

// GET /api/debug?name=vanityName
router.get("/", async (req: Request, res: Response): Promise<void> => {
  if (process.env.ALLOW_SERVER_LINKEDIN !== "true") {
    res.status(403).json({ error: "Server-side LinkedIn debugging is disabled. Use the Chrome extension relay and /api/debug/linkedin-audit instead." });
    return;
  }
  const sessionCookie = await getLinkedInCookies(req);
  if (!sessionCookie) {
    res.status(401).json({ error: "No li_session cookie — please log in first" });
    return;
  }
  if (isKnownFailedLinkedInSession(sessionCookie)) {
    res.status(401).json({ error: "Reconnect LinkedIn before making another server request." });
    return;
  }

  const vanityName = (req.query.name as string) ?? "jasirullahkhan";

  const cookies = parseCookieString(sessionCookie);
  const jsessionId = extractJsessionId(sessionCookie);
  const csrf = jsessionId ?? "ajax:0000000000000000000";

  const cookieParts: string[] = [];
  if (cookies["li_at"]) cookieParts.push(`li_at=${cookies["li_at"]}`);
  if (jsessionId) cookieParts.push(`JSESSIONID="${jsessionId}"`);
  for (const [k, v] of Object.entries(cookies)) {
    if (k === "li_at" || k === "JSESSIONID") continue;
    cookieParts.push(`${k}=${v}`);
  }
  const cookieHeader = cookieParts.join("; ");
  const fingerprint = await getSessionFingerprint(sessionCookie);

  const htmlHeaders = buildStableLinkedInHeaders(
    cookieHeader, csrf, fingerprint, "text/html,application/xhtml+xml,*/*;q=0.8", "https://www.linkedin.com/feed/", "navigate",
  );
  const apiHeaders = buildStableLinkedInHeaders(
    cookieHeader, csrf, fingerprint, "application/vnd.linkedin.normalized+json+2.1", "https://www.linkedin.com/feed/",
  );

  const results: Record<string, any> = {
    sessionInfo: {
      cookieKeys: Object.keys(cookies),
      hasLiAt: !!cookies["li_at"],
      hasJsessionId: !!jsessionId,
    },
  };

  // 1. Activity page HTML inspection
  try {
    const r = await debugLinkedInFetch(`https://www.linkedin.com/in/${vanityName}/recent-activity/all/`, {
      headers: htmlHeaders,
      redirect: "follow",
    }, sessionCookie);
    const html = await r.text();

    const jsonBlocks = extractCodeBlocks(html);
    const blockSummaries = [];

    for (let i = 0; i < jsonBlocks.length; i++) {
      try {
        const parsed: any = JSON.parse(jsonBlocks[i]);
        const keys = Object.keys(parsed ?? {});
        const included: any[] = Array.isArray(parsed?.included) ? parsed.included : [];
        const elements: any[] = Array.isArray(parsed?.elements) ? parsed.elements : [];
        const dataElements: any[] = Array.isArray(parsed?.data?.elements) ? parsed.data.elements : [];

        const allItems = [...included, ...elements, ...dataElements];
        const urns = allItems
          .map((item) => item?.entityUrn ?? item?.urn ?? item?.["$type"] ?? null)
          .filter(Boolean)
          .slice(0, 20);

        const postLikeItems = allItems
          .filter((item: any) => {
            const urn = item?.entityUrn ?? item?.urn ?? "";
            return urn.includes("activity") || urn.includes("ugcPost") || urn.includes("share") || urn.includes("update") || item?.commentary || item?.shareCommentary;
          })
          .map((item: any) => ({
            entityUrn: item?.entityUrn ?? item?.urn ?? "?",
            type: item?.["$type"] ?? "?",
            hasCommentary: !!item?.commentary,
            commentaryText: (item?.commentary?.text?.text ?? item?.commentary?.text ?? "").slice(0, 100),
            hasShareCommentary: !!item?.shareCommentary,
          }));

        if (keys.length > 0) {
          blockSummaries.push({ blockIndex: i, topLevelKeys: keys, includedCount: included.length, elementsCount: elements.length, dataElementsCount: dataElements.length, sampleUrns: urns, postLikeItems: postLikeItems.slice(0, 5) });
        }
      } catch {
        blockSummaries.push({ blockIndex: i, parseError: true });
      }
    }

    results.activityPage = {
      status: r.status,
      htmlLength: html.length,
      hasAuthWall: html.includes("authwall") || html.includes("login-form"),
      rawUrnMatches: (html.match(/urn:li:activity:/g) ?? []).length,
      decodedUrnMatches: (decodeHtmlEntities(html).match(/urn:li:activity:\d+/g) ?? []).length,
      jsonBlockCount: jsonBlocks.length,
      blockSummaries,
    };
  } catch (e) {
    results.activityPage = { error: String(e) };
  }

  // 2. Multiple Voyager API endpoints
  const apiEndpoints = [
    `https://www.linkedin.com/voyager/api/feed/dash/feedUpdates?q=profileUpdatesByMemberShareFeed&memberIdentity=${vanityName}&count=5&start=0`,
    `https://www.linkedin.com/voyager/api/identity/profileUpdatesV2?publicIdentifier=${vanityName}&q=memberShareFeed&count=5&start=0`,
    `https://www.linkedin.com/voyager/api/feed/updates?q=memberShareFeed&identifier=${vanityName}&count=5&start=0`,
    `https://www.linkedin.com/voyager/api/identity/profiles/${vanityName}/feed?count=5&start=0`,
  ];

  results.apiEndpoints = {};
  for (const url of apiEndpoints) {
    const label = url.split("?")[0].split("/").slice(-2).join("/");
    try {
      const r = await debugLinkedInFetch(url, { headers: apiHeaders, redirect: "follow" }, sessionCookie);
      const text = r.ok ? await r.text() : null;
      let parsed = null;
      if (text) {
        try { parsed = JSON.parse(text) as any; } catch { /* not JSON */ }
      }
      results.apiEndpoints[label] = {
        status: r.status,
        responseLen: text?.length ?? 0,
        topLevelKeys: parsed ? Object.keys(parsed).slice(0, 10) : [],
        elementsCount: Array.isArray(parsed?.elements) ? (parsed?.elements as any[]).length : "N/A",
        includedCount: Array.isArray(parsed?.included) ? (parsed?.included as any[]).length : "N/A",
        preview: text?.slice(0, 400) ?? null,
      };
    } catch (e) {
      results.apiEndpoints[label] = { error: String(e) };
    }
  }

  res.json(results);
});

export default router;
