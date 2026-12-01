/**
 * The artifact list's own tool: the answer when the inference missed.
 *
 * The behaviour worth pinning is what the tool *says* on each path, because that text is
 * what the model reads and acts on: a refusal has to name the reason (outside the roots,
 * another conversation's directory, no such file) and a success has to say where the file
 * went. The storage itself is `setArtifactOverride`, covered through `applyOverrides` in
 * `artifacts.test.ts`.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createArtifactListTools } from "../src/durable/extensions/artifact-list-tools.js";

type Tool = {
  name: string;
  execute(
    args: { action: "add" | "remove"; path: string },
    api: { conversationId: number },
  ): Promise<{ output: { type: "text"; text: string }[]; isError?: boolean }>;
};

function tool(target: Parameters<typeof createArtifactListTools>[0]): Tool {
  const found = (createArtifactListTools(target).tools ?? []).find((t) => t.name === "artifact_list");
  assert.ok(found, "the extension offers artifact_list");
  return found as unknown as Tool;
}

test("adding says where the file went, and the call is scoped to the conversation", async () => {
  const calls: [number, string, string][] = [];
  const t = tool({
    setArtifactOverride: async (conversationId, action, path) => {
      calls.push([conversationId, action, path]);
      return { ok: true, path };
    },
  });
  const result = await t.execute({ action: "add", path: "/workspace/x/shot.png" }, { conversationId: 7 });
  assert.deepEqual(calls, [[7, "add", "/workspace/x/shot.png"]]);
  assert.match(result.output[0]!.text, /Added \/workspace\/x\/shot\.png/);
  assert.equal(result.isError, undefined);
});

test("a refusal is an error result carrying the reason, not a silent nothing", async () => {
  const t = tool({
    setArtifactOverride: async () => ({ ok: false, error: "that file belongs to another conversation" }),
  });
  const result = await t.execute({ action: "add", path: "/workspace/artifacts/conversation/8/b.md" }, { conversationId: 7 });
  assert.equal(result.isError, true, "so the model sees a failure rather than a file that never appeared");
  assert.match(result.output[0]!.text, /another conversation/);
});

test("removing says it sticks", async () => {
  const t = tool({ setArtifactOverride: async (_c, _a, path) => ({ ok: true, path }) });
  const result = await t.execute({ action: "remove", path: "/workspace/x/log.txt" }, { conversationId: 7 });
  assert.match(result.output[0]!.text, /stays out until it is added back/);
});
