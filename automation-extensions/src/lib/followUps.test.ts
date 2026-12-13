import assert from "node:assert/strict";
import test from "node:test";
import { computeNextScheduledAt, isLinkedInMessageTarget, markReadRepliesReplied, renderTemplate } from "./followUps";
import { supabase } from "./supabase";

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

test("a reply already read on LinkedIn stops the chain, an older message does not", async () => {
  const sentAt = "2026-12-13T03:00:00.000Z";
  const rows = [
    { id: "r1", user_id: "conv-1", user_name: "Ava", original_message_sent_at: sentAt },
    { id: "r2", user_id: "conv-2", user_name: "Ali", original_message_sent_at: sentAt },
  ];
  let updated: string[] = [];
  const original = (supabase as any).from;
  (supabase as any).from = (table: string) => {
    let update = false;
    const q: any = {
      select: () => q, eq: () => q, limit: () => q,
      update: () => ((update = true), q),
      in: (column: string, values: string[]) => { if (update && column === "id") updated = values; return q; },
      maybeSingle: async () => ({ data: { id: "bot" }, error: null }),
      single: async () => ({ data: { id: "bot" }, error: null }),
      then: (done: (result: unknown) => void) => done({ data: table === "bots" ? [{ id: "bot" }] : rows, error: null }),
    };
    return q;
  };
  try {
    const names = await markReadRepliesReplied("cindy", [
      { conversationUrn: "conv-1", senderUrn: "p1", deliveredAt: Date.parse(sentAt) + 60_000 },
      { conversationUrn: "conv-2", senderUrn: "p2", deliveredAt: Date.parse(sentAt) - 60_000 },
    ]);
    assert.deepEqual(names, ["Ava"]);
    assert.deepEqual(updated, ["r1"]);
  } finally {
    (supabase as any).from = original;
  }
});
