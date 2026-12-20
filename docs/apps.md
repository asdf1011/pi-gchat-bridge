# Apps

A directory of files in a conversation, served as a web page on the artifact origin.

```
pi.hl.id.au            the bridge        (conversation, comments, no app code)
artifacts.hl.id.au     artifacts         /c/<id>/<key>   files
                                         /apps/<id>/     apps
```

## What an app is

**A directory containing `app.json` is an app.** That is the entire rule, and it lives in
`src/durable/apps.ts`. Nothing in the bridge knows what any app is for.

A marker file rather than "any directory", because serving a directory as runnable code is
a different promise from serving a file as text. An artifact directory is mostly notes,
scripts and generated output, and none of that should become a page because it happens to
sit next to an `index.html`. `app.json` is the author saying "run this".

```json
{ "name": "PocketTTS benchmark", "description": "Times a model in the tab." }
```

Both fields are optional; the marker is the point. A manifest that does not parse is still
a marker, so a typo degrades to an app with no description rather than to an outage.

## URLs

| Path | Serves |
|---|---|
| `/apps/<conversation>/` | the apps that conversation published |
| `/apps/<conversation>/<app>/` | that app's `index.html` |
| `/apps/<conversation>/<app>/<file>` | one file of it |

The app lives in the conversation that produced it, so there is no registry to keep in step
and no id to allocate: **the address is where the code already is.** Deleting the directory
un-publishes the app. Aliases would be a lookup layer over this if they ever earn their
keep, and are deliberately not there yet.

The app root answers `index.html` directly rather than redirecting, so a relative
`<script src="app.js">` resolves the same way whether or not the visitor typed the
trailing slash.

## Headers, and why each one

App responses carry four headers that the rest of the origin does not:

- **`Cross-Origin-Embedder-Policy: require-corp`** — the load-bearing one. A page needs
  COOP *and* COEP to be cross-origin isolated, and only an isolated page may use
  `SharedArrayBuffer`. A pthread-built WASM bundle asks for it during startup; without
  isolation the ask never resolves and the page hangs with no error at all. (COOP is
  already in `BASE_HEADERS`.)
- **`Cross-Origin-Resource-Policy: cross-origin`** — lets the same files be fetched from
  another of our origins, which is what an in-drawer app frame would need.
- **`Cache-Control: no-cache`** — the shared default is `no-store`, which is wrong for a
  6 MB wasm bundle: it would re-download on every reload.
- **A CSP with no `sandbox`** — apps run author-written code, which is the point of an app.
  See below for what that costs.

Content types are a table in `apps.ts`. Three entries are load-bearing: `.js` must be a
JavaScript MIME type or a module script is refused; `.wasm` must be `application/wasm` or
`instantiateStreaming` falls back to a slow compile; `.json` is read by apps themselves.
Everything else falls back to `application/octet-stream`, which downloads rather than
renders — the safe default for a model file.

## What an app is trusted with

**An app runs with the authority of the artifact origin.** It can read every artifact of
every conversation on that hostname, because they are same-origin. That is a real widening:
the origin otherwise serves only inert content — text, sandboxed documents, images.

It is acceptable only because apps are self-authored (the marker has to be written
deliberately) and the hostname is behind Cloudflare Access. So: **do not publish an app you
did not write, and do not serve an app directory from a conversation you do not trust.**

The CSP narrows this somewhat and is worth knowing precisely. `script-src 'self'
'unsafe-inline' 'wasm-unsafe-eval'` stops remote script being loaded, which is what would
turn a page behind Access into an exfiltration channel. `'unsafe-inline'` is required
because a static file host has no nonce to give a single-file app — the first version of
this policy without it produced a page that loaded, did nothing, and said why only in the
console. `connect-src 'self' https:` lets an app fetch a model from a CDN while keeping it
off plaintext origins and the local network.

If that trade ever stops being acceptable, the fix is a hostname per app; the certificate
cost of wildcard subdomains is noted in `CLOUDFLARE.md`.

## Build output is not committed

An app that needs compiled assets — a WASM bundle, a transpiled front end — ships the
*source* that produces them and a script that does, with the output ignored:

```
pocket-tts-bench/
  app.json  index.html  worker.js   source
  build.sh                          produces the bundle
  .gitignore                        audiocpp_cli.{js,wasm}
```

The app is in the conversation's repository, so committing a 6.6 MB derived binary would
put weight with no information in it into that history, and pay it again on every rebuild.

The page is responsible for noticing: it checks for its own bundle on load and says which
command to run, rather than failing inside a worker with a 404 it cannot explain. Doing
that check is a few lines and is the difference between a page that looks broken and one
that looks unbuilt.

The bridge deliberately has no opinion here — it serves files and knows nothing about how
they were made. A general "the bridge builds apps" mechanism would be a build system with
one user.

## Path containment

`appRelativePath` and `resolveAppFile` are the only thing between a URL and the
filesystem, so there are two independent checks: the segments are inspected before they
are joined (`..`, absolute paths, backslashes and NUL refused), and the joined result is
compared against the app directory **after `realpath`**, which is what catches a symlink
inside the app pointing outward. `.jj` and `.git` are refused by name — that is the
repository the conversation's artifacts are committed to.

Refusals are 404 rather than an explanation: "that file exists but is not yours" is a fact
an attacker would like to have.

## Backends

An app may declare an HTTP server, started on the first request and stopped after it is idle.

**A backend is disposable, like a CGI process: started when a request needs it, killed when it
is not, started again on the next request.** That is the rule the rest of this section follows
from, and it applies to every app served through the artifact origin — a test instance, a
preview, a small tool:

- **Killing one is always safe.** Nothing that matters may live only in the process — keep state
  in files that outlive it. The only cost of a kill is the next cold start.
- **Easy to start means the manager starts it**, on the first request. A backend that has to be
  started by hand, or kept alive with `idleStopMs: 0`, is a zombie waiting to happen.
- **The idle TTL is what stops it lingering**, and on a shared deployment it also bounds how long
  the deploy idle gate waits — once the backend is idle. The gate counts every descendant of the
  live bridge other than the long-lived adapters and provider sessions it recognises as work in
  flight, so a live backend holds `npm run deploy` for its remaining TTL after the last lease is
  released, plus the gate's quiet period. **The idle timer starts only when nothing holds a
  lease**: a streaming response — an open preview conversation's SSE stream — holds one for as
  long as the tab is open, so `idleStopMs` never fires and the gate keeps waiting until the tabs
  close or the backend is killed. Keep the TTL finite and short — seconds for a preview, never
  `0` — and do not add backends to the gate's long-lived-children list. A deploy that restarts
  the live bridge kills the backend with it; the next request cold-starts it.

```json
{
  "name": "Local preview",
  "path": "preview",
  "server": {
    "cmd": ["./run.sh", "--port", "$PORT"],
    "cwd": ".",
    "env": { "MODE": "preview" },
    "ready": { "line": "LISTENING", "timeoutMs": 120000 },
    "idleStopMs": 30000
  }
}
```

- `path` is required for backends: one URL segment, letters/digits/`._-`, starting with a
  letter or digit. Static apps may omit it and keep their existing directory-name URLs.
  All apps claiming a duplicate path are refused, not resolved by directory order.
- `cmd` is argv, not shell syntax. `cwd` defaults to the app directory and must resolve inside
  it. Build explicitly before launching; the bridge is not an app build system.
- The manager sets `PORT` and `APP_BASE_PATH` **after** manifest environment values.
  `APP_BASE_PATH` is `/apps/<conversation>/<path>` without a trailing slash. `$PORT` in argv
  is substituted. The child must listen on that port at `127.0.0.1`.
- Ports are reserved within the pool while starting/running/stopping; occupied ports are
  skipped in the 200-port range beginning at `BRIDGE_APP_SERVER_PORT` (default 8090).
  There is an unavoidable bind/close/spawn race against unrelated processes, not between
  concurrent starts in this pool. A command can ignore `PORT`; this is trusted code.
- Cold requests share a start and wait for a loopback TCP connection, plus `ready.line` if
  supplied. Silent servers work; a line may precede binding or span output chunks.
  Startup defaults to 120 seconds. Failure returns 502 with bounded diagnostic output;
  a later request retries. Output is written to app-local `server.log`, truncated per start.
- Idle defaults to five minutes **after the last response finishes or disconnects**.
  Streams and uploads hold a lease; zero disables idle stop. Shutdown and leader exit stop
  the process group with TERM, then KILL after one second if needed. Shutdown rejects new starts
  and also cancels pending ones. A changed manifest takes effect on the next cold start.

### HTTP contract

The backend owns its entire subtree, including all methods and `/report`; there is no static
file fallback. Without a configured pool, a backend answers 503 rather than exposing source.
Static apps retain the bridge's `/report` endpoint, resolved by their public path.

The proxy **retains the full path and query**, e.g. `/apps/1/preview/api/x?q=1`.
The backend must support its mount prefix for assets, API calls and redirects. There is no HTML
or Location rewriting. `X-Forwarded-Prefix` and `X-Forwarded-Host` describe the incoming mount;
caller-supplied forwarding headers are replaced. HTTP streaming and SSE work; WebSocket upgrades
are not supported. Hop-by-hop headers are removed in both directions. Backend response headers,
including CSP and streaming headers, are otherwise preserved rather than replaced by static-app CSP.

Ambient `Cookie`, `Authorization`, and `CF-Access-*` request headers are not forwarded to app code.
This first contract is for local previews without cookie/bearer authentication. Backend apps stay
on the **artifact origin**, not the primary Chat origin; open a WebUI preview top-level there.
A manifest declaring `server`, even an invalid one, is excluded from primary-origin static file
serving, report/clip writes, and speech-app discovery. Existing static speech apps are unchanged.
For the bridge itself there are two app-backend shapes: the
[checkout-preview launcher](checkout-preview.md) serves synthetic fixtures with no providers,
while a scratch bridge behind a small forwarding app keeps the real model catalogue — see
[A test instance of the bridge](#a-test-instance-of-the-bridge).

### Environment and trust

Only ambient `PATH`, `LANG`, `LC_ALL`, `TZ`, and `TMPDIR` are inherited. `HOME` defaults to the
app directory. Everything else, including `GH_TOKEN`, Google credentials, PubSub settings,
`BRIDGE_DB`, `NODE_OPTIONS`, and unknown future secrets, is absent unless explicitly supplied in
`server.env`. Managed `PORT` and `APP_BASE_PATH` cannot be overridden. The tests check the actual
spawned child's environment, not just a list of credential names.

**Same-user app processes are not sandboxed.** They can read the filesystem, run other programs,
make network requests, and inspect same-user processes. An app can deliberately load credentials
from disk or escape its process group; the environment policy prevents accidental inheritance,
not malicious code. There are no containers or resource limits. Run only trusted self-authored
apps; the shared artifact-origin authority described above still applies.

## A test instance of the bridge

A full bridge running from your checkout, with the real model catalogue and a throwaway store,
can be exposed on the artifact origin as an app backend:

```text
https://artifacts.hl.id.au/apps/<conversation>/preview/
```

This is how to try a WebUI change before deploying. The checkout-preview launcher
(`checkout-preview.md`) is cheaper but serves synthetic fixtures and an empty `/api/models`, so it
cannot exercise the model picker or anything that needs providers.

It is three pieces: a scratch bridge from your clone, a mount prefix on it, and an app backend
that forwards its manager-assigned port to the bridge's fixed one.

### 1. Build the checkout

```sh
npm ci                                   # if the clone has no node_modules
bazel build //:dist.tar && tar xf bazel-bin/dist.tar
```

`dist/` carries JavaScript only; the WebUI reads `src/web/` at process start. A clone without its
own dependencies can symlink the deployed tree's (`ln -s /workspace/deploy/pi-gchat-bridge/node_modules node_modules`).

### 2. Start a scratch bridge mounted at the app path

Run `dist/durable/main.js` from the checkout, detached, with scratch paths under `/tmp/...`.
Inherit the live process's environment for the model keys, but add the deploy's
`GOOGLE_SERVICE_ACCOUNT_JSON` from `/workspace/deploy/data/.env` — it is read from `.env` relative
to the process, not present in the live process's environment, and `loadConfig` checks that it
exists even with `RECEIVER=none`. Never print that environment. Beyond the scratch paths
(`BRIDGE_DB`, `BRIDGE_STATE_FILE`, `BRIDGE_LEDGER_PATH`, `BRIDGE_ARTIFACTS_DIR`, `PI_CWD`), these
overrides make it a mounted test instance and nothing else:

| Variable | Value | Why |
|---|---|---|
| `PORT` | a free port, e.g. `18181` | health/API listener; an inherited `8081` is the live bridge's and is already bound |
| `BRIDGE_WEB_PORT` | a free port, e.g. `18182` | the mounted WebUI, and what the app's proxy forwards to |
| `BRIDGE_CHAT_PORT` | a free port, e.g. `18183` | the Chat adapter's listener; an inherited `8084` is the live bridge's and is already bound |
| `BRIDGE_MOUNT_PREFIX` | `/apps/<conversation>/preview` | routes are written for `/`; the app backend retains the full path |
| `BRIDGE_WEB_DEV_PORT`, `BRIDGE_DEV_PROXY` | `0` / empty | no second adapter, and no `/apps/dev/` loop back into itself |
| `BRIDGE_ARTIFACTS_PORT`, `BRIDGE_ARTIFACTS_PROXY`, `BRIDGE_ARTIFACTS_BASE_URL` | `0` / empty | no artifact listener, proxy, or separate origin |
| `RECEIVER`, `PUBSUB_SUBSCRIPTION` | `none` / empty | no Chat adapter subscription and no Pub/Sub consumption |
| `BRIDGE_TOPIC_SUMMARY` | `0` | no background naming of scratch conversations |

`BRIDGE_TALK_DIR` may keep pointing at the deployed talk build. Start the bridge before requesting
the app URL: the app manager only starts the proxy.

The page is read at process start, so restart the scratch bridge after editing
`src/web/page.html` — killing it is the restart, and it is always safe. Run it detached (its
own session, ideally under a small loop that restarts it if it exits) so that it is reparented
away from the live bridge: the deploy idle gate counts descendants of the live bridge as work in
flight, and a scratch bridge started inside that tree would hold the gate shut, while one in
its own session never does. Under a loop it comes back by itself after a crash or a kill.
Nothing here writes the live store or live tree.

### 3. Put an app backend in front of it

The app manager assigns its own `PORT` and passes only `PATH`, `LANG`, `LC_ALL`, `TZ`, `TMPDIR`
plus the manifest's `server.env`, so the scratch bridge's port must be declared there too. A
two-file app in the conversation's artifact directory bridges the gap:

`artifacts/conversation/<conversation>/preview/app.json`

```json
{
  "name": "Bridge test instance",
  "path": "preview",
  "server": {
    "cmd": ["node", "proxy.mjs"],
    "env": { "BRIDGE_WEB_PORT": "18182" },
    "ready": { "line": "LISTENING", "timeoutMs": 10000 },
    "idleStopMs": 30000
  }
}
```

`artifacts/conversation/<conversation>/preview/proxy.mjs`

```js
import http from "node:http";
const port = Number(process.env.PORT);
const upstreamPort = Number(process.env.BRIDGE_WEB_PORT);
http.createServer((req, res) => {
  const upstream = http.request(
    { hostname: "127.0.0.1", port: upstreamPort, path: req.url, method: req.method,
      headers: { ...req.headers, host: `127.0.0.1:${upstreamPort}` } },
    (reply) => { res.writeHead(reply.statusCode ?? 502, reply.headers); reply.pipe(res); },
  );
  upstream.on("error", (error) => {
    if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain" });
    res.end(`test bridge is not running: ${error.message}\n`);
  });
  req.pipe(upstream);
}).listen(port, "127.0.0.1", () => console.log("LISTENING"));
```

`LISTENING` is what the manifest's `ready.line` waits for; drop `ready` instead if the proxy prints
nothing, since the TCP probe is enough on its own. `req.url` already carries
`/apps/<conversation>/preview/...`, which the bridge strips using `BRIDGE_MOUNT_PREFIX`. Keep
`server.log` in the app's `.gitignore`.

Give the proxy a **short, bounded** `idleStopMs` — 30 s is plenty, the five-minute default also
works, it just makes an idle deploy wait longer — and **never `0`**, for the reasons in
[Backends](#backends): the proxy is disposable, killing it is always safe, and its TTL is what
keeps it out of the deploy idle gate's way once it is idle. A preview conversation page holds an
SSE stream, and a stream is a lease, so the TTL does not start counting until every open preview
tab has closed or navigated away; until then the gate keeps waiting. The proxy is a child of the
live bridge, so a deploy that restarts the bridge kills it there and then; the next visit
cold-starts it. The scratch bridge is in its own session (see above), so a deploy does not touch
it, and killing it to pick up a page edit costs nothing the scratch store does not still have.

Open the app root top-level on the artifact origin (not on `pi.hl.id.au`); the index offers
**New chat**, or seed a conversation through `POST /apps/<conversation>/preview/api/conversations`.

## Testing an app

```bash
# through the bridge, with the artifact origin's own headers
curl -sI http://127.0.0.1:8082/apps/<conversation>/<app>/ | grep -i cross-origin
```

The WASM case needs a browser, and specifically a GPU: audio.cpp's WebGPU backend registers
no device unless the adapter offers `shader-f16`. Software rasterisers (SwiftShader) do not,
so a machine without a GPU fails with `registry 'WebGPU' has no device 0`.
