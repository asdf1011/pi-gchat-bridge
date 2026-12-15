"""The talking-mode app, built from its own repository at a pinned revision.

Why a dependency and not a directory. The app is a separate project with its own Bazel build,
own pinned wasm toolchain, and own 270 MB of model weights; `BRIDGE_TALK_DIR` used to point at
a checkout somebody had built by hand. That made "which app is this bridge serving" a fact about
a path on one machine -- and when the built copy drifted from the source, the bridge served the
older one and the symptom was a feature that silently did nothing.

Why a *revision* and not a path. The first version of this rule took a directory and defaulted
to the sibling checkout. That fixed "the bridge decides which files matter" but not "which
revision is this": two machines with different checkouts built different apps from the same
commit of this repository, and nothing in the build said so. `commit` makes the app's version a
property of this build, reproducible anywhere, and bumping it is a one-line reviewable diff.

What is depended on is the *published* directory: `build.sh`'s `TALK_PUBLISH_DIR` output, which
is the explicit list of files `speech.html` loads. Depending on the source tree instead would
mean the bridge deciding which files matter, which is the list that drifts.

The build is expensive (20-35 minutes cold) and the cache is what makes it affordable: the app's
`.bazelrc` points `--disk_cache` at a shared store keyed by content, so a second checkout reuses
the wasm bundles. A repository rule rather than a genrule for that reason -- it runs at fetch
time, once, and its output is cached like any other repo. Weights and bundles both live in that
cache, so bumping `commit` refetches the source and reuses everything the cache already holds.

A repo rule cannot itself invoke Bazel, so this shells out to `build.sh`, which can. That is a
nested build with its own server and its own cache; it is not free, and it is why this is a
*repository* rather than an action in the main build graph.
"""

# Minimum compatibility checks, not the export list. build.sh owns the complete published
# tree, including new JS imports, encoder assets and model weights.
_APP_FILES = [
    "speech.html",
    "PROTOCOL.md",
    "app.json",
    "app.js",
    "listen.js",
    "speech.js",
    "convergence.js",
    "listenworker.js",
    "asrworker2.js",
    "streamworker.js",
    "mic-worklet.js",
    "models.js",
    "downloads.js",
    "worker.js",
    "ttstalk.js",
    "ttstalk.wasm",
    "ttslisten.js",
    "ttslisten.wasm",
    "vendor/localvqe/localvqe.js",
    "vendor/localvqe/localvqe.wasm",
    "vendor/localvqe/aecworker.js",
    "models/firered-stream-vad-f32.gguf",
    "models/moonshine-streaming-tiny-q8_0.gguf",
]


def _talk_app_impl(rctx):
    commit = rctx.attr.commit
    if len(commit) < 7:
        fail("talk_app needs a `commit` to pin the app to, got %r" % commit)

    # Fetch the revision here rather than depending on `git_repository`: this rule has to run
    # `build.sh` *inside* the checkout, and a repository rule owns no checkout of its own.
    # `--no-checkout` then `checkout <sha>` keeps it to exactly the pinned tree, and setting the
    # depth after the fact is not possible in one call, so the clone is full and shallow-free.
    # That costs one repository's history, fetched once per revision and cached with the rest.
    fetched = rctx.execute(
        ["git", "clone", "--no-checkout", "--quiet", rctx.attr.remote, "app-src"],
        timeout = 600,
    )
    if fetched.return_code != 0:
        fail("could not clone %s:\n%s" % (rctx.attr.remote, fetched.stderr))

    checked_out = rctx.execute(
        ["git", "-C", "app-src", "checkout", "--quiet", commit],
        timeout = 600,
    )
    if checked_out.return_code != 0:
        # A commit that does not exist in the repository is the common mistake here -- a version
        # pinned before it was pushed. Saying so is the difference between a fixable message and
        # a fetch that looks like a network problem.
        fail(
            "revision %s is not in %s. Was it pushed?\n%s" %
            (commit, rctx.attr.remote, checked_out.stderr),
        )

    # The revision is what the build depends on, so confirm rather than assume: a remote that
    # rewrote history or a `remote` pointing at the wrong repository both show up here.
    actual = rctx.execute(["git", "-C", "app-src", "rev-parse", "HEAD"])
    resolved = actual.stdout.strip()
    if actual.return_code != 0:
        fail("cannot read the talking-mode checkout's revision:\n%s" % actual.stderr)
    if not resolved.startswith(commit):
        fail("checked out %s, expected %s" % (resolved, commit))

    source = rctx.path("app-src")
    build_sh = source.get_child("build.sh")
    if not build_sh.exists:
        fail("no build.sh at %s in %s -- is `remote` the talking-mode repository?" % (commit, rctx.attr.remote))

    out = rctx.path("app")
    # `TALK_PUBLISH_DIR` rather than copying the tree: the publish list is the app's own
    # statement of what a host may load, and it is the one that gets updated when a module is
    # added. A copy would be a second list, wrong in a way nothing checks.
    # The nested build's environment. `TALK_PUBLISH_DIR` is how `build.sh` learns where to
    # publish -- it has no default, so the rule must say -- and the toolchain paths are carried
    # through because the app's own Bazel build reads them from the environment
    # (`--action_env=TALK_EMSDK` in its `.bazelrc`, with a fallback to `/tmp/emsdk` that does not
    # exist on most machines). Passing only the publish directory was the bug: the app's build
    # then looked for `emcmake` at `/tmp/emsdk` and failed with `command not found`, even where a
    # toolchain was installed and recorded.
    #
    # An empty value is passed as an empty string rather than dropped: `build.sh` and the rules
    # underneath treat unset and empty the same way, and a key that is sometimes absent is a
    # repository rule that sometimes behaves differently.
    result = rctx.execute(
        ["bash", str(build_sh)],
        working_directory = str(source),
        environment = {
            "TALK_PUBLISH_DIR": str(out),
            "TALK_EMSDK": rctx.os.environ.get("TALK_EMSDK", ""),
            "TALK_EM_CACHE": rctx.os.environ.get("TALK_EM_CACHE", ""),
        },
        # Cold, this is two bundles at 20-35 minutes each plus a 270 MB weight fetch. The cache
        # is what makes it ordinary; the timeout is what stops a fetch that has wedged from
        # holding the build for ever with no message.
        timeout = 5400,
        quiet = False,
    )
    if result.return_code != 0:
        fail("the talking-mode build failed:\n%s\n%s" % (result.stdout, result.stderr))

    for name in _APP_FILES:
        if not out.get_child(name).exists:
            # Not tolerated. `build.sh` already checks its own list before exiting, so a missing
            # file here means the two lists have diverged -- which is the drift this rule exists
            # to make impossible, and the failure to make loud rather than to serve an app that
            # loads and then cannot hear.
            fail("the talking-mode build did not place %s" % name)

    rctx.file("BUILD.bazel", _build_file())
    return rctx.report_progress("talk app: exporting the complete published tree")


def _build_file():
    return """\
# Generated by bazel/talk.bzl. Do not edit.

# The servable app, as one tree. `resolveAppFile` reads it by relative path, so what a request
# for `speech.html` gets is `app/speech.html` and nothing has to enumerate the files twice.
filegroup(
    name = "app",
    srcs = glob(["app/**"]),
    visibility = ["//visibility:public"],
)
"""


talk_app = repository_rule(
    implementation = _talk_app_impl,
    # Declared so Bazel re-fetches when either changes: a build that found a toolchain and one
    # that did not are different builds, and a cache that hid the difference would serve an app
    # built against the wrong one.
    environ = ["TALK_EMSDK", "TALK_EM_CACHE"],
    attrs = {
        "remote": attr.string(
            mandatory = True,
            doc = """The talking-mode repository to take the revision from.

            A path to the bare repository (`/workspace/webtalk.git`) or any URL git understands.
            A bare repository rather than a working checkout: a checkout is mutable, and the
            build must not depend on what somebody last did in one.
            """,
        ),
        "commit": attr.string(
            mandatory = True,
            doc = """The revision to build, as a full or abbreviated commit id.

            Pinned rather than a branch: `main` moving must not change what this bridge serves.
            Bumping this attribute is how the app is upgraded, and the diff that says so is the
            whole record of the change.
            """,
        ),
    },
    doc = "Builds the talking-mode app from a pinned revision and exposes the servable files.",
)
