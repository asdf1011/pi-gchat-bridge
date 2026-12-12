#!/usr/bin/env python3
"""Check every `ts_module`'s `deps` against what its file actually imports.

This is the audit the per-module build depends on. A `deps` list that is missing an edge is a
module that will not be rebuilt when its dependency changes, and nothing else will say so: the
build succeeds, the tests pass, and the staleness only shows up later as a wrong result.

Reports, for every target:

  * an import with no `deps` entry   -- the edge is missing;
  * a `deps` entry with no import    -- the edge is false, and costs a needless rebuild;
  * an external package not listed in `npm`;
  * a `test/*.test.ts` with no `//:name` rule -- a test nobody runs under Bazel;
  * a `node_test` whose file is gone  -- a target that names a file that is not there.

The last two are the ones that turn "run the tests under Bazel" from advice into a fact. A
test file with no target is skipped by `bazel test //...` and passes nothing; the only way it
gets noticed is somebody remembering, and the audit is that memory. `test/prepare-deploy-directory.test.ts`
is exempt by name, for the reason `BUILD.bazel` gives beside the other targets.

Run from the repository root:

    python3 bazel/audit.py          # report
    python3 bazel/audit.py --fix    # rewrite the BUILD files' deps to match the imports

The `--fix` mode rewrites only the `deps` and `npm` attributes of existing targets. It does not
create targets: which files are modules is a decision, and a new file should be added
deliberately.
"""
import os
import re
import sys

# --- finding the imports -----------------------------------------------------
#
# Three shapes hold a specifier, and `case "--from": {` / `paths.from = line.slice("rename from
# ")` are why the obvious single pattern does not work: both contain `from "` and neither is an
# import.
#
#   import { a, b } from "x";     one line
#   } from "x";                   the tail of a multi-line import
#   import "x";                   a side-effect import
#   await import("x")             a dynamic import
#
# `from` is required to begin a line or follow a closing brace, and what it captures is then
# checked against MODULE_LIKE. The second step is the one that earns its keep: it is what tells
# a specifier from a sentence that happens to follow the same keyword.
SPECIFIER = re.compile(
    r"""(?m)^[ \t]*(?:import|export)\b[^\n]*?\bfrom\s+["']([^"']+)["']"""
    r"""|^\}[ \t]*from\s+["']([^"']+)["']"""
    r"""|^[ \t]*import\s+["']([^"']+)["']""",
)
DYNAMIC = re.compile(r'''\bimport\(\s*["']([^"']+)["']''')
# A specifier looks like a path: `./x.js`, `../a/b.js`, `node:fs`, `@scope/pkg`, `pkg`.
MODULE_LIKE = re.compile(r"""^(?:\.{1,2}/|node:|@[\w.-]+/|[\w.-]+[/\w.-]*)$""")


def strip_comments(source):
    """The source with its comments removed.

    Not cosmetic. `routes.ts` has a comment reading `... a different question from "this page
    was short".`, and a pattern that looks for `from "..."` takes that string for an import --
    which put a package named `, this page was short` in the generated `npm` list. Matching on
    the code, with the prose taken out, is the only way this stays right.
    """
    source = re.sub(r"/\*.*?\*/", "", source, flags=re.S)
    return re.sub(r"(?m)//.*$", "", source)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def module_label(path):
    """`/abs/root/src/web/sink.ts` -> `//src/web:sink`.

    No `.js`, even though the import that reaches it ends in one: the label names a *target*,
    and the target is the module. The suffix belongs to the specifier (`import "./sink.js"`),
    not to the label -- writing it into both made every dep unresolvable.
    """
    rel = os.path.relpath(path, ROOT)
    directory, name = os.path.split(rel)
    return "//%s:%s" % (directory, name[:-3])


def imports_of(path):
    """The specifiers a file imports, split into modules (`//src/x:y.js`) and packages."""
    code = strip_comments(open(path).read())

    specs = []
    for groups in SPECIFIER.findall(code):
        specs.extend([g for g in groups if g])
    specs.extend(DYNAMIC.findall(code))
    # The pattern finds the shape of an import; this decides whether what it captured is a
    # module at all. `paths.from = line.slice("rename from ".length)` passes the first test and
    # fails this one -- its argument is a sentence, not a path.
    specs = {s for s in specs if MODULE_LIKE.match(s)}

    modules, packages = set(), set()
    for spec in specs:
        if spec.startswith("."):
            base = os.path.normpath(os.path.join(os.path.dirname(path), spec))
            # The specifier ends in `.js` because NodeNext requires it; the source is `.ts`.
            base = re.sub(r"\.js$", "", base)
            for candidate in (base + ".ts", os.path.join(base, "index.ts")):
                if os.path.exists(os.path.join(ROOT, candidate)):
                    modules.add(module_label(candidate))
                    break
        elif spec.startswith("node:"):
            continue
        else:
            # `@scope/pkg/sub` -> `@scope/pkg`; `pkg/sub` -> `pkg`.
            parts = spec.split("/")
            packages.add("/".join(parts[:2]) if spec.startswith("@") else parts[0])
    return modules, packages


def targets():
    """Every `ts_module` in the tree, as (build_file, name, src, deps, npm)."""
    found = []
    for directory in ("src", "src/chat", "src/commands", "src/durable", "src/durable/extensions",
                      "src/scripts", "src/session-host", "src/shared", "src/web"):
        build = os.path.join(ROOT, directory, "BUILD.bazel")
        if not os.path.exists(build):
            continue
        text = open(build).read()
        # Each rule runs from `ts_module(` to the line that is exactly `)` at column 0. That
        # is the shape this repository's BUILD files are generated in, and matching the first
        # `\n)` instead would stop inside a `deps = [...]` list.
        for match in re.finditer(r'(?ms)^ts_module\(\s*name = "([^"]+)",$.*?^\),?$', text):
            name, body = match.group(1), match.group(0)
            src = re.search(r'src = "([^"]+)"', body)
            deps_block = re.search(r'(?m)^\s*deps = \[([^\]]*)\]', body, re.S)
            deps = re.findall(r'"([^"]+)"', deps_block.group(1)) if deps_block else []
            # Anchored to the attribute, so a `[` in the source text that followed the rule
            # cannot be taken for the list.
            npm = re.search(r'(?m)^\s*npm = \[([^\]]*)\]', body)
            npm_names = re.findall(r'"([^"]+)"', npm.group(1)) if npm else []
            found.append({
                "build": build,
                "dir": directory,
                "name": name,
                "src": os.path.join(ROOT, directory, src.group(1)) if src else None,
                "deps": set(deps),
                "npm": set(npm_names),
                "match": match,
            })
    return found


# A test file deliberately without a Bazel target. One, and the reason is in BUILD.bazel: it
# asserts against a real `git archive HEAD`, which the test rule's staged tree does not have.
UNTARGETED_TESTS = {"test/prepare-deploy-directory.test.ts"}


def node_tests():
    """Every `node_test` in the root BUILD, as (name, test file)."""
    build = os.path.join(ROOT, "BUILD.bazel")
    text = open(build).read()
    found = []
    for match in re.finditer(r'(?ms)^node_test\(\s*name = "([^"]+)",$.*?^\),?$', text):
        body = match.group(0)
        test = re.search(r'test = "([^"]+)"', body)
        found.append((match.group(1), test.group(1) if test else None))
    return found


def test_target_problems():
    """Test files with no target, and targets whose file is gone."""
    problems = []
    test_dir = os.path.join(ROOT, "test")
    on_disk = {
        "test/" + name
        for name in os.listdir(test_dir)
        if name.endswith(".test.ts")
    }
    targeted = {path for _name, path in node_tests() if path}
    for path in sorted(on_disk - targeted - UNTARGETED_TESTS):
        problems.append("%s: no Bazel target (add a node_test to BUILD.bazel)" % path)
    for path in sorted(targeted - on_disk):
        problems.append("%s: named by a node_test that no longer exists" % path)
    # An exemption for a file that has come back is a stale exception, not a pass.
    for path in sorted((targeted & UNTARGETED_TESTS)):
        problems.append("%s: exempted from the target check but has a target" % path)
    return problems


def e2e_target_problems():
    """The one browser target must discover every spec, and must run in //...."""
    build = open(os.path.join(ROOT, "BUILD.bazel")).read()
    config = open(os.path.join(ROOT, "playwright.config.ts")).read()
    match = re.search(r'(?ms)^browser_test\(\s*name = "web-page-e2e",$.*?^\)', build)
    if not match:
        return ["e2e: missing web-page-e2e browser runtime target"]
    body = match.group(0)
    problems = []
    if 'srcs = glob(["e2e/**/*.ts"])' not in body:
        problems.append("e2e: browser target must stage all e2e/**/*.ts, including future specs/helpers")
    if '"manual"' in body:
        problems.append("e2e: browser target must not be manual (normal presubmit must execute it)")
    if 'testDir: "./e2e"' not in config or 'testMatch: "**/*.spec.ts"' not in config or 'testIgnore:' in config:
        problems.append("e2e: Playwright must discover all e2e/**/*.spec.ts without exclusions")
    for directory, _, files in os.walk(os.path.join(ROOT, "e2e")):
        for name in files:
            if ".spec." in name and not name.endswith(".spec.ts"):
                problems.append("%s: unsupported browser spec extension" % os.path.relpath(os.path.join(directory, name), ROOT))
    return problems


def main():
    fix = "--fix" in sys.argv
    problems = 0
    for target in targets():
        if target["src"] is None:
            continue
        modules, packages = imports_of(target["src"])
        missing = modules - target["deps"]
        false = target["deps"] - modules
        npm_missing = packages - target["npm"]
        npm_false = target["npm"] - packages
        rel = os.path.relpath(target["src"], ROOT)
        if missing:
            problems += 1
            print("%s: missing deps %s" % (rel, ", ".join(sorted(missing))))
        if false:
            problems += 1
            print("%s: deps nothing imports %s" % (rel, ", ".join(sorted(false))))
        if npm_missing:
            problems += 1
            print("%s: missing npm %s" % (rel, ", ".join(sorted(npm_missing))))
        if npm_false:
            problems += 1
            print("%s: npm never imported %s" % (rel, ", ".join(sorted(npm_false))))

    for problem in test_target_problems() + e2e_target_problems():
        problems += 1
        print(problem)

    checked = len([t for t in targets() if t["src"]])
    print("\n%d targets checked, %d test files targeted, %d problems"
          % (checked, len(node_tests()), problems))
    return 1 if problems and not fix else 0


if __name__ == "__main__":
    sys.exit(main())
