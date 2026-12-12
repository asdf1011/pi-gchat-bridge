import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

// The Bazel runner owns a private server on an OS-assigned port. It serves built routes
// and declared web assets; specs intercept API calls. No bridge or database is started.
const baseURL = process.env.E2E_BASE_URL;
const outputs = process.env.E2E_OUTPUTS;
if (!baseURL || !outputs) throw new Error("Run browser tests with bazel test //:web-page-e2e (or npm run test:e2e).");

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  forbidOnly: true,
  timeout: 30_000,
  expect: { timeout: 5_000 },
  workers: 1,
  fullyParallel: false,
  retries: 0,
  outputDir: path.join(outputs, "test-results"),
  reporter: [
    ["list"],
    ["json", { outputFile: path.join(outputs, "results.json") }],
    ["junit", { outputFile: path.join(outputs, "junit.xml") }],
  ],
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
    serviceWorkers: "block",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
