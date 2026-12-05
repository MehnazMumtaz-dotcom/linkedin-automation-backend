import assert from "node:assert/strict";
import test from "node:test";
import { isRealSessionReplacement } from "./sessionWatcher";

test("metadata-only fingerprint update is not a session renewal", () => {
  assert.equal(isRealSessionReplacement({
    eventType: "UPDATE",
    old: { session_type: "li_session", status: "active", extra_data: { liAtHash: "11111111", fingerprint: {} } },
    new: { session_type: "li_session", status: "active", extra_data: { liAtHash: "11111111", fingerprint: { viewport: {} } } },
  }), false);
});

test("changed session hash or inactive-to-active transition is a renewal", () => {
  assert.equal(isRealSessionReplacement({ eventType: "UPDATE", old: { session_type: "li_session", status: "active", extra_data: { liAtHash: "11111111" } }, new: { session_type: "li_session", status: "active", extra_data: { liAtHash: "22222222" } } }), true);
  assert.equal(isRealSessionReplacement({ eventType: "UPDATE", old: { session_type: "li_session", status: "expired" }, new: { session_type: "li_session", status: "active", extra_data: { liAtHash: "22222222" } } }), true);
});

test("an UPDATE without an old row is ignored rather than clearing an alert", () => {
  assert.equal(isRealSessionReplacement({
    eventType: "UPDATE",
    new: { session_type: "li_session", status: "active", extra_data: { liAtHash: "22222222" } },
  }), false);
});
