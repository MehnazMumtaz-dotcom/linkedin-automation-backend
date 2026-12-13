// Decides whether a prospect's message needs a human. The AI is asked to add
// ##ESCALATE## itself, but it sometimes forgets, so money and contract
// questions are also checked here. Python has the same rule (cindy_inbox.py).

export const HOLDING_REPLY = "Thank you for your interest! Let me confirm this for you — our team will follow up shortly.";

const TOPICS: Array<[string, RegExp]> = [
  ["Pricing", /\b(pric(e|es|ed|ing)|costs?|how much|quot(e|ation)|fees?|your rates?|rate card)\b/i],
  ["Discount", /\b(discounts?|coupons?|promo codes?)\b/i],
  ["Contract", /\b(contracts?|agreements?)\b/i],
  ["Payment", /\b(payments?|billing|invoices?|refunds?|subscriptions?)\b/i],
];

const APPROVAL_INSTRUCTION = /human approval|human review|escalat|send (a )?notification/i;
const HANDOFF_PHRASE = /\blet me confirm\b|\bour team will (follow up|reach out|get back)\b/i;

export type KnowledgeEntry = { title?: string | null; content?: string | null };

/**
 * The sensitive topics in a message that need approval. A topic is left to the
 * AI only when the Knowledge Base covers it and never asks for approval.
 */
export function approvalTopics(message: string, knowledge: KnowledgeEntry[]): string[] {
  return TOPICS.filter(([, pattern]) => {
    if (!pattern.test(message)) return false;
    const covering = knowledge.map((e) => `${e.title ?? ""}\n${e.content ?? ""}`).filter((text) => pattern.test(text));
    return !covering.length || covering.some((text) => APPROVAL_INSTRUCTION.test(text));
  }).map(([topic]) => topic);
}

export function resolveEscalation(rawReply: string, message: string, knowledge: KnowledgeEntry[]): { escalate: boolean; reply: string; reason: string } {
  const [visible, ...tagged] = rawReply.split("##ESCALATE##");
  const topics = approvalTopics(message, knowledge);
  const aiHandedOff = tagged.length > 0 || HANDOFF_PHRASE.test(visible);
  if (!aiHandedOff && !topics.length) return { escalate: false, reply: visible.trim(), reason: "" };
  return {
    escalate: true,
    // An answer the AI did not hand off could contain a made-up price.
    reply: aiHandedOff && visible.trim() ? visible.trim() : HOLDING_REPLY,
    reason: tagged.join(" ").trim() || (topics.length ? `${topics.join(" / ")} question needs human approval` : "Cindy promised a team follow-up"),
  };
}
