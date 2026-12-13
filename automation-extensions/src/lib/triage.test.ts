import assert from "node:assert/strict";
import { test } from "node:test";
import { triageUnread, type TriageDeps, type TriageMessage } from "./triage";

const message: TriageMessage = {
  conversationUrn: "conv-1",
  senderName: "Ava",
  senderUrn: "p1",
  parts: [
    { messageId: "1", text: "Hi, how do I get started?" },
    { messageId: "2", text: "What are your subscription charges?" },
    { messageId: "3", text: "Tell me more about the tool" },
  ],
};

test("only the message that needs a person is handed over, once", async () => {
  const processed = new Set<string>();
  const open = new Set<string>();
  const handed: string[][] = [];
  let asked = 0;
  const deps: TriageDeps<TriageMessage> = {
    isProcessed: async (id) => processed.has(id),
    plan: async (parts) => { asked++; return { escalated: parts.filter((p) => /charges/.test(p.text)), reason: "Payment" }; },
    handOver: async (m, parts) => { handed.push(parts.map((p) => p.messageId)); parts.forEach((p) => processed.add(p.messageId)); open.add(m.conversationUrn); },
    openThreads: async () => open,
    onError: (_name, error) => { throw error; },
  };
  const answerable = new Set<string>();
  const flags = (messages: TriageMessage[]) => messages[0].parts.map((p: any) => Boolean(p.needsApproval));

  assert.deepEqual(flags(await triageUnread([message], deps, answerable)), [false, true, false]);
  assert.deepEqual(flags(await triageUnread([message], deps, answerable)), [false, true, false]);
  assert.deepEqual(handed, [["2"]]);
  assert.equal(asked, 3, "each message is judged once");
});
