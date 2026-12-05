import assert from "node:assert/strict";
import test from "node:test";
import { parseUnread } from "./cindyInbox";

const viewer = "urn:li:fsd_profile:self";
const message = (name: string, text: string, actor = "urn:li:fsd_profile:other") => ({
  entityUrn: `urn:li:msg_message:${name}`,
  deliveredAt: 100,
  actor: { hostIdentityUrn: actor, participantType: { member: { firstName: { text: name }, lastName: { text: "" } } } },
  body: { text },
});
const raw = (elements: unknown[]) => ({ data: { messengerConversationsBySyncToken: { elements } } });

test("parseUnread retains real unread messages and excludes own latest messages", () => {
  const result = parseUnread(raw([
    { backendUrn: "urn:li:messagingThread:one", read: false, messages: { elements: [message("Ava", "Hello")] } },
    { backendUrn: "urn:li:messagingThread:two", unreadCount: 1, messages: { elements: [message("Me", "Sent", viewer)] } },
  ]), viewer);
  assert.equal(result.unread.length, 1);
  assert.equal(result.summary.excluded.ownLatestMessage, 1);
});

test("parseUnread prefers the canonical conversation URN used by message sends", () => {
  const canonical = "urn:li:msg_conversation:(urn:li:fsd_profile:me,2-thread)";
  const result = parseUnread(raw([
    {
      backendUrn: "urn:li:messagingThread:2-thread",
      sdkEntityUrn: canonical,
      read: false,
      messages: { elements: [message("Ava", "Hello")] },
    },
  ]), viewer);
  assert.equal(result.unread[0]?.conversationUrn, canonical);
});

test("parseUnread excludes LinkedIn system and sponsored threads", () => {
  const result = parseUnread(raw([
    { backendUrn: "urn:li:messagingThread:system", read: false, messages: { elements: [message("Melissa from LinkedIn", "Job alert")] } },
    { backendUrn: "urn:li:messagingThread:promo", unreadCount: 1, category: "INMAIL_SPONSORED", messages: { elements: [message("Company", "Offer")] } },
  ]), viewer);
  assert.equal(result.unread.length, 0);
  assert.equal(result.summary.excluded.systemOrPromo, 2);
});
