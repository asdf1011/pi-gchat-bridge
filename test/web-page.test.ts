/**
 * The browser page is a template string, so TypeScript never checks it.
 *
 * That is how it shipped broken: the script assigned `source`, `current`, `log`
 * and `tool` without declaring any of them, so the first conversation click threw
 * `ReferenceError: source is not defined` and the message pane stayed blank. The
 * server was fine the whole time — the page's own JS was not.
 *
 * These checks are deliberately shallow but targeted: they run the page's script
 * through `node --check` for syntax, and assert that each identifier the script
 * assigns is also declared. Not a linter — just a guard on the failure that
 * actually happened and is invisible to every other test here.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { WEB_PAGE } from "../src/web/sink.js";

/** The contents of the page's single <script> block. */
function scriptOf(page: string): string {
  const match = /<script>([\s\S]*?)<\/script>/.exec(page);
  assert.ok(match, "the page must contain a script block");
  return match[1]!;
}

test("the page script parses as JavaScript", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-")), "page.mjs");
  fs.writeFileSync(file, scriptOf(WEB_PAGE));
  // Throws on a syntax error, with the message on stderr.
  execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
});

test("identifiers the script assigns are declared", () => {
  const script = stripStrings(scriptOf(WEB_PAGE));
  // Bare assignments at statement position: `name = ...` not preceded by `.` or
  // a declaration keyword. This is the shape that caused the ReferenceError.
  const declared = new Set<string>();
  for (const m of script.matchAll(/\b(?:let|const|var)\s+([A-Za-z_$][\w$]*)/g)) {
    declared.add(m[1]!);
  }
  // Function parameters and function declarations are in scope too — including a parameter with a
  // default (`function show(key, push = true)`), which otherwise reads as an assignment to `push`.
  const params = (list: string) => {
    for (const part of list.split(",")) {
      const name = part.trim().split(/[:\s=]/)[0];
      if (name) declared.add(name);
    }
  };
  for (const m of script.matchAll(/function\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]!);
  for (const m of script.matchAll(/function\s+[A-Za-z_$][\w$]*\s*\(([^)]*)\)/g)) params(m[1]!);
  for (const m of script.matchAll(/\(([^)]*)\)\s*=>/g)) params(m[1]!);

  const assigned = new Set<string>();
  // `track => track.stop()` declares a callback parameter, not an assignment to track.
  for (const m of script.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*=[^=>]/g)) {
    assigned.add(m[1]!);
  }

  const globals = new Set([
    "location", "document", "window", "fetch", "JSON", "EventSource", "console",
    "setInterval", "setTimeout", "Promise", "Math", "Date", "Object", "Array",
  ]);
  const undeclared = [...assigned].filter((name) => !declared.has(name) && !globals.has(name));
  assert.deepEqual(undeclared, [], `undeclared identifiers assigned in the page script: ${undeclared.join(", ")}`);
});

/**
 * Drop string and template literals before scanning.
 *
 * Without this the scan reads inside them: `'?limit=' + n` looks like an
 * assignment to `limit`, and `<span class="who">` like one to `class`. The guard
 * is meant to catch a real undeclared variable (`source`, which blanked the pane),
 * so it has to look at code, not at text.
 */
function stripStrings(source: string): string {
  return source
    .replace(/`(?:\\.|[^`\\])*`/g, "``")
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""');
}

test("the page does not shadow the browser globals it uses", () => {
  // `let history = []` looked harmless and broke the drawer: a top-level `let`
  // shadows `window.history` for the whole global scope, so `pushState` "was not a
  // function" and the back gesture had no entry to undo.
  const script = stripStrings(scriptOf(WEB_PAGE));
  for (const name of ["history", "location", "document", "navigator", "fetch"]) {
    assert.ok(
      !new RegExp(`\\b(?:let|const|var)\\s+${name}\\b`).test(script),
      `the page must not declare ${name}: it shadows the browser global`,
    );
  }
});

test("the page declares the state its handlers use", () => {
  // Named explicitly: these four were all missing, and each is load-bearing.
  const script = scriptOf(WEB_PAGE);
  for (const name of ["current", "source", "log", "tool"]) {
    assert.match(script, new RegExp(`(?:let|const|var)\\s+${name}\\b`), `${name} must be declared`);
  }
});
