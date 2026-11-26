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
    result = rctx.execute(
        ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"],
        timeout = 1200,
        environment = {
            "npm_config_cache": rctx.attr.npm_cache,
            "npm_config_update_notifier": "false",
        },
        quiet = True,
    )
    if result.return_code != 0:
        fail("npm ci failed:\n%s\n%s" % (result.stdout[-4000:], result.stderr[-4000:]))

    rctx.file(
        "BUILD.bazel",
        "\n".join([
            'package(default_visibility = ["//visibility:public"])',
            "",
            "# The installed tree, as one target -- the same role `@localvqe//:tree` plays in",
            "# the talk repository. The build names this and nothing else; which packages are",
            "# in it is the lockfile's business.",
            "filegroup(",
            '    name = "node_modules",',
            '    srcs = glob(["node_modules/**"], allow_empty = False),',
            ")",
            "",
            'filegroup(name = "root", srcs = [":node_modules"])',
            "",
        ]),
    )


node_modules = repository_rule(
    implementation = _node_modules_impl,
    attrs = {
        "lockfile_dir": attr.label(default = "//:package.json"),
        "npm_cache": attr.string(default = "/var/cache/pi-bridge/npm"),
    },
    doc = """The `node_modules` tree for this repository, from `npm ci`.

    Cached by Bazel per output base. Nothing about the build's inputs is invented here: they
    are the lockfile npm already maintains.
    """,
)
