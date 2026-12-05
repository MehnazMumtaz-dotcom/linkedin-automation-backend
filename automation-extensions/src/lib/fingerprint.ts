import { createHash } from "crypto";
import { getBotSession, supabase } from "./supabase";

/**
 * A stable description of the browser that supplied a LinkedIn session.  It is
 * captured by the extension and stored alongside the cookies; it is never
 * logged or returned by public API routes.
 */
export interface SessionFingerprint {
  userAgent: string;
  userAgentData: {
    brands: Array<{ brand: string; version: string }>;
    platform: string;
    mobile: boolean;
  };
  timezone: string;
  timezoneOffset: number;
  locale: string;
  viewport: { width: number; height: number; deviceScaleFactor: number };
  clientVersion: string;
}

const FALLBACK_CLIENT_VERSION = "1.13.43299";
const FALLBACK_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function cleanString(value: unknown, fallback: string, max = 512): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value.trim().slice(0, max);
  return cleaned || fallback;
}

function stableFallback(sessionSecret: string): SessionFingerprint {
  const hash = createHash("sha256").update(sessionSecret).digest();
  const profiles = [
    { width: 1366, height: 768, deviceScaleFactor: 1 },
    { width: 1440, height: 900, deviceScaleFactor: 1 },
    { width: 1536, height: 864, deviceScaleFactor: 1.25 },
  ];
  const viewport = profiles[hash[0] % profiles.length];
  const chromeMajor = 134 + (hash[1] % 3);
  const userAgent = FALLBACK_UA.replace("Chrome/136.0.0.0", `Chrome/${chromeMajor}.0.0.0`);
  return {
    userAgent,
    userAgentData: {
      brands: [
        { brand: "Chromium", version: String(chromeMajor) },
        { brand: "Google Chrome", version: String(chromeMajor) },
        { brand: "Not.A/Brand", version: "99" },
      ],
      platform: "Windows",
      mobile: false,
    },
    timezone: "UTC",
    timezoneOffset: 0,
    locale: "en-US",
    viewport,
    clientVersion: FALLBACK_CLIENT_VERSION,
  };
}

function chromeMajor(userAgent: string): string {
  return userAgent.match(/Chrome\/(\d+)/)?.[1] ?? "136";
}

function normaliseBrands(value: unknown, fallbackUa: string): Array<{ brand: string; version: string }> {
  const brands = Array.isArray(value)
    ? value.flatMap((entry) => {
      const record = asRecord(entry);
      const brand = cleanString(record.brand, "", 64);
      const version = cleanString(record.version, "", 32);
      return /^[A-Za-z0-9 .\-/]+$/.test(brand) && /^[A-Za-z0-9._-]+$/.test(version)
        ? [{ brand, version }]
        : [];
    })
    : [];
  if (brands.length) return brands.slice(0, 8);
  const major = chromeMajor(fallbackUa);
  return [
    { brand: "Chromium", version: major },
    { brand: "Google Chrome", version: major },
    { brand: "Not.A/Brand", version: "99" },
  ];
}

/** Normalise untrusted extension input without retaining unrelated browser data. */
export function normalizeSessionFingerprint(input: unknown, sessionSecret: string): SessionFingerprint {
  const fallback = stableFallback(sessionSecret);
  const record = asRecord(input);
  const uaData = asRecord(record.userAgentData);
  const viewport = asRecord(record.viewport);
  const userAgent = cleanString(record.userAgent, fallback.userAgent);
  const platform = cleanString(uaData.platform, fallback.userAgentData.platform, 64);
  const timezone = cleanString(record.timezone, fallback.timezone, 128);
  const locale = cleanString(record.locale, fallback.locale, 32);
  const width = Number(viewport.width);
  const height = Number(viewport.height);
  const density = Number(viewport.deviceScaleFactor);
  const offset = Number(record.timezoneOffset);

  return {
    userAgent,
    userAgentData: {
      brands: normaliseBrands(uaData.brands, userAgent),
      platform: /^[A-Za-z0-9 ._-]+$/.test(platform) ? platform : fallback.userAgentData.platform,
      mobile: typeof uaData.mobile === "boolean" ? uaData.mobile : false,
    },
    timezone: /^[A-Za-z_+\-/]+$/.test(timezone) ? timezone : fallback.timezone,
    timezoneOffset: Number.isFinite(offset) && offset >= -14 && offset <= 14 ? offset : fallback.timezoneOffset,
    locale: /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})?$/.test(locale) ? locale.replace("_", "-") : fallback.locale,
    viewport: {
      width: Number.isFinite(width) && width >= 320 && width <= 7680 ? Math.round(width) : fallback.viewport.width,
      height: Number.isFinite(height) && height >= 320 && height <= 4320 ? Math.round(height) : fallback.viewport.height,
      deviceScaleFactor: Number.isFinite(density) && density >= 0.5 && density <= 4 ? density : fallback.viewport.deviceScaleFactor,
    },
    clientVersion: cleanString(record.clientVersion, FALLBACK_CLIENT_VERSION, 64),
  };
}

export function buildLiTrack(fingerprint: SessionFingerprint): string {
  const viewport = fingerprint.viewport;
  return JSON.stringify({
    clientVersion: fingerprint.clientVersion,
    mpVersion: fingerprint.clientVersion,
    osName: "web",
    timezoneOffset: fingerprint.timezoneOffset,
    timezone: fingerprint.timezone,
    deviceFormFactor: fingerprint.userAgentData.mobile ? "MOBILE" : "DESKTOP",
    mpName: "voyager-web",
    displayDensity: viewport.deviceScaleFactor,
    displayWidth: viewport.width,
    displayHeight: viewport.height,
  });
}

export function buildStableLinkedInHeaders(
  cookieString: string,
  csrfToken: string | null,
  fingerprint: SessionFingerprint,
  accept: string,
  referer: string,
  mode: "navigate" | "cors" = "cors",
): Record<string, string> {
  const secChUa = fingerprint.userAgentData.brands
    .map(({ brand, version }) => `"${brand}";v="${version}"`)
    .join(", ");
  const headers: Record<string, string> = {
    Cookie: cookieString,
    "User-Agent": fingerprint.userAgent,
    Accept: accept,
    "Accept-Language": `${fingerprint.locale},${fingerprint.locale.split("-")[0]};q=0.9`,
    Referer: referer,
    "sec-ch-ua": secChUa,
    "sec-ch-ua-mobile": fingerprint.userAgentData.mobile ? "?1" : "?0",
    "sec-ch-ua-platform": `"${fingerprint.userAgentData.platform}"`,
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-Mode": mode,
  };
  if (mode === "navigate") {
    headers["Sec-Fetch-User"] = "?1";
    headers["Sec-Fetch-Dest"] = "document";
    headers["Upgrade-Insecure-Requests"] = "1";
    headers.Origin = "https://www.linkedin.com";
  } else {
    headers["Sec-Fetch-Dest"] = "empty";
  }
  if (csrfToken) {
    headers["csrf-token"] = csrfToken;
    headers["x-li-lang"] = "en_US";
    headers["x-restli-protocol-version"] = "2.0.0";
    headers["x-li-track"] = buildLiTrack(fingerprint);
  }
  return headers;
}

/**
 * Returns the stored fingerprint. Old session rows are upgraded once with a
 * deterministic fallback derived from the session secret, never by random choice.
 */
export async function getSessionFingerprint(cookieString: string): Promise<SessionFingerprint> {
  try {
    const session = await getBotSession("cindy");
    const extra = asRecord(session?.extra_data);
    const stored = extra.fingerprint;
    const fingerprint = normalizeSessionFingerprint(stored, cookieString);
    if (!stored && session?.id) {
      await supabase
        .from("bot_sessions")
        .update({ extra_data: { ...extra, fingerprint } })
        .eq("id", session.id);
    }
    return fingerprint;
  } catch {
    return normalizeSessionFingerprint(undefined, cookieString);
  }
}
