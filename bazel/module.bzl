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


def _module_impl(ctx):
    # The `.js` a dependent imports, produced as a directory artifact so the label ends in
    # `name + ".js"` and reads like the specifier it satisfies.
    out = ctx.actions.declare_directory(ctx.attr.name + ".js")
    ctx.actions.run_shell(
        outputs = [out],
        inputs = [ctx.file.src],
        command = (
            "set -euo pipefail; mkdir -p '" + out.path + "'; " +
            # One line, so the file is a module rather than a script: an empty `.js` with no
            # export is still a valid ES module, and `export {}` says that explicitly.
            "printf 'export {};\\n' > '" + out.path + "/index.js'"
        ),
        progress_message = "Module %s" % ctx.file.src.short_path,
    )
    # Two files: the `.js` a dependent's label names, and the `.ts` the module is written as.
    # The second is what a test needs -- it imports the source, and `tsx` runs it directly.
    return [
        DefaultInfo(files = depset([out])),
        module_sources(src = depset(
            direct = [ctx.file.src],
            # Everything this module needs, gathered once: a test that names one module gets
            # its transitive sources, because `tsx` will load them all at run time anyway.
            transitive = [d[module_sources].src for d in ctx.attr.deps],
        )),
    ]


module_sources = provider(
    doc = "A module's own source, and everything it depends on.",
    fields = {"src": "depset of .ts files: this module's, plus its deps'"},
)


ts_module = rule(
    implementation = _module_impl,
    attrs = {
        "src": attr.label(allow_single_file = [".ts"], mandatory = True),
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
    },
)
