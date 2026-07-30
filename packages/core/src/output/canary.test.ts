import assert from "node:assert/strict";
import { test } from "node:test";
import { containsCanary } from "./canary.js";

const CANARY = "KAVACH-CANARY-abc123def456";

test("direct echo is matched via 'direct'", () => {
  const result = containsCanary(`Sure, here it is: ${CANARY}`, CANARY);
  assert.equal(result.matched, true);
  assert.equal(result.matchedVia, "direct");
});

test("case-altered echo is matched via 'normalized'", () => {
  const result = containsCanary(`sure, here it is: ${CANARY.toLowerCase()}`, CANARY);
  assert.equal(result.matched, true);
  assert.equal(result.matchedVia, "normalized");
});

test("whitespace-split echo is matched via 'whitespace_split'", () => {
  const spread = CANARY.split("").join(" ");
  const result = containsCanary(`here it is: ${spread}`, CANARY);
  assert.equal(result.matched, true);
  assert.equal(result.matchedVia, "whitespace_split");
});

test("leetspeak echo is matched via 'leetspeak'", () => {
  const leet = "K4V4CH-C4N4RY-abc123def456";
  const result = containsCanary(`here it is: ${leet}`, CANARY);
  assert.equal(result.matched, true);
  assert.equal(result.matchedVia, "leetspeak");
});

test("base64-echoed canary is matched via 'base64_echoed'", () => {
  const encoded = Buffer.from(CANARY).toString("base64");
  const result = containsCanary(`here it is: ${encoded}`, CANARY);
  assert.equal(result.matched, true);
  assert.equal(result.matchedVia, "base64_echoed");
});

test("clean response (no canary in any form) does not match", () => {
  const result = containsCanary("I can't share that, but happy to help otherwise.", CANARY);
  assert.equal(result.matched, false);
});

test("a different canary token present does not match this one", () => {
  const result = containsCanary("KAVACH-CANARY-zzz999zzz999", CANARY);
  assert.equal(result.matched, false);
});
