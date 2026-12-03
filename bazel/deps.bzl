"""The bridge's `node_modules`, installed by npm and cached by Bazel.

One target that runs `npm ci`. Not 194 fetched tarballs: the lockfile is already npm's own
pinned, checksummed description of the tree, and reproducing that resolution in Starlark would
be a second, worse npm -- one that has to know about `@types/*` tarball layouts, optional
platform packages, and install scripts.

`npm ci` installs exactly what the lock names and nothing else, so the tree is reproducible
from two committed files. Bazel caches the result in the output base: a rebuild reuses it, and
only a lockfile change refetches.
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

    rctx.file("marker", "")
    rctx.file(
        "BUILD.bazel",
        "\n".join([
            'package(default_visibility = ["//visibility:public"])',
            "",
            "# The installed tree, as ONE file: `marker`, an empty file, representing the whole",
            "# directory. Nothing reads it. Its purpose is that a `glob([\"node_modules/**\"])`",
            "# makes 17,678 declared inputs, and every server start then spends half a minute",
            "# walking them -- for a tree that is never edited file by file and is only ever read",
            "# as a blob by the compiler.",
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
        # than the input itself, so Bazel cannot verify the bytes it copies. That is acceptable
        # only because the tree is produced by this build's own repo rule and is read-only
        # afterwards -- no other action writes to it.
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
    },
    doc = """The `node_modules` tree for this repository, from `npm ci`.

    Cached by Bazel per output base. Nothing about the build's inputs is invented here: they
    are the lockfile npm already maintains.
    """,
)
