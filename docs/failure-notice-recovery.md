# Failure notices, and the conversations they poisoned

A turn that dies with a provider error is reported by writing a notice into the transcript. One
version of that notice made the conversation permanently unusable: every later turn faulted in
the generation's prepare step, before any provider was asked, and every retry faulted in the same
place. This is what the fault was, what stops it, how an affected conversation is repaired, and
what is still a decision for a person.

## The fault

An `app.notice` entry was written with a model message of `{ role, content, timestamp }` — the
shape of an assistant message minus everything the engine reads:

1. A provider request fails.
2. `BridgeHost.writeFailureNotice()` appends `app.notice` with `data.reason = "model_error"` and
   that bare message. An `as never` cast on the entry draft hid the type error.
3. The message has no `stopReason`, so the engine does not filter it out of model context the way
   it filters a failed assistant turn.
4. On the next turn, `estimateContext()` in `@earendil-works/pi-durable` `dist/harness/compaction.js`
   calls `calculateContextTokens(message.usage)` on every assistant contribution, and
   `@earendil-works/pi-ai` `dist/utils/estimate.js` dereferences the undefined usage:
   `Cannot read properties of undefined (reading 'totalTokens')`.
5. That is the prepare step, so the task settles `unanswered` with that detail before any provider
   call. Retrying finds the same stored entry and fails identically.

The `totalTokens` TypeError is an internal context-preparation failure, not a token-limit or quota
report. The earlier provider notice may legitimately report insufficient balance or a context limit;
that does not explain the bridge's repeated failure before the next provider call.

## Prevention

`failureNoticeMessage()` in `src/durable/failure-notice.ts` builds a complete assistant message:
`stopReason: "error"`, a zeroed `usage` record with a `cost` object, and `provider`/`api`/`model`
naming the bridge rather than a model that never spoke. Two properties do the work:

- `stopReason: "error"` is one of pi-durable's excluded stop reasons (`harness/context.js`
  `EXCLUDED_STOP_REASONS`), which is what keeps the notice out of the request — so it is never
  sent to a provider as model speech, and never reaches the estimator.
- The usage record means a reader that ignores the stop reason gets numbers instead of a throw.

The raw transcript still renders the notice: it is an entry, with an origin stamp, and the pane
shows it exactly as before.

## Recovery, append-only

Stored entries are immutable and the transcript a person reads is built from them, so the repair
does not rewrite anything. `BridgeHost.repairFailureNotices()` appends an `app.notice-repair`
entry whose `edits` omit the notice from model context (`action: "omit"`, not a replacement
message: the notice was never model speech). The notice, its text and its origin stamp stay where
they are.

- **Narrow.** Only `app.notice` entries stamped `model_error`, and only when a message in them is
  not context-safe. A notice the current code wrote is left alone; so is a preview fixture's.
- **Idempotent.** An entry already covered by an edit is skipped. Inside the serialized write
  commit, recovery paginates the entire range from the captured tail through the current tail.
  This sees concurrent repairs even when more than 50 repairs or unrelated entries were appended.
- **Bounded.** It works from the derived context view, so a notice already behind a compaction
  head marker — which contributes nothing — is not repaired and does not need to be.
- **Admission failures are observable.** Recovery at normal admission is best-effort: an error
  is logged, then submission proceeds. If generation subsequently faults, the seam writes a
  typed `harness_error` notice, independently of provider-failure classification. It explains
  an internal execution error without copying arbitrary exception details into the transcript.
  Provider health is not marked as failed. A fatal database error closes the session; that case
  cannot promise a notice in the same unavailable store.
- **Startup is fail-closed.** Before `BridgeHost.open()` enables scheduling, it repairs the
  conversations of all persisted live tasks and unsettled submissions. If that repair fails,
  opening fails and releases the store lock rather than scheduling known-poisoned work.

Normal admission calls recovery from the seam's `submit()` (Chat, browser, agents), `notify()`,
and `compact()`. The separate startup pass is necessary: pending work resumes without passing
through any of those hooks. Idle conversations are repaired when next admitted.

## What proves it

`bazel test //:failure-notice-generation --test_output=errors` — a real `Harness`, real turns, a
deterministic fake provider, in-process storage:

| Test | What it pins |
|---|---|
| the notice the bridge writes is a message the engine can read | `calculateContextTokens(usage)` is 0, the old shape throws |
| the turn after a notice reaches the provider | the notice is in history, absent from the request |
| a notice written by the old code breaks the next turn, and repairing it fixes the retry | the reproduction, then the repair, through real turns |
| sending a message to a poisoned conversation repairs it | the production path — nobody calls the repair |
| repairing twice, and repeated retries | idempotence under retry |
| two surfaces repairing at once | one repair, not one per surface |
| 65 notices plus 60 intervening writes | transactional pagination sees every concurrent repair |
| reopening SQLite with pending generation | repair precedes scheduling; the persisted question reaches the fake provider |
| an injected admission-recovery failure | a visible, origin-stamped harness notice; no provider outage record |
| the repair takes the notice out of context and leaves the rest of the history in it | the narrow claim, and the question and answer still sent |
| a notice the active context no longer reaches is not repaired | the compaction head marker |
| a notification and `/compact` repair first | the other two admission points |
| a healthy conversation is left alone | a safe notice is not touched |
| the repair touches only the failure path's own notices | a preview notice is left as it is |

`//:session-host` covers the seam calling the repair before it admits a prompt, and that a refused
submit repairs nothing.

## What does not prove it

The normal checkout preview (`docs/checkout-preview.md`) **disables generation and compaction**, so
it cannot demonstrate either the fault or the repair. Do not cite it as evidence. The real-harness
target above, or a scratch-state run with a fake provider, is the evidence.

## Release is a separate decision

Nothing here authorises a deploy, a production restart, or a database edit.

Once a revision carrying this is deployed:

1. Persisted pending work is repaired before scheduling starts. Retry idle affected conversations
   — including 223452, 226687, 224344, 230280, and 231496 — in their own turns. Recovery is automatic
   at the next submit; no manual entry surgery is needed or wanted.
2. Verify *successful generation* (an answer entry, or a provider call in the logs), not just
   `/healthz` or an accepted submission.
3. Check that each conversation's failure notices are still visible in the transcript.

Do not edit the live SQLite store to unstick a conversation. Stored entries are immutable by
design, and the repair is an append for exactly that reason: a hand-written edit would be
invisible to every reader that trusts the transcript, and would be the only record of what
happened.
