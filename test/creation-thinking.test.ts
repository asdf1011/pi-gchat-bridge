/** Stored thinking levels across creation, model changes, binding and legacy adoption. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AgentDoc,
  configure,
  Harness,
  MemoryStorage,
  createRegistry,
  type AgentState,
  type ConversationId,
} from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import type { Model } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { BindingsDoc } from "../src/durable/bindings-doc.js";
import { BridgeHost, type BridgeHostOptions } from "../src/durable/host.js";
import type { ThinkingLevelName } from "../src/constants.js";

const model = (id: string, extra: Partial<Model<any>> = {}): Model<any> =>
  ({
    provider: id.split("/")[0]!,
    id: id.split("/")[1]!,
    name: id,
    api: "openai-completions",
    baseUrl: "https://example.invalid",
    reasoning: true,
    input: ["text"],
    contextWindow: 1000,
    maxTokens: 100,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...extra,
  }) as Model<any>;

/** Three models that between them cover "any level", "no reasoning at all" and "not medium". */
function modelRuntime(): ModelRuntime {
  const models: Record<string, Model<any>> = {
    "deepseek/flash": model("deepseek/flash"),
    "llama-local/small": model("llama-local/small", { reasoning: false }),
    "deepseek/flash-nothinking": model("deepseek/flash-nothinking", {
      thinkingLevelMap: { minimal: null, low: null, medium: null },
    }),
  };
  return {
    getModel: (provider: string, id: string) => models[`${provider}/${id}`],
    getAllAvailable: async () => Object.values(models),
  } as unknown as ModelRuntime;
}

/** A host built the way the tests build one: fields assigned, no database, no lock. */
async function setup(
  defaultThinkingLevel?: ThinkingLevelName,
  readDefault: BridgeHostOptions["defaultThinkingLevel"] = () => defaultThinkingLevel,
): Promise<BridgeHost> {
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  const host = Object.create(BridgeHost.prototype) as BridgeHost;
  Object.assign(host, {
    harness,
    context: BACKGROUND_CONTEXT,
    modelRuntime: modelRuntime(),
    cwd: "/tmp",
    defaultThinkingLevel: readDefault,
    pending: new Map(),
  });
  return host;
}

/** Write a stored choice, or clear it with null to simulate a legacy conversation. */
async function setLevel(
  host: BridgeHost,
  conversationId: number,
  level: AgentState["thinkingLevel"] | null,
): Promise<void> {
  await host.harness.commit(
    (tx) => configure(tx, conversationId as ConversationId, { thinkingLevel: level }),
    BACKGROUND_CONTEXT,
  );
}

/** Make a conversation look like one created before the rule: no level anywhere. */
async function forgetLevel(host: BridgeHost, chatKey: string, conversationId: number): Promise<void> {
  await setLevel(host, conversationId, null);
  await host.harness.commit(async (tx) => {
    const doc = await tx.doc(BindingsDoc);
    const current = doc.byChatKey[chatKey];
    if (current === undefined) return;
    const { thinking: _thinking, ...rest } = current;
    doc.byChatKey[chatKey] = rest;
  }, BACKGROUND_CONTEXT);
}

/** The level the store holds for a conversation: the state a run reads, not the binding. */
async function storedLevel(host: BridgeHost, conversationId: number): Promise<string | undefined> {
  return host.harness.commit(async (tx) => {
    const doc = await tx.doc(AgentDoc, conversationId as ConversationId);
    return doc.thinkingLevel;
  }, BACKGROUND_CONTEXT);
}

test("a conversation created without a level gets the deployment's default", async () => {
  const host = await setup("high");
  const binding = await host.createNamed("code-reviewer", {
    model: { provider: "deepseek", modelId: "flash" },
  });
  assert.equal(binding.thinking, "high");
  assert.equal(await storedLevel(host, binding.conversationId), "high");
});

test("with no deployment default either, it is pi's own level rather than off", async () => {
  const host = await setup();
  const binding = await host.createNamed("cron-email", {
    model: { provider: "deepseek", modelId: "flash" },
  });
  assert.equal(await storedLevel(host, binding.conversationId), "medium");
});

test("the default is clamped to a level the model has", async () => {
  const host = await setup("medium");
  // A model that does not reason cannot think: the only thing it can honestly be given is off.
  const noReasoning = await host.createNamed("llama", {
    model: { provider: "llama-local", modelId: "small" },
  });
  assert.equal(await storedLevel(host, noReasoning.conversationId), "off");
  // One that nulls out `medium` gets the nearest level above it, which is what /model does.
  const noMedium = await host.createNamed("flash-nothinking", {
    model: { provider: "deepseek", modelId: "flash-nothinking" },
  });
  assert.equal(await storedLevel(host, noMedium.conversationId), "high");
});

test("a supported level the creator asked for is preserved", async () => {
  const host = await setup("high");
  const binding = await host.createNamed("asked", {
    model: { provider: "deepseek", modelId: "flash" },
    thinkingLevel: "low",
  });
  assert.equal(await storedLevel(host, binding.conversationId), "low");
});

test("a level asked for by /model is clamped to the model it runs on", async () => {
  const host = await setup("high");
  const binding = await host.createNamed("switching", {
    model: { provider: "deepseek", modelId: "flash" },
  });
  const applied = await host.setModel("switching", {
    provider: "llama-local",
    modelId: "small",
    thinkingLevel: "high",
  });
  // The adapters clamp to preview a choice; the host clamps to decide it, so the store cannot
  // claim a level the model does not have even when a caller skips that preview.
  assert.equal(applied.thinkingLevel, "off");
  assert.equal(await storedLevel(host, binding.conversationId), "off");
  assert.equal((await host.bindingFor("switching"))?.thinking, "off");
});

test("a string that is not a level means keep current, not a level to store", async () => {
  const host = await setup("high");
  const binding = await host.createNamed("typed-junk", {
    model: { provider: "deepseek", modelId: "flash" },
  });
  // `keep` is the sentinel a form can carry; the seam's level is a plain string, so it can reach
  // the host, and storing it would put "keep" in the agent document.
  const applied = await host.setModel("typed-junk", {
    provider: "llama-local",
    modelId: "small",
    thinkingLevel: "keep",
  });
  assert.equal(applied.thinkingLevel, "off");
  assert.equal(await storedLevel(host, binding.conversationId), "off");
});

test("a model switch that keeps the current level clamps it for the new model", async () => {
  const host = await setup("high");
  const binding = await host.createNamed("keeping", {
    model: { provider: "deepseek", modelId: "flash" },
  });
  // "Keep current" arrives as no level at all: the conversation was on high, and high is not a
  // level the model it is moving to can run.
  const applied = await host.setModel("keeping", { provider: "llama-local", modelId: "small" });
  assert.equal(applied.thinkingLevel, "off");
  assert.equal(await storedLevel(host, binding.conversationId), "off");
});

test("bind copies the level the conversation has, or the default when it has none", async () => {
  const host = await setup("high");
  const chosen = await host.createNamed("chosen", {
    model: { provider: "deepseek", modelId: "flash" },
    thinkingLevel: "low",
  });
  const legacy = await host.createNamed("legacy", { model: { provider: "deepseek", modelId: "flash" } });
  // A conversation from before the rule: its agent stores no level at all, which pi-durable
  // resolves to `off` — not a level anyone picked, so the binding takes the deployment default.
  await setLevel(host, legacy.conversationId, null);

  assert.equal((await host.bind("resumed-chosen", chosen.conversationId))?.thinking, "low");
  assert.equal((await host.bind("resumed-legacy", legacy.conversationId))?.thinking, "high");
  assert.equal(await storedLevel(host, legacy.conversationId), "high");
  assert.equal((await host.bindingFor("legacy"))?.thinking, "high");
  assert.equal(await storedLevel(host, chosen.conversationId), "low");
});

test("a conversation from before the rule is adopted, one that chose off is left alone", async () => {
  const host = await setup("high");
  const legacy = await host.createNamed("code-reviewer-old", {
    model: { provider: "deepseek", modelId: "flash" },
  });
  const chosen = await host.createNamed("chose-off", {
    model: { provider: "deepseek", modelId: "flash" },
  });
  // What a conversation created before the fix looks like: no level in the stored agent at
  // all, which pi-durable runs as off.
  await forgetLevel(host, "code-reviewer-old", legacy.conversationId);
  await setLevel(host, chosen.conversationId, "off");

  assert.equal(await host.adoptDefaultThinkingLevel(), 1);
  assert.equal(await storedLevel(host, legacy.conversationId), "high");
  assert.equal((await host.bindingFor("code-reviewer-old"))?.thinking, "high");
  // Chosen, not accidental: a `/model … off` survives the pass.
  assert.equal(await storedLevel(host, chosen.conversationId), "off");
  // And a second start has nothing left to do.
  assert.equal(await host.adoptDefaultThinkingLevel(), 0);
});


test("explicit creation levels are clamped, including on non-reasoning models", async () => {
  const host = await setup("high");
  for (const [provider, modelId, requested, expected] of [
    ["llama-local", "small", "high", "off"],
    ["deepseek", "flash-nothinking", "medium", "high"],
    ["deepseek", "flash", "off", "off"],
  ] as const) {
    const binding = await host.createNamed(modelId, { model: { provider, modelId }, thinkingLevel: requested });
    assert.equal(binding.thinking, expected);
    assert.equal(await storedLevel(host, binding.conversationId), expected);
  }
});

test("new conversations read current defaults without changing existing choices", async () => {
  let level: ThinkingLevelName = "low";
  const host = await setup(undefined, () => level);
  const agent = { model: { provider: "deepseek", modelId: "flash" } };
  const first = await host.conversationFor("first", agent);
  level = "high";
  const second = await host.conversationFor("second", agent);
  assert.equal(await storedLevel(host, second.binding.conversationId), "high");
  const existing = await host.conversationFor("first", agent);
  assert.equal(existing.binding.conversationId, first.binding.conversationId);
  assert.equal(await storedLevel(host, existing.binding.conversationId), "low");
});

test("an explicit off default is preserved and an unknown model retains the requested level", async () => {
  const host = await setup("off");
  const off = await host.createNamed("off", { model: { provider: "deepseek", modelId: "flash" } });
  const unknown = await host.createNamed("unknown", {
    model: { provider: "custom", modelId: "unregistered" }, thinkingLevel: "high",
  });
  assert.equal(await storedLevel(host, off.conversationId), "off");
  assert.equal(await storedLevel(host, unknown.conversationId), "high");
});

test("keep current reads the agent, not a stale binding, and updates every alias", async () => {
  const host = await setup("high");
  const binding = await host.createNamed("original", { model: { provider: "deepseek", modelId: "flash" } });
  await host.bind("alias", binding.conversationId);
  // Simulate an old or out-of-band configuration with stale binding metadata.
  await setLevel(host, binding.conversationId, "low");
  const result = await host.setModel("alias", { provider: "deepseek", modelId: "flash" });
  assert.equal(result.thinkingLevel, "low");
  assert.equal((await host.bindingFor("original"))?.thinking, "low");
  await host.setModel("original", { provider: "llama-local", modelId: "small" });
  assert.equal((await host.bindingFor("alias"))?.model, "llama-local/small");
  assert.equal((await host.bindingFor("alias"))?.thinking, "off");
  assert.equal(await storedLevel(host, binding.conversationId), "off");
});

test("switching a legacy conversation resolves and stores its missing level", async () => {
  const host = await setup("high");
  const binding = await host.createNamed("legacy", { model: { provider: "deepseek", modelId: "flash" } });
  await forgetLevel(host, "legacy", binding.conversationId);
  const result = await host.setModel("legacy", { provider: "deepseek", modelId: "flash" });
  assert.equal(result.thinkingLevel, "high");
  assert.equal(await storedLevel(host, binding.conversationId), "high");
});

test("adoption deduplicates aliases, clamps defaults, and skips dangling bindings", async () => {
  const host = await setup("medium");
  const binding = await host.createNamed("legacy", {
    model: { provider: "deepseek", modelId: "flash-nothinking" },
  });
  await host.bind("alias", binding.conversationId);
  await forgetLevel(host, "legacy", binding.conversationId);
  await host.harness.commit(async (tx) => {
    const doc = await tx.doc(BindingsDoc);
    delete doc.byChatKey.alias!.thinking;
    doc.byChatKey.dangling = { conversationId: 999999, model: "deepseek/flash", createdAt: 0 };
  }, BACKGROUND_CONTEXT);
  assert.equal(await host.adoptDefaultThinkingLevel(), 1);
  assert.equal(await storedLevel(host, binding.conversationId), "high");
  assert.equal((await host.bindingFor("legacy"))?.thinking, "high");
  assert.equal((await host.bindingFor("alias"))?.thinking, "high");
  assert.equal((await host.bindingFor("dangling"))?.thinking, undefined);
  assert.equal(await host.adoptDefaultThinkingLevel(), 0);
});
