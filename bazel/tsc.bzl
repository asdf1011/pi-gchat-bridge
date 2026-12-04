"""The TypeScript build, as one Bazel action.

`tsc_check` is the companion: the same compiler, no output, for trees Bazel does not compile —
`test/` and `e2e/`.

`tsc` produces `dist/`. What Bazel adds is the same thing it adds to the talk repository: the
action's inputs and command are declared, so its output is cached by content. A cold `tsc` over
this tree is about thirty seconds -- most of it instantiating types from the `pi-*`
dependencies -- and that is worth not repeating for a deploy that changed only a web asset.

The sources are the whole of `src/` as one action rather than one per file. Splitting would
mean reproducing TypeScript's module graph in Bazel, and then running the compiler once per
file against declarations it had to be told about -- reimplementing `tsc` in order to cache it.
"""

load("//bazel:module.bzl", "module_sources")

def _tsc_impl(ctx):
    out = ctx.actions.declare_file(ctx.attr.name)
    # One directory artifact, which is also the path the link points at.
    node_modules = ctx.attr.node_modules[DefaultInfo].files
    root = node_modules.to_list()[0].path

    # The compiler writes its output beside the sources it compiled from, and the sandbox's
    # inputs are read-only. So the sources are copied into a private tree at their paths
    # inside `src/`, because the compiler resolves imports by that layout.
    sources = "\n".join(["%s|%s" % (f.path, f.short_path.split("src/", 1)[-1]) for f in ctx.files.src])

    ctx.actions.run_shell(
        outputs = [out],
        inputs = depset(
            direct = ctx.files.src + [ctx.file.tsconfig, ctx.file.package_json],
            transitive = [node_modules],
        ),
        command = """
          set -euo pipefail
          WORK="$(mktemp -d)"
          trap 'rm -rf "$WORK"' EXIT
          # The declared output, absolutised before any `cd`: relative to the action's working
          # directory, which stops being the working directory once the build changes into its
          # private tree.
          OUT="$(pwd)/%s"

          # Sources at their own paths, so relative imports resolve.
          while IFS='|' read -r from to; do
            mkdir -p "$WORK/src/$(dirname "$to")"
            cp "$from" "$WORK/src/$to"
          done <<'SOURCES'
%s
SOURCES

          cp "%s" "$WORK/tsconfig.json"
          cp "%s" "$WORK/package.json"

          # The installed tree, symlinked rather than copied: 17,678 files the compiler only
          # reads. `dirname` of any file in the tree is the tree's own root -- resolved to an
          # absolute path first, because the link has to survive the `cd` below.
          NM="$(cd "%s" && pwd)"
          ln -s "$NM" "$WORK/node_modules"

          cd "$WORK"
          # The package's real entry, not `./node_modules/.bin/tsc`. A tree artifact holds
          # regular files, so `.bin/tsc` can arrive as a 45-byte copy of the shim, whose
          # `require('../lib/tsc.js')` then resolves to node_modules/lib/tsc.js and dies with
          # "Cannot find module '../lib/tsc.js'". `typescript/lib/tsc.js` is a real file at a
          # path that means the same thing however the tree was materialised. Same fix, same
          # reason, as `node_modules/tsx/dist/cli.mjs` in test.bzl.
          node node_modules/typescript/lib/tsc.js --project tsconfig.json > tsc.log 2>&1 || {
            cat tsc.log >&2
            exit 1
          }

          # One archive, because a rule's output is a file. Timestamps and ownership are
          # normalised: two builds of the same sources must produce identical bytes, or the
          # cache key would never match.
          tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner \\
              -cf "$OUT" dist
        """ % (
            out.path,
            sources,
            ctx.file.tsconfig.path,
            ctx.file.package_json.path,
            root,
        ),
        progress_message = "Compiling the bridge with tsc",
        use_default_shell_env = True,
    )
    return [DefaultInfo(files = depset([out]))]


def _tsc_check_impl(ctx):
    """Typecheck without emitting, and record that it passed.

    `tsc --noEmit` over a set of files, cached by content like any other action. The output is a
    marker file containing the compiler's version and the inputs it read, so a pass is a Bazel
    artefact rather than a side effect: unchanged inputs reuse it, changed inputs re-run it.

    This exists because `tsx` strips types without checking them, so every `test/**/*.ts` and
    `e2e/**/*.ts` was only ever checked by an npm script outside the graph -- which meant a
    breaking change to a shared type was caught by whoever happened to run it, not by the gate.
    """
    out = ctx.actions.declare_file(ctx.attr.name + ".typechecked")
    root = ctx.attr.node_modules[DefaultInfo].files.to_list()[0].path

    # Sources keep their repository-relative paths: `test/x.test.ts` imports `../src/y.js`, and
    # the tsconfig's `include` patterns are written in terms of those paths.
    #
    # `deps` are staged *transitively* and as **sources**, not declarations. This rule is one
    # `tsc` run over a whole config rather than a per-module check, so a dep means "these files
    # must be present for the imports to resolve" -- and `tsc` follows `import` through them, so
    # the transitive set is what it needs. `module_sources` already gathers exactly that.
    dep_sources = depset(transitive = [d[module_sources].src for d in ctx.attr.deps])
    copies = "\n          ".join(
        ['mkdir -p "$WORK/$(dirname "%s")"; cp "%s" "$WORK/%s"' % (f.short_path, f.path, f.short_path) for f in ctx.files.srcs + dep_sources.to_list()]
    )

    ctx.actions.run_shell(
        outputs = [out],
        inputs = depset(
            direct = ctx.files.srcs + [ctx.file.tsconfig, ctx.file.package_json],
            transitive = [ctx.attr.node_modules[DefaultInfo].files, dep_sources],
        ),
        command = """
          set -euo pipefail
          WORK="$(mktemp -d)"
          trap 'rm -rf "$WORK"' EXIT
          RESULT="$(pwd)/%s"

          %s
          cp "%s" "$WORK/tsconfig.json"
          cp "%s" "$WORK/package.json"
          NM="$(cd "%s" && pwd)"
          ln -s "$NM" "$WORK/node_modules"

          cd "$WORK"
          node node_modules/typescript/lib/tsc.js --project tsconfig.json > tsc.log 2>&1 || {
            cat tsc.log >&2
            exit 1
          }
          printf 'ok %%s\n' "$(node node_modules/typescript/lib/tsc.js --version)" > "$RESULT"
        """ % (out.path, copies, ctx.file.tsconfig.path, ctx.file.package_json.path, root),
        progress_message = "Typechecking %s" % ctx.attr.name,
        use_default_shell_env = True,
    )
    return [DefaultInfo(files = depset([out]))]


tsc_check = rule(
    implementation = _tsc_check_impl,
    attrs = {
        "srcs": attr.label_list(allow_files = [".ts"], mandatory = True),
        "deps": attr.label_list(
            doc = """Modules whose sources this typecheck needs to resolve imports.

            Sources, not declarations: one `tsc` run over the whole config follows imports
            itself, so what it needs is the files -- transitively, because it will follow the
            dep's own imports too.
            """,
        ),
        "tsconfig": attr.label(allow_single_file = True, mandatory = True),
        "package_json": attr.label(allow_single_file = True, mandatory = True),
        "node_modules": attr.label(mandatory = True),
    },
)

tsc_build = rule(
    implementation = _tsc_impl,
    attrs = {
        "src": attr.label(allow_files = [".ts"], mandatory = True),
        "tsconfig": attr.label(allow_single_file = True, mandatory = True),
        "package_json": attr.label(allow_single_file = True, mandatory = True),
        "node_modules": attr.label(mandatory = True),
    },
)
