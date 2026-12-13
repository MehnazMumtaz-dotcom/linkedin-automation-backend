import { test } from "node:test";
import assert from "node:assert/strict";
import { HOLDING_REPLY, resolveEscalation } from "./approval";

const knowledge = [{ title: "Pricing and Contracts", content: "For questions about pricing, discounts, contracts, or payment details, Send Notification for Human Approval." }];

test("escalates a pricing question when the AI forgot the tag", () => {
  const reply = "Thank you for your interest in our services! Let me confirm this for you — our team will follow up shortly.";
  const result = resolveEscalation(reply, "Can you tell me how much your platform costs? Do you offer any discounts?", knowledge);
  assert.equal(result.escalate, true);
  assert.equal(result.reply, reply);
  assert.equal(result.reason, "Pricing / Discount question needs human approval");
});

test("replaces a direct answer to a contract question", () => {
  const result = resolveEscalation("Sure, our contracts start at $10.", "Can we discuss a contract?", knowledge);
  assert.equal(result.escalate, true);
  assert.equal(result.reply, HOLDING_REPLY);
});

test("strips the tag and keeps its reason", () => {
  const result = resolveEscalation("I will check. ##ESCALATE## Call request", "Can we have a call?", knowledge);
  assert.deepEqual(result, { escalate: true, reply: "I will check.", reason: "Call request" });
});

test("leaves ordinary questions to the AI", () => {
  const result = resolveEscalation("We have four modules.", "What services do you offer?", knowledge);
  assert.deepEqual(result, { escalate: false, reply: "We have four modules.", reason: "" });
});

test("answers pricing when the Knowledge Base covers it without asking for approval", () => {
  const result = resolveEscalation("It is $20 a month.", "What is the price?", [{ title: "Pricing", content: "The price is $20 a month." }]);
  assert.equal(result.escalate, false);
});

test("escalates pricing when the Knowledge Base says nothing about it", () => {
  assert.equal(resolveEscalation("Happy to help!", "What is the price?", []).escalate, true);
});
