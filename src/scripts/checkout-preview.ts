/** Built-checkout WebUI, with private scratch state and no model/Chat adapters. Run from an app directory. */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

async function main(): Promise<void> {
  const port = Number(process.env.PORT);
  const prefix = process.env.APP_BASE_PATH ?? "";
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^\/apps\/\d+\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(prefix)) {
    throw new Error("checkout preview requires manager-owned PORT and APP_BASE_PATH");
  }
  const state = path.resolve(".preview");
  const workspace = path.join(state, "workspace");
  const agent = path.join(state, "agent");
  const home = path.join(state, "home");
  for (const dir of [workspace, agent, home]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // This entrypoint also stays isolated when invoked directly, outside the app manager.
  // Set these before importing the SDK; never load a checkout/deployment .env or live auth.
  for (const key of Object.keys(process.env)) {
    if (!["PATH", "LANG", "LC_ALL", "TZ", "TMPDIR"].includes(key)) delete process.env[key];
  }
  Object.assign(process.env, { HOME: home, PI_CODING_AGENT_DIR: agent });
  process.chdir(workspace);

  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const { BridgeHost } = await import("../durable/host.js");
  const { inProcessSessionHost } = await import("../session-host/inprocess.js");
  const { handleWebRequest } = await import("../web/routes.js");
  const runtime = await ModelRuntime.create({ authPath: path.join(agent, "auth.json"), modelsPath: null,
    modelsStorePath: path.join(agent, "models-cache"), allowModelNetwork: false, refreshOnCreate: false });
  const host = await BridgeHost.open({ dbPath: path.join(state, "bridge.sqlite"), cwd: workspace, modelRuntime: runtime });
  const seam = inProcessSessionHost({ host, roots: [workspace] });
  const disabled = "Checkout preview: model submissions and compaction are disabled (no provider credentials).";
  seam.submit = async () => ({ error: disabled });
  seam.compact = async () => { throw new Error(disabled); };
  // Neither opening the model picker nor the quota panel should trigger provider discovery.
  seam.models = async () => [];
  seam.quota = async () => [];
  const model = { provider: "preview", modelId: "disabled" };
  try {
    for (const [name, label, origin] of [
      ["web:preview", "Preview · Web conversation", "webui"],
      ["spaces/preview/threads/chat", "Preview · Chat conversation", "gchat"],
      ["code-review/preview", "Preview · Review conversation", "review"],
    ] as const) {
      if (await seam.resolve(name)) continue;
      const conversation = await seam.create(name, { model });
      await seam.label(name, label);
      const submission = await seam.write(conversation.conversationId, {
        kind: "app.notice", data: { preview: true },
        model: [{ role: "user", content: `Synthetic ${origin} fixture for this checkout.`, timestamp: Date.now() }],
      });
      await host.recordOrigin(conversation.conversationId, submission, origin);
      await seam.write(conversation.conversationId, {
        kind: "app.notice", data: { preview: true },
        model: [{ role: "assistant", content: [{ type: "text", text: disabled + " Browsing, creation and rename use this app's persistent scratch database." }], timestamp: Date.now() }],
      });
    }
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://preview.invalid");
      if (url.pathname !== prefix && !url.pathname.startsWith(prefix + "/")) {
        res.writeHead(404).end("outside preview mount"); return;
      }
      const local = url.pathname.slice(prefix.length);
      if ((req.method === "GET" || req.method === "HEAD") && (local === "" || /^\/\d+$/.test(local))) {
        res.writeHead(308, { Location: url.pathname + "/" + url.search }).end(); return;
      }
      void handleWebRequest(req, res, url, { seam, model, mountPrefix: prefix, who: {} }).then((handled) => {
        if (!handled) res.writeHead(404).end("not found");
      }).catch((error: unknown) => {
        console.error(error);
        if (!res.headersSent) res.writeHead(500).end("preview request failed"); else res.destroy();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    let stopping = false;
    const stop = (): void => {
      if (stopping) return;
      stopping = true;
      server.closeAllConnections();
      server.close(() => void host.close().then(() => process.exit(0)));
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    console.log(`PREVIEW_READY ${prefix}/ (scratch state: ${state}; model submissions disabled)`);
  } catch (error) {
    await host.close();
    throw error;
  }
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
