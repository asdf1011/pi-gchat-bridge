/**
 * An adapter that announces itself and then dies at once.
 *
 * `FIXTURE_CRASH_AFTER_MS` is its lifetime after the marker; the interesting value is one under
 * `ADAPTER_SERVED_SETTLE_MS`. Its point is in `adapter-supervision.test.ts`.
 */
import { createHost, ipcLink } from "@earendil-works/chord";

import { linkSessionHost } from "../../src/session-host/link.js";

const crashAfterMs = Number(process.env.FIXTURE_CRASH_AFTER_MS ?? 50);

const client = createHost({
  self: "crash-adapter",
  name: "crash-adapter",
  kind: "client",
  upstream: {
    link: ipcLink(process as unknown as Parameters<typeof ipcLink>[0]),
    principal: "session-host",
  },
});
linkSessionHost({ host: client });

process.stdout.write("CRASH_ADAPTER_LISTENING 127.0.0.1:0\n");

// No `.unref()`: this timer is the whole point of the fixture, so it holds the process open.
setTimeout(() => process.exit(1), crashAfterMs);

// `supervisor.stop()` sends SIGTERM, and without a handler this fixture would ignore it and outlive
// the test that started it -- which is how children leaked between tests here.
process.on("SIGTERM", () => process.exit(0));
