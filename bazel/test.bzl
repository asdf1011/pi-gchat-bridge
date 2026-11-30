"""One Bazel test target per test file.

Why per file rather than one target for the suite. The suite is 71 files and takes minutes; most
edits move one module, so most of that time is re-proving things that cannot have changed. That
is the exact problem `scripts/changed-tests.mjs` was written by hand to solve -- "each test file
has a key made of everything it transitively imports, and a file whose key is unchanged is
skipped". Bazel does that properly and for free: the action key is the test file and everything
it read, so a changed file re-runs its own tests and nothing else.

The tests run through `tsx` rather than against `dist/`, because they import `../src/*.ts` by
path -- 68 of the 71 do. Compiling first would change what is under test from the source to the
output, which is a different claim.

What each test needs:

  * the whole of `src/`, as sources. The import graph is discovered by the loader, not declared,
    so every module is an input to every test. Bazel cannot know which subset a file reaches
    without reading its imports, and reading them here would be the hand-rolled dependency
    tracking this replaces.
  * the npm tree, the same directory artifact the build uses.
  * the few files read at runtime rather than imported -- `page.html` and the scripts it inlines
    -- which no static analysis would find.
"""

load("//bazel:module.bzl", "module_sources")

# Files a test reads without importing. `page.html` is opened by path in the web tests, and the
# scripts it inlines are read by the same code. A test that grows a runtime dependency on a file
# belongs here; there is no way to notice otherwise, which is why it is one short list.
# Derived from the code rather than guessed: `sink.ts` reads `page.html` and `icon.svg` by
# name, and replaces `/* @@include:name@@ */` in the page with that file's contents. Anything
# else listed here would be a file nothing reads; anything missing fails as "web asset ... not
# found" from inside the test, which is how this list was corrected.
RUNTIME_FILES = [
    "src/web/page.html",
    "src/web/icon.svg",
    "src/web/artifacts.js",
]


def _test_impl(ctx):
    # A test rule is executable, so the output is the runner script itself: Bazel runs it and
    # reads the exit status. The script stages the sources and runs `tsx --test` inside.
    out = ctx.actions.declare_file(ctx.attr.name + ".sh")
    tree = ctx.attr.node_modules[DefaultInfo].files.to_list()[0].short_path
    # `tsx`'s real entry, not `node_modules/.bin/tsx`.
    #
    # The `.bin` entry is a symlink to `../tsx/dist/cli.mjs`, and a Bazel tree artifact holds
    # regular files only -- the link is materialised as a copy. A copy of `cli.mjs` sitting in
    # `.bin/` still imports `./package-<hash>.mjs`, which resolves beside `.bin/` and is not
    # there, so every test failed with ERR_MODULE_NOT_FOUND before reaching an assertion.
    # `$WORK/node_modules` is a symlink to the tree, so this is addressed relative to `$WORK`.
    tsx = "node_modules/tsx/dist/cli.mjs"

    # Sources are staged at their workspace paths, because a test reaches `src/` through a
    # relative import (`../src/x.js`) resolved against its own location. A module target's
    # input is the `.ts`; a filegroup's entries are the files themselves, which is why the
    # list is flattened rather than assumed to be one per label.
    # The sources a test reaches: each `deps` entry is a `ts_module`, and the `.ts` it is
    # written as is a source of *that* target rather than of this rule. `files_to_run` gives
    # the module's own inputs, which is the file itself.
    sources = depset(transitive = [dep[module_sources].src for dep in ctx.attr.deps]).to_list()
    copies = []
    for f in sources + ctx.files.runtime_files + ctx.files.extra_sources:
        copies.append(
            "mkdir -p \"$WORK/$(dirname '%s')\"; cp \"$R/%s\" \"$WORK/%s\""
            % (f.short_path, f.short_path, f.short_path),
        )

    body = "\n".join([
        "set -euo pipefail",
        # A test runs from the runfiles tree, so the declared inputs are under
        # `$TEST_SRCDIR/$TEST_WORKSPACE` rather than at their execroot paths. Everything the
        # script copies is resolved from there.
        "R=\"${TEST_SRCDIR}/${TEST_WORKSPACE}\"",
        "WORK=\"$(mktemp -d)\"",
        "trap 'rm -rf \"$WORK\"' EXIT",
        "mkdir -p \"$WORK/test\"",
    ] + copies + [
        "mkdir -p \"$WORK/test/fixtures\"",
        # Files beside the test that it imports rather than opens: `test/fixtures/` holds
        # module-shaped helpers. Declared as `fixtures`, because a test importing one has no
        # way to say so to Bazel and the import is resolved at run time.
        "cp \"$R/test/fixtures/\"* \"$WORK/test/fixtures/\" 2>/dev/null || true",
        "cp \"$R/%s\" \"$WORK/test/\"" % ctx.file.test.short_path,
        "mkdir -p \"$WORK/dist\"",
        "tar -xf \"$R/%s\" -C \"$WORK\"" % ctx.files.dist[0].short_path if ctx.files.dist else "true",
        "cp \"$R/%s\" \"$WORK/package.json\"" % ctx.file.package_json.short_path,
        "ln -s \"$R/%s\" \"$WORK/node_modules\"" % tree,
        "cd \"$WORK\"",
        # `--test-reporter=spec` so a failure names the assertion rather than only the file.
        # `--test-force-exit`: several of these suites finish every assertion and then leave the
        # process alive on a handle the page's own timers hold. Under `tsx --test` that hangs
        # forever after the last result; Bazel reads a process that outlives its output as a
        # failure. The flag is Node's own answer to it -- exit once the results are in.
        "node %s --test --test-force-exit --test-reporter=spec 'test/%s'" % (tsx, ctx.file.test.basename),
    ])
    ctx.actions.write(out, body, is_executable = True)

    # The npm tree goes into the runfiles as well as being an input: the script's symlink points
    # at it, and a test's sandbox is built from runfiles, not from the declared inputs.
    runfiles = ctx.runfiles(
        files = sources + ctx.files.runtime_files + ctx.files.extra_sources + ctx.files.dist + ctx.files.fixtures + [
            ctx.file.test,
            ctx.file.package_json,
        ] + ctx.attr.node_modules[DefaultInfo].files.to_list(),
    )
    return [DefaultInfo(executable = out, runfiles = runfiles)]


node_test = rule(
    implementation = _test_impl,
    test = True,
    attrs = {
        "test": attr.label(allow_single_file = [".ts"], mandatory = True),
        "deps": attr.label_list(
            providers = [module_sources],
            doc = """The modules this test imports.

            Each is a `ts_module`, and what the test needs from it is its source: `tsx` runs the
            `.ts` directly. Naming only the modules the test imports is what makes a change
            re-run this test and not the other seventy.
            """,
        ),
        "dist": attr.label(
            allow_files = True,
            doc = """The compiled tree, for tests that execute `dist/...` rather than importing sources.

            One test does this: `secret-get` runs the built CLI through `node`, so what it
            exercises is the emitted JavaScript, not the TypeScript it came from. The tarball
            is unpacked beside the sources, at `dist/`, which is the path the test resolves.
            """,
        ),
        "npm": attr.string_list(
            doc = """External packages the test imports directly.

            Recorded for the audit: a test that imports a package which is not in the lockfile
            would otherwise fail at run time as "cannot find module", some way from the cause.
            The tree itself comes from `node_modules`, so nothing here changes what is staged.
            """,
        ),
        "extra_sources": attr.label_list(
            allow_files = True,
            doc = """Files a test reads as text rather than importing.

            `seam-guard` and `notify-route` read a source file to assert something *about* it --
            that it does not import a library, that the adapter still forwards an option. That
            is not a dependency: nothing is loaded, so naming it in `deps` would claim an edge
            that does not exist. It is staged like `runtime_files`, per test.
            """,
        ),
        "fixtures": attr.label(
            allow_files = True,
            doc = "Files under `test/fixtures/`, which some tests import as modules.",
        ),
        "runtime_files": attr.label(
            allow_files = True,
            doc = """Files a test reads by path rather than importing.

            `page.html` and the icon the web routes serve, plus `scripts/`, which the deploy
            test executes. There is no way to discover these statically -- a file opened by
            name leaves no import to follow -- so a test that grows one is added here, and the
            failure ("no such file") names what is missing.
            """,
        ),
        "node_modules": attr.label(
            allow_files = True,
            mandatory = True,
            doc = "The directory artifact holding node_modules.",
        ),
        "package_json": attr.label(allow_single_file = True, mandatory = True),
    },
)
