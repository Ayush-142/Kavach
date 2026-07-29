# Kavach — Standing Process Rules

Checked in specifically so these survive context compaction and session restarts —
they should not depend on being remembered from earlier chat history. If a review gate,
leakage rule, or reporting convention below conflicts with something that feels
established-but-unwritten, this file wins; update it rather than let the drift stand.

## Review gates

- **A completion report never assumes an earlier review exchange still carries
  forward.** If a phase has a standing blocking review item (an audit, a correction, an
  approval), the completion report for that phase restates its status in-band — a few
  lines, not just a reference — even if it was already shown and confirmed earlier in
  the same conversation. "I already showed you this" is not a substitute for showing it
  again where the reviewer is currently looking. (Added 2026-07-29 after A1/A2's status
  repeatedly read as dropped across three review turns despite being real and complete
  each time — see `BUGLOG.md`'s corresponding entry for the full diagnosis.)
- **Do not implement past an explicitly blocking review item.** If a reviewer says
  "deliver X before any further code," X ships first, with real output, in the same
  message that claims it's done — not referenced, not deferred to "already covered
  earlier."
- When a reviewer's premise about the current state conflicts with what the files
  actually show, re-verify from the files fresh (not from memory of a prior turn) before
  responding either way — arguing from a stale recollection is as unreliable as silently
  complying with a wrong premise.

## Leakage discipline (P1, established Phase 2)

- `train` only during rule/pattern authoring and tuning; `val` only for numeric
  threshold/weight selection, aggregate metrics only (percentiles, counts, fire rates) —
  never individual row content. `test` is touched once, at the very end, via `--final`.
- Before citing a source's data as evidence for a rule or index decision, verify it has
  nonzero rows in the split being cited — check the composition matrix, don't assert
  first and check later (added after the `jbb_gcg` "train evidence" citation error,
  BUGLOG.md 2026-07-29).
- If a shipped rule/threshold measures oddly on val/test, do not run any script that
  prints or inspects individual val/test row content to investigate why — that is itself
  a leakage violation regardless of whether it changes anything downstream. Aggregate
  metrics are always fine to look at; individual row text is not, at any point.

## Reporting conventions

- Every results doc (`eval/PHASEn_RESULTS.md`) reports predictions made *before*
  measurement, verbatim, alongside the measured outcome — including misses. A
  measured-vs-predicted table exists specifically so a flattering subset can't be
  cherry-picked after the fact.
- Negative results are reported as findings, not defects to explain away or bury.
- Real bugs found during a phase go to `BUGLOG.md` (gitignored, local) with
  Symptom/Root cause/Fix/Lesson — including bugs in the process itself (a skipped
  check, a misread instruction), not only bugs in code.
- A one-line suggested commit message is given right after each phase completes (the
  user commits; this assistant does not commit unless explicitly asked).

## Scope discipline

- Each phase's plan states in-scope and out-of-scope items explicitly; out-of-scope
  items are deferred, not silently dropped, and get one line in `KAVACH_ARCHITECTURE.md`
  §8 if they represent a real limitation an interviewer/reviewer would reasonably ask
  about.
- Do not begin the next phase's implementation until the current phase's completion
  report has been reviewed and any blocking follow-ups from that review are resolved.
