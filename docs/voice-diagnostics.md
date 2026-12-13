# Voice diagnostics

The conversation header has a **Voice diagnostics** control. Expand it once and enable
**Save voice diagnostics**. The preference is remembered in this browser, across reloads
and conversations (`localStorage`, key `pi.voice.diagnostics.v1`). It defaults to off.
There are no per-conversation prompts. Other tabs on the same origin observe changes.
If browser storage is unavailable, the UI explicitly says the setting is for this tab only.

Enabling diagnostics does not start the microphone. While talking mode has the microphone
open, an updated WebTalk app records bounded diagnostic audio and sends utterance clips.
The adjacent **Save last 30s** button is a one-tap snapshot of the recent diagnostic window,
including room audio, playback reference, and processing evidence supplied by the app.
It stays visible while opted in; an older app without the capability leaves it disabled.

Turning diagnostics off clears the app's unsaved diagnostic buffer and cancels pending
client-side saves. Already accepted server uploads are not undone. Saved files remain
until explicitly deleted; there is no new automatic deletion or retention job.

## Protocol and storage

The parent installs its speech listener before navigating the iframe. Read requests wait
for `ready`; document completion alone is not readiness. Stop cancels a queued Read.

An updated app sends `{type: "ready", diagnostics: true, build: "...", listen: true}`.
The parent sends `{type: "diagnostics", on: boolean}` before requesting microphone input.

Manual snapshots use:

```text
page → app: { type: "diagnostics-save", requestId }
app → page: { type: "diagnostics-saved", requestId, report }
         or { type: "diagnostics-error", requestId, message }
```

`report` is the app's diagnostic envelope. The parent adds its own build/iframe identity,
request ID, wall time and bounded lifecycle event history, then posts to
`POST /api/c/<id>/report?kind=voice-diagnostics`. This kind has an 8 MiB limit; ordinary
failure reports retain their 8 KiB limit. Reports are saved under the conversation's
`reports/` directory and do not start an agent turn. The UI reports successful storage,
failure or a 30-second timeout; it does not claim success merely because a request was sent.

Clip storage always uses `POST /api/c/<id>/clip`, independent of where the speech app was
installed. The destination is captured at `clip-start`, not inferred from the app URL or a
later active conversation. Both opt-in and an announced clip identity are required, and
the relay preserves `heard` metadata. Revoking consent invalidates outstanding identities,
so re-enabling cannot resurrect an old clip. These files live under `talk/clips/<clipId>/`.

The preference gates diagnostic collection, not microphone permission or the local signal
processing required for speech recognition and echo cancellation.

## Verification

DOM tests cover opt-in/default-off, persistence across conversation loads, cross-tab
revocation, unsolicited/late responses, failed saves, clip ownership/metadata, early and
late readiness, and cancelling a pending Read. Route tests exercise the scoped size limit.
Playwright tests exercise a real first click while the speech module is delayed, and the
persistent toggle plus one-tap save at a phone-sized viewport. The speech fixture uses
synthetic reports: these tests do not establish acoustic quality or replace WebTalk's
encoder/audio-processing tests.

Host lifecycle events use `atMs` from the host page's `performance.now()`, with an explicit
`eventClock: { source: "host-page", timeOrigin }` in the envelope. They are bounded but not
reset when Talk is enabled: a one-off Read immediately before a mode switch remains useful
evidence. The iframe's capture timeline is separate and described by the app's report.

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

Clip metadata preserves `utteranceId`, zero-based `index`, `continued`, and the closure `reason`
(`finished`, `capped`, `ended`, or `stopped`) through the relay into `clip.json`. `ended` means a
new onset closed the previous utterance. A long utterance split
at the capture cap therefore remains identifiable as one utterance. Old clients without these
fields remain accepted, with null metadata rather than invented segment identities. Invalid or
unrecognized optional values also become null independently: an unfamiliar closure reason must
not discard the recording or its other valid metadata. Required clip IDs and audio fields retain
their existing validation.

Clip `from`/`to` are absolute sample positions on the microphone capture clock, not decoded-file
offsets. `gaps: [{at, samples}]` identifies missing intervals within that span; no samples for
those intervals are encoded. The relay and `clip.json` retain this map so later audio does not
silently move earlier on the timeline. An empty list means no gaps were reported; null means
coverage was omitted or malformed, not that the recording is known to be continuous.

## Coordinated release

This bridge feature and the corresponding WebTalk diagnostics implementation must be released
together, after both repositories pass review and validation. Record both exact revisions in
the release. The required WebTalk revision must advertise `ready` with `diagnostics: true` and
its actual build stamp, and implement the enable/disable/save protocol above. A fixture that
sends this acknowledgment is not proof that the packaged app does.

Before enabling the feature in production, verify the real served app's ready message, FLAC
assets, opt-in capture, revocation during encoding, and a saved report. Shipping only this bridge
change suppresses default clip uploads but cannot enable snapshots from an older app; shipping
only the new app leaves its default-off recorder without a host that controls it. The UI disables
snapshot saving for an older app, but that is a compatibility guard, not a complete release.
