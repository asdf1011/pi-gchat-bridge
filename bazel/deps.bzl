"""The bridge's `node_modules`, installed by npm and cached by Bazel.

One target that runs `npm ci`. Not 194 fetched tarballs: the lockfile is already npm's own
pinned, checksummed description of the tree, and reproducing that resolution in Starlark would
be a second, worse npm -- one that has to know about `@types/*` tarball layouts, optional
platform packages, and install scripts.

`npm ci` installs exactly what the lock names and nothing else, so the tree is reproducible
from two committed files. Bazel caches the result in the output base: a rebuild reuses it, and
only a lockfile change refetches. The repository's marker carries a digest of those committed
inputs (plus host platform/arch) so the shared disk cache keys the tree artifact by content
rather than by an empty file.
"""

_DEPS = [
    "package.json",
    "package-lock.json",
]


def _node_modules_impl(rctx):
    root = rctx.path(rctx.attr.lockfile_dir).dirname
    for name in _DEPS:
        rctx.file(name, rctx.read(root.get_child(name)))

    # `--ignore-scripts` is deliberate: an install script is arbitrary code from a dependency,
    # and nothing this repository builds needs one to have run. `esbuild`'s script fetches a
    # platform binary that is already present as an optional dependency in the lock, and
    # `fsevents` is macOS-only and unused here.
    # `npm_config_cache` is set only when the attribute names a directory: an empty value would
    # otherwise tell npm to cache in "" and fail. Built here as a plain dict because Starlark
    # will not unpack a conditional into a literal.
    cache_dir = rctx.attr.npm_cache or rctx.os.environ.get("NPM_CACHE", "")
    env = {"npm_config_update_notifier": "false"}
    if cache_dir:
        env["npm_config_cache"] = cache_dir

    result = rctx.execute(
        ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"],
        timeout = 1200,
        environment = env,
        quiet = True,
    )
    if result.return_code != 0:
        fail("npm ci failed:\n%s\n%s" % (result.stdout[-4000:], result.stderr[-4000:]))

    # A declared action input has to identify the bytes it represents, and this directory is
    # deliberately one opaque tree rather than thousands of declared files. The marker is that
    # identity: a deterministic digest of package.json, package-lock.json and the host
    # platform/arch that selects optional packages. Without it the marker would be empty, the
    # `dir_artifact` action key would be identical across lockfiles, and the shared disk cache
    # would serve an older `node_modules` -- a false pass for typechecks and tests that ran
    # against 1.4 while the lock named 1.10.
    identity_script = rctx.path(rctx.attr.identity_script)
    rctx.watch(identity_script)
    identity = rctx.execute(
        [
            "node",
            str(identity_script),
            str(rctx.path("package.json")),
            str(rctx.path("package-lock.json")),
        ],
        timeout = 60,
        quiet = True,
    )
    if identity.return_code != 0:
        fail("could not compute node_modules identity:\n%s\n%s" % (identity.stdout[-4000:], identity.stderr[-4000:]))
    digest = identity.stdout.strip()
    if not digest:
        fail("node_modules identity was empty")
    rctx.file("marker", digest + "\n")
    rctx.file(
        "BUILD.bazel",
        "\n".join([
            'package(default_visibility = ["//visibility:public"])',
            "",
            "# The installed tree, as ONE file: `marker`, whose contents are the content identity",
            "# of package.json + package-lock.json for this platform/arch. That is what makes",
            "# the tree artifact safe to cache: its action key changes whenever dependencies",
            "# change. It also keeps a `glob([\"node_modules/**\"])` from making 17,678 declared",
            "# inputs, where every server start would spend half a minute walking a tree the",
            "# compiler only reads as a blob.",
            'filegroup(',
            '    name = "root",',
            '    srcs = ["marker"],',
            ")",
            "",
            "",
        ]),
    )


# --- the directory artifact --------------------------------------------------
#
# The repository above is one target. This rule turns it into ONE input artifact: a declared
# directory, which Bazel does not enumerate. The difference is measurable -- as a `glob` the
# tree is 17,678 declared files and every server start configures 17,798 targets; as a tree
# artifact it is a single path whose contents the compiler reads for itself.
#
# The tree is opaque by nature: nothing in this repository edits a file inside `node_modules`,
# and nothing resolves against it except `tsc`, which walks it the way Node does.

def _dir_impl(ctx):
    out = ctx.actions.declare_directory(ctx.attr.name)
    # The repository root, derived from the directory a declared file is in. `path` is
    # execroot-relative and the action runs from the execroot, so it is usable as-is;
    # `short_path` would carry a `../` that steps outside.
    repo = ctx.file.anchor.path.rsplit("/", 1)[0]
    tree = repo + "/" + ctx.attr.subdir
    ctx.actions.run_shell(
        outputs = [out],
        inputs = [ctx.file.anchor],
        command = "set -euo pipefail; mkdir -p '%s'; cp -a '%s/.' '%s/'" % (out.path, tree, out.path),
        progress_message = "Copying %s into one artifact" % ctx.attr.subdir,
        # Not sandboxed, and this is the one thing that made the whole approach possible: a
        # sandbox mounts only what an action *declares*, so a sibling directory of the declared
        # file is simply absent and `cp` fails. `no-sandbox` runs the action in the execroot,
        # where the repository was written.
        #
        # The cost is honest to state: the action reads a path beside its declared input rather
        # than the input itself, so Bazel cannot verify the bytes it copies. What keeps the
        # cache honest is that `anchor` carries a content identity for `subdir` (for `@npm`, a
        # digest of the dependency inputs and platform, not an empty marker); an empty anchor
        # would make the action key constant and let the shared disk cache reuse a stale
        # directory across lockfile changes. The tree is produced by this build's own repo rule
        # and is read-only afterwards -- no other action writes to it.
        execution_requirements = {"no-sandbox": "1"},
    )
    return [DefaultInfo(files = depset([out]))]


dir_artifact = rule(
    implementation = _dir_impl,
    attrs = {
        "anchor": attr.label(allow_single_file = True, mandatory = True, doc = "Any file in the fetched repository."),
        "subdir": attr.string(mandatory = True, doc = "The directory to take, relative to that repository."),
    },
    doc = """A fetched repository's directory, as one opaque build input.""",
)


node_modules = repository_rule(
    implementation = _node_modules_impl,
    # Declared so the rule may read it: Starlark's `os.environ` sees only what a rule names,
    # which is what makes a rule's inputs visible to Bazel in the first place.
    environ = ["NPM_CACHE"],
    attrs = {
        "lockfile_dir": attr.label(default = "//:package.json"),
        # Empty means `NPM_CACHE`, then npm's own default. Read from the environment rather
        # than defaulted to a path: where npm caches is a property of the machine, and a path
        # written here would pin every checkout to this deployment's layout.
        "npm_cache": attr.string(default = ""),
        "identity_script": attr.label(
            default = Label("//bazel:dependency_identity.mjs"),
            allow_single_file = True,
            doc = "Deterministic dependency-identity script used to stamp the tree artifact.",
        ),
    },
    doc = """The `node_modules` tree for this repository, from `npm ci`.

    Cached by Bazel per output base. Nothing about the build's inputs is invented here: they
    are the lockfile npm already maintains. The exposed marker carries a content identity for
    those inputs so `dir_artifact` and everything downstream invalidate when dependencies
    change, not only when the marker file's path changes.
    """,
)


def _dependency_identity_test_impl(ctx):
    out = ctx.actions.declare_file(ctx.attr.name + ".sh")
    node_modules = ctx.attr.node_modules[DefaultInfo].files.to_list()[0]
    files = [
        ctx.file.identity_script,
        ctx.file.test_script,
        ctx.file.identity,
        ctx.file.package_json,
        ctx.file.package_lock,
        node_modules,
    ]
    ctx.actions.write(
        out,
        "\n".join([
            "#!/bin/bash",
            "set -euo pipefail",
            'R="${TEST_SRCDIR}/${TEST_WORKSPACE}"',
            'node "$R/%s" "$R/%s" "$R/%s" "$R/%s" "$R/%s"' % (
                ctx.file.test_script.short_path,
                node_modules.short_path,
                ctx.file.identity.short_path,
                ctx.file.package_json.short_path,
                ctx.file.package_lock.short_path,
            ),
            "",
        ]),
        is_executable = True,
    )
    return [DefaultInfo(executable = out, runfiles = ctx.runfiles(files = files))]


dependency_identity_test = rule(
    implementation = _dependency_identity_test_impl,
    test = True,
    attrs = {
        "node_modules": attr.label(mandatory = True, doc = "The installed tree artifact."),
        "identity": attr.label(allow_single_file = True, mandatory = True, doc = "The repository marker carrying the dependency identity."),
        "package_json": attr.label(allow_single_file = True, mandatory = True, doc = "The manifest the identity covers."),
        "package_lock": attr.label(allow_single_file = True, mandatory = True, doc = "The lockfile the installed tree must match."),
        "identity_script": attr.label(allow_single_file = True, mandatory = True, doc = "The deterministic identity implementation."),
        "test_script": attr.label(allow_single_file = True, mandatory = True, doc = "The assertions run by this test."),
    },
    doc = "Asserts the npm marker identifies the dependency inputs and the installed tree matches the lockfile.",
)
