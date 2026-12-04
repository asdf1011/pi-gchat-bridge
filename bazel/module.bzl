"""One Bazel target per TypeScript module.

The reason to do this at all: a module's `deps` are its imports, so the build graph *is* the
dependency graph. Change `src/logger.ts` and Bazel re-analyses and re-runs exactly what names
it, at module granularity, with no hand-rolled import parsing anywhere. The alternative -- one
target for all of `src/`, which is what this replaces -- cannot tell which test reaches which
module, so any change re-runs everything.

The imports are checked, not generated. Each target lists what its file imports and nothing
else; `audit.py` beside this file extracts them from the sources and reports any target whose
`deps` disagree with its imports, in either direction. That is the whole point of doing this
by hand: a `deps` list that is wrong is a dependency that will not be rebuilt when it changes,
and nothing else will complain.

Two things about the shape, both forced by TypeScript rather than chosen:

  * **Imports carry `.js`, sources are `.ts`.** `moduleResolution: NodeNext` requires the
    emitted extension in the specifier, so `./logger.js` must resolve to `logger.ts`. Bazel
    labels cannot express that mapping, so each module is declared as a *pair*: the `.ts` it is
    written as, and a directory artifact containing `logger.js` that re-exports it. The
    directory artifact is what a dependent's `deps` names, and what makes the label look like
    the import.
  * **No type-checking boundary.** `tsc` is not run per module -- it cannot be, because
    declaration checking is whole-program. The per-module targets exist to make the *graph*
    right; `//:dist` still runs `tsc` once over everything, and is what proves the types.
"""

# Where a module's own file lives, from its label name: `src/web/sink.ts` is `//src/web:sink`.
PACKAGES = [
    "src",
    "src/chat",
    "src/commands",
    "src/durable",
    "src/durable/extensions",
    "src/scripts",
    "src/session-host",
    "src/shared",
    "src/web",
]


def _sources(ctx):
    """The files this target compiles: `srcs` when given, else the single `src`."""
    if ctx.attr.srcs:
        return ctx.files.srcs
    return [ctx.file.src]


def _module_impl(ctx):
    files = _sources(ctx)

    # The `.js` a dependent imports, produced as a directory artifact so the label ends in
    # `name + ".js"` and reads like the specifier it satisfies.
    out = ctx.actions.declare_directory(ctx.attr.name + ".js")

    # And its **declarations**, which are what make per-module type checking possible.
    #
    # This rule used to emit an empty `.js` and say nothing about types, on the belief that
    # `tsc` is whole-program and cannot check a module on its own. That belief is half wrong:
    # *inference* crosses modules, but a `.d.ts` is a complete statement of a module's types, so
    # a dependent compiled against it is checked properly without being given the source.
    # Verified directly -- a consumer with the wrong argument type and the wrong arity is
    # rejected by two errors from the `.d.ts` alone.
    # A *file*, not a directory. A directory has to be searched at action time to find what is
    # in it, and searching is how a module with two declarations in its output delivered the
    # wrong one -- and how a glob that matched nothing failed in shell instead of in analysis.
    # The path is known here, so everything downstream can name it.
    dts = ctx.actions.declare_file(ctx.attr.name + ".d.ts")

    # The module checked on its own. `deps` are its imports, so this is where a broken edge
    # inside the module surfaces -- and the declarations it emits are the interface everything
    # downstream is checked against.
    # The `.js` shim a dependent's label names. One line, so the file is a module rather than a
    # script: an empty `.js` with no export is still a valid ES module, and `export {}` says so.
    ctx.actions.run_shell(
        outputs = [out],
        command = "set -euo pipefail; mkdir -p '" + out.path + "'; printf 'export {};\\n' > '" + out.path + "/index.js'",
        progress_message = "Module %s" % ctx.label.name,
    )

    # The module checked on its own. `deps` are its imports, so this is where a broken edge
    # inside the module surfaces -- and the declarations it emits are the interface everything
    # downstream is checked against.
    ctx.actions.run_shell(
        outputs = [dts],
        inputs = depset(
            direct = files + [ctx.file.package_json] + ctx.files.deps,
            transitive = [ctx.attr.node_modules[DefaultInfo].files] +
                          [d[module_types].dts_files for d in ctx.attr.deps],
        ),
        command = """
          set -euo pipefail
          WORK="$(mktemp -d)"
          trap 'rm -rf "$WORK"' EXIT
          # `pwd` here is the execroot: every path below is relative to it, and everything that
          # makes a symlink needs an absolute target, because the link is created inside `$WORK`.
          EXECROOT="$(pwd)"
          OUT="$EXECROOT/%s"
          SRC_PATH="%s"
          cp "%s" "$WORK/package.json"

          # The module at its own path, and each dep's declaration beside it, so a relative
          # specifier resolves the way the compiler expects.
          # Both land at their own `short_path`, under one root, so a relative import resolves
          # at any package depth. The module used to go to `src/<basename>` while its deps went
          # to `<short_path>.d.ts`: those agreed only when the dep's path began with `src/`,
          # which is why 93 modules worked and `src/session-host/v1-routes.ts` did not.
          %s
          %s

          # The config is the toolchain's opinion, not the repository's: there is no
          # `tsconfig.json` to drift. `declaration` is the whole point -- the `.d.ts` is the
          # module's interface, and what downstream compiles against.
          cat > "$WORK/tsconfig.json" <<'JSON'
%s
JSON
          NM="$(cd "%s" && pwd)"
          ln -s "$NM" "$WORK/node_modules"

          cd "$WORK"
          node node_modules/typescript/lib/tsc.js --project tsconfig.json > tsc.log 2>&1 || {
            cat tsc.log >&2
            exit 1
          }
          # One declaration, at the path the compiler was told to write: the module's own
          # source path with `.ts` swapped for `.d.ts`. No search, so nothing else can be
          # picked up and nothing can silently be missing.
          # The percent is doubled because this script is a template: a single percent followed
          # by a dot reads as a format specifier and is counted as an argument never supplied.
          DECL="${SRC_PATH%%.ts}.d.ts"
          if [ "%s" = "1" ]; then
            [ -f "$DECL" ] || { echo "tsc produced no $DECL" >&2; ls -R . | head -20 >&2; exit 1; }
            cp "$DECL" "$OUT"
          else
            # No declaration by request: the file is declared so the rule has an output, and
            # says why it is empty. Nothing reads it -- see the `declarations` attribute.
            : > "$OUT"
          fi
        """ % (
            dts.path,                                   # OUT
            files[0].short_path,                        # SRC_PATH, for the single-file case
            ctx.file.package_json.path,                 # cp package.json
            _stage_sources(files),                      # every source, at its own path
            _stage_deps(ctx),                           # the deps' declarations
            _tsconfig(ctx, ctx.attr.declarations),      # the synthesised config
            ctx.attr.node_modules[DefaultInfo].files.to_list()[0].path,
            "1" if ctx.attr.declarations else "0",      # whether this module emits a declaration
        ),
        progress_message = "Typechecking %s" % ctx.label.name,
        use_default_shell_env = True,
    )

    return [
        DefaultInfo(files = depset([out, dts])),
        module_sources(src = depset(
            direct = files,
            # Everything this module needs, gathered once: a test that names one module gets
            # its transitive sources, because `tsx` will load them all at run time anyway.
            transitive = [d[module_sources].src for d in ctx.attr.deps],
        )),
        # `order = "preorder"`: the elements are (path, File) tuples, which Bazel cannot sort,
        # and a depset with no explicit order needs a comparable element type. Without it the
        # union can drop entries -- which is how a direct dep's declaration went missing from
        # the staging while every other one arrived.
        module_types(
            dts = depset(
                order = "preorder",
                direct = [(_decl_key(ctx), dts)],
                transitive = [d[module_types].dts for d in ctx.attr.deps],
            ),
            dts_files = depset(
                direct = [dts],
                transitive = [d[module_types].dts_files for d in ctx.attr.deps],
            ),
        ),
    ]


def _decl_key(ctx):
    """The path a declaration replaces, so a consumer can name it from the import.

    `src/logger.ts` for a single module; for a cluster, the target's own name, since the
    declaration it emits covers the whole unit rather than one file.
    """
    if ctx.file.src != None:
        return ctx.file.src.short_path
    return "%s.ts" % ctx.label.name


def _stage_sources(files):
    """`cp` each source to its own path under `$WORK`."""
    lines = []
    for f in files:
        lines.append('mkdir -p "$WORK/$(dirname "%s")"; cp "%s" "$WORK/%s"' % (f.short_path, f.path, f.short_path))
    return "\n          ".join(lines)


def _stage_deps(ctx):
    """Put each dep's declarations where this module's import names them.

    Flattening them all into `src/` was the bug: `import ... from "../logger.js"` resolves to
    `src/../logger.d.ts`, which is outside the tree. An import names a *path*, so the staging has
    to reproduce that path rather than collapse it.
    """
    lines = []
    seen = {}
    for dep in ctx.attr.deps:
        # Transitive: a dep's own imports must be present too, or the second hop of a chain
        # fails to resolve. Each declaration is keyed by the source path it replaces, and that
        # path is what the import names -- so the staging is a list of known files, not a search.
        # The dep's *own* declaration, plus everything it depends on. `dts` is a depset whose
        # `direct` is only this module's own pair, so a dep's own declaration arrives through
        # `transitive` -- but only if the depset's elements compare unequally. They are tuples
        # of (string, File), which Bazel cannot order, so the depset must be built with an
        # explicit order or `to_list()` silently drops entries.
        for src_path, decl in dep[module_types].dts.to_list():
            if src_path in seen:
                continue
            seen[src_path] = decl
            target = src_path[:-3] + ".d.ts"  # `src/logger.ts` -> `src/logger.d.ts`
            lines.append(
                # `$EXECROOT`, not `readlink -f`: the action has already `cd`-ed into `$WORK`
                # by the time these lines run, so a relative path resolved from there is empty.
                'mkdir -p "$WORK/$(dirname "%s")"; ln -sf "$EXECROOT/%s" "$WORK/%s"' % (target, decl.path, target),
            )
    return "\n          ".join(lines)


def _tsconfig(ctx, declarations = True):
    """The compiler options, synthesised here rather than read from a file.

    `target`, `module`, `strict` and the rest are the toolchain's opinion and belong with the
    rule. `declaration` is what this rule produces. Nothing in this file is a choice a
    repository should make per module -- which is the point: a `tsconfig.json` in the repository
    is a second configuration that can disagree with the build.
    """
    return """{
  "compilerOptions": {
    "target": "ES2024",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "lib": ["ES2024"],
    "strict": true,
    "declaration": %s,
    "emitDeclarationOnly": %s,
    "skipLibCheck": true,
    // `node_modules` in the sandbox is a symlink; without this, TypeScript resolves through it
    // to the realpath and anchors a type to a path that is neither portable nor inside the
    // project -- which is what `TS2742` complains about.
    "preserveSymlinks": true,
    "esModuleInterop": true,
    "forceConsistentCasingInFileNames": true,
    "resolveJsonModule": true,
    "types": ["node"]
  },
  "include": ["**/*.ts"],
  "exclude": ["node_modules"]
}""" % ("true" if declarations else "false", "true" if declarations else "false")


module_sources = provider(
    doc = "A module's own sources, and everything they depend on.",
    fields = {"src": "depset of .ts files: this target's, plus its deps'"},
)

module_types = provider(
    doc = """A module's declarations, keyed by the source path each one replaces.

    Two views of the same thing, because a consumer needs both: the pairs give each declaration
    the path its import names, and the file depset is what makes them *inputs* of the action.
    Without the second the action references files the sandbox never gave it -- a symlink to
    nothing, which typechecks as `any` and only shows up two hops away.
    """,
    fields = {
        "dts": "depset of (source short_path, .d.ts File) pairs, transitive",
        "dts_files": "depset of the same .d.ts Files, transitive, for action inputs",
    },
)


_ts_module = rule(
    implementation = _module_impl,
    attrs = {
        "src": attr.label(allow_single_file = [".ts"]),
        "srcs": attr.label_list(
            allow_files = [".ts"],
            doc = """Several files typechecked as one unit, instead of a single `src`.

            Use it for a cluster that shares types which cannot survive a declaration boundary.
            `srcs` and `src` are alternatives: with `srcs`, the target emits one declaration for
            whatever the cluster exports, and its members see each other's sources directly.
            """,
        ),
        "deps": attr.label_list(
            allow_files = False,
            doc = """The modules this one imports, each named as the specifier that reaches it.

            A dep is a `ts_module`, so its label is `<module>.js` -- `//src:logger.js` for
            `import { logger } from "./logger.js"`. Anything the file imports but this list
            omits is a missing edge; anything listed but not imported is a false one.
            """,
        ),
        "npm": attr.string_list(
            doc = "External packages this module imports, as their package names.",
        ),
        "declarations": attr.bool(
            default = True,
            doc = """Whether to emit a `.d.ts` for this module.

            Almost always yes -- the declaration is what lets a dependent typecheck without the
            source. The exception is a module whose types `tsc` cannot name: `remote()` from
            `@earendil-works/chord` returns a type that reaches into that package's own `dist/`,
            and emitting a declaration for it fails `TS2742` ("cannot be named without a
            reference to …"). Nothing imports this module's *types* -- consumers import the
            runtime values -- so a module may opt out rather than force a non-portable filename
            into a published declaration.
            """,
        ),
        "package_json": attr.label(
            allow_single_file = True,
            mandatory = True,
            doc = """The repository's `package.json`.

            An input, not a convenience: under `moduleResolution: NodeNext` this file's `type`
            field is what decides whether a module is ESM or CommonJS, and `import.meta` is
            illegal in the latter. Without it the sandbox has no `package.json` beside the
            sources and every module is treated as CommonJS.
            """,
        ),
        "node_modules": attr.label(
            mandatory = True,
            doc = """The installed packages, as the tree `tsc` resolves against.

            An attribute rather than a path the rule knows: a module's inputs should be what its
            BUILD says they are, and `node_modules` is one of them.
            """,
        ),
    },
)


def ts_module(name, src = None, srcs = [], deps = [], npm = [], **kwargs):
    """One TypeScript module: its own typecheck, its declarations, and its graph edge.

    A *macro* rather than the rule itself, for one attribute. `node_modules` is the same for
    every module -- it is the compiler and the packages it resolves imports against, not a
    choice the file makes -- and a rule cannot fill in its own mandatory attribute, so listing
    it in 94 BUILD files would be a fact restated 94 times. Here it is stated once.

    What stays in the BUILD is what the file actually decides: `deps` (its imports, checked in
    both directions by `audit.py`) and `npm` (the packages it imports by name).
    """
    _ts_module(
        name = name,
        src = src,
        srcs = srcs,
        deps = deps,
        npm = npm,
        # Same argument as `node_modules`: `package.json` is the repository's, not the module's,
        # and a rule cannot fill in its own mandatory attribute. `NodeNext` reads its `type`
        # field to decide ESM vs CommonJS, so this is an input to every typecheck.
        package_json = Label("//:package.json"),
        # A `Label`, because it is resolved relative to this file rather than the caller's
        # package -- the toolchain must not be nameable by a BUILD that happens to have a
        # target called `node_modules`.
        node_modules = Label("//:node_modules"),
        **kwargs
    )
