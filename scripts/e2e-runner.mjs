// Invoked only in the isolated tree staged by //:web-page-e2e.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { chromium } from '@playwright/test';
import { startPageServer } from './e2e-page-server.mjs';

if (!process.env.PLAYWRIGHT_BROWSERS_PATH || !process.env.E2E_OUTPUTS) {
  throw new Error('Use bazel test //:web-page-e2e: browser and output paths must be declared.');
}
// Launch selects the pinned headless shell; executablePath() names full Chromium instead.
let version;
try {
  const browser = await chromium.launch({ timeout: 15_000 });
  version = browser.version();
  await browser.close();
} catch (error) {
  throw new Error('Declared lock-matched Chromium failed preflight. Provision @chromium and host libraries as documented in docs/browser-tests.md; no user-cache fallback or test-time download is allowed.', { cause: error });
}
fs.mkdirSync(process.env.E2E_OUTPUTS, { recursive: true });
const started = performance.now();
const server = await startPageServer();
const baseURL = `http://127.0.0.1:${server.address().port}`;
console.log(`Isolated browser fixture: ${baseURL}; Chromium ${version}: ${process.env.PLAYWRIGHT_BROWSERS_PATH}`);
const args = ['node_modules/@playwright/test/cli.js', 'test', ...process.argv.slice(2)];
if (process.env.E2E_FILTER) args.push('--grep', process.env.E2E_FILTER);
const child = spawn(process.execPath, args, {
  stdio: 'inherit', detached: true,
  env: { ...process.env, E2E_BASE_URL: baseURL, BRIDGE_WEB_DEV: '0' },
});
let killing;
function stop() {
  if (killing) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch { /* Already exited. */ }
  killing = setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ }
  }, 5000);
  killing.unref();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
// Bounded below Bazel's long timeout so cleanup and diagnostics can finish.
const deadline = setTimeout(stop, 12 * 60_000);
let code;
try {
  code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (status) => resolve(status ?? 1));
  });
} finally {
  if (killing) code = 1;
  clearTimeout(deadline);
  clearTimeout(killing);
  try {
    // The CLI can exit on TERM before its workers do. Do not cancel escalation and
    // mistake the leader's exit for the whole process group's completion.
    if (child.pid) {
      try {
        process.kill(-child.pid, 'SIGTERM');
        await new Promise(resolve => setTimeout(resolve, 5000));
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  console.log(`Browser suite elapsed: ${((performance.now() - started) / 1000).toFixed(1)}s; exit: ${code ?? 1}`);
}
process.exitCode = code ?? 1;
