import { Router, Request, Response } from "express";
import {
  addSSEClient,
  removeSSEClient,
  getCronStatuses,
} from "../lib/sseEmitter";
import { currentSessionState } from "../lib/sessionAlert";

const router = Router();


router.get("/", async (req: Request, res: Response) => {
  req.socket.setTimeout(0);
  req.socket.setNoDelay(true);
  req.socket.setKeepAlive(true, 30000);

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no"); // Disable nginx / Next.js proxy buffering
  res.flushHeaders();
  addSSEClient(res);

  // ── Send initial state on connect ─────────────────────────────────────────
  try {
    const { alerts } = await currentSessionState();
    res.write(
      `event: connected\ndata: ${JSON.stringify({
        sessionAlerts: alerts,
        cronStatuses: getCronStatuses(),
      })}\n\n`
    );
  } catch (err) {
    // Unknown is not "expired": send no alerts and let the client keep checking.
    console.warn("[events] session snapshot failed:", err instanceof Error ? err.message : err);
    res.write(
      `event: connected\ndata: ${JSON.stringify({
        sessionAlerts: [],
        sessionUnknown: true,
        cronStatuses: getCronStatuses(),
      })}\n\n`
    );
  }

  // ── Keep-alive heartbeat ──────────────────────────────────────────────────
  const heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      clearInterval(heartbeat);
      removeSSEClient(res);
      return;
    }
    try {
      res.write(": heartbeat\n\n");
    } catch {
      clearInterval(heartbeat);
      removeSSEClient(res);
    }
  }, 15_000);

  // ── Cleanup on disconnect ─────────────────────────────────────────────────
  req.on("close", () => {
    clearInterval(heartbeat);
    removeSSEClient(res);
  });
});

export default router;
