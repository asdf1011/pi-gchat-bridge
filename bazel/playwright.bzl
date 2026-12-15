"""The lock-matched browser is a fetched dependency, never a test-time download."""

load("//bazel:module.bzl", "module_sources")

def _chromium_impl(rctx):
    npm = rctx.path(rctx.attr.npm).dirname.get_child("node_modules")
    # Track the lockfile directly; the browser revision is selected by the locked Playwright
    # package, not by the npm tree's own content digest.
    lock = rctx.read(rctx.attr.lockfile)
    result = rctx.execute(
        ["node", str(npm.get_child("@playwright/test/cli.js")), "install", "chromium", "--only-shell"],
        environment = {
            "PLAYWRIGHT_BROWSERS_PATH": str(rctx.path("browsers")),
            "HOME": str(rctx.path("home")),
        },
        timeout = 600,
        quiet = True,
    )
    if result.return_code:
        fail("Provisioning lock-matched Chromium failed (dependency setup, not a test):\n%s\n%s" % (result.stdout, result.stderr))
    # The tree-copy action must also invalidate when the lock selects a new browser.
    rctx.file("marker", lock)
    rctx.file("BUILD.bazel", 'filegroup(name = "root", srcs = ["marker"], visibility = ["//visibility:public"])\n')

playwright_chromium = repository_rule(
    implementation = _chromium_impl,
    attrs = {
        "npm": attr.label(default = "@npm//:root"),
        "lockfile": attr.label(default = "//:package-lock.json"),
    },
)

def _browser_test_impl(ctx):
    out = ctx.actions.declare_file(ctx.attr.name + ".sh")
    sources = depset(transitive = [dep[module_sources].src for dep in ctx.attr.deps]).to_list()
    files = depset(sources + ctx.files.srcs + ctx.files.assets + [ctx.file.config, ctx.file.package_json]).to_list()
    copies = [
        'mkdir -p "$WORK/$(dirname \'%s\')"; cp "$R/%s" "$WORK/%s"' % (f.short_path, f.short_path, f.short_path)
        for f in files
    ]
    npm = ctx.attr.node_modules[DefaultInfo].files.to_list()[0]
    browser = ctx.attr.browser[DefaultInfo].files.to_list()[0]
    ctx.actions.write(out, "\n".join([
        "#!/bin/bash",
        "set -euo pipefail",
        'R="$TEST_SRCDIR/$TEST_WORKSPACE"',
        'WORK="$(mktemp -d "$TEST_TMPDIR/playwright.XXXXXX")"',
        'trap \'rm -rf "$WORK"\' EXIT',
    ] + copies + [
        'tar -xf "$R/%s" -C "$WORK"' % ctx.file.dist.short_path,
        'ln -s "$R/%s" "$WORK/node_modules"' % npm.short_path,
        'mkdir -p "$WORK/home" "$WORK/tmp"',
        'cd "$WORK"',
        # No live bridge/model/cloud configuration, Node preload, proxy or user browser cache.
        'env -i PATH="$PATH" LANG=C.UTF-8 HOME="$WORK/home" TMPDIR="$WORK/tmp" ' +
        'PLAYWRIGHT_BROWSERS_PATH="$R/%s" ' % browser.short_path +
        'E2E_OUTPUTS="$TEST_UNDECLARED_OUTPUTS_DIR" E2E_FILTER="${TESTBRIDGE_TEST_ONLY:-}" ' +
        'node scripts/e2e-runner.mjs "$@"',
        "",
    ]), is_executable = True)
    return [DefaultInfo(executable = out, runfiles = ctx.runfiles(files = files + [ctx.file.dist, npm, browser]))]

browser_test = rule(
    implementation = _browser_test_impl,
    test = True,
    attrs = {
        "srcs": attr.label_list(allow_files = True),
        "deps": attr.label_list(providers = [module_sources]),
        "assets": attr.label_list(allow_files = True),
        "config": attr.label(allow_single_file = True, mandatory = True),
        "dist": attr.label(allow_single_file = True, mandatory = True),
        "node_modules": attr.label(mandatory = True),
        "browser": attr.label(mandatory = True),
        "package_json": attr.label(allow_single_file = True, mandatory = True),
    },
)
