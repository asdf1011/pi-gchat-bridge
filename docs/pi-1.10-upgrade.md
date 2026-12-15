# Pi 1.10 upgrade

The bridge upgrades Chord, pi-coding-agent and pi-durable together from 1.4.0 to
1.10.0. Durable pins its Chord and pi-ai dependencies exactly; upgrading only the
coding agent would leave two incompatible Pi stacks in the process.

## Application migration

Chord 1.10 uses the v2 host/reference API. The session-host transport, adapter
startup and supervision must move together; an old adapter cannot speak the new
wire protocol. Restart all adapters with the host, not one side at a time.

Durable no longer exposes `Conversation.viewState()`. Each adapter attachment
owns a `Conversation.watch()` and stops it on detach. The new watch holds only a
recent entry window, not the entire active transcript:

- Live projection uses `Conversation.context()` for its active entries, refreshing
  them when the watch's entries change, pinned to its last visible entry so
  concurrent appends cannot mix future entries with older live documents. Long turns and unsettled message states
  must not disappear when the window advances. Streaming document updates reuse
  those entries.
- Artifact discovery, origin lookup and title discovery page fork-aware history
  using `Conversation.entries()` rather than the live window.
- Status entry counts still count the active transcript, not all historical rows.

Progress is published at the existing typing cadence, but the new Durable default
batches its persistence for at most one second. Final answers and tool results
flush immediately. A crash may lose that last second of partial streaming output.

## Storage is forward-only

`SqliteStorage.open()` applies the library's migrations before opening the store.
Schema version 3 changes indexed strings (including `documents.kind`) from JSON
string literals to plain text. Transcript metadata readers now query
`gchat.origins` and `gchat.bindings`, without embedded quotes.

The regression test builds the library's immutable version-1 SQLite schema,
seeds old-format metadata, opens it through the current storage implementation,
and verifies the migrated schema and both metadata readers. Long-history and
multiple-viewer tests also use the real Durable harness.

This is not a reversible package-only deployment. Newer task/document versions
and the migrated schema are not supported by the 1.4 host. Do not start an old
host on a store opened by 1.10; subsequent repairs must move forward. Production
storage is never used as a test fixture.

## Supply-chain review

The upgrade's sandboxed audit passed `VERIFY_PASS`. Its coverage was augmented
from the actual old/new bridge lockfiles: the stock audit preparer only searched
package tarballs for `npm-shrinkwrap.json`, which these packages do not ship, and
therefore incorrectly reported no changed third-party dependencies.

The audit covered 89 integrity-verified old/new tarballs, including the new
`pi-images`, `pi-schema` and changed third-party packages. Registry signature
verification reported no invalid or missing signatures. Evidence:

- [Pi stack audit](https://pi.hl.id.au/244641/), artifacts `report.md`,
  `COVERED-VERSIONS.md`, and `audit-artifacts/`.
- Separate override audit in the same conversation: `override-report.md` and
  `override-audit-artifacts/`.

Two separately audited overrides close advisories in the resolved tree:

| Package | Pinned version | Advisory |
| --- | --- | --- |
| ws | 8.23.0 | GHSA-37g9-w4hg-h9qr |
| minimatch | 11.0.10 | GHSA-3924-r96c-gp9w |

The regenerated lockfile changed only those two packages for the overrides;
`npm audit` then reported zero vulnerabilities. Both fixes satisfy their callers'
APIs and introduce no new dependencies. The minimatch override intentionally
supersedes coding-agent's exact 11.0.9 pin.

The operator explicitly authorized installing Pi 1.10 before its seven-day age
threshold. `.npmrc` keeps `min-release-age=7` and `ignore-scripts=true`; the
exception is for this upgrade, not a policy change.

## Validation and release

A green result from the old Bazel dependency rule is not evidence for this
upgrade: its empty marker let a shared action cache replay a different npm tree.
The dependency-identity repair must land with or before this upgrade. Run the
complete build and tests after integrating the transport migration and security
overrides, with the resolved dependency identity verified. Partial migration
checks are not release approval.

Follow the bridge-dev skill: reviewed/published revision, stage from the source
clone, then wait for idle and swap/restart from the live deployment. Verify the
running revision, all adapters' health, and the process working directory after
the swap. A staged tree is not a deployed tree.
