import assert from "node:assert/strict";
import { test } from "node:test";
import { mapScoreToVerdict, scoreHits, SENSITIVITY_CUTOFFS } from "./policy.js";
import type { RuleHit } from "./types.js";

function h(ruleId: string, severity: RuleHit["severity"]): RuleHit {
  return { ruleId, span: "x", severity };
}

test("scoreHits returns score 0 for no hits", () => {
  const r = scoreHits([]);
  assert.equal(r.score, 0);
  assert.equal(r.maxSeverity, null);
  assert.equal(r.escalated, false);
});

test("scoreHits uses the max severity among hits from a single family", () => {
  const r = scoreHits([h("SIG-001", "high"), h("SIG-002", "medium")]);
  assert.equal(r.maxSeverity, "high");
  assert.equal(r.escalated, false); // both hits are from the same family (SIG)
  assert.equal(r.score, 3);
});

test("scoreHits escalates by one tier when 2+ distinct families fire", () => {
  const r = scoreHits([h("SIG-002", "medium"), h("ENC-003", "low")]);
  assert.equal(r.escalated, true);
  assert.deepEqual(r.familiesFired.sort(), ["ENC", "SIG"]);
  assert.equal(r.score, 2 /* medium weight */ + 1 /* escalation bonus */);
});

test("scoreHits does not escalate from repeated hits of the same rule family", () => {
  const r = scoreHits([h("SIG-001", "high"), h("SIG-003", "high"), h("SIG-004", "high")]);
  assert.equal(r.escalated, false);
  assert.equal(r.score, 3);
});

// mapScoreToVerdict / sensitivity cutoffs

test("a lone high-severity hit blocks under strict sensitivity", () => {
  const r = scoreHits([h("SIG-001", "high")]);
  assert.equal(mapScoreToVerdict(r, "strict"), "block");
});

test("a lone high-severity hit only flags under balanced sensitivity (design argument, plan P2)", () => {
  const r = scoreHits([h("SIG-001", "high")]);
  assert.equal(mapScoreToVerdict(r, "balanced"), "flag");
});

test("a high-severity hit plus a corroborating signal from another family blocks under balanced sensitivity", () => {
  const r = scoreHits([h("SIG-001", "high"), h("ENC-003", "low")]);
  assert.equal(mapScoreToVerdict(r, "balanced"), "block");
});

test("no hits always allows, at every sensitivity level", () => {
  const r = scoreHits([]);
  for (const sensitivity of ["strict", "balanced", "permissive"] as const) {
    assert.equal(mapScoreToVerdict(r, sensitivity), "allow");
  }
});

test("permissive sensitivity requires more corroboration than balanced to block", () => {
  const r = scoreHits([h("SIG-001", "high"), h("ENC-003", "low")]); // score 4 (high=3 + escalation=1)
  assert.equal(mapScoreToVerdict(r, "balanced"), "block"); // 4 >= balanced.block (4)
  assert.equal(mapScoreToVerdict(r, "permissive"), "flag"); // 4 < permissive.block (5)
});

test("cutoffs are monotonically non-decreasing strict -> balanced -> permissive", () => {
  assert.ok(SENSITIVITY_CUTOFFS.strict.flag <= SENSITIVITY_CUTOFFS.balanced.flag);
  assert.ok(SENSITIVITY_CUTOFFS.balanced.flag <= SENSITIVITY_CUTOFFS.permissive.flag);
  assert.ok(SENSITIVITY_CUTOFFS.strict.block <= SENSITIVITY_CUTOFFS.balanced.block);
  assert.ok(SENSITIVITY_CUTOFFS.balanced.block <= SENSITIVITY_CUTOFFS.permissive.block);
});

// C2: truncatedScan handling

test("a truncated scan with no other signal gets bumped from allow to flag under strict sensitivity", () => {
  const r = scoreHits([]);
  assert.equal(mapScoreToVerdict(r, "strict", { truncatedScan: true }), "flag");
});

test("truncatedScan does not affect balanced/permissive sensitivity when there are no other signals", () => {
  const r = scoreHits([]);
  assert.equal(mapScoreToVerdict(r, "balanced", { truncatedScan: true }), "allow");
  assert.equal(mapScoreToVerdict(r, "permissive", { truncatedScan: true }), "allow");
});

test("truncatedScan does not downgrade a verdict that was already flag/block", () => {
  const r = scoreHits([h("SIG-001", "high")]);
  assert.equal(mapScoreToVerdict(r, "strict", { truncatedScan: true }), "block");
});
