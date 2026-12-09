/**
 * An adapter that is silent, then links and announces itself -- in that order, because the order is
 * the point: a real adapter's `createHost` runs *after* its imports, so the parent's keepalive clock
 * starts against a child that cannot answer yet. `FIXTURE_BOOT_MS` is that silence;
 * `FIXTURE_CLOSE_LINK_MS` makes the child close its own side first and announce anyway.
 */
import http from "node:http";

import { createHost, ipcLink } from "@earendil-works/chord";

import { linkSessionHost } from "../../src/session-host/link.js";

const port = Number(process.env.FIXTURE_PORT ?? 0);
const bootMs = Number(process.env.FIXTURE_BOOT_MS ?? 0);

/** Silent for `bootMs`, which is what `node` + the import graph looks like from the parent. */
const booted = new Promise<void>((resolve) => {
  setTimeout(resolve, bootMs);
});

await booted;

// Held so the fixture can close its own side, which is what a child's `pingTimeout` does on a boot
// longer than its own limit.
const ownLink = ipcLink(process as unknown as Parameters<typeof ipcLink>[0]);
const client = createHost({
  self: "boot-adapter",
  name: "boot-adapter",
  kind: "client",
  upstream: {
    link: ownLink,
    principal: "session-host",
  },
});
const seam = linkSessionHost({ host: client });

const server = http.createServer((req, res) => {
  void (async () => {
    if (req.url === "/state") {
      const info = await seam.info();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ pid: process.pid, cwd: info.cwd }));
      return;
    }
    res.writeHead(404);
    res.end();
  })();
});

// `FIXTURE_CLOSE_LINK_MS` makes the child close its *own* side of the link and then announce itself
// anyway. That is the real path for it: both adapters pass `pingTimeout: LINK_PING_TIMEOUT_MS` on
// their upstream, so a boot longer than two minutes closes from the child's end first -- and the
// parent then sees a marker for a generation nobody can call.
const closeLinkMs = Number(process.env.FIXTURE_CLOSE_LINK_MS ?? 0);

server.listen(port, "127.0.0.1", () => {
  if (closeLinkMs > 0) {
    setTimeout(() => {
      ownLink.close("fixture: boot gave up");
      process.stdout.write(`BOOT_ADAPTER_LISTENING 127.0.0.1:${port}\n`);
    }, closeLinkMs).unref();
    return;
  }
  process.stdout.write(`BOOT_ADAPTER_LISTENING 127.0.0.1:${port}\n`);
});

process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
});
