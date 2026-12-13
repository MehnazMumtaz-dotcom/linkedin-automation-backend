/**
 * Parse and validate LinkedIn *person profile* URLs typed or pasted by the user.
 *
 * Accepts one per line, or separated by spaces / commas / semicolons, or even
 * glued together ("…/in/a…/in/b"). Every valid entry is normalised to
 * https://www.linkedin.com/in/<vanity>/ so duplicates collapse.
 */

export type InvalidProfileUrl = { input: string; reason: string };

export type ParsedProfileUrls = {
  valid: string[];
  invalid: InvalidProfileUrl[];
  duplicates: string[];
};

// Vanity names: letters (any language), digits, hyphen, underscore; LinkedIn allows 3–100.
const VANITY_RE = /^[\p{L}\p{N}_-]{3,100}$/u;
const PROFILE_RE = /^(?:https?:\/\/)?(?:[a-z]{2,3}\.|www\.|m\.)?linkedin\.com\/(?:mwlite\/)?in\/([^/?#\s]+)/i;

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function reasonFor(token: string): string {
  const t = token.toLowerCase();
  if (!t.includes("linkedin.com")) return "Not a LinkedIn link";
  if (/linkedin\.com\/company\//.test(t)) return "Company page — enter a person's profile (linkedin.com/in/…)";
  if (/linkedin\.com\/(posts|feed|pulse)\//.test(t)) return "Post link — enter the author's profile (linkedin.com/in/…)";
  if (/linkedin\.com\/(school|groups|jobs|events|showcase)\//.test(t)) return "Not a person's profile (needs linkedin.com/in/…)";
  if (/linkedin\.com\/in\/?$/.test(t)) return "Profile name missing after /in/";
  return "Not a valid profile link (expected linkedin.com/in/username)";
}

/** Split free text into candidate tokens. */
function tokenize(text: string): string[] {
  return text
    .split(/[\s,;|]+/)
    .flatMap((tok) => tok.split(/(?=https?:\/\/)/i)) // glued "…https://…https://…"
    // glued without scheme: "linkedin.com/in/alinkedin.com/in/b"
    .flatMap((tok) => ((tok.match(/linkedin\.com\//gi) || []).length > 1 ? tok.split(/(?=(?:www\.)?linkedin\.com\/)/i) : [tok]))
    .map((t) => t.trim().replace(/^[<("'\[]+|[>)"'\].]+$/g, ""))
    .filter(Boolean);
}

/** Validate a single URL. Returns the canonical URL or an error reason. */
export function normalizeProfileUrl(raw: string): { url: string; vanity: string } | { error: string } {
  const token = raw.trim();
  if (!token) return { error: "Please enter a LinkedIn profile URL" };
  const m = token.match(PROFILE_RE);
  if (!m) return { error: reasonFor(token) };
  const vanity = decode(m[1]).replace(/\/+$/, "");
  if (!VANITY_RE.test(vanity)) return { error: "Profile name in the link looks wrong" };
  return { url: `https://www.linkedin.com/in/${encodeURIComponent(vanity)}/`, vanity };
}

export function parseProfileUrls(text: string): ParsedProfileUrls {
  const valid: string[] = [];
  const invalid: InvalidProfileUrl[] = [];
  const duplicates: string[] = [];
  const seen = new Set<string>();

  for (const token of tokenize(text)) {
    const r = normalizeProfileUrl(token);
    if ("error" in r) {
      invalid.push({ input: token.length > 80 ? token.slice(0, 77) + "…" : token, reason: r.error });
      continue;
    }
    const key = r.vanity.toLowerCase();
    if (seen.has(key)) {
      duplicates.push(r.url);
      continue;
    }
    seen.add(key);
    valid.push(r.url);
  }
  return { valid, invalid, duplicates };
}
