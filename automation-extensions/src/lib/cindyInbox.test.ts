import assert from "node:assert/strict";
import test from "node:test";
import { parseUnread, inboxViewerAccount } from "./cindyInbox";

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

test("parseUnread skips threads LinkedIn files under a sponsored category", () => {
  const result = parseUnread(raw([
    { backendUrn: "urn:li:messagingThread:ad", categories: ["INBOX", "SPONSORED"], read: false, messages: { elements: [message("Promo", "Buy now")] } },
    { backendUrn: "urn:li:messagingThread:real", categories: ["INBOX", "PRIMARY_INBOX"], read: false, messages: { elements: [message("Ava", "Hi")] } },
  ]), viewer);
  assert.deepEqual(result.unread.map((m) => m.senderName), ["Ava"]);
  assert.equal(result.summary.excluded.systemOrPromo, 1);
});

test("parseUnread lists recent read conversations whose last message is from the other person", () => {
  const viewer = "urn:li:fsd_profile:viewer";
  const now = 1_800_000_000_000;
  const msg = (actor: string, at: number, text = "hello") => ({
    entityUrn: `urn:li:msg_message:${actor}-${at}`, deliveredAt: at, body: { text },
    actor: { hostIdentityUrn: actor, participantType: { member: { firstName: { text: "Ali" }, lastName: { text: "Khan" } } } },
  });
  const conv = (id: string, read: boolean, m: any) => ({
    entityUrn: `urn:li:msg_conversation:${id}`, read, unreadCount: read ? 0 : 1, messages: { elements: [m] },
  });
  const result = parseUnread({ data: { messengerConversationsBySyncToken: { elements: [
    conv("a", true, msg("urn:li:fsd_profile:ali", now - 60_000)),          // read, theirs, recent → awaiting
    conv("b", true, msg(viewer, now - 60_000)),                            // read, mine → no
    conv("c", true, msg("urn:li:fsd_profile:old", now - 30 * 86_400_000)), // read, too old → no
    conv("d", false, msg("urn:li:fsd_profile:sara", now - 1000)),          // unread → unread list
  ] } } }, viewer, now);
  assert.equal(result.unread.length, 1);
  assert.equal(result.awaitingReply.length, 1);
  assert.equal(result.awaitingReply[0].senderName, "Ali Khan");
  assert.equal(result.awaitingReply[0].status, "read");
  assert.equal(result.summary.awaitingReply, 1);
});

test("inboxViewerAccount reads the mailbox owner's own participant entry", () => {
  const viewer = "urn:li:fsd_profile:VIEWER1";
  const member = (first: string, last: string, distance: string, extra: Record<string, unknown> = {}) => ({
    profileUrl: `https://www.linkedin.com/in/ACoAA${first}1234567890`,
    firstName: { text: first }, lastName: { text: last }, distance,
    headline: { text: `${first} headline` },
    profilePicture: {
      rootUrl: "https://media.licdn.com/dms/image/v2/ABC/profile-displayphoto-shrink_",
      artifacts: [
        { width: 100, fileIdentifyingUrlPathSegment: "100_100/x.jpg" },
        { width: 800, fileIdentifyingUrlPathSegment: "800_800/x.jpg" },
        { width: 200, fileIdentifyingUrlPathSegment: "200_200/x.jpg" },
      ],
    },
    ...extra,
  });
  const raw = { data: { messengerConversationsBySyncToken: { elements: [{
    conversationParticipants: [
      { hostIdentityUrn: "urn:li:fsd_profile:OTHER", participantType: { member: member("Sara", "Ali", "DISTANCE_1") } },
      { hostIdentityUrn: viewer, participantType: { member: member("Me", "Myself", "SELF") } },
    ],
  }] } } };

  const account = inboxViewerAccount(raw, viewer);
  assert.equal(account?.name, "Me Myself");
  assert.equal(account?.headline, "Me headline");
  assert.equal(account?.pictureUrl, "https://media.licdn.com/dms/image/v2/ABC/profile-displayphoto-shrink_200_200/x.jpg");
  assert.match(account?.profileUrl ?? "", /^https:\/\/www\.linkedin\.com\/in\/ACoAAMe/);
  assert.equal(account?.publicIdentifier, "", "member-id URLs are not vanity names");

  // Without a viewer URN the SELF marker decides; with a wrong one nobody matches.
  assert.equal(inboxViewerAccount(raw, "")?.name, "Me Myself");
  assert.equal(inboxViewerAccount(raw, "urn:li:fsd_profile:NOBODY"), null);
  // Picture from another host is dropped.
  const evil = JSON.parse(JSON.stringify(raw));
  evil.data.messengerConversationsBySyncToken.elements[0].conversationParticipants[1].participantType.member.profilePicture.rootUrl = "https://evil.example/";
  assert.equal(inboxViewerAccount(evil, viewer)?.pictureUrl, "");
});

test("sponsored messages from a person and archived chats are not treated as inbox messages", () => {
  const viewer = "urn:li:fsd_profile:VIEWER1";
  const chat = (extra: Record<string, unknown>) => ({
    read: false, unreadCount: 1, entityUrn: "urn:li:msg_conversation:(a,1)", categories: ["INBOX", "PRIMARY_INBOX"], ...extra,
    messages: { elements: [{ deliveredAt: Date.now(), body: { text: "hello" }, actor: { hostIdentityUrn: "urn:li:fsd_profile:other", participantType: { member: { firstName: { text: "Ava" } } } } }] },
  });
  const count = (extra: Record<string, unknown>) => parseUnread({ data: { messengerConversationsBySyncToken: { elements: [chat(extra)] } } }, viewer).unread.length;
  assert.equal(count({}), 1);
  assert.equal(count({ disabledFeatures: [{ disabledFeature: "REPLY_TO_MESSAGE" }] }), 1);
  assert.equal(count({ categories: ["ARCHIVE", "INMAIL"] }), 0);
  assert.equal(count({ contentMetadata: { conversationAdContent: {} } }), 0);
  assert.equal(count({ disabledFeatures: [{ disabledFeature: "REPLY" }] }), 0);
});

test("shows every unread message of a chat, not only the latest", () => {
  const viewer = "urn:li:fsd_profile:VIEWER1";
  const message = (id: string, text: string, at: number, from = "urn:li:fsd_profile:other") => ({
    entityUrn: id, deliveredAt: at, body: { text }, actor: { hostIdentityUrn: from, participantType: { member: { firstName: { text: "Ava" } } } },
  });
  const now = Date.now();
  const elements = [message("m4", "price?", now), message("m1", "old", now - 4000), message("m3", "modules?", now - 1000), message("m2", "hello", now - 2000), message("m0", "our reply", now - 3000, viewer)];
  const parse = (unreadCount: number) => parseUnread({ data: { messengerConversationsBySyncToken: { elements: [
    { read: false, unreadCount, entityUrn: "urn:li:msg_conversation:(a,1)", messages: { elements } },
  ] } } }, viewer).unread[0];
  assert.equal(parse(5).messageText, "hello\nmodules?\nprice?");
  assert.deepEqual(parse(5).parts.map((part) => part.messageId), ["m2", "m3", "m4"]);
  assert.equal(parse(5).messageId, "m4");
  assert.equal(parse(2).messageText, "modules?\nprice?");
  assert.equal(parse(1).messageText, "price?");
});
