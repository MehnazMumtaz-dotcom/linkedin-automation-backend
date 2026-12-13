// Hands messages that need a person to Escalations as soon as the inbox is
// opened, so the dashboard never offers an auto-reply for them. The rest of the
// conversation keeps its auto-reply.
import type { MessagePart } from "./approval";

export type TriageMessage = { conversationUrn: string; senderName: string; senderUrn: string; parts: MessagePart[] };

export type TriagedPart = MessagePart & { needsApproval?: boolean };

export interface TriageDeps<M extends TriageMessage> {
  isProcessed(messageId: string): Promise<boolean>;
  /** Which of these parts need a person, and why. */
  plan(parts: MessagePart[], senderName: string): Promise<{ escalated: MessagePart[]; reason: string }>;
  handOver(message: M, escalated: MessagePart[], reason: string): Promise<void>;
  /** Conversations that have an escalation still waiting. */
  openThreads(): Promise<Set<string>>;
  onError(senderName: string, error: unknown): void;
}

let queue: Promise<unknown> = Promise.resolve();

/** Runs inbox work one at a time, so one message is never escalated twice. */
export function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work);
  queue = run.catch(() => {});
  return run;
}

/**
 * Returns the same messages with `needsApproval` set on the parts a person has
 * to answer. `answerable` remembers parts already judged, so the AI is asked
 * only once about each message.
 */
export async function triageUnread<M extends TriageMessage>(messages: M[], deps: TriageDeps<M>, answerable: Set<string>): Promise<M[]> {
  const openThreads = await deps.openThreads();
  const result: M[] = [];

  for (const message of messages) {
    const flagged = new Set<string>();
    const escalated: MessagePart[] = [];
    const reasons = new Set<string>();
    try {
      for (const part of message.parts.slice(-10)) {
        if (await deps.isProcessed(part.messageId)) {
          if (openThreads.has(message.conversationUrn)) flagged.add(part.messageId);
        } else if (!answerable.has(part.messageId)) {
          const plan = await deps.plan([part], message.senderName);
          if (plan.escalated.length) { escalated.push(part); reasons.add(plan.reason); }
          else answerable.add(part.messageId);
        }
      }
      if (escalated.length) {
        await deps.handOver(message, escalated, [...reasons].join("; "));
        for (const part of escalated) flagged.add(part.messageId);
      }
    } catch (error) {
      // The next look at the inbox (or the cron run) tries this message again.
      deps.onError(message.senderName, error);
    }
    result.push({ ...message, parts: message.parts.map((part) => (flagged.has(part.messageId) ? { ...part, needsApproval: true } : part)) });
  }
  return result;
}
