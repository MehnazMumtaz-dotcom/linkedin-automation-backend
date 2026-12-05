import { createHash } from "crypto";

/** A non-reversible identifier used only for session state and audit logs. */
export function shortSessionHash(rawCookies: string | null | undefined): string | null {
  if (!rawCookies) return null;
  const liAt = rawCookies.match(/(?:^|;\s*)li_at=([^;]+)/)?.[1];
  if (!liAt) return null;
  return createHash("sha256").update(liAt).digest("hex").slice(0, 8);
}
