# Backend transport safety

## Cindy default: Chrome extension relay

`CINDY_ENGINE` defaults to `extension`. In this mode the Python Playwright Cindy
cron, manual tick, and direct follow-up sender refuse to run. Cindy inbox reads
and messages are performed by the LinkedIn Session Manager extension from the
user's existing LinkedIn tab.

Set `CINDY_ENGINE=python` only for an isolated headless-server deployment where
there is no concurrent real-browser LinkedIn session. Do not run it alongside
the Chrome extension relay.

## Scraper warning

The scraper still uses a copied LinkedIn session in a Playwright context. That
can carry account-risk and session-revocation risk. Use it rarely, keep it out
of parallel operation with Cindy, and never run it at the same time as the
extension relay for the same LinkedIn account.

## Audit log

Redacted LinkedIn transport events append to `backend/linkedin-audit.log` and
are capped at 2,000 lines. Entries contain only timestamp, client/caller,
HTTP method, URL path, status, auth indicators, and the first eight characters
of a SHA-256 `li_at` hash. Cookie values, headers, and message bodies are not
written.
