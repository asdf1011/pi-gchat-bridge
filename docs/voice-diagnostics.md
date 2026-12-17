# Voice diagnostics

Voice diagnostics is a browser preference set once, so it lives hidden inside the message
options popup opened by the caret beside Send, behind its settings button, not on the chat page
itself. Open it there and enable **Record voice diagnostics**. The preference is remembered in
this browser, across reloads and conversations (`localStorage`, key
`pi.voice.diagnostics.v1`). It defaults to off. There are no per-conversation prompts. Other
tabs on the same origin observe changes. If browser storage is unavailable, the UI explicitly
says the setting is for this tab only.

Enabling diagnostics does not start the microphone. While talking mode has the microphone open,
an updated WebTalk app records and uploads one clip per voice exchange: the raw microphone and
the scheduled TTS reference from five seconds before the first detected speech through every
utterance and assistant reply, ending five seconds after the last activity with no subsequent
speech detected. A later speech starts a new clip. The clip carries per-turn VAD/STT metadata
(`turns`: onset/end positions, transcript, recognition time) alongside the two channels so
detection and transcription decisions can be checked against the audio.

Turning diagnostics off discards the app's unsaved exchange in progress and aborts pending
client-side uploads. Already accepted server uploads are not undone. Saved files remain until
explicitly deleted; there is no automatic deletion or retention job.

There is no manual snapshot or report upload.

## Protocol and storage

The parent installs its speech listener before navigating the iframe. Read requests wait
for `ready`; document completion alone is not readiness. Stop cancels a queued Read.

An updated app sends `{type: "ready", diagnostics: true, build: "...", listen: true}`.
The parent sends `{type: "diagnostics", on: boolean}` before requesting microphone input.

The app announces `{type: "clip-start", clipId, at}` when an exchange opens and sends
`{type: "clip", clipId, from, to, seconds, rate, encoding, mic, ref, reason, gaps, turns,
playbackTrace, delayMs, delayLocked}` when it closes. The parent relays the clip to
`POST /api/c/<id>/clip`, independent of where the speech app was installed. The destination is
captured at `clip-start`, not inferred from the app URL or a later active conversation. Both
opt-in and an announced clip identity are required. Revoking consent invalidates outstanding
identities, so re-enabling cannot resurrect an old clip. These files live under
`talk/clips/<clipId>/` as `mic.flac`, `ref.flac`, and `clip.json`.

The preference gates diagnostic recording, not microphone permission or the local signal
processing required for speech recognition and echo cancellation.

## Verification

DOM tests cover opt-in/default-off, persistence across conversation loads, cross-tab
revocation, clip ownership and metadata, early and late readiness, and cancelling a pending
Read. Route tests exercise clip storage, including turn metadata and malformed optional fields.
Playwright tests exercise a real first click while the speech module is delayed, and the
persistent toggle inside the message options popup at a phone-sized viewport. The speech fixture
uses synthetic clips: these tests do not establish acoustic quality or replace WebTalk's
encoder/audio-processing tests.

Host lifecycle events used in failure reports use `atMs` from the host page's `performance.now()`,
with an explicit `eventClock: { source: "host-page", timeOrigin }` in the envelope. The iframe's
capture timeline is separate and described by the app's clip metadata.

The `pi.talk.app` override retains its warn-and-load behavior for cross-origin apps. The
message protocol works across origins; an app needing SharedArrayBuffer must separately
satisfy browser isolation requirements. Same-origin hosting is recommended for WebTalk.

## Opting out and message provenance

With diagnostics off, transcription still works and speech is submitted and settled as ordinary
text. There is no saved-audio `clipId`, no `app.speech-turn`/confirmation pair, and no recording
available for later audio-based transcription verification. It does **not** leave a message
permanently provisional: the provisional speech path is entered only when a clip ID is supplied.
The verification pipeline in `speech-turns.md` remains a design, not a verifier enabled by this
setting. Opting in supplies audio provenance, not a promise that transcription was checked.

Clip metadata preserves optional legacy fields (`utteranceId`, `index`, `continued`, `reason`)
through the relay into `clip.json`, and the current exchange fields: `reason` is `finished`
(the quiet tail ran out) or `stopped` (the microphone closed), `gaps` names missing capture
intervals, `turns` is the per-turn timing/transcript list, and `playbackTrace` records events
such as speech starts, playback scheduling and stops. The host accepts a trace array of up to
512 entries and 131,072 UTF-16 code units of compact JSON. An empty array means no events;
`null` means the trace was absent or rejected. Unrecognized or malformed optional values
become null without discarding the audio or other valid metadata. Required clip
IDs and audio fields retain their existing validation. Clip `from`/`to` are absolute sample
positions on the microphone capture clock, not decoded-file offsets.

## Coordinated release

This bridge feature and the corresponding WebTalk diagnostics implementation must be released
together, after both repositories pass review and validation. Record both exact revisions in
the release. The required WebTalk revision must advertise `ready` with `diagnostics: true` and
its actual build stamp, and implement the enable/disable and clip protocol above. A fixture that
sends this acknowledgment is not proof that the packaged app does.

Before enabling the feature in production, verify the real served app's ready message, FLAC
assets, opt-in capture, revocation during encoding, and an uploaded exchange clip. Shipping only
this bridge change suppresses default clip uploads; shipping only the new app leaves its
default-off recorder without a host that controls it.
