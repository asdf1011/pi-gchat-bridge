import assert from "node:assert/strict";
import test from "node:test";
import { retryDelayMs } from "@earendil-works/pi-ai/utils/retry";

import { harnessSettings } from "../src/durable/settings.js";

/** Isolate the existing operator override; these tests do not run concurrently. */
function withRetryLimit(value: string | undefined, run: () => void) {
  const previous = process.env.BRIDGE_MODEL_MAX_RETRIES;
  try {
    if (value === undefined) delete process.env.BRIDGE_MODEL_MAX_RETRIES;
    else process.env.BRIDGE_MODEL_MAX_RETRIES = value;
    run();
  } finally {
    if (previous === undefined) delete process.env.BRIDGE_MODEL_MAX_RETRIES;
    else process.env.BRIDGE_MODEL_MAX_RETRIES = previous;
  }
}

test("the default policy gives four retries at 1, 2, 4 and 8 minutes", () => {
  withRetryLimit(undefined, () => {
    const policy = harnessSettings().retry;
    assert.deepEqual(policy, {
      enabled: true,
      maxRetries: 4,
      baseDelayMs: 60_000,
      maxAgentDelayMs: 480_000,
    });
    // Use the installed library's real calculation, not a copy of its formula.
    // In particular, leaving its default 60s cap in place must fail this test.
    const delays = Array.from({ length: policy.maxRetries }, (_, i) => retryDelayMs(policy, i + 1));
    assert.deepEqual(delays, [60_000, 120_000, 240_000, 480_000]);
    assert.equal(delays.reduce((sum, delay) => sum + delay, 0), 15 * 60_000);
  });
});

test("the existing environment override can shorten or disable retries", () => {
  withRetryLimit("2", () => {
    const policy = harnessSettings().retry;
    assert.equal(policy.enabled, true);
    assert.equal(policy.maxRetries, 2);
    assert.deepEqual([1, 2].map((attempt) => retryDelayMs(policy, attempt)), [60_000, 120_000]);
  });
  withRetryLimit("0", () => {
    const policy = harnessSettings().retry;
    assert.equal(policy.enabled, false);
    assert.equal(policy.maxRetries, 0);
  });
});

test("explicit options still take precedence, including zero", () => {
  withRetryLimit("0", () => {
    const policy = harnessSettings({ maxRetries: 2 }).retry;
    assert.equal(policy.enabled, true);
    assert.equal(policy.maxRetries, 2);
  });
  withRetryLimit("6", () => {
    const policy = harnessSettings({ maxRetries: 0 }).retry;
    assert.equal(policy.enabled, false);
    assert.equal(policy.maxRetries, 0);
  });
});

test("extra operator-configured attempts never wait longer than eight minutes", () => {
  withRetryLimit("6", () => {
    const policy = harnessSettings().retry;
    assert.equal(policy.maxRetries, 6);
    assert.deepEqual(
      Array.from({ length: policy.maxRetries }, (_, i) => retryDelayMs(policy, i + 1)),
      [60_000, 120_000, 240_000, 480_000, 480_000, 480_000],
    );
  });
});


test("live progress is published at the requested cadence and persisted within one second", () => {
  assert.deepEqual(harnessSettings({ partialIntervalMs: 125 }).progress, {
    partialIntervalMs: 125,
    outputIntervalMs: 125,
    persistWithinMs: 1_000,
  });
});
