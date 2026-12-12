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

An app may declare an HTTP server, started on the first request and stopped after it is idle:

```json
{
  "name": "Local preview",
  "path": "preview",
  "server": {
    "cmd": ["./run.sh", "--port", "$PORT"],
    "cwd": ".",
    "env": { "MODE": "preview" },
    "ready": { "line": "LISTENING", "timeoutMs": 120000 },
    "idleStopMs": 300000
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
For the bridge itself, use the [checkout-preview launcher](checkout-preview.md): its private
state and prefix-aware WebUI are deliberately separate from the normal multi-process entrypoint.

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

## Testing an app

```bash
# through the bridge, with the artifact origin's own headers
curl -sI http://127.0.0.1:8082/apps/<conversation>/<app>/ | grep -i cross-origin
```

The WASM case needs a browser, and specifically a GPU: audio.cpp's WebGPU backend registers
no device unless the adapter offers `shader-f16`. Software rasterisers (SwiftShader) do not,
so a machine without a GPU fails with `registry 'WebGPU' has no device 0`.
