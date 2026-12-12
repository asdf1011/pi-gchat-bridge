# Browser tests are part of presubmit

`bazel test //...` and the ordinary shared presubmit execute `//:web-page-e2e`.
It is tagged `browser,integration`, size `large`, timeout `long`, **not manual**.
`//:typecheck-e2e` is a separate compiler check, not browser execution.

## Commands

```sh
# All browser specs, using the built routes and declared assets.
bazel test //:web-page-e2e --test_output=errors
npm run test:e2e                         # the same Bazel target

# Quick local diagnosis; not a substitute for the complete gate.
bazel test //:web-page-e2e --test_filter='index' --test_output=errors

# Prove execution rather than an unchanged cached result, and measure it.
time bazel test //:web-page-e2e --nocache_test_results --test_output=all

# Full series gate, including all browser specs and independent review.
OWNER=<conversation-id> /workspace/readonly/skills/head/bin/presubmit.sh --repo .
```

The runner prints browser-suite elapsed time. Bazel reports action/test durations and
whether the result was executed or cached. A filtered run has a different cache key.
Zero discovered tests and failed assertions fail the target; `forbidOnly` rejects focused
specs. `bazel/audit.py` guards the all-spec glob/matcher and non-manual target, so a new
nested `e2e/**/*.spec.ts` cannot silently be left out.

## Dependencies and machine provisioning

The supported CI environment is Linux with Node, the `file` utility (Bazel output-manifest metadata), and the Chromium system libraries
required by the **lockfile's** Playwright version (Debian 12 is used here).
`@chromium` runs that installed version's `playwright install chromium --only-shell`
as a Bazel **repository fetch**. Its manifest selects the matching Chromium revision.
The browser and ffmpeg live in that repository, then enter the test as a declared tree
artifact. No test downloads a browser or consults a user browser cache, system Chromium,
or a live CDP session. Changing the npm lock invalidates browser provisioning.

Provision operating-system libraries once when building the worker/container, not while
running tests. Playwright's locked dependency manifest supplies the platform package list:

```sh
bazel build //:node_modules
# Requires an operator with package-install privileges; uses apt on supported Linux.
node bazel-bin/node_modules/@playwright/test/cli.js install-deps chromium
# Fetch/build the pinned browser before an offline test run.
bazel build //:chromium
```

This does not make the host OS hermetic: the OS image/package repositories are an explicit
worker prerequisite, just as Node and libc are. Browser binaries are lock-matched, not
selected from whichever Chrome happens to be installed. Missing downloads, binaries or
shared libraries are errors, never a skip. Repository setup needs network; test execution
needs only loopback for its fixture server and browser-intercepted synthetic responses.

## Isolation, lifecycle and evidence

The Bazel rule stages sources, built `dist`, web assets and npm dependencies in a private
`TEST_TMPDIR` directory. It starts the runner with a clean environment, private HOME/TMPDIR,
explicit browser path and no production database, credentials, `.env` or bridge process.
The existing page-server fixture only calls built `handleWebRequest` with a refusing seam.
It binds loopback port **0**: concurrent targets do not share fixed 8099 or reuse a server.

The runner owns the server and Playwright child, closes connections on completion, and
forwards termination with bounded TERM/KILL escalation. A suite deadline is below Bazel's
long timeout so cleanup has time to finish. Playwright closes its worker/browser processes;
Bazel additionally owns the test process sandbox. This is test isolation, not a security
sandbox for hostile code.

JSON/JUnit results, failure screenshots and retained failure traces are written under
`TEST_UNDECLARED_OUTPUTS_DIR`, not the checkout. Retrieve them from
`bazel-testlogs/web-page-e2e/test.outputs/` (or `outputs.zip` when Bazel is
configured with `--zip_undeclared_test_outputs`), and inspect `test.log`. A failed
browser assertion fails normal presubmit with these diagnostics intact.

## Measured execution

On the Debian 12 worker with locked Chromium 156.0.8078.4 (revision 1248), one
worker, no retries and no cached test result:

- Five index cases: 12.5s Playwright, 15.3s runner, 21.2s Bazel test action.
- All 66 cases (64 existing + two drawer regressions): about 115s Playwright,
  117.4s runner, 121.2s Bazel test action; 124.7s command wall time with warm inputs.

Cold npm/browser fetches and builds are additional dependency setup time. Filtered
runs are for diagnosis only; the unfiltered suite remains in the ordinary full gate.
The mobile drawer stacking repair is a separate preceding product change; the fixture
repairs here update API payloads, embedding headers and layout/gesture timing without
skips, force-clicks or relaxing the observed behavior.
