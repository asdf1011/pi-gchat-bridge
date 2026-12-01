/**
 * The one tool an agent has for the artifact list itself: naming a file, or disowning one.
 *
 * The list is inferred twice over — a `write`/`edit` tool call names a path, and the
 * end-of-turn walk catches what `bash` changed — and an inference can be wrong in both
 * directions. A screenshot copied into place by a command the walk skipped is the case
 * that prompted this: the file is there, the agent knows the path, and nothing in the
 * derived list will ever name it. The other direction is just as real: a log the turn
 * generated, a scratch file, something written outside the roots by mistake and now
 * listed because a walk saw it.
 *
 * So the model gets to say so. This tool is *not* what makes the list work — it is the
 * answer when the automatic path does not, which is why the description tells the model
 * to reach for it when a file it wrote is missing from the drawer, rather than to call it
 * for every file it writes.
 *
 * Removal is a decision, not a snapshot: a removed path stays out even if a later turn
 * writes it again, because "this does not belong here" is about the file's place in the
 * list rather than about one version of its contents.
 *
 * What this cannot do is publish anything. The path is checked against the artifact roots
 * on the way in (and against the other conversations' directories), so this adds a file
 * that is *already in a directory this conversation may serve*; it does not widen what
 * may be served.
 */
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";

/** What the tool needs from the host: one write, scoped to a conversation. */
export interface ArtifactListTarget {
  setArtifactOverride(
    conversationId: number,
    action: "add" | "remove",
    path: string,
  ): Promise<{ ok: true; path: string } | { ok: false; error: string }>;
}

export function createArtifactListTools(target: ArtifactListTarget) {
  return defineExtension({
    name: "artifact-list-tools",
    tools: [
      defineTool({
        name: "artifact_list",
        description:
          "Add a file to this conversation's artifacts, or remove one. Use it when a file you wrote is " +
          "missing from the artifacts drawer and you know its path — a file copied by a shell command is the " +
          "usual case — or when something that should not be there is listed. Do not call it for every file " +
          "you write: writes and edits are listed automatically. The path must be absolute, inside a directory " +
          "this conversation may serve, and the file must exist when adding.",
        parameters: Type.Object({
          action: Type.Union([Type.Literal("add"), Type.Literal("remove")], {
            description: "`add` puts the file in the list, `remove` takes it out.",
          }),
          path: Type.String({ description: "Absolute path of the file, e.g. `/workspace/notes/plan.md`." }),
        }),
        // A file list either has the path or does not; a replayed call lands the same
        // answer, so this is safe to rerun.
        replay: "safe",
        async execute(args, api) {
          const say = (text: string, isError = false) => ({
            output: [{ type: "text" as const, text }],
            ...(isError ? { isError: true } : {}),
          });
          const result = await target.setArtifactOverride(
            api.conversationId as unknown as number,
            args.action,
            args.path,
          );
          if ("error" in result) {
            return say(`Could not ${args.action} ${args.path}: ${result.error}`, true);
          }
          return say(
            args.action === "add"
              ? `Added ${result.path} to this conversation's artifacts. It is in the drawer now.`
              : `Removed ${result.path} from this conversation's artifacts. It stays out until it is added back.`,
          );
        },
      }),
    ],
  });
}
