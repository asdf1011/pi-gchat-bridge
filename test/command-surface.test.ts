import test from "node:test";
import assert from "node:assert/strict";

import { runCommand } from "../src/commands/command-surface.js";
import type { ModelInfo, SessionHost } from "../src/session-host/api.js";

/**
 * The command surface, driven without a surface.
 *
 * These assert *shapes*, which is the whole claim of the design: a command answers with text, a list,
 * a choice or a form, and every surface renders those four. So the tests care that `/model` with no
 * arguments is a form carrying both the model and the thinking level — not that it is a card, or a
 * sentence, or a panel.
 */

const models: ModelInfo[] = [
  { provider: "deepseek", id: "deepseek-chat", label: "deepseek-chat", thinkingLevels: ["off", "low", "medium"] },
  { provider: "anthropic", id: "claude-sonnet-4", label: "Claude Sonnet 4", thinkingLevels: ["off", "low", "high"] },
];

interface Fake {
  seam: SessionHost;
  calls: { setModel: unknown[]; bind: unknown[]; create: unknown[]; label: unknown[]; compact: unknown[]; abort: number };
}

function fakeSeam(overrides: Partial<Record<keyof SessionHost, unknown>> = {}): Fake {
  const calls: Fake["calls"] = { setModel: [], bind: [], create: [], label: [], compact: [], abort: 0 };
  const seam = {
    state: async () => ({
      conversationId: 7,
      model: "deepseek/deepseek-chat",
      provider: "deepseek",
      modelId: "deepseek-chat",
      thinkingLevel: "medium",
      usage: { input: 1200, output: 340, cacheRead: 0, cacheWrite: 0, total: 1540, cost: 0.0123 },
      entries: 42,
    }),
    models: async () => models,
    list: async () => [
      { conversationId: 7, name: "web:here", label: "this one", model: "deepseek/deepseek-chat", createdAt: 1, lastActivityAt: 2 },
      { conversationId: 9, name: "web:there", preview: "hello there", model: "anthropic/claude-sonnet-4", createdAt: 1, lastActivityAt: 3 },
    ],
    setModel: async (...args: unknown[]) => {
      calls.setModel.push(args);
      return { model: "anthropic/claude-sonnet-4", thinkingLevel: "high" };
    },
    bind: async (...args: unknown[]) => {
      calls.bind.push(args);
      return { conversationId: 9, name: "web:here", model: "anthropic/claude-sonnet-4", createdAt: 1 };
    },
    create: async (...args: unknown[]) => {
      calls.create.push(args);
      return { conversationId: 12, name: "web:here", model: "deepseek/deepseek-chat", createdAt: 1 };
    },
    // `busy` is where "is something running" comes from: `/abort` asks it, because `abort` itself is
    // idempotent and only reports whether the conversation exists.
    busy: async () => false,
    snapshot: async () => ({ liveText: "", busy: false, lastAssistantText: "", tools: [] }),
    quota: async () => [
      { provider: "deepseek", models: ["flash"], paid: true, queried: true, available: true, balance: "12.40 CNY", topUpUrl: "https://platform.deepseek.com/top_up" },
      { provider: "local", models: ["tiny"], paid: false, queried: false, note: "no quota API" },
    ],
    // No recorded provider failures in the base fake: the happy path is what most commands
    // assume, and the failures branch has its own test below.
    modelFailures: async () => [],
    label: async (...args: unknown[]) => {
      calls.label.push(args);
      return true;
    },
    compact: async (...args: unknown[]) => {
      calls.compact.push(args);
    },
    abort: async () => {
      calls.abort += 1;
      return true;
    },
    ...overrides,
  } as unknown as SessionHost;
  return { seam, calls };
}

const subject = { conversationId: 7, name: "web:here" };

test("/help is a list of commands, each one clickable", async () => {
  const { seam } = fakeSeam();
  const response = await runCommand(seam, subject, { text: "/help" });
  assert.equal(response.kind, "list");
  assert.ok(response.kind === "list");
  const labels = response.rows.map((row) => row.label);
  assert.ok(labels.includes("/status"), labels.join(", "));
  // Every row carries the command it runs, so a surface renders one button per command and needs to
  // know none of their names.
  assert.ok(response.rows.every((row) => typeof row.command === "string" && row.command.startsWith("/")));
});

test("/status is text, and says the things a status is for", async () => {
  const { seam } = fakeSeam();
  const response = await runCommand(seam, subject, { text: "/status" });
  assert.equal(response.kind, "text");
  assert.ok(response.kind === "text");
  assert.match(response.text, /deepseek\/deepseek-chat/);
  assert.match(response.text, /thinking medium/);
  assert.match(response.text, /Messages: 42/);
  assert.match(response.text, /Cost: \$0\.01/);
});

test("/model with no arguments is one form with both choices", async () => {
  // The design decision, in a test: model and thinking level are one decision asked once. Two
  // questions in sequence is a state machine in every surface, and the second depends on the first.
  const { seam } = fakeSeam();
  const response = await runCommand(seam, subject, { text: "/model" });
  assert.equal(response.kind, "form");
  assert.ok(response.kind === "form");
  assert.equal(response.command, "/model");
  const byId = new Map(response.fields.map((field) => [field.id, field]));
  assert.deepEqual([...byId.keys()], ["model", "thinking"]);

  const modelField = byId.get("model")!;
  assert.equal(modelField.kind, "select");
  assert.equal(modelField.value, "deepseek/deepseek-chat", "the current model is the selected one");
  assert.deepEqual(
    modelField.options?.map((option) => option.id),
    ["deepseek/deepseek-chat", "anthropic/claude-sonnet-4"],
  );

  const thinkingField = byId.get("thinking")!;
  // The current model's levels, not the union: changing the model re-asks the command (see `requery`
  // below), so the second question is answered for the model actually chosen.
  assert.deepEqual(thinkingField.options?.map((option) => option.id), ["off", "low", "medium"]);
  assert.equal(thinkingField.value, "medium");
  assert.equal(modelField.requery, true, "changing the model asks again");
});

test("submitting the form applies both answers in one call", async () => {
  const { seam, calls } = fakeSeam();
  const response = await runCommand(seam, subject, {
    text: "/model",
    values: { model: "anthropic/claude-sonnet-4", thinking: "high" },
  });
  assert.equal(response.kind, "text");
  assert.deepEqual(calls.setModel[0], [
    "web:here",
    { provider: "anthropic", modelId: "claude-sonnet-4", thinkingLevel: "high" },
  ]);
  assert.match(response.kind === "text" ? response.text : "", /claude-sonnet-4.*thinking high/);
});

test("a level the model does not have is asked for as given, and the answer reports what took effect", async () => {
  // A dropdown offered "high"; deepseek-chat tops out at "medium". This used to be *refused* here while
  // Chat clamped the same request — two answers to one question from the surface that knows least. The
  // host clamps now, so the surface's job is the request; this fixture answers with the clamped level a
  // host would, so the message is tested against a real answer rather than a prediction.
  const { seam, calls } = fakeSeam({
    setModel: async (...args: unknown[]) => {
      calls.setModel.push(args);
      return { model: "deepseek/deepseek-chat", thinkingLevel: "medium" };
    },
  });
  const response = await runCommand(seam, subject, {
    text: "/model",
    values: { model: "deepseek/deepseek-chat", thinking: "high" },
  });
  assert.equal(response.kind, "text");
  const text = response.kind === "text" ? response.text : "";
  assert.deepEqual(
    (calls.setModel[0] as unknown[])[1],
    { provider: "deepseek", modelId: "deepseek-chat", thinkingLevel: "high" },
    "what was asked for is what is sent — the host is what clamps it",
  );
  assert.match(text, /thinking medium/);
  assert.match(text, /"high" is not one of off, low, medium, so it was clamped/);
});

test("a typed model name is matched, and an ambiguous or unknown one gets a clickable list", async () => {
  const { seam, calls } = fakeSeam();
  await runCommand(seam, subject, { text: "/model claude-sonnet-4" });
  assert.deepEqual(
    (calls.setModel[0] as unknown[])[1],
    { provider: "anthropic", modelId: "claude-sonnet-4" },
    "a bare id is enough when only one model has it",
  );

  const unknown = await runCommand(seam, subject, { text: "/model gpt-9" });
  assert.equal(unknown.kind, "list");
  assert.ok(unknown.kind === "list");
  assert.match(unknown.title ?? "", /gpt-9/);
  assert.ok(unknown.rows.every((row) => row.command?.startsWith("/model ")));
});

test("/sessions lists conversations, marks this one, and each row resumes its own", async () => {
  const { seam } = fakeSeam();
  const response = await runCommand(seam, subject, { text: "/sessions" });
  assert.equal(response.kind, "list");
  assert.ok(response.kind === "list");
  assert.equal(response.rows.length, 2);
  // What each row is *about*; the surface decides whether that means "navigate" or "/resume".
  assert.deepEqual(
    response.rows.map((row) => row.conversationId),
    [7, 9],
  );
  assert.deepEqual(
    response.rows.map((row) => row.command),
    [undefined, undefined],
    "the row does not dictate the verb",
  );
  assert.equal(response.rows[0]!.current, true, "the conversation being read is marked");
  assert.match(response.rows[1]!.label, /hello there/, "an unnamed conversation shows what it started with");
});

test("/resume binds by name and says where it went", async () => {
  const { seam, calls } = fakeSeam();
  const response = await runCommand(seam, { ...subject, surface: "gchat" }, { text: "/resume 9" });
  assert.deepEqual(calls.bind[0], ["web:here", 9]);
  assert.equal(response.kind === "text" ? response.goto : undefined, 9, "the surface is told where to go");
});

test("/new starts a conversation on the model already in use", async () => {
  const { seam, calls } = fakeSeam();
  const response = await runCommand(seam, subject, { text: "/new" });
  assert.deepEqual(calls.create[0], [
    "web:here",
    { model: { provider: "deepseek", modelId: "deepseek-chat" }, thinkingLevel: "medium" },
  ]);
  assert.equal(response.kind === "text" ? response.goto : undefined, 12);
});

test("the small commands answer in text and actually call the host", async () => {
  const { seam, calls } = fakeSeam();
  assert.match((await runCommand(seam, subject, { text: "/name research notes" })).kind, /^text$/);
  assert.deepEqual(calls.label[0], ["web:here", "research notes"]);

  await runCommand(seam, subject, { text: "/compact keep the decisions" });
  assert.deepEqual(calls.compact[0], [7, "keep the decisions"]);

  const idle = await runCommand(seam, subject, { text: "/abort" });
  assert.equal(idle.kind === "text" ? idle.text : "", "Nothing was running.");
  assert.equal(calls.abort, 0, "and nothing was stopped, because nothing was running");

  const { seam: busySeam, calls: busyCalls } = fakeSeam({ busy: async () => true });
  const busy = await runCommand(busySeam, subject, { text: "/abort" });
  assert.equal(busy.kind === "text" ? busy.text : "", "Stopped.");
  assert.equal(busyCalls.abort, 1);
});

test("an unknown command is a list of the real ones, not an error", async () => {
  const { seam } = fakeSeam();
  const response = await runCommand(seam, subject, { text: "/frobnicate" });
  assert.equal(response.kind, "list");
  assert.ok(response.kind === "list");
  assert.match(response.title ?? "", /No command called \/frobnicate/);
  assert.ok(response.rows.some((row) => row.label === "/status"));
});

test("an empty line is help, because a surface may submit one", async () => {
  const { seam } = fakeSeam();
  const response = await runCommand(seam, subject, { text: "   " });
  assert.equal(response.kind, "list");
});

test("/quota is a list of providers, with what each one has left", async () => {
  // The command existed in Chat and not here, which is how a command set drifts: one surface grows a
  // command and the others quietly do not have it. The check itself is the seam's, since it reads
  // `models.json` and calls the providers.
  const { seam } = fakeSeam();
  const response = await runCommand(seam, subject, { text: "/quota" });
  assert.equal(response.kind, "list");
  assert.ok(response.kind === "list");
  assert.deepEqual(
    response.rows.map((row) => row.label),
    ["deepseek (paid)", "local (free)"],
  );
  assert.match(response.rows[0]!.detail ?? "", /12\.40 CNY/);
  assert.match(response.rows[0]!.detail ?? "", /top_up/, "a paid provider says where to add credit");
  assert.match(response.rows[1]!.detail ?? "", /no quota API/, "and an unqueried one says why");
});

test("/quota says when the last turn on a provider failed", async () => {
  // The outage this came from: every turn died on a 402, and /quota showed a healthy
  // balance because the probe and the turn were asking different things — the probe
  // reached the provider, the turn did not get through. The recorded failure is what
  // explains the failure the user actually just experienced.
  const { seam } = fakeSeam({
    modelFailures: async () => [
      {
        provider: "deepseek",
        kind: "balance",
        action: "top_up",
        summary: "Insufficient Balance",
        persistent: true,
        at: 1,
        reason: "model_error",
      },
    ],
  });
  const response = await runCommand(seam, subject, { text: "/quota" });
  assert.equal(response.kind, "list");
  assert.ok(response.kind === "list");
  assert.match(response.rows[0]!.detail ?? "", /last turn failed: Insufficient Balance/);
  // A provider with no recorded failure says nothing about one.
  assert.doesNotMatch(response.rows[1]!.detail ?? "", /last turn failed/);
});

test("a preview re-asks the form for another model's levels, and applies nothing", async () => {
  // What a surface sends when the model dropdown changes. Without it the thinking select would have to
  // offer every level any model has, and refuse the impossible ones only on submit.
  const { seam, calls } = fakeSeam();
  const response = await runCommand(seam, subject, {
    text: "/model",
    values: { model: "anthropic/claude-sonnet-4", thinking: "medium" },
    preview: true,
  });
  assert.equal(response.kind, "form");
  assert.ok(response.kind === "form");
  const thinking = response.fields.find((field) => field.id === "thinking")!;
  assert.deepEqual(thinking.options?.map((option) => option.id), ["off", "low", "high"]);
  // "medium" is not a level that model has, so the form shows one it does — and does not apply it.
  assert.equal(thinking.value, "off");
  assert.equal(calls.setModel.length, 0, "a preview changes nothing");
});

test("a preview for a model that does not exist is the same list as typing it", async () => {
  const { seam } = fakeSeam();
  const response = await runCommand(seam, subject, { text: "/model", values: { model: "gpt-9" }, preview: true });
  assert.equal(response.kind, "list");
});

test("/resume is withheld from a surface that opens conversations by id", async () => {
  // Chat binds a conversation to a thread, so pointing that binding at another one is a real
  // operation. The web pane addresses conversations by id: resuming would leave a second name on the
  // same conversation — a duplicate row in the index, not a resume.
  const { seam, calls } = fakeSeam();
  const help = await runCommand(seam, { ...subject, surface: "webui" }, { text: "/help" });
  assert.ok(help.kind === "list");
  assert.ok(!help.rows.some((row) => row.label.startsWith("/resume")), "not offered");
  assert.ok(help.rows.some((row) => row.label === "/sessions"), "but the list of conversations still is");

  const refused = await runCommand(seam, { ...subject, surface: "webui" }, { text: "/resume 9" });
  assert.equal(refused.kind, "text");
  assert.match(refused.kind === "text" ? refused.text : "", /nothing to resume/);
  assert.equal(calls.bind.length, 0, "and nothing was bound");

  // The same list on Chat still has it.
  const chatHelp = await runCommand(seam, { ...subject, surface: "gchat" }, { text: "/help" });
  assert.ok(chatHelp.kind === "list");
  assert.ok(chatHelp.rows.some((row) => row.label.startsWith("/resume")));
});


test("/secret is offered where identity is known, and lists names only", async () => {
  // The store is one file and the allow-list is one list, so this is a per-person refusal rather than
  // a per-surface omission: a surface that can authenticate its reader can offer it.
  const stored: { name: string; value: string; addedBy: string }[] = [];
  const { seam } = fakeSeam({
    secrets: async () => stored.map((secret) => ({ name: secret.name, addedBy: secret.addedBy })),
    setSecret: async (name: string, value: string, addedBy: string) => {
      stored.push({ name, value, addedBy });
      return { ok: true as const };
    },
    removeSecret: async (name: string) => {
      const at = stored.findIndex((secret) => secret.name === name);
      if (at === -1) return false;
      stored.splice(at, 1);
      return true;
    },
  });
  const someone = { ...subject, surface: "webui", actor: "owner@example.com", secretAllowed: true };

  // `set NAME` asks for the value, in a field that is a secret — masked, never prefilled.
  const form = await runCommand(seam, someone, { text: "/secret set openai_api_key" });
  assert.equal(form.kind, "form");
  assert.ok(form.kind === "form");
  const value = form.fields.find((field) => field.id === "value")!;
  assert.equal(value.kind, "secret");
  assert.equal(value.value, undefined, "nothing is echoed back into the field");

  // Submitting stores it once, says so, and never repeats the value.
  const stored_ = await runCommand(seam, someone, {
    text: "/secret",
    values: { name: "OPENAI_API_KEY", value: "sk-do-not-print" },
  });
  assert.equal(stored_.kind, "text");
  assert.match(stored_.kind === "text" ? stored_.text : "", /Stored OPENAI_API_KEY/);
  assert.ok(!(stored_.kind === "text" ? stored_.text : "").includes("sk-do-not-print"), "the value is not shown");
  assert.deepEqual(stored, [{ name: "OPENAI_API_KEY", value: "sk-do-not-print", addedBy: "owner@example.com" }]);

  // Listing gives names, and one line saying values are not available at all.
  const list = await runCommand(seam, someone, { text: "/secret" });
  assert.ok(list.kind === "list");
  assert.ok(list.rows.some((row) => row.label === "OPENAI_API_KEY" && row.command === "/secret remove OPENAI_API_KEY"));
  assert.ok(list.rows.some((row) => /never shown/.test(row.label)), "and says so, rather than looking incomplete");

  const removed = await runCommand(seam, someone, { text: "/secret remove OPENAI_API_KEY" });
  assert.match(removed.kind === "text" ? removed.text : "", /Removed/);
});

test("a reader whose identity is unknown is refused, not trusted", async () => {
  const { seam, calls } = fakeSeam();
  const anonymous = { ...subject, surface: "webui" };
  const refused = await runCommand(seam, anonymous, { text: "/secret" });
  assert.equal(refused.kind, "text");
  assert.match(refused.kind === "text" ? refused.text : "", /not allowed/);
  assert.equal((calls as { setSecret?: unknown }).setSecret, undefined, "nothing reached the store");
});
