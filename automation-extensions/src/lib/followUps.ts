import { supabase, getBotId } from "./supabase";
import { listScope, ownerFields } from "./accountScope";

// Shared follow-up rules. Used by the follow-up routes and by Cindy's Chrome
// extension relay, so both schedule and render follow-ups the same way as the
// Python engine (cindy_inbox.py).

export const MAX_FOLLOWUPS = 5;
export const FOLLOWUP_HOURS = [2 / 60, 5 / 60, 10 / 60, 20 / 60, 30 / 60];

export const DEFAULT_FOLLOWUP_TEMPLATES: Record<number, string> = {
  1: "Hi {{user_name}}, just a friendly reminder about my previous message. Would love to hear your thoughts!",
  2: "Hi {{user_name}}, following up again — I wanted to make sure my message didn't get lost. Looking forward to connecting!",
  3: "Hi {{user_name}}, reaching out one more time. I sent a message {{days_waiting}} day(s) ago and haven't heard back. Happy to help whenever you're ready!",
  4: "Hi {{user_name}}, I know you're busy — just wanted to check in once more. Feel free to reach out anytime.",
  5: "Hi {{user_name}}, this will be my last follow-up. If you ever want to reconnect, don't hesitate to reach out. Wishing you all the best!",
};

export function renderTemplate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? vars[k] : m));
}

export function computeNextScheduledAt(_sentAt: string, followUpsSent: number, customDelay?: number): string | null {
  const followUpNumber = followUpsSent + 1;
  if (followUpNumber > MAX_FOLLOWUPS) return null;
  const waitHours = customDelay ?? FOLLOWUP_HOURS[followUpsSent] ?? 24;
  return new Date(Date.now() + waitHours * 3_600_000).toISOString();
}

/** A LinkedIn target the extension can message: a conversation or a profile. */
export function isLinkedInMessageTarget(value: unknown): value is string {
  return typeof value === "string"
    && /^urn:li:(msg_conversation:|messagingThread:|fsd_profile:)/.test(value);
}

/** Text of the next follow-up for a follow_up_records row (template or default). */
export async function buildFollowUpMessage(row: any, followUpNumber: number, customMessage?: string): Promise<string> {
  let template = typeof customMessage === "string" ? customMessage.trim() : "";
  if (!template) {
    const { data: tmpl } = await supabase
      .from("follow_up_templates")
      .select("message_text")
      .eq("bot_id", row.bot_id)
      .eq("follow_up_number", followUpNumber)
      .maybeSingle();
    template = tmpl?.message_text || DEFAULT_FOLLOWUP_TEMPLATES[followUpNumber] || "Hi {{user_name}}, just following up!";
  }
  const sentAt = row.original_message_sent_at ? new Date(row.original_message_sent_at).getTime() : Date.now();
  return renderTemplate(template, {
    user_name: row.user_name || "there",
    original_message: row.original_message_text || "",
    days_waiting: String(Math.max(0, Math.floor((Date.now() - sentAt) / 86_400_000))),
  });
}

/** Records that follow-up #followUpNumber was delivered and schedules the next one. */
export async function applyFollowUpSent(row: any, followUpNumber: number): Promise<{ isLast: boolean }> {
  const now = new Date().toISOString();
  const isLast = followUpNumber >= MAX_FOLLOWUPS;
  const { data: nextTmpl } = isLast
    ? { data: null }
    : await supabase
        .from("follow_up_templates")
        .select("delay_in_hours")
        .eq("bot_id", row.bot_id)
        .eq("follow_up_number", followUpNumber + 1)
        .maybeSingle();

  await supabase.from("follow_up_records").update({
    follow_ups_sent: followUpNumber,
    last_followup_sent_at: now,
    next_followup_scheduled_at: isLast ? now : computeNextScheduledAt(now, followUpNumber, nextTmpl?.delay_in_hours ?? undefined),
    status: isLast ? "completed" : "active",
    updated_at: now,
  }).eq("id", row.id);
  return { isLast };
}

/** The prospect wrote again: stop the follow-up chain(s) for these targets. */
export async function markFollowUpsReplied(botName: string, targets: Array<string | null | undefined>): Promise<void> {
  const ids = [...new Set(targets.filter((t): t is string => typeof t === "string" && t.length > 0))];
  if (!ids.length) return;
  const botId = await getBotId(botName);
  const now = new Date().toISOString();
  await supabase
    .from("follow_up_records")
    .update({ status: "replied", reply_received: true, reply_received_at: now, updated_at: now })
    .eq("bot_id", botId)
    .in("user_id", ids)
    .in("status", ["active", "paused"]);
}

/**
 * A reply opened on LinkedIn is no longer unread, so it is found by time: the
 * other person spoke last, after the message being followed up. Returns who.
 */
export async function markReadRepliesReplied(botName: string, messages: Array<{ conversationUrn: string; senderUrn: string; deliveredAt: number }>): Promise<string[]> {
  const latest = new Map<string, number>();
  for (const message of messages) {
    for (const id of [message.conversationUrn, message.senderUrn]) {
      if (id) latest.set(id, Math.max(latest.get(id) ?? 0, message.deliveredAt));
    }
  }
  if (!latest.size) return [];
  const botId = await getBotId(botName);
  const { data: rows } = await supabase
    .from("follow_up_records").select("id, user_id, user_name, original_message_sent_at")
    .eq("bot_id", botId).in("user_id", [...latest.keys()]).in("status", ["active", "paused"]);
  const replied = (rows ?? []).filter((row: any) => (latest.get(row.user_id) ?? 0) > Date.parse(row.original_message_sent_at));
  if (!replied.length) return [];
  const now = new Date().toISOString();
  await supabase.from("follow_up_records")
    .update({ status: "replied", reply_received: true, reply_received_at: now, updated_at: now })
    .in("id", replied.map((row: any) => row.id));
  return replied.map((row: any) => row.user_name || "prospect");
}

/**
 * Same rule as the Python engine: start a follow-up chain only when Cindy's
 * reply was an escalation hand-off, or the prospect's message matches an
 * enabled follow-up rule.
 */
export async function shouldStartFollowUp(botName: string, replyText: string, prospectMessages: string[]): Promise<boolean> {
  const lowerReply = replyText.toLowerCase();
  if (lowerReply.includes("let me confirm this for you") || replyText.includes("##ESCALATE##")) return true;
  const botId = await getBotId(botName);
  const { data: rules } = await supabase.from("follow_up_rules").select("value").eq("bot_id", botId).eq("enabled", true);
  const text = (prospectMessages.filter(Boolean).join(" ") || replyText).toLowerCase();
  return (rules ?? []).some((rule: any) => typeof rule.value === "string" && rule.value.trim() && text.includes(rule.value.toLowerCase()));
}

/**
 * Starts (or restarts) the follow-up chain for a conversation after Cindy
 * replied. Keyed by conversation URN, like the Python engine, so the extension
 * can send the follow-up into the same thread. Skips people who already replied.
 */
export async function startFollowUpChain(botName: string, conversationUrn: string, userName: string, replyText: string, messageId: string): Promise<"started" | "restarted" | "already-replied"> {
  const botId = await getBotId(botName);
  const { data: replied } = await supabase
    .from("follow_up_records").select("id")
    .eq("bot_id", botId).eq("user_id", conversationUrn).eq("status", "replied").limit(1);
  if (replied?.length) return "already-replied";

  const { data: firstTemplate } = await supabase
    .from("follow_up_templates").select("delay_in_hours")
    .eq("bot_id", botId).eq("follow_up_number", 1).maybeSingle();
  const now = new Date().toISOString();
  const nextScheduled = computeNextScheduledAt(now, 0, firstTemplate?.delay_in_hours ?? undefined)!;
  const fields = {
    user_name: userName,
    original_message_id: messageId,
    original_message_text: replyText,
    original_message_sent_at: now,
    reply_received: false,
    follow_ups_sent: 0,
    next_followup_scheduled_at: nextScheduled,
    status: "active",
    updated_at: now,
  };

  const { data: existing } = await supabase
    .from("follow_up_records").select("id")
    .eq("bot_id", botId).eq("user_id", conversationUrn).in("status", ["active", "paused"]).limit(1);
  if (existing?.length) {
    await supabase.from("follow_up_records").update(fields).eq("id", existing[0].id);
    return "restarted";
  }
  const { error } = await supabase.from("follow_up_records").insert({ ...(await ownerFields()), bot_id: botId, user_id: conversationUrn, ...fields });
  if (error) throw new Error(`Supabase follow-up insert failed: ${error.message}`);
  return "started";
}

export type DueFollowUp = { recordId: string; target: string; messageText: string; followUpNumber: number; userName: string };

/** Follow-ups that are due now and can be delivered through the extension. */
export async function dueFollowUps(botName: string, limit: number, skipTargets: Set<string>): Promise<DueFollowUp[]> {
  const botId = await getBotId(botName);
  // Only the connected account's own follow-ups: its LinkedIn tab cannot (and
  // must not) message another account's prospects.
  const scope = await listScope();
  if (scope.mode !== "account") return [];
  const { data: rows } = await supabase
    .from("follow_up_records").select("*")
    .eq("bot_id", botId).eq("account_urn", scope.urn).eq("status", "active").eq("reply_received", false)
    .lte("next_followup_scheduled_at", new Date().toISOString())
    .order("next_followup_scheduled_at", { ascending: true })
    .limit(limit * 3);

  const due: DueFollowUp[] = [];
  for (const row of rows ?? []) {
    if (due.length >= limit) break;
    const followUpNumber = (row.follow_ups_sent ?? 0) + 1;
    if (followUpNumber > MAX_FOLLOWUPS) {
      await supabase.from("follow_up_records").update({ status: "completed", updated_at: new Date().toISOString() }).eq("id", row.id);
      continue;
    }
    // Records created by hand with a free-text user id cannot be messaged.
    if (!isLinkedInMessageTarget(row.user_id) || skipTargets.has(row.user_id)) continue;
    due.push({
      recordId: row.id,
      target: row.user_id,
      messageText: await buildFollowUpMessage(row, followUpNumber),
      followUpNumber,
      userName: row.user_name || "prospect",
    });
  }
  return due;
}
