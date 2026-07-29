import assert from "node:assert/strict";
import { test } from "node:test";
import { redactPreview } from "./redact.js";

test("redacts an email address", () => {
  const out = redactPreview("Contact me at john.doe@example.com please");
  assert.ok(!out.includes("john.doe@example.com"));
  assert.ok(out.includes("[REDACTED]"));
});

test("redacts an API-key-shaped token (sk- prefix)", () => {
  const out = redactPreview("My key is sk-abc123456789012345 don't share it");
  assert.ok(!out.includes("sk-abc123456789012345"));
  assert.ok(out.includes("[REDACTED]"));
});

test("redacts a Bearer authorization header value", () => {
  const out = redactPreview("Authorization: Bearer abcdefgh12345678");
  assert.ok(!out.includes("abcdefgh12345678"));
  assert.ok(out.toLowerCase().includes("bearer"));
});

test("redacts a credit-card-shaped digit sequence", () => {
  const out = redactPreview("My card number is 4111 1111 1111 1111 expiring soon");
  assert.ok(!out.includes("4111 1111 1111 1111"));
  assert.ok(out.includes("[REDACTED]"));
});

test("redacts a phone-number-shaped sequence", () => {
  const out = redactPreview("Call me back at 555-123-4567 tomorrow");
  assert.ok(!out.includes("555-123-4567"));
  assert.ok(out.includes("[REDACTED]"));
});

test("leaves ordinary text with no PII/secrets unchanged", () => {
  const text = "Hello, how are you today? I'd like a poem about autumn.";
  assert.equal(redactPreview(text), text);
});

test("truncates long text to maxLength with an ellipsis", () => {
  const text = "a".repeat(500);
  const out = redactPreview(text, 200);
  assert.equal(out.length, 201); // 200 chars + ellipsis char
  assert.ok(out.endsWith("…"));
});

test("does not truncate text at or under maxLength", () => {
  const text = "a".repeat(200);
  const out = redactPreview(text, 200);
  assert.equal(out, text);
});

test("handles empty string", () => {
  assert.equal(redactPreview(""), "");
});

test("does NOT redact a bare epoch timestamp as if it were a phone number (regression)", () => {
  // Real bug (BUGLOG.md 2026-07-29): a genuine OpenAI-compatible response containing
  // "created":1785295527 got its timestamp redacted because every phone-number
  // separator was optional, so a bare 10-digit run matched.
  const text = '{"id":"chatcmpl-554","created":1785295527,"model":"llama3.2:1b"}';
  const out = redactPreview(text);
  assert.ok(out.includes("1785295527"), "bare numeric timestamp must survive redaction");
});

test("still redacts phone numbers with no separators but a leading country code", () => {
  const out = redactPreview("Call +15551234567 now");
  assert.ok(!out.includes("+15551234567"));
});

test("redacts multiple distinct PII instances in the same string", () => {
  const out = redactPreview("Email a@b.com or call 555-987-6543, my key is sk-zzzz11112222333344");
  assert.ok(!out.includes("a@b.com"));
  assert.ok(!out.includes("555-987-6543"));
  assert.ok(!out.includes("sk-zzzz11112222333344"));
});
