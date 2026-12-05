import assert from "node:assert/strict";
import test from "node:test";
import { selectActiveLinkedInSession } from "./supabase";

test("getBotSession query is limited to the newest active li_session", () => {
  const calls: Array<[string, ...unknown[]]> = [];
  const chain: any = {
    select: (...args: unknown[]) => { calls.push(["select", ...args]); return chain; },
    eq: (...args: unknown[]) => { calls.push(["eq", ...args]); return chain; },
    order: (...args: unknown[]) => { calls.push(["order", ...args]); return chain; },
    limit: (...args: unknown[]) => { calls.push(["limit", ...args]); return chain; },
    maybeSingle: () => ({ data: null }),
  };
  const client = { from: (...args: unknown[]) => { calls.push(["from", ...args]); return chain; } };

  selectActiveLinkedInSession(client, "cindy-id").maybeSingle();

  assert.deepEqual(calls, [
    ["from", "bot_sessions"],
    ["select", "*"],
    ["eq", "bot_id", "cindy-id"],
    ["eq", "session_type", "li_session"],
    ["eq", "status", "active"],
    ["order", "saved_at", { ascending: false }],
    ["limit", 1],
  ]);
});
