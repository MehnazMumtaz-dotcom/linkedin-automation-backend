import { Router, Request, Response } from "express";
import { supabase, getBotId, toCamel } from "../lib/supabase";
import { DEFAULT_BOT, isSuiteBot } from "../lib/suite";
import { broadcastSSE } from "../lib/sseEmitter";
import { listScope, scopeMessage } from "../lib/accountScope";

import { FOLLOWUP_HOURS, MAX_FOLLOWUPS, applyFollowUpSent, buildFollowUpMessage, computeNextScheduledAt, isLinkedInMessageTarget } from "../lib/followUps";

const router = Router();

// Helper: convert Supabase snake_case row → camelCase for frontend
function mapRecord(row: any, botName: string): any {
  return {
    id: row.id,
    botName,
    userId: row.user_id,
    userName: row.user_name,
    contactInfo: row.contact_info,
    originalMessageId: row.original_message_id,
    originalMessageText: row.original_message_text,
    originalMessageSentAt: row.original_message_sent_at,
    replyReceived: row.reply_received,
    replyReceivedAt: row.reply_received_at,
    followUpsSent: row.follow_ups_sent,
    lastFollowupSentAt: row.last_followup_sent_at,
    nextFollowupScheduledAt: row.next_followup_scheduled_at,
    status: row.status,
    manuallyStoppedAt: row.manually_stopped_at,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// GET /api/follow-up
router.get("/", async (req: Request, res: Response) => {
  try {
    const requested = req.query.botName as string | undefined;
    const botName = isSuiteBot(requested) ? requested : DEFAULT_BOT;
    const status  = req.query.status  as string | undefined;
    const userId  = req.query.userId  as string | undefined;
    const limit   = parseInt((req.query.limit as string) || "100");

    // Only the connected LinkedIn account's follow-ups.
    const scope = await listScope();
    if (scope.mode !== "account") {
      return res.json({ success: true, records: [], scope: scope.reason,
        stats: { active: 0, repliedToday: 0, overdue: 0, paused: 0 },
        counts: { all: 0, active: 0, paused: 0, stopped: 0, completed: 0, replied: 0 } });
    }
    let q = supabase.from("follow_up_records").select("*, bots(name)").eq("account_urn", scope.urn).order("created_at", { ascending: false }).limit(limit);

    if (botName) {
      const botId = await getBotId(botName);
      q = (q as any).eq("bot_id", botId);
    }
    if (status) q = (q as any).eq("status", status);
    if (userId) q = (q as any).eq("user_id", userId);

    const { data: rows, error } = await q;
    if (error) throw error;

    const records = (rows ?? []).map((r: any) => mapRecord(r, r.bots?.name ?? botName ?? ""));

    // Counts
    let cq = supabase.from("follow_up_records").select("status, reply_received_at").eq("account_urn", scope.urn);
    if (botName) {
      const botId = await getBotId(botName);
      cq = (cq as any).eq("bot_id", botId);
    }
    const { data: allRows } = await cq;

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const allCount       = allRows?.length ?? 0;
    const activeCount    = allRows?.filter((r: any) => r.status === "active").length ?? 0;
    const pausedCount    = allRows?.filter((r: any) => r.status === "paused").length ?? 0;
    const stoppedCount   = allRows?.filter((r: any) => r.status === "stopped").length ?? 0;
    const completedCount = allRows?.filter((r: any) => r.status === "completed").length ?? 0;
    const repliedCount   = allRows?.filter((r: any) => r.status === "replied").length ?? 0;
    const repliedToday   = allRows?.filter((r: any) => r.status === "replied" && r.reply_received_at >= todayStart.toISOString()).length ?? 0;

    return res.json({
      success: true,
      records,
      stats: { active: activeCount, repliedToday, overdue: completedCount, paused: pausedCount },
      counts: { all: allCount, active: activeCount, paused: pausedCount, stopped: stoppedCount, completed: completedCount, replied: repliedCount },
    });
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// POST /api/follow-up
router.post("/", async (req: Request, res: Response) => {
  try {
    const { botName, userId, userName, contactInfo, originalMessageId, originalMessageText } = req.body;

    if (!botName || !userId || !userName || !originalMessageId || !originalMessageText) {
      return res.status(400).json({ error: "botName, userId, userName, originalMessageId, originalMessageText are required." });
    }
    if (!isSuiteBot(botName)) return res.status(400).json({ error: `Unsupported bot: ${botName}` });

    const botId = await getBotId(botName);
    const scope = await listScope();
    if (scope.mode !== "account") return res.status(409).json({ error: scopeMessage(scope.reason) });
    const owner = { account_urn: scope.urn };

    // Check duplicate active/paused
    const { data: existing } = await supabase
      .from("follow_up_records")
      .select("id")
      .eq("bot_id", botId)
      .eq("account_urn", owner.account_urn)
      .eq("user_id", userId)
      .in("status", ["active", "paused"])
      .single();
    if (existing) return res.json({ success: true, id: existing.id, duplicate: true });

    const now = new Date().toISOString();
    const sentAt = req.body.originalMessageSentAt || now;

    // Get first template delay if configured
    const { data: firstTemplate } = await supabase
      .from("follow_up_templates")
      .select("delay_in_hours")
      .eq("bot_id", botId)
      .eq("follow_up_number", 1)
      .single();

    const nextWait = firstTemplate?.delay_in_hours ?? FOLLOWUP_HOURS[0];
    const nextScheduled = computeNextScheduledAt(sentAt, 0, nextWait)!;

    const { data: created, error } = await supabase
      .from("follow_up_records")
      .insert({
        ...owner,
        bot_id: botId,
        user_id: userId,
        user_name: userName,
        contact_info: contactInfo ?? null,
        original_message_id: originalMessageId,
        original_message_text: originalMessageText,
        original_message_sent_at: sentAt,
        reply_received: false,
        follow_ups_sent: 0,
        next_followup_scheduled_at: nextScheduled,
        status: "active",
      })
      .select("id")
      .single();

    if (error) throw error;
    return res.json({ success: true, id: created?.id });
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// PATCH /api/follow-up
router.patch("/", async (req: Request, res: Response) => {
  try {
    const { id, action, notes } = req.body;
    if (!id || !action) return res.status(400).json({ error: "id and action are required." });

    const scope = await listScope();
    if (scope.mode !== "account") return res.status(409).json({ error: scopeMessage(scope.reason) });
    const { data: row } = await supabase.from("follow_up_records").select("*, bots(name)").eq("id", id).eq("account_urn", scope.urn).maybeSingle();
    if (!row) return res.status(404).json({ error: "Record not found." });

    const now = new Date().toISOString();
    const update: Record<string, any> = { updated_at: now };

    switch (action) {
      case "pause":
        update.status = "paused";
        break;
      case "resume":
        update.status = "active";
        if (row.next_followup_scheduled_at < now) {
          update.next_followup_scheduled_at = new Date(Date.now() + 30 * 60 * 1000).toISOString();
        }
        break;
      case "stop":
        update.status = "stopped";
        update.manually_stopped_at = now;
        break;
      case "restart": {
        const botId = row.bot_id;
        const { data: firstTmpl } = await supabase
          .from("follow_up_templates")
          .select("delay_in_hours")
          .eq("bot_id", botId)
          .eq("follow_up_number", 1)
          .single();
        update.status = "active";
        update.follow_ups_sent = 0;
        update.reply_received = false;
        update.reply_received_at = null;
        update.last_followup_sent_at = null;
        update.manually_stopped_at = null;
        update.original_message_sent_at = now;
        update.next_followup_scheduled_at = computeNextScheduledAt(now, 0, firstTmpl?.delay_in_hours)!;
        break;
      }
      case "mark-replied":
        update.status = "replied";
        update.reply_received = true;
        update.reply_received_at = now;
        break;
      case "send-now":
        if (row.follow_ups_sent < 5) {
          update.next_followup_scheduled_at = now;
          update.status = "active";
        }
        break;
      case "add-note":
        update.notes = notes || "";
        break;
      default:
        return res.status(400).json({ error: `Unknown action: ${action}` });
    }

    await supabase.from("follow_up_records").update(update).eq("id", id).eq("account_urn", scope.urn);
    // A chat has a record per answered chain; only one may be sending at a time.
    if (update.status === "active") {
      await supabase.from("follow_up_records")
        .update({ status: "stopped", manually_stopped_at: now, updated_at: now })
        .eq("bot_id", row.bot_id).eq("user_id", row.user_id).eq("account_urn", scope.urn)
        .in("status", ["active", "paused"]).neq("id", id);
    }
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// DELETE /api/follow-up
router.delete("/", async (req: Request, res: Response) => {
  try {
    const id      = req.query.id as string;
    const botName = req.query.botName as string;
    const deleteAllResolved = req.query.deleteAllResolved === "true";
    const scope = await listScope();
    if (scope.mode !== "account") return res.status(409).json({ error: scopeMessage(scope.reason) });

    if (deleteAllResolved && botName) {
      const botId = await getBotId(botName);
      const { data: deleted } = await supabase
        .from("follow_up_records")
        .delete()
        .eq("bot_id", botId)
        .eq("account_urn", scope.urn)
        .in("status", ["replied", "completed", "stopped"])
        .select("id");
      return res.json({ success: true, count: deleted?.length ?? 0 });
    }

    if (!id) return res.status(400).json({ error: "id is required." });
    await supabase.from("follow_up_records").delete().eq("id", id).eq("account_urn", scope.urn);
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── Rules (/api/follow-up/rules) ──────────────────────────────────────────────

router.get("/rules", async (req: Request, res: Response) => {
  try {
    const requested = req.query.botName as string | undefined;
    const botName = isSuiteBot(requested) ? requested : DEFAULT_BOT;
    let q = supabase.from("follow_up_rules").select("*, bots(name)").order("created_at", { ascending: false });
    if (botName) {
      const botId = await getBotId(botName);
      q = (q as any).eq("bot_id", botId);
    }
    const { data: rules } = await q;
    const mapped = (rules ?? []).map((r: any) => ({
      id: r.id, botName: r.bots?.name ?? botName, type: r.type, value: r.value,
      enabled: r.enabled, createdAt: r.created_at,
    }));
    return res.json({ success: true, rules: mapped });
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

router.post("/rules", async (req: Request, res: Response) => {
  try {
    const { botName, type, value } = req.body;
    if (!botName || !type || !value) return res.status(400).json({ error: "botName, type, and value are required." });
    if (!isSuiteBot(botName)) return res.status(400).json({ error: `Unsupported bot: ${botName}` });

    const botId = await getBotId(botName);

    // Check duplicate (case-insensitive)
    const { data: existing } = await supabase
      .from("follow_up_rules")
      .select("id")
      .eq("bot_id", botId)
      .ilike("value", value)
      .single();
    if (existing) return res.json({ success: true, id: existing.id, duplicate: true });

    const { data: created } = await supabase
      .from("follow_up_rules")
      .insert({ bot_id: botId, type, value, enabled: true })
      .select("id")
      .single();
    return res.json({ success: true, id: created?.id });
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

router.patch("/rules", async (req: Request, res: Response) => {
  try {
    const { id, enabled } = req.body;
    if (!id || enabled === undefined) return res.status(400).json({ error: "id and enabled are required." });
    await supabase.from("follow_up_rules").update({ enabled: Boolean(enabled) }).eq("id", id);
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

router.delete("/rules", async (req: Request, res: Response) => {
  try {
    const id = req.query.id as string;
    if (!id) return res.status(400).json({ error: "id is required." });
    await supabase.from("follow_up_rules").delete().eq("id", id);
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── Templates (/api/follow-up/templates) ──────────────────────────────────────

router.get("/templates", async (req: Request, res: Response) => {
  try {
    const requested = req.query.botName as string | undefined;
    const botName = isSuiteBot(requested) ? requested : DEFAULT_BOT;
    let q = supabase.from("follow_up_templates").select("*, bots(name)").order("follow_up_number", { ascending: true });
    if (botName) {
      const botId = await getBotId(botName);
      q = (q as any).eq("bot_id", botId);
    }
    const { data: templates } = await q;
    const mapped = (templates ?? []).map((t: any) => ({
      id: t.id, botName: t.bots?.name ?? botName,
      followUpNumber: t.follow_up_number,
      messageText: t.message_text,
      delayInHours: t.delay_in_hours,
      updatedAt: t.updated_at,
    }));
    return res.json({ success: true, templates: mapped });
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

router.post("/templates", async (req: Request, res: Response) => {
  try {
    const { botName, followUpNumber, messageText, delayInHours } = req.body;
    if (!botName || !followUpNumber || !messageText) {
      return res.status(400).json({ error: "botName, followUpNumber, and messageText are required." });
    }
    if (!isSuiteBot(botName)) return res.status(400).json({ error: `Unsupported bot: ${botName}` });

    const botId = await getBotId(botName);
    await supabase.from("follow_up_templates").upsert(
      {
        bot_id: botId,
        follow_up_number: followUpNumber,
        message_text: messageText,
        delay_in_hours: delayInHours !== undefined ? Number(delayInHours) : null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "bot_id,follow_up_number" }
    );
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── Manual dispatch (/api/follow-up/cron) ─────────────────────────────────────
//   run-now     → process due follow-ups now
//   manual-send → send the next follow-up for one record immediately
//   manual-sent → (extension engine) record that the browser delivered it
//
// With the default Chrome-extension engine the server never talks to LinkedIn:
// "manual-send" only prepares the text and the dashboard sends it through the
// extension, then confirms with "manual-sent". "run-now" tells the dashboard to
// ask the extension for an immediate Cindy run (inbox + due follow-ups).
// With CINDY_ENGINE=python both actions are handled by the Python engine.

const pythonEngine = (): boolean => process.env.CINDY_ENGINE === "python";

function getPythonBase(): string {
  return (process.env.PYTHON_BACKEND_URL || "http://127.0.0.1:8000").replace(/\/$/, "");
}

async function callCindyEngine(body: Record<string, unknown>, timeoutMs: number): Promise<any> {
  const r = await fetch(`${getPythonBase()}/cindy/inbox/cron`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "ngrok-skip-browser-warning": "true" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return r.json();
}

async function loadSendableRecord(recordId: unknown): Promise<{ row: any; followUpNumber: number } | { status: number; error: string }> {
  if (!recordId) return { status: 400, error: "recordId is required." };
  const scope = await listScope();
  if (scope.mode !== "account") return { status: 409, error: scopeMessage(scope.reason) };
  const { data: row } = await supabase.from("follow_up_records").select("*").eq("id", recordId).eq("account_urn", scope.urn).maybeSingle();
  if (!row) return { status: 404, error: "Record not found for this LinkedIn account." };
  if (row.status === "replied") return { status: 409, error: "Prospect already replied — follow-ups are stopped." };
  const followUpNumber = (row.follow_ups_sent ?? 0) + 1;
  if (followUpNumber > MAX_FOLLOWUPS) return { status: 409, error: `All ${MAX_FOLLOWUPS} follow-ups have already been sent.` };
  return { row, followUpNumber };
}

router.post("/cron", async (req: Request, res: Response) => {
  const { action, botName: requested, recordId, customMessage } = req.body ?? {};
  try {
    if (action === "run-now") {
      const botName = isSuiteBot(requested) ? requested : DEFAULT_BOT;
      const botId = await getBotId(botName);
      const scope = await listScope();
      if (scope.mode !== "account") return res.json({ success: true, due: 0, requiresRelay: !pythonEngine() });
      const { data: due } = await supabase
        .from("follow_up_records")
        .select("id")
        .eq("bot_id", botId)
        .eq("account_urn", scope.urn)
        .eq("status", "active")
        .eq("reply_received", false)
        .lte("next_followup_scheduled_at", new Date().toISOString());
      const n = due?.length ?? 0;

      if (!pythonEngine()) {
        return res.json({ success: true, due: n, requiresRelay: true });
      }
      await callCindyEngine({ action: "tick" }, 15000);
      return res.json({
        success: true,
        due: n,
        message: n
          ? `Cindy tick started — ${n} due follow-up(s) are being sent.`
          : "Cindy tick started — no follow-ups are due right now.",
      });
    }

    if (action === "manual-send") {
      const loaded = await loadSendableRecord(recordId);
      if ("error" in loaded) return res.status(loaded.status).json({ success: false, error: loaded.error });
      const { row, followUpNumber } = loaded;
      const messageText = await buildFollowUpMessage(row, followUpNumber, customMessage);

      if (!pythonEngine()) {
        if (!isLinkedInMessageTarget(row.user_id)) {
          return res.status(422).json({ success: false, error: "This record has no LinkedIn conversation attached, so it cannot be messaged automatically." });
        }
        // The dashboard sends it through the extension, then calls manual-sent.
        return res.json({ success: true, requiresRelay: true, recordId: row.id, target: row.user_id, messageText, followUpNumber, userName: row.user_name || "prospect" });
      }

      // Playwright warm-up + send can take a while
      const result = await callCindyEngine(
        { action: "send_followup", conversationUrn: row.user_id, messageText, senderName: row.user_name || "" },
        90000
      );
      if (!result?.sent) {
        return res.json({ success: false, error: result?.error || "LinkedIn rejected the follow-up (session may be expired)." });
      }
      const { isLast } = await applyFollowUpSent(row, followUpNumber);
      broadcastSSE("followup-sent", { botId: DEFAULT_BOT, userName: row.user_name, followUpNumber, isFinal: isLast });
      return res.json({ success: true, followUpNumber, message: `Follow-up #${followUpNumber} sent to ${row.user_name || "prospect"}.` });
    }

    if (action === "manual-sent") {
      const loaded = await loadSendableRecord(recordId);
      if ("error" in loaded) return res.status(loaded.status).json({ success: false, error: loaded.error });
      const { row, followUpNumber } = loaded;
      // Idempotent: a repeated confirmation for an already-recorded send is ignored.
      if (Number(req.body?.followUpNumber) !== followUpNumber) {
        return res.json({ success: true, duplicate: true, followUpNumber: row.follow_ups_sent ?? 0 });
      }
      const { isLast } = await applyFollowUpSent(row, followUpNumber);
      broadcastSSE("followup-sent", { botId: DEFAULT_BOT, userName: row.user_name, followUpNumber, isFinal: isLast });
      return res.json({ success: true, followUpNumber, message: `Follow-up #${followUpNumber} sent to ${row.user_name || "prospect"}.` });
    }

    return res.status(400).json({ success: false, error: `Unknown action: ${action}` });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown error";
    const unreachable = /fetch failed|ECONNREFUSED|timeout|aborted/i.test(msg);
    return res.status(unreachable ? 502 : 500).json({
      success: false,
      error: unreachable ? "Cindy engine (Python backend) is unreachable." : msg,
    });
  }
});

export default router;
