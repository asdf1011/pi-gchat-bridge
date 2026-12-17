# Preview this checkout's WebUI as an app

This is a development-only launcher, not another deployment. It uses the checkout's built
`BridgeHost`, `inProcessSessionHost`, and `handleWebRequest` on one manager-owned loopback port.
The app is opened **top-level on the artifact origin**, not on the primary Chat origin.

It has no providers and an empty `/api/models`, so a change to the model picker or anything
needing credentials cannot be exercised here. For the real model catalogue in a scratch store,
use the test instance in [apps.md](apps.md#a-test-instance-of-the-bridge).

## Build explicitly

In your own checkout, install its dependencies if needed, then build and unpack:

```sh
npm ci
bazel build //:dist.tar
tar xf bazel-bin/dist.tar
```

`dist/` is ignored. Rebuild/unpack after changing TypeScript. Runtime WebUI assets are read from
this checkout's `src/web/`; do not move the built launcher away from that source tree.
The app manager does not build, select a checkout, copy a store, or edit deployment configuration.

## Declare an app beside the checkout

Create a separate directory under your conversation's artifact root, e.g. `preview-app/`.
Its `app.json` names the **absolute path to your checkout's built launcher**:

```json
{
  "name": "Checkout preview — synthetic data",
  "path": "preview",
  "server": {
    "cmd": ["node", "/absolute/path/to/your/checkout/dist/scripts/checkout-preview.js"],
    "ready": { "line": "PREVIEW_READY", "timeoutMs": 30000 },
    "idleStopMs": 300000
  }
}
```

Use the path `preview` for this first launcher. The existing WebUI infers its mount from its URL;
paths ending in digits or named `web` have special meanings to that UI.

Put these generated files in the app's `.gitignore`:

```gitignore
.preview/
server.log
```

On a deployment that has the app-backend feature, open:

```text
https://<artifact-origin>/apps/<conversation>/preview/
```

Merely creating this manifest does not enable the feature on an older deployment, and
`/apps/dev/` on the primary Chat origin is not a preview of your checkout.

## What runs, and what does not

The launcher receives manager-owned `PORT` and `APP_BASE_PATH`; it retains the latter as the WebUI
`mountPrefix`. Slashless index/conversation pages redirect with the prefix and query intact.
Assets, API calls, SSE, manifest and service-worker scope stay under the mount. Nothing rewrites
HTML or weakens CSP. There is no WebSocket support.

Each app has its own `.preview/bridge.sqlite`, `.preview/workspace`, `.preview/agent`, and
`.preview/home`. The launcher clears ambient configuration before importing the SDK, sets its
private agent directory, disables model-catalog networking, and loads no `.env` or live auth.
It creates synthetic web, Chat and review conversations, not copies of live conversations.
Existing fixtures and local creations/renames persist across idle stops and restarts.

**Model submissions and compaction are disabled**, with an explicit error and a notice in the
fixture conversations. Model/quota lists are empty. There is no Chat adapter, PubSub subscriber,
provider call, or live store. Browsing, local conversation creation and `/name` work. This first
preview deliberately does not test actual model turns, live identity, shared artifacts, or speech.

Changing code requires rebuilding and stopping the old preview (or waiting for it to idle).
An open conversation's SSE stream holds the backend alive; close/navigate away from all preview
conversation tabs before waiting for idle. The next request starts the new build against the
same scratch state. Scratch state is disposable but is **not deleted automatically**.

This still runs as the bridge's OS user, **not in a sandbox**. Private state and a restricted
environment prevent accidental access to the live instance; they do not isolate malicious code.

## Verification

`bazel test //:checkout-preview --test_output=errors` builds the launcher and drives it through
the real app manager and artifact HTTP proxy. It checks fixtures, mounted pages/assets/API,
SSE, slashless redirects, submission refusal, local create/rename, private state, and persistence
across a full child restart. `//:app-server` and `//:app-proxy` cover supervision and disconnects.
A browser smoke is also needed for a WebUI change: click a fixture, inspect nested navigation,
create/rename a scratch conversation, leave all conversation tabs, and return after idle.
