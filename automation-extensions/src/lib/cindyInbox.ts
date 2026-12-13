export type CindyUnread = {
  conversationUrn: string;
  unreadCount: number;
  messageText: string;
  senderName: string;
  senderUrn: string;
  deliveredAt: number;
  status: "unread" | "read";
  messageId: string;
  /** Every unread message, oldest first; the last one is `messageId`. */
  parts: Array<{ messageId: string; text: string }>;
};

/** Read conversations whose latest message is from the other person — shown in the UI only, never auto-answered. */
export const AWAITING_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export type UnreadSummary = {
  conversationsReceived: number;
  unreadConversations: number;
  returnedUnread: number;
  awaitingReply: number;
  excluded: Record<string, number>;
};

function record(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : null;
}

function profileUrn(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.startsWith("urn:li:fsd_profile:")) return value;
  if (value.startsWith("urn:li:fs_miniProfile:")) return `urn:li:fsd_profile:${value.slice("urn:li:fs_miniProfile:".length)}`;
  if (value.startsWith("urn:li:fs_profile:")) return `urn:li:fsd_profile:${value.slice("urn:li:fs_profile:".length)}`;
  return null;
}

function collectionFrom(raw: unknown): Record<string, any> | null {
  const root = record(raw);
  const data = record(root?.data);
  return record(data?.messengerConversationsBySyncToken ?? root?.messengerConversationsBySyncToken);
}

function isSystemOrPromo(conversation: Record<string, any>, latest: Record<string, any>, senderName: string): boolean {
  const categories = Array.isArray(conversation.categories) ? conversation.categories : [];
  const category = [...categories, conversation.category, conversation.conversationType, conversation.type, conversation.subtype, latest.messageType, latest.messageSubtype]
    .filter((value): value is string => typeof value === "string")
    .join(" ").toLowerCase();
  if (/sponsor|inmail.?sponsor|promotion|advertis/.test(category)) return true;
  // Sponsored messages can carry a person's name but are ads: LinkedIn archives
  // them and switches replying off. Archived and spam chats are not in the inbox.
  if (categories.some((value) => value === "ARCHIVE" || value === "SPAM")) return true;
  if (record(conversation.contentMetadata)?.conversationAdContent) return true;
  const disabled = Array.isArray(conversation.disabledFeatures) ? conversation.disabledFeatures : [];
  if (disabled.some((feature: any) => feature?.disabledFeature === "REPLY")) return true;
  const participant = record(latest.actor?.participantType ?? latest.sender?.participantType);
  if (participant && (participant.organization || participant.company || participant.page)) return true;
  const senderUrn = String(latest.actor?.hostIdentityUrn ?? latest.sender?.hostIdentityUrn ?? "");
  if (/urn:li:(organization|company|fsd_company):/i.test(senderUrn)) return true;
  return /\b(linkedin|linkedin team|linkedin member|linkedin jobs)\b/i.test(senderName);
}

/** Pure parser shared by relay preview and relay cron ingestion. */
export function parseUnread(rawJson: unknown, viewerUrn: string, now = Date.now()): { unread: CindyUnread[]; awaitingReply: CindyUnread[]; summary: UnreadSummary } {
  const collection = collectionFrom(rawJson);
  const elements = Array.isArray(collection?.elements) ? collection.elements : [];
  const excluded: Record<string, number> = {
    invalidConversation: 0, notUnreadOrRead: 0, missingLatestMessage: 0,
    ownLatestMessage: 0, emptyLatestMessage: 0, systemOrPromo: 0,
  };
  let unreadConversations = 0;
  const awaitingReply: CindyUnread[] = [];
  const unread = elements.flatMap((value): CindyUnread[] => {
    const conversation = record(value);
    if (!conversation) { excluded.invalidConversation += 1; return []; }
    const unreadCount = Number(conversation.unreadCount ?? 0);
    const isUnread = conversation.read === false || unreadCount > 0;
    if (!isUnread) {
      excluded.notUnreadOrRead += 1;
      const item = toMessage(conversation, viewerUrn, 0, "read");
      if (item && now - item.deliveredAt <= AWAITING_REPLY_WINDOW_MS) awaitingReply.push(item);
      return [];
    }
    unreadConversations += 1;
    const messages = [...(conversation.messages?.elements ?? [])].sort((a: any, b: any) => Number(b?.deliveredAt ?? 0) - Number(a?.deliveredAt ?? 0));
    const latest = record(messages[0]);
    if (!latest) { excluded.missingLatestMessage += 1; return []; }
    const actorUrn = latest.actor?.hostIdentityUrn ?? latest.sender?.hostIdentityUrn ?? "";
    if (profileUrn(actorUrn) === viewerUrn) { excluded.ownLatestMessage += 1; return []; }
    const firstName = latest.actor?.participantType?.member?.firstName?.text ?? latest.sender?.participantType?.member?.firstName?.text ?? "there";
    const lastName = latest.actor?.participantType?.member?.lastName?.text ?? latest.sender?.participantType?.member?.lastName?.text ?? "";
    const senderName = `${firstName} ${lastName}`.trim();
    if (isSystemOrPromo(conversation, latest, senderName)) { excluded.systemOrPromo += 1; return []; }
    const messageText = latest.body?.text ?? latest.subject ?? conversation.lastMessage?.body?.text ?? "";
    if (!String(messageText).trim()) { excluded.emptyLatestMessage += 1; return []; }
    // The GraphQL inbox provides a canonical msg_conversation URN for writes
    // alongside the older messagingThread backend URN. Prefer the canonical
    // one so the reply endpoint receives the exact conversation identity.
    const canonicalConversationUrn = [conversation.sdkEntityUrn, conversation.conversationUrn]
      .find((value): value is string => typeof value === "string" && value.startsWith("urn:li:msg_conversation:"));
    const conversationUrn = canonicalConversationUrn ?? conversation.backendUrn ?? conversation.entityUrn;
    if (typeof conversationUrn !== "string" || !conversationUrn) { excluded.invalidConversation += 1; return []; }
    const messageId = String(latest.entityUrn ?? latest.backendUrn ?? `${conversationUrn}:${latest.deliveredAt ?? "latest"}`);
    // Earlier unread messages from the same person (LinkedIn's inbox alone has
    // only the latest; the extension adds the rest of the chat).
    const parts = [{ messageId, text: String(messageText) }];
    for (const earlier of messages.slice(1) as any[]) {
      const from = earlier?.actor?.hostIdentityUrn ?? earlier?.sender?.hostIdentityUrn ?? "";
      if (parts.length >= unreadCount || profileUrn(from) === viewerUrn) break;
      const text = String(earlier?.body?.text ?? "");
      if (text.trim()) parts.unshift({ messageId: String(earlier.entityUrn ?? earlier.backendUrn ?? `${conversationUrn}:${earlier.deliveredAt}`), text });
    }
    return [{
      conversationUrn, unreadCount, messageText: parts.map((part) => part.text).join("\n"), senderName,
      senderUrn: String(actorUrn), deliveredAt: Number(latest.deliveredAt ?? Date.now()), status: "unread",
      messageId, parts,
    }];
  });
  awaitingReply.sort((a, b) => b.deliveredAt - a.deliveredAt);
  return {
    unread,
    awaitingReply,
    summary: { conversationsReceived: elements.length, unreadConversations, returnedUnread: unread.length, awaitingReply: awaitingReply.length, excluded },
  };
}

/** Latest message of a conversation when it came from someone else (not the viewer, not LinkedIn/promo). */
function toMessage(conversation: Record<string, any>, viewerUrn: string, unreadCount: number, status: "unread" | "read"): CindyUnread | null {
  const messages = [...(conversation.messages?.elements ?? [])].sort((a: any, b: any) => Number(b?.deliveredAt ?? 0) - Number(a?.deliveredAt ?? 0));
  const latest = record(messages[0]);
  if (!latest) return null;
  const actorUrn = latest.actor?.hostIdentityUrn ?? latest.sender?.hostIdentityUrn ?? "";
  if (!actorUrn || profileUrn(actorUrn) === viewerUrn) return null;
  const firstName = latest.actor?.participantType?.member?.firstName?.text ?? latest.sender?.participantType?.member?.firstName?.text ?? "there";
  const lastName = latest.actor?.participantType?.member?.lastName?.text ?? latest.sender?.participantType?.member?.lastName?.text ?? "";
  const senderName = `${firstName} ${lastName}`.trim();
  if (isSystemOrPromo(conversation, latest, senderName)) return null;
  const messageText = latest.body?.text ?? latest.subject ?? conversation.lastMessage?.body?.text ?? "";
  if (!String(messageText).trim()) return null;
  const canonicalConversationUrn = [conversation.sdkEntityUrn, conversation.conversationUrn]
    .find((value): value is string => typeof value === "string" && value.startsWith("urn:li:msg_conversation:"));
  const conversationUrn = canonicalConversationUrn ?? conversation.backendUrn ?? conversation.entityUrn;
  if (typeof conversationUrn !== "string" || !conversationUrn) return null;
  const deliveredAt = Number(latest.deliveredAt ?? 0);
  if (!deliveredAt) return null;
  return {
    conversationUrn, unreadCount, messageText: String(messageText), senderName,
    senderUrn: String(actorUrn), deliveredAt, status,
    messageId: String(latest.entityUrn ?? latest.backendUrn ?? `${conversationUrn}:${deliveredAt}`),
    parts: [{ messageId: String(latest.entityUrn ?? latest.backendUrn ?? `${conversationUrn}:${deliveredAt}`), text: String(messageText) }],
  };
}

export type InboxViewerAccount = { name: string; headline: string; profileUrl: string; publicIdentifier: string; pictureUrl: string };

function text(value: unknown): string {
  const t = typeof value === "string" ? value : record(value)?.text;
  return typeof t === "string" ? t.replace(/\s+/g, " ").trim() : "";
}

function pictureFrom(picture: unknown): string {
  const p = record(picture);
  const root = typeof p?.rootUrl === "string" ? p.rootUrl : "";
  const artifacts = (Array.isArray(p?.artifacts) ? p.artifacts : [])
    .map(record)
    .filter((a): a is Record<string, any> => Boolean(a && typeof a.fileIdentifyingUrlPathSegment === "string" && typeof a.width === "number"))
    .sort((a, b) => a.width - b.width);
  if (!root || !artifacts.length) return "";
  const best = artifacts.find((a) => a.width >= 200) ?? artifacts[artifacts.length - 1];
  const url = `${root}${best.fileIdentifyingUrlPathSegment}`;
  return /^https:\/\/media\.licdn\.com\//.test(url) ? url : "";
}

/**
 * The logged-in member as LinkedIn describes them inside their own inbox: every
 * conversation lists its participants, and the viewer's entry is the one whose
 * hostIdentityUrn is the mailbox owner (LinkedIn also marks it distance "SELF").
 * Needs no extra LinkedIn request — the inbox has already been fetched.
 */
export function inboxViewerAccount(rawJson: unknown, viewerUrn: string): InboxViewerAccount | null {
  const viewer = profileUrn(viewerUrn);
  let found: Record<string, any> | null = null;
  const seen = new Set<unknown>();
  const visit = (node: unknown, depth: number): void => {
    if (found || depth > 12 || !node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) { for (const item of node) visit(item, depth + 1); return; }
    const obj = node as Record<string, any>;
    const member = record(record(obj.participantType)?.member);
    if (member && (member.firstName || member.lastName)) {
      const host = profileUrn(obj.hostIdentityUrn);
      if (viewer ? host === viewer : member.distance === "SELF") {
        found = member;
        return;
      }
    }
    for (const value of Object.values(obj)) visit(value, depth + 1);
  };
  visit(rawJson, 0);
  const member = found as Record<string, any> | null;
  if (!member) return null;
  const name = `${text(member.firstName)} ${text(member.lastName)}`.trim();
  if (!name) return null;
  const rawUrl = typeof member.profileUrl === "string" ? member.profileUrl : "";
  const profileUrl = /^https:\/\/(www\.)?linkedin\.com\/in\/[^/?#\s]+/i.test(rawUrl) ? rawUrl : "";
  const slug = profileUrl.match(/\/in\/([^/?#]+)/i)?.[1] ?? "";
  return {
    name: name.slice(0, 120),
    headline: text(member.headline).slice(0, 300),
    profileUrl,
    // Inbox URLs use the member id (ACoA…), not the vanity name — only keep real vanity names.
    publicIdentifier: slug && !/^ACo[A-Za-z0-9_-]{10,}$/.test(slug) ? decodeURIComponent(slug) : "",
    pictureUrl: pictureFrom(member.profilePicture),
  };
}

/** Entity URNs of every conversation in a raw inbox response. */
export function inboxConversationUrns(rawJson: unknown): string[] {
  const elements = collectionFrom(rawJson)?.elements;
  if (!Array.isArray(elements)) return [];
  return elements
    .map((c) => record(c)?.entityUrn)
    .filter((u): u is string => typeof u === "string" && u.startsWith("urn:li:"));
}
