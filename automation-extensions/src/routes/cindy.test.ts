import assert from "node:assert/strict";
import test from "node:test";
import { mayFollowLinkedInRedirect } from "./cindy";

test("redirect follow is never permitted for a LinkedIn createMessage POST", () => {
  assert.equal(mayFollowLinkedInRedirect("GET"), true);
  assert.equal(mayFollowLinkedInRedirect("POST"), false);
});
