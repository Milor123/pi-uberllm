// Pure retry policy: when a failed run should be retried, and how long to wait.
//
// This module has no Pi runtime dependency, so its rules are pinned by unit
// tests. `src/index.ts` owns the event wiring.
//
// Background: MartLLM is a marketplace where several sellers offer the same
// model. When none of them has room, the request answers
// `503 no_available_provider` and says to try again shortly. The condition is
// transient by nature, but a busy spell can outlast a couple of seconds: the
// service itself retries for up to 30 seconds before giving up, so the waits
// here are sized to ride out a whole spell rather than a single hiccup.

/** Statuses that mean "the provider was busy", not "your request is wrong". */
export const TRANSIENT_STATUSES: readonly number[] = [503];

/** Extra attempts. With the waits below this covers roughly a minute and a half. */
export const DEFAULT_MAX_RETRIES = 4;

/** Waits between attempts, 3 s + 10 s + 20 s + 30 s. */
const DELAYS_MS: readonly number[] = [3_000, 10_000, 20_000, 30_000];

/**
 * Wait before retry `attempt` (1-based).
 *
 * MartLLM answers a busy model with `Retry-After: 10`, and an immediate retry
 * lands in the same empty window, so even the first wait is longer than an
 * instant. The last delay repeats for any attempt beyond the table.
 */
export function retryDelayMs(attempt: number): number {
  if (attempt < 1) return DELAYS_MS[0];
  return DELAYS_MS[Math.min(attempt, DELAYS_MS.length) - 1];
}

export interface RetryDecisionInput {
  /** Outcome Pi reports for the run that just ended. */
  outcome: "completed" | "aborted" | "error";
  /** HTTP status of the last provider response seen in this run, if any. */
  lastStatus?: number;
  /** Provider of the model the run used, e.g. `uberllm`. */
  provider?: string;
  /** Providers this extension manages. Nothing else is retried. */
  managedProviders: readonly string[];
  /** Retries already granted in this run. */
  attempts: number;
  maxRetries: number;
}

/**
 * True only for a transient busy signal on a provider this extension owns.
 *
 * A request error (`400 max_price_exceeded`, `400 model_not_found`) is never
 * retried: repeating it produces the same answer and only makes the user wait.
 * An unknown status is not retried either, because there is no evidence the
 * failure was temporary.
 */
export function shouldRetry(input: RetryDecisionInput): boolean {
  if (input.outcome !== "error") return false;
  if (input.lastStatus === undefined) return false;
  if (!TRANSIENT_STATUSES.includes(input.lastStatus)) return false;
  if (input.provider === undefined) return false;
  if (!input.managedProviders.includes(input.provider)) return false;
  return input.attempts < input.maxRetries;
}

/**
 * Recognises a busy-marketplace failure from its text.
 *
 * `after_provider_response` does not fire for every transport, so the status
 * alone is not a reliable signal. The error message is: MartLLM's busy answer
 * is distinctive, and this text survives whichever path delivered it.
 */
export function isBusyMessage(message: unknown): boolean {
  if (typeof message !== "string") return false;
  const text = message.toLowerCase();
  return (
    text.includes("is busy right now") ||
    text.includes("no_available_provider") ||
    (text.includes("every provider") && text.includes("busy"))
  );
}

/** Message given to the agent on the continuation, so the retry is explained. */
export function retryMessage(attempt: number, maxRetries: number): string {
  return (
    `The previous request failed because every seller of the model was busy, ` +
    `which is temporary. Retry attempt ${attempt} of ${maxRetries}: repeat the ` +
    `exact same request, unchanged.`
  );
}