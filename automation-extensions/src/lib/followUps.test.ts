import assert from "node:assert/strict";
import test from "node:test";
import { computeNextScheduledAt, isLinkedInMessageTarget, renderTemplate } from "./followUps";

test("only LinkedIn conversation or profile URNs can be messaged by the extension", () => {
  assert.equal(isLinkedInMessageTarget("urn:li:msg_conversation:(urn:li:fsd_profile:me,2-abc)"), true);
  assert.equal(isLinkedInMessageTarget("urn:li:messagingThread:2-abc"), true);
  assert.equal(isLinkedInMessageTarget("urn:li:fsd_profile:ACoAA123"), true);
  assert.equal(isLinkedInMessageTarget("john.doe@example.com"), false);
  assert.equal(isLinkedInMessageTarget(undefined), false);
});

test("templates fill known variables and leave unknown ones untouched", () => {
  assert.equal(renderTemplate("Hi {{user_name}}, {{days_waiting}} day(s) {{other}}", { user_name: "Ava", days_waiting: "2" }), "Hi Ava, 2 day(s) {{other}}");
});

test("no follow-up is scheduled after the fifth", () => {
  assert.equal(computeNextScheduledAt(new Date().toISOString(), 5), null);
  const next = computeNextScheduledAt(new Date().toISOString(), 0, 1);
  assert.ok(next && Date.parse(next) > Date.now() + 59 * 60_000);
});
