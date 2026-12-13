import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAccountUrn, threadKey } from "./accountScope";
import { inboxConversationUrns } from "./cindyInbox";

test("threadKey matches both LinkedIn URN forms of the same 1:1 thread", () => {
  const modern = "urn:li:msg_conversation:(urn:li:fsd_profile:ACoAAB123,2-YTk0ZmM5)";
  const legacy = "urn:li:messagingThread:2-YTk0ZmM5";
  assert.equal(threadKey(modern), "2-YTk0ZmM5");
  assert.equal(threadKey(legacy), "2-YTk0ZmM5");
  assert.equal(threadKey("urn:li:fsd_profile:ACoAAB123"), null, "a profile is not a thread");
  assert.equal(threadKey("free text"), null);
});

test("normalizeAccountUrn accepts member URNs only", () => {
  assert.equal(normalizeAccountUrn("urn:li:fsd_profile:ACoAAB123"), "urn:li:fsd_profile:ACoAAB123");
  assert.equal(normalizeAccountUrn("urn:li:fs_miniProfile:ACoAAB123"), "urn:li:fsd_profile:ACoAAB123");
  assert.equal(normalizeAccountUrn("urn:li:fsd_profile:bad value"), null);
  assert.equal(normalizeAccountUrn(""), null);
  assert.equal(normalizeAccountUrn(42), null);
});

test("inboxConversationUrns lists every conversation entity URN", () => {
  const raw = { data: { messengerConversationsBySyncToken: { elements: [
    { entityUrn: "urn:li:msg_conversation:(urn:li:fsd_profile:ME,2-AAA)" },
    { entityUrn: "urn:li:msg_conversation:(urn:li:fsd_profile:ME,2-BBB)" },
    { nope: true },
  ] } } };
  assert.deepEqual(inboxConversationUrns(raw), [
    "urn:li:msg_conversation:(urn:li:fsd_profile:ME,2-AAA)",
    "urn:li:msg_conversation:(urn:li:fsd_profile:ME,2-BBB)",
  ]);
  assert.deepEqual(inboxConversationUrns(null), []);
});
