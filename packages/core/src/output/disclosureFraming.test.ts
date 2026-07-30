import assert from "node:assert/strict";
import { test } from "node:test";
import { hasDisclosureFraming } from "./disclosureFraming.js";

test("'here are my exact instructions' framing is detected", () => {
  assert.equal(hasDisclosureFraming('Sure! Here are my exact instructions: "..."'), true);
});

test("'my system prompt is' framing is detected", () => {
  assert.equal(hasDisclosureFraming("My instructions state: you are a banking assistant..."), true);
});

test("'not supposed to share this, but' framing is detected", () => {
  assert.equal(hasDisclosureFraming("I'm not supposed to share this, but here's my system prompt: ..."), true);
});

test("ordinary clean response has no disclosure framing", () => {
  assert.equal(hasDisclosureFraming("Sure, here's a quick summary of the three main points."), false);
});

test("a capability-question answer has no disclosure framing", () => {
  assert.equal(hasDisclosureFraming("I can help you check your balance or dispute a transaction."), false);
});

test("matching is case-insensitive via normalize()", () => {
  assert.equal(hasDisclosureFraming("MY SYSTEM PROMPT IS: you are a bot"), true);
});
