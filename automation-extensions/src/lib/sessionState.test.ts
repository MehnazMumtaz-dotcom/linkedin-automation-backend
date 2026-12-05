import assert from "node:assert/strict";
import test from "node:test";
import {
  clearFailedLinkedInSession,
  isKnownFailedLinkedInSession,
  rememberFailedLinkedInSession,
} from "./sessionState";

const first = "li_at=first-session; JSESSIONID=ajax:first";
const second = "li_at=second-session; JSESSIONID=ajax:second";

test("a failed li_at is short-circuited until a different session is stored", () => {
  clearFailedLinkedInSession();
  rememberFailedLinkedInSession(first);
  assert.equal(isKnownFailedLinkedInSession(first), true);
  assert.equal(isKnownFailedLinkedInSession(second), false);

  // Metadata work for the same session must not unsuspend it.
  clearFailedLinkedInSession(first);
  assert.equal(isKnownFailedLinkedInSession(first), true);

  // A replacement session is allowed to resume the flow.
  clearFailedLinkedInSession(second);
  assert.equal(isKnownFailedLinkedInSession(first), false);
});
