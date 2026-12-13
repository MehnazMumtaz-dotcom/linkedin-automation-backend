// Decides whether a prospect's message needs a human; Cindy does not reply to
// those, she only escalates them. The AI is asked to add
// ##ESCALATE## itself, but it sometimes forgets, so money and contract
// questions are also checked here. Python has the same rule (cindy_inbox.py).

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
    reply: "",
    reason: tagged.join(" ").trim() || (topics.length ? `${topics.join(" / ")} question needs human approval` : "Cindy promised a team follow-up"),
  };
}

export type MessagePart = { messageId: string; text: string };

/**
 * Judges each message on its own: the ones needing a person are escalated, the
 * rest still get one reply. `ask` returns the AI's answer to the given text.
 */
export async function planReply(parts: MessagePart[], knowledge: KnowledgeEntry[], ask: (text: string) => Promise<string>) {
  const answered: MessagePart[] = [];
  const escalated: MessagePart[] = [];
  const answers: string[] = [];
  const reasons = new Set<string>();
  for (const part of parts) {
    // Money and contract questions are certain, so they cost no AI call.
    const raw = approvalTopics(part.text, knowledge).length ? "" : await ask(part.text);
    const result = resolveEscalation(raw, part.text, knowledge);
    if (result.escalate) { escalated.push(part); reasons.add(result.reason); }
    else { answered.push(part); answers.push(result.reply); }
  }
  let reply = answers[0] ?? "";
  if (answered.length > 1) {
    const text = answered.map((part) => part.text).join("\n");
    const combined = resolveEscalation(await ask(text), text, knowledge);
    reply = combined.escalate || !combined.reply ? answers.join(" ") : combined.reply;
  }
  return { answered, escalated, reply, reason: [...reasons].join("; ") };
}
