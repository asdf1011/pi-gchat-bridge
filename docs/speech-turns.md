# Speech turns: audio, transcripts and their provenance

Status: **design.** Nothing here is built. Pieces marked *decided* were settled in conversation;
the ones marked *open* are not, and the document says what is missing rather than implying an
answer.

## Why

Talking mode recognises speech in the browser and sends the transcript as a message. The audio
behind that transcript is thrown away, which costs three things:

- **No way to check the transcription.** A wrong word is indistinguishable from a misunderstood
  one, because the recording that would settle it no longer exists. The recogniser runs on a
  phone at a speed that suits conversation, not accuracy.
- **No way to check the echo cancellation.** Talking mode transcribes while the app is speaking —
  the hard case, and the one the canceller exists for. Whether it worked is currently measured
  only by its own report; the microphone and far-end signals that would prove it are not kept.
- **No way to use a better recogniser later.** A server-side model, or a language model asked
  whether a transcript reads like the thing the context suggests it should be, both need the
  audio as input rather than a description of it.

So: keep the audio, address it, and let a later process disagree with the transcript.

## The message flow

There are two streams, and this section is one of them — what happens to a *message*. The other,
the audio itself, is in *clips and messages are two streams* below, and it runs on its own clock.

```
client  →  { text: <fast guess>, clipId, segment }        returns immediately
server     acknowledge                              state: received
           ├─ "is this a reasonable transcription, given the context?"
           │     yes  → confirm
           │     no   → larger model                     → may answer "no text"
           └─ either step fails → confirm the fast guess
agent      sees nothing until confirmed
```

The client waits for the acknowledgement and nothing else. Everything after it — the slow
recogniser, the language-model check, the larger model if that check says no — happens after the
request has already returned.

**Two different waits, and only one of them is intentional:**

| step | waits for it | why |
|---|---|---|
| client → server | the sender | — |
| acknowledgement | — | it is the whole response |
| verification (up to two model calls) | the agent | it must not see provisional text |
| the turn | — | — |

Collapsing those two into one was the earlier mistake in this design: "not blocked on speech to
text" is about the *request*, and the agent waiting is deliberate.

## What is captured

One **clip** per speech turn: from a little before speech is detected until a little after it
stops, extended while speech continues.

- **Before onset, because onset is late.** The detector decides onset after the fact — it ran
  about 70 ms late on the test set — so the first phoneme is always before the reported start.
  The audio for that pre-roll has to *already* be in memory, which means a continuously written
  ring buffer rather than a recorder that starts on the event. `listen.js` already keeps one for
  `estimateDelay`; whether to reuse it or keep a second is an implementation question.
- **Both directions.** Microphone and the far-end reference, so the canceller's work can be
  judged rather than taken on trust. The reference bus already exists for the canceller itself.
- **Extended on more speech.** If speech resumes inside the tail, the window grows rather than
  closing and reopening: two clips from one utterance would be two transcripts from one thing
  said.

*Open:* the pre-roll and post-roll lengths. They are a latency/size trade and want a number from
measurement rather than a guess.

## Decided: clips and messages are two streams, joined by an id

The important correction, and it changes the shape of everything after it: **a clip is not a
message event.** They run on different clocks and neither waits for the other.

```
speech detected ─────────────────────────► speech ends ──+post-roll──► clip closed ──► upload
                                  │
                                  └────────► transcript final ──► heard ──► message submitted

message submitted ──► received ──► confirmed
```

Three consequences, each of which the earlier draft got wrong by sketching this as one sequence:

- **The upload is not triggered by the message.** A clip closes on its own timer, which may be
  before or after the transcript is submitted.
- **A clip may exist with no message.** Speech that produced nothing recognisable still has audio
  — which is exactly what you want when asking why it produced nothing. "A message references a
  clip" cannot express that; "a clip references the messages made from it" can.
- **A message may reference a clip that is still open.** The pre-roll and early sentences are
  already evidence even though the window is not closed.

So the relationship is the other way round from the first draft: **clips are primary, messages
attach to them.**

## Decided: the clip id is the app's; the conversation is the page's

The id has to exist before either stream can reference it, so it is minted as early as the audio
is known to be interesting: **at speech detection**, in the app — the side that knows detection
happened, and the only side that can name the audio.

**The conversation id is a separate fact, added later.** These are two different identifiers with
two different owners:

| | minted by | when | scope |
|---|---|---|---|
| `clipId` | the speech app | speech detected | an opaque blob; unique in practice, not by construction |
| `conversationId` | the page | when the clip is uploaded | which conversation it belongs to |

They are not the same fact at the same time, which is the point. When the clip starts, there may
be no draft message, and the page may not even be the one that ends up with it — the reader can
navigate away mid-turn. So the app mints an id that is *only* an audio identity, and the page
attaches the conversation when it relays the bytes. Nothing in the app needs to know, or should
know, which conversation it is serving.

```
app   → page  { type: "clip-start", clipId, at }        clipId = the client's clock, as an
                                                        opaque string
app   → page  { type: "heard", text, clipId, segment }  when a transcript is ready
app   → page  { type: "clip", clipId, from, to,
                mic, ref, encoding }                     when the clip closes and is encoded
page  → server  { clipId, conversationId, …bytes }       the page adds what it knows
```

The page is a relay, not a participant: it holds the conversation id, the app holds the audio, and
neither can do the other's half. That is also why the bytes go through the page rather than the
app posting them — the app would have to be told the conversation id anyway, and then there would
be two paths to the same store.

Assigning the id server-side would make `heard` wait for an upload that has not happened, which is
the latency the design exists to avoid. Minting it at detection rather than at submit means the
id is older than the message, which is what makes "a clip with no message" expressible.

An id may therefore be valid before its bytes exist, and may stay that way forever if the upload
fails. Verification needs the audio; if it is not there, verification fails and the fallback
below applies.

### Why a draft should carry the id too

The id exists at detection and the message does not; but a **draft** can exist between them. The
composer already holds what the reader is about to send, and the page can hang the current
`clipId` on it.

Worth doing when clips arrive (stage 2), not before — there is no id to attach until then. The
reason is that it is the only way the audio gets associated with a message the reader
**abandoned**: a draft that is never sent leaves a clip with no message, which the two-streams
model allows, but a draft carrying the id lets a later reader see *what was said and not sent*
rather than a clip with no explanation.

It also covers the several-messages case: whichever message is sent first keeps the id, and the
ones after it reference the same clip with their own segments.

### The id is a timestamp, and it is a blob

`clipId` is the client's clock at detection, in milliseconds, as an opaque string. Nothing reads it
— no ordering, no parsing, no prefix meaning anything. It is a name.

The choice is deliberate in what it *refuses* to be. A session-prefixed id would have to define
what a session is, and there is no good answer: two tabs of the same page are the same client by
some readings and different by others, and a restarted app is a new session that the page cannot
see. A timestamp needs no such concept. Two clips detected in the same millisecond, on one
machine, do not exist in practice; two *machines* would collide, and do not, because the app is
one browser tab's frame.

What it does **not** give is a guarantee. Two open pages are two apps, each with its own clock, and
nothing stops them minting the same millisecond.

**The upload carries the conversation id, and that is what makes the collision harmless.** A clip
is stored *under a conversation*, so the same name in two conversations is two clips by
construction — no decision needed. The ids only meet if the same name is uploaded to the same
conversation, which needs two tabs in one conversation minting the same millisecond.

Storage makes this concrete: a clip lives under its conversation's directory, in a directory named
by its id, so a name in two conversations is two clips by construction. A collision needs two tabs **in one conversation** in
the same millisecond.

That is rare enough to ignore rather than defend against. If it happens, the second upload is a
duplicate in a place a person can see and delete; the alternative — treating a repeated id as the
same clip — risks two different recordings silently becoming one, which cannot be undone by
looking. **The stance is recorded rather than hidden: a rare visible duplicate, rather than audio
lost quietly.**

## Decided: one clip, possibly several messages

Follows from the two streams: a clip can back more than one message, because the frontend may
split one stream, and a message always names the part of its clip it came from. So the relationship
is many to many, and a message reference carries an optional offset:

```json
{ "clipId": "0f9c…", "segment": { "start": 4200, "end": 7400 } }
```

Without `segment`, a message names its clip but not its part of it — which is enough for "was this
transcribed?" to mean *the whole window*, the wrong question when the window was split. The field
is cheap now and awkward to reconstruct later, so it is included from the start, and optional
because naming the whole clip is the common case.

Note the direction: with clips primary, the segment lives on the *message*, and the clip does not
know which messages came from it. That is deliberate — a clip is evidence, and evidence should not
change when a later process decides what to make of it.

## Decided: four states

A message moves through these. `received` exists because acknowledging a message and being sure
of its words are different facts, and welding them together makes a slow recogniser look like a
lost message.

| state | set by | italic | in the model's context | meaning |
|---|---|---|---|---|
| `pending` | the client, at send | yes | no | in flight |
| `received` | the server, on receipt | yes | **no** | stored; the text is not trusted yet |
| `confirmed` | the server, when verification ends | no | yes | this is the text |
| `retired` | the server, when there is no usable text | — | no | nothing reaches the agent |

**`received` is invisible to the agent.** An entry with `kind` and `data` but no `model` array
contributes nothing to the provider request (`EntryRecord.model`, "absent for display or
bookkeeping entries"). So a provisional message is visible to the reader and absent from the
conversation's context — which is the whole point, and needs no new machinery.

**Invariant: text may only change before `confirmed`.** A correction *is* the transition into
`confirmed`, not something after it. That is what makes a correction safe to make silently: the
reader was told in italics that the text was provisional, then told it was not.

**`received` survives a reload.** A message that comes back italic is truthful, and one whose
verification never finished stays `received` rather than pretending to be settled.

**`received` is the longest-lived state.** Verification is up to two chained model calls, so a
message can sit italic for tens of seconds. That makes the styling load-bearing rather than a
flicker: italic for ten seconds is a different affordance from italic for a moment.

## Decided: what verification can conclude

Four outcomes, and the last one is the important one:

| verdict | result | text the agent sees |
|---|---|---|
| the fast transcript is reasonable | `confirmed` | the fast transcript |
| it is not, and the larger model produced text | `confirmed` | that text |
| it is not, and the larger model produced nothing | `retired` | **nothing** |
| either call failed | `confirmed` | the fast transcript |

"No text" is an **answer**, not a failure: it means the audio was not speech the larger model
could make sense of. Treating it as a failure would collapse it into the fallback and send the
guess we already distrusted.

The fallback exists so that a broken verification never costs a message. A slightly wrong
transcript is better than a turn that never happens — and the clip is still there to fix it
later.

*Open:* how long to wait before deciding verification has failed. It is the one number the flow
needs and it depends on the models chosen.

## Decided: a retired message unblocks the queue

Messages sent after an unconfirmed one wait behind it — the confirmation is a barrier, which is
the ordinary `whenBusy` behaviour rather than anything new.

When a message retires, the queue proceeds. Retired means **the agent does not know about it**;
it stays in the queue as a piece of history, so the record of what was said and discarded
survives even though the conversation's context never contained it.

A consequence worth naming: the agent's context can jump from one message to a later one with no
trace of the gap. That is deliberate — the alternative is the agent reasoning about speech that
was established not to be words.

## Where the audio goes

`listen.js` encodes FLAC — already vendored, and already used for reports — and the bytes go to
the conversation's artifact directory.

**Decided: clips live in the conversation's artifact directory, and are committed.**

```
artifacts/conversation/<conversationId>/<app>/clips/<clipId>/mic.flac
                                                   /ref.flac
                                                   /clip.json
```

A directory per clip rather than flat files, because a clip is two recordings and one description.
`<clipId>.mic.flac` beside `<clipId>.ref.flac` would be a naming convention that every reader has
to parse; a directory is a fact the filesystem enforces.

The `POST /apps/<conversation>/<app>/clip` route already writes a clip and a sidecar with
`conversationId`, `messageId`, transcript, model, onset and duration. So this is an extension of
that route, not a new one. The extensions are the second channel and the per-clip directory.

One thing gets *simpler*: the route keeps an `index.json` because flat files give a page nothing
to list. A directory per clip is its own index — listing is `readdir`, and a clip is either there
or not, with no second file that can disagree.

The format does change, and that is worth saying plainly. The route writes WAV today, and two
channels of 16 kHz s16 for a 20-second window is about 1.3 MB uncompressed against roughly 200 KB
as FLAC. These are committed, so that size is paid on every clone for ever — which makes FLAC the
right call rather than a preference. `listen.js` already encodes it for reports, and `clip.json`
records the encoding so a reader is not left guessing what it is holding.

Committed rather than ignored, deliberately: a clip is evidence, and evidence that can be
discarded to save space is not evidence. The trade is real and accepted — audio is large, and a
repository that keeps every spoken message grows with every turn. Worth revisiting if it becomes
a problem; the alternative (ignore the directories) means a clean checkout has messages whose
audio is gone, which is the state this whole design exists to leave.

*Open:* whether the page relays the bytes or the app posts them itself. The app is same-origin
and the route is bounded and written for exactly this; the page has the conversation id, which
the app cannot know. Either the page tells the app before it uploads, or the page does the
upload with bytes handed up from the app.

## Ownership: the webui, not the conversation server

The webui owns clips, segments, and the state machine. The reasons:

- **Audio is a surface fact.** The conversation knows a message was submitted; it does not know
  it was *spoken*, over which microphone, with what canceller state. Storing clips there would
  give the conversation a concept only one surface can produce.
- **The webui already owns the surface-specific pieces** — `BRIDGE_TALK_DIR`, the speech app's
  files, the page's session. Clips belong to the same category.
- **It keeps the seam explainable.** `SessionHostApi` is "things any adapter calls about a
  conversation". An operation only the web adapter would call does not belong in it.

What crosses from the webui to the conversation is only a *write*: an entry carrying `{clipId,
segment, state}` in `data`, and — on confirmation — the text in `model` so the agent sees it.

## What the conversation server already provides

Checked while writing this, so the document does not assume machinery that is not there. This is
about the *conversation server*; what the *speech app* already provides is under stage 2, since
that is where it matters.

- **Idempotent submits — built.** `SubmitRequest.requestId`: the same id returns the same
  submission and writes one entry (`test/submit-idempotency.test.ts`). A double-press is already
  one message, and the clip work needs no second mechanism. One caveat in the same code: the
  dedupe is upstream and "cannot see across processes" in the in-memory harness — worth knowing
  before relying on it across two web adapters.
- **A message invisible to the model — built in, no work needed.** `EntryRecord.model` is absent
  for display and bookkeeping entries, and those contribute nothing to the context view.
- **Writing an entry without starting a turn — built.** `SubmissionDraft` has a `write` form
  taking only an `EntryDraft`; the harness documents that "a write of only `kind` and `data` (no
  `model`, `head`, or `edits`) is appended at once, even mid-run, as it changes nothing the model
  sees".
- **Superseding or omitting an earlier entry — exists in the model, unused by the bridge.**
  `ContextEdit` is `{target: EntryId, action: "omit" | "replace", messages?}`, carried on a later
  entry's `edits`. So "the provisional message is replaced by the confirmed one" is expressible
  append-only, with no rewrite and no history lost.

  In practice a confirmation is one `write` that carries both halves: `model: [<the confirmed
  text>]` so the agent sees it, and `edits: [{target: <the provisional entry>, action: "omit"}]`
  so the provisional entry stops contributing. Retirement is the same write with no `model` and
  the same `omit`.

  This corrects an earlier version of this note, which said revising a message was not possible.
  It is: not by editing an entry, but by appending one that supersedes it.


## Stages

Each stage leaves something that works on its own. The order is chosen so that the earlier
stages are useful without the later ones, and so that no stage depends on a decision still open.

### Stage 1 — message states, no validation

A spoken message is shown italic and stays in `received` until something confirms it. Nothing
verifies anything yet, so the confirmation is immediate:

**The server confirms on receipt.** There is no client round-trip: the server writes `received`
and then `confirmed`, and the page finds out the way it finds out about everything else — the
event stream tells it something changed, and history carries what changed.

That is worth stating precisely, because it is not a new mechanism:

- **The stream is the trigger, history is the content.** On a turn ending, the page already
  refetches history (`loadHistory()` in the `text` frame handler) and repaints from it. A state
  entry is in that history like any other entry, so the confirmed state arrives with no event of
  its own.
- **The reload case is free.** State lives in the entry, so a page that loads later sees the same
  thing the stream would have told it.

**One thing does not work yet, and it is the reason this stage is not free.** `sink.ts` decides
what to send by comparing `turnText`/`liveText` (and separately the newest tool). A pure state
write changes neither, so the frame is suppressed as "no change" and a page that is *open* is
never told. The projected view does carry `entries`, so the information is there — the sink simply
does not compare it.

Stage 1 therefore needs one small change in the sink: treat a change in any entry's `data` as a
repaint. That is the same shape as `lastTool`, which exists because a finished tool call once left
a zombie "Running: …" on screen for exactly this reason.

Delivers:

- `AdapterEntry` writes carrying `{state}` in `data` and no `model`, so a provisional message is
  visible to the reader and absent from the conversation's context. (`clipId` arrives in stage 2.)
- Italic rendering in the page for `pending`/`received`, read from the entry's `data` rather than
  from the model's view.
- The sink comparing entry `data`, so an open page is told when a state changes.
- The state survives a reload, because it is an entry rather than page state.

Not yet: any verification, any clips, any retirement. Nothing is delayed: the server confirms on
receipt, so a message is italic only for the moment between two writes.

### Stage 2 — clips: capture and store

Audio is captured and stored, as its own stream. No validation, and nothing reads the clips yet:
this stage exists so the evidence is being collected while the rest is built, and because the
echo-cancellation question can be answered by the clips alone.

Delivers:

- `listen.js` keeps a ring buffer of microphone and reference, and writes out a window per turn.
- A clip id minted **at speech detection**, announced to the page before anything else refers to it.
- The page relaying the encoded clip to the server, which stores it per conversation.
- A message's `data` gaining `{clipId, segment}` — attached when the message is written, from an id
  that already exists.
- The **draft** carrying the clip id, so audio the reader heard but did not send is still
  explainable later.

Two things this stage must get right, because they are the ones that are hard to add later:
a clip outlives any message made from it (including none), and the id exists before either stream
needs it.

Not yet: nothing reads the clips. This is the stage that answers "did the canceller work" and
"was that transcribed right", by hand.

### What the app already has, measured rather than assumed

Checked against `listen.js` before designing any of this stage, because most of it turned out to be
there already. Worth recording so the next reader does not rebuild it:

- **Both channels are already captured for every block.** `feedCleaned` pushes
  `sessionAudio.mic` (the raw input, `mic.slice()`) and `sessionAudio.ref` (`readReference(pageMs)`,
  the TTS as *scheduled*, not pre-shifted) before anything is held back. The holding-back
  manufactures silence only for what the detector receives.
- **The reason it is captured that way is already written down**: a recording should not contain
  decisions, so `ref` is read at `pageMs` and any delay is a step applied later, reproducibly, by
  whoever is analysing.
- **FLAC encoding of a mic/ref pair already exists** (`base64Flac`), as does a 30-second cap
  (`SESSION_AUDIO_MAX`) and the flattening of block lists into one `Float32Array`.

So stage 2 adds **slicing a window by `[from, to]`, minting the id, and posting to the page** — not
a capture pipeline.

### The two buffers share an origin, with one exception

`sessionAudio` sample *n* is the same stream position the detector reports, because both are fed
every block in order from zero. That is what makes slicing by the detector's `[from, to]` exact.

The exception is the head of `feedCleaned`: when there is no echo canceller or no reference bus it
posts to the detector and **returns before the capture**, so `sessionAudio` stays empty while the
detector sees everything. A clip taken there would be empty or misaligned — and that path has no
reference signal at all, so there is nothing worth recording anyway. The writer therefore posts a
clip only when `sessionAudio.samples > 0`, which turns the degraded path into an absence rather
than a silent misalignment.

### The offset between the channels is the thing being measured

The reference is indexed by *scheduling* time and the microphone by *capture* time, so an echo of
`ref[n]` arrives in `mic[n + delay]`. That delay is device-dependent, changes on restart, and is
what the canceller exists to find. So a server-side canceller has to **estimate it from the clip**;
the client's own `aecDelayMs` is a second opinion, not an answer, and belongs in `clip.json` for
whoever analyses the audio to check their estimate against.

### Stage 3 — server-side verification, single model

The verification flow, with the cheap check only. A message stays `received` until the check
answers, then confirms, retires, or falls back.

Delivers:

- The queue barrier: messages behind a `received` one wait.
- The check, the four outcomes, and the timeout.
- Retirement, and the queue moving past it.

Requires the one seam change: `AdapterEntry` needs `edits`, so a confirmation can omit the
provisional entry's contribution rather than leaving it in the context. That is the smallest
version of the change — one optional field, carried through `link.ts` and `write`.

### Stage 4 — the larger model

The escalation: when the cheap check says no, transcribe again with a larger model, and accept
"no text" as an answer. This is a separate stage because it is a second model, a second timeout,
and a second failure mode, and stage 3 is already useful without it.

### Stage 5 — feeding the agent

Whatever the conversation gains from knowing that a message was spoken — using the clip as model
input if the model ever takes audio, and anything else that turns out to want the provenance.

Deliberately last, because it is the only stage that changes the conversation's own model
context rather than adding to what surrounds it.

## What each stage is answering

| stage | the question it settles |
|---|---|
| 1 | does a provisional message look right, and stay provisional across a reload? |
| 2 | did the recogniser and the canceller do their jobs? |
| 3 | is a transcript good enough to answer? |
| 4 | is a bad transcript recoverable with a better model? |
| 5 | does the conversation behave differently for having heard rather than read? |

## Decided: clip offsets use the capture clock

The clip sidecar `clip.json` records `from`/`to` as sample positions on the microphone capture
clock, at its recorded `rate`, not offsets into decoded audio. Its `gaps` map names missing
capture intervals, which have no encoded samples. See [voice diagnostics](voice-diagnostics.md)
for the stored fields and the distinction between known continuity and unknown coverage.

## Open questions

1. **The verification timeout**, and what it is measured against.
2. **Pre-roll and post-roll lengths.** Needed before capture can be sized.
3. **What a reader sees for `retired`.** The transcript probably drops it; the queue and the
   record keep it.
4. **Whether the fast transcript is ever shown to the agent at all.** Today's flow only reaches
   the agent on confirmation, so a `received` message is a promise the agent may never see kept.

## Deliberately not in scope

- Deciding *which* slow recogniser, or which language model does the check. Both are callers of
  this design, not part of it.
- The conversation taking audio as input. If the model ever does, the clip is the thing to hand
  it — but that is a change to the turn's input type, not to this storage.

## Upload endpoint compatibility

The updated WebUI relays every speech clip to `POST /api/c/<conversation>/clip`, and storage
belongs to the destination conversation, not the app's installation directory.

`/apps/<conversation>/<app>/speech-clip` is retained for previously loaded WebUI pages that
still use that address, and for listing recordings already stored in app directories. It is
not the contract for new speech apps: they send clips to their host page, which adds the
conversation identity. Removing the old write route is a separate compatibility cleanup,
not a prerequisite for the new relay.
