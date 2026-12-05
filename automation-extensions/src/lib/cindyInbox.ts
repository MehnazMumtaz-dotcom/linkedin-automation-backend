export type CindyUnread = {
  conversationUrn: string;
  unreadCount: number;
  messageText: string;
  senderName: string;
  senderUrn: string;
  deliveredAt: number;
  status: "unread";
  messageId: string;
};

export type UnreadSummary = {
  conversationsReceived: number;
  unreadConversations: number;
  returnedUnread: number;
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
  const category = [conversation.category, conversation.conversationType, conversation.type, conversation.subtype, latest.messageType, latest.messageSubtype]
    .filter((value): value is string => typeof value === "string")
    .join(" ").toLowerCase();
  if (/sponsor|inmail.?sponsor|promotion|advertis/.test(category)) return true;
  const participant = record(latest.actor?.participantType ?? latest.sender?.participantType);
  if (participant && (participant.organization || participant.company || participant.page)) return true;
  const senderUrn = String(latest.actor?.hostIdentityUrn ?? latest.sender?.hostIdentityUrn ?? "");
  if (/urn:li:(organization|company|fsd_company):/i.test(senderUrn)) return true;
  return /\b(linkedin|linkedin team|linkedin member|linkedin jobs)\b/i.test(senderName);
}

/** Pure parser shared by relay preview and relay cron ingestion. */
export function parseUnread(rawJson: unknown, viewerUrn: string): { unread: CindyUnread[]; summary: UnreadSummary } {
  const collection = collectionFrom(rawJson);
  const elements = Array.isArray(collection?.elements) ? collection.elements : [];
  const excluded: Record<string, number> = {
    invalidConversation: 0, notUnreadOrRead: 0, missingLatestMessage: 0,
    ownLatestMessage: 0, emptyLatestMessage: 0, systemOrPromo: 0,
  };
  let unreadConversations = 0;
  const unread = elements.flatMap((value): CindyUnread[] => {
    const conversation = record(value);
    if (!conversation) { excluded.invalidConversation += 1; return []; }
    const unreadCount = Number(conversation.unreadCount ?? 0);
    if (!(conversation.read === false || unreadCount > 0)) { excluded.notUnreadOrRead += 1; return []; }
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
    return [{
      conversationUrn, unreadCount, messageText: String(messageText), senderName,
      senderUrn: String(actorUrn), deliveredAt: Number(latest.deliveredAt ?? Date.now()), status: "unread",
      messageId: String(latest.entityUrn ?? latest.backendUrn ?? `${conversationUrn}:${latest.deliveredAt ?? "latest"}`),
    }];
  });
  return { unread, summary: { conversationsReceived: elements.length, unreadConversations, returnedUnread: unread.length, excluded } };
}
