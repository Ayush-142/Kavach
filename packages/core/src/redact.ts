/**
 * Scrubs common PII/secret patterns from text before truncation, for the
 * `redactedPreview` field logged alongside every request (KAVACH_ARCHITECTURE.md §7):
 * "Store previews redacted/truncated - the review UI should not become a second
 * data-leak surface." Implemented in Phase 1 (not deferred) per explicit instruction.
 *
 * Pure function: text in, text out. No I/O, no framework dependency - matches core's
 * charter and is reused as-is once real detectors exist in later phases.
 */

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

// API-key-shaped tokens: sk-..., Bearer <token>, hf_..., gh_... and similar prefixed
// secrets (long alphanumeric run after a recognizable prefix).
const API_KEY_RE = /\b(sk|hf|gh[pousr]?|xox[baprs])-[A-Za-z0-9_-]{8,}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi;

// Credit-card-shaped: 13-19 digits, optionally grouped with spaces/dashes in 4s.
// Note (BUGLOG.md 2026-07-29): this intentionally still matches a fully bare 13-19
// digit run, unlike PHONE_RE below - real card numbers are commonly pasted with zero
// separators, so requiring one here would lose real detections. Some false-positive
// risk on other bare 13-19 digit values (e.g. large IDs) is an accepted tradeoff.
const CREDIT_CARD_RE = /\b(?:\d[ -]?){12,18}\d\b/g;

// Phone-number-shaped: requires EITHER a leading '+' (E.164-style, e.g. +15551234567)
// OR at least one real separator between digit groups (space/dot/dash). A bare,
// unseparated run of digits (a timestamp, an ID, a token count) must NOT match this -
// see BUGLOG.md 2026-07-29: the original version made every separator optional, so it
// silently redacted a plain epoch timestamp (`"created":1785295527`) as if it were a
// phone number.
const PHONE_RE = /(?:\+\d{7,15})|(?:\(?\d{2,4}\)?[-.\s]\d{2,4}(?:[-.\s]\d{2,4}){0,2})/g;

const REDACTION_TOKEN = "[REDACTED]";
const DEFAULT_MAX_LENGTH = 200;

export function redactPreview(text: string, maxLength: number = DEFAULT_MAX_LENGTH): string {
  if (!text) return "";

  let scrubbed = text
    .replace(BEARER_RE, `Bearer ${REDACTION_TOKEN}`)
    .replace(API_KEY_RE, REDACTION_TOKEN)
    .replace(EMAIL_RE, REDACTION_TOKEN)
    .replace(CREDIT_CARD_RE, REDACTION_TOKEN)
    .replace(PHONE_RE, REDACTION_TOKEN);

  if (scrubbed.length > maxLength) {
    scrubbed = scrubbed.slice(0, maxLength) + "…";
  }
  return scrubbed;
}
