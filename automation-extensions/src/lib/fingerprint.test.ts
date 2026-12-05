import assert from "node:assert/strict";
import test from "node:test";
import { buildStableLinkedInHeaders, normalizeSessionFingerprint } from "./fingerprint";

test("stored fingerprint builds byte-identical LinkedIn headers", () => {
  const fingerprint = normalizeSessionFingerprint({
    userAgent: "Mozilla/5.0 test Chrome/136.0.0.0",
    userAgentData: {
      brands: [{ brand: "Chromium", version: "136" }, { brand: "Google Chrome", version: "136" }],
      platform: "Windows",
      mobile: false,
    },
    timezone: "Asia/Karachi",
    timezoneOffset: 5,
    locale: "en-US",
    viewport: { width: 1920, height: 1080, deviceScaleFactor: 1 },
  }, "test-session");
  const first = buildStableLinkedInHeaders("li_at=test; JSESSIONID=ajax:test", "ajax:test", fingerprint, "application/json", "https://www.linkedin.com/feed/");
  const second = buildStableLinkedInHeaders("li_at=test; JSESSIONID=ajax:test", "ajax:test", fingerprint, "application/json", "https://www.linkedin.com/feed/");
  assert.deepEqual(second, first);
});
