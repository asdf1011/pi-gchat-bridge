/**
 * Package-provided providers, and the promise that a broken package is not a
 * broken bridge.
 *
 * The interesting case — a real OAuth extension registering a real provider — is
 * verified by hand against an installed `pi-antigravity` (log line `[models]
 * provider antigravity from …`, then the models appear in `/model`). What can be
 * decided here is the part that must never regress: an agent directory with no
 * packages has to be silent and cheap, a package that registers a provider has
 * to reach the runtime, and a package that cannot be loaded has to cost itself
 * and nothing else, because this runs inside `BridgeHost.open()`.
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { registerPackageProviders } from "../src/durable/package-providers.js";

/** A ModelRuntime stand-in that records what it was handed. */
function fakeRuntime() {
  const registered: { provider: string; config: unknown }[] = [];
  let refreshed = 0;
  return {
    registered,
    refreshes: () => refreshed,
    registerProvider(provider: string, config: unknown) {
      registered.push({ provider, config });
    },
    async refresh() {
      refreshed++;
      return { aborted: false, errors: new Map() };
    },
  };
}

async function temporaryAgentDir(): Promise<{ dir: string; cwd: string; done: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "pkg-providers-"));
  const cwd = join(dir, "cwd");
  await mkdir(cwd, { recursive: true });
  return { dir, cwd, done: () => rm(dir, { recursive: true, force: true }) };
}

test("an agent directory with no packages registers nothing", async () => {
  const agent = await temporaryAgentDir();
  try {
    const runtime = fakeRuntime();
    const report = await registerPackageProviders(runtime as never, { cwd: agent.cwd, agentDir: agent.dir });
    assert.deepEqual(report.registered, []);
    assert.deepEqual(report.failures, []);
    assert.deepEqual(runtime.registered, []);
    assert.equal(runtime.refreshes(), 0);
  } finally {
    await agent.done();
  }
});

test("a provider registered by an installed extension reaches the runtime", async () => {
  const agent = await temporaryAgentDir();
  try {
    const extensions = join(agent.dir, "extensions");
    await mkdir(extensions, { recursive: true });
    await writeFile(
      join(extensions, "provider.js"),
      `export default function (pi) {
        pi.registerProvider("fake-provider", {
          name: "Fake Provider",
          baseUrl: "https://example.invalid",
          api: "openai-completions",
          apiKey: "sentinel",
          models: [{
            id: "fake-model",
            name: "Fake Model",
            api: "openai-completions",
            provider: "fake-provider",
            baseUrl: "https://example.invalid",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 1000,
            maxTokens: 100,
          }],
          streamSimple: () => { throw new Error("not called by this test"); },
        });
      }
      `,
    );
    const runtime = fakeRuntime();
    const report = await registerPackageProviders(runtime as never, { cwd: agent.cwd, agentDir: agent.dir });
    assert.deepEqual(report.registered, ["fake-provider"]);
    assert.deepEqual(report.failures, []);
    assert.deepEqual(
      runtime.registered.map((entry) => entry.provider),
      ["fake-provider"],
    );
    assert.equal(runtime.refreshes(), 1);
  } finally {
    await agent.done();
  }
});

test("an extension that fails to load is reported, not thrown", async () => {
  const agent = await temporaryAgentDir();
  try {
    const extensions = join(agent.dir, "extensions");
    await mkdir(extensions, { recursive: true });
    await writeFile(join(extensions, "broken.js"), `throw new Error("boom");\n`);
    const runtime = fakeRuntime();
    // The point is that this resolves at all: BridgeHost.open() has no handler
    // for a failure here, so a throw would mean a bridge that never starts.
    const report = await registerPackageProviders(runtime as never, { cwd: agent.cwd, agentDir: agent.dir });
    assert.deepEqual(runtime.registered, []);
    assert.equal(report.registered.length, 0);
    assert.equal(report.failures.length, 1);
    assert.match(report.failures[0]?.source ?? "", /broken\.js$/);
    assert.match(report.failures[0]?.error ?? "", /boom/);
  } finally {
    await agent.done();
  }
});

test("project-local extensions are not loaded from an untrusted cwd", async () => {
  const agent = await temporaryAgentDir();
  try {
    const projectExtensions = join(agent.cwd, ".pi", "extensions");
    await mkdir(projectExtensions, { recursive: true });
    await writeFile(
      join(projectExtensions, "provider.js"),
      `export default function (pi) { pi.registerProvider("project-provider", {}); }\n`,
    );
    const runtime = fakeRuntime();
    const report = await registerPackageProviders(runtime as never, { cwd: agent.cwd, agentDir: agent.dir });
    assert.deepEqual(report.registered, []);
    assert.deepEqual(runtime.registered, []);
  } finally {
    await agent.done();
  }
});
