// Unit tests for the retry policy.
//
// The point of these is to pin the *boundaries*: what must be retried, and
// just as importantly what must not, because a wrong retry makes an ordinary
// failure slower instead of fixing it.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_MAX_RETRIES,
  retryDelayMs,
  retryMessage,
  isBusyMessage,
  shouldRetry,
  TRANSIENT_STATUSES,
  type RetryDecisionInput,
} from "../src/retry.ts";

const MANAGED = ["martllm-uber", "martllm-uber-anthropic"] as const;

function input(overrides: Partial<RetryDecisionInput> = {}): RetryDecisionInput {
  return {
    outcome: "error",
    lastStatus: 503,
    provider: "martllm-uber",
    managedProviders: MANAGED,
    attempts: 0,
    maxRetries: DEFAULT_MAX_RETRIES,
    ...overrides,
  };
}

test("retries a 503 from a managed provider", () => {
  assert.equal(shouldRetry(input()), true);
});

test("does not retry a request error, which would answer the same way", () => {
  // 400 max_price_exceeded: the account's price rule left nothing to route to.
  // Retrying only makes the user wait for an identical answer.
  assert.equal(shouldRetry(input({ lastStatus: 400 })), false);
});

test("does not retry when the run did not fail", () => {
  assert.equal(shouldRetry(input({ outcome: "completed" })), false);
  assert.equal(shouldRetry(input({ outcome: "aborted" })), false);
});

test("does not retry a provider this extension does not manage", () => {
  assert.equal(shouldRetry(input({ provider: "openai" })), false);
});

test("does not retry when no response was seen", () => {
  assert.equal(shouldRetry(input({ lastStatus: undefined })), false);
  assert.equal(shouldRetry(input({ provider: undefined })), false);
});

test("stops at maxRetries", () => {
  assert.equal(shouldRetry(input({ attempts: DEFAULT_MAX_RETRIES - 1 })), true);
  assert.equal(shouldRetry(input({ attempts: DEFAULT_MAX_RETRIES })), false);
  assert.equal(shouldRetry(input({ maxRetries: 0 })), false);
});

test("waits longer than an instant before the first retry", () => {
  // MartLLM sends Retry-After: 10 on a busy model; an immediate retry lands in
  // the same empty window and fails again.
  assert.ok(retryDelayMs(1) >= 3_000);
});

test("backoff grows with the attempt and stays bounded", () => {
  const first = retryDelayMs(1);
  const second = retryDelayMs(2);
  const far = retryDelayMs(20);

  assert.ok(second > first);
  assert.ok(far <= 30_000, `expected a capped delay, got ${far}`);
  // Any attempt beyond the table repeats the last delay instead of growing.
  assert.equal(retryDelayMs(99), far);
});

test("recognises a busy marketplace from the error text", () => {
  // The status alone is not reliable: after_provider_response does not fire on
  // every transport, so the message is the fallback signal.
  assert.equal(
    isBusyMessage(
      "Every provider selling deepseek/deepseek-v4.1-flash-1017 within your price limit is busy right now (we kept trying).",
    ),
    true,
  );
  assert.equal(isBusyMessage("no_available_provider"), true);
  assert.equal(
    isBusyMessage("No provider is selling x at least 80% below its official price right now."),
    false,
    "a price refusal is not a busy marketplace and must not be retried",
  );
  assert.equal(isBusyMessage(undefined), false);
});

test("only 503 is treated as transient", () => {
  assert.deepEqual([...TRANSIENT_STATUSES], [503]);
});

test("the continuation message explains the retry", () => {
  const message = retryMessage(1, DEFAULT_MAX_RETRIES);
  assert.match(message, /busy/);
  assert.match(message, /attempt 1 of 4/);
});