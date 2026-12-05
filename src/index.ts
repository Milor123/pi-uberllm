// MartLLM provider extension for Pi (@earendil-works/pi-coding-agent).
//
// MartLLM was called UberLLM until November 2026; the name, the package and the
// `UBERLLM_API_KEY` variable keep the old spelling because existing installs
// already set it. The provider ids are `martllm-uber` and
// `martllm-uber-anthropic`: both spellings appear in each id, so `/model`
// search finds the providers under either name. Renamed in 0.4.0 (they were
// `uberllm`/`uberllm-anthropic`); sessions and defaults saved under the old
// ids need their model re-picked once after updating.
//
// Registers MartLLM's live chat catalog as two Pi providers, read from
// `GET https://api.martllm.com/v1/models` (public, no key required):
//
//   martllm-uber            OpenAI-compatible surface    https://api.martllm.com/v1
//   martllm-uber-anthropic  Anthropic-compatible surface https://api.martllm.com
//
// The split is not cosmetic. Anthropic-style prompt caching needs
// `cache_control` markers on the request; Pi emits those itself on the
// anthropic-messages API and does not on the OpenAI-compatible one. Routing
// Claude through /v1/messages keeps caching in Pi's hands instead of trusting
// the aggregator to inject it. MartLLM bills cache reads and writes at its own
// published rates, and src/catalog.ts maps both into the model cost.

import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildCatalog, type MartLLMCatalog, type MartLLMModel } from "./catalog";
import { DEFAULT_MAX_RETRIES, isBusyMessage, retryDelayMs, retryMessage, shouldRetry } from "./retry";

const API_ROOT = "https://api.martllm.com";
const OPENAI_BASE_URL = `${API_ROOT}/v1`;
const ANTHROPIC_BASE_URL = API_ROOT;
const MODELS_URL = `${API_ROOT}/v1/models`;

/**
 * `UBERLLM_API_KEY` is the name every existing install already set, so it is
 * tried first; `MARTLLM_API_KEY` is the name MartLLM documents today. Pi takes
 * one literal or env expression, not a fallback chain, so the first non-empty
 * value is chosen here.
 */
const KEY_ENV_LEGACY = "UBERLLM_API_KEY";
const KEY_ENV_CURRENT = "MARTLLM_API_KEY";
const OPENAI_PROVIDER_ID = "martllm-uber";
const ANTHROPIC_PROVIDER_ID = "martllm-uber-anthropic";
const MANAGED_PROVIDERS = [OPENAI_PROVIDER_ID, ANTHROPIC_PROVIDER_ID] as const;

const REQUEST_TIMEOUT_MS = 15_000;
const CATALOG_TTL_MS = 60_000;
const MAX_RETRIES = DEFAULT_MAX_RETRIES;

interface FetchedCatalog extends MartLLMCatalog {
  fetchedAt: number;
}

/** Minimal shape of the assistant message fields this extension reads. */
interface AssistantLike {
  role?: string;
  stopReason?: string;
  errorMessage?: string;
}

let cachedCatalog: FetchedCatalog | undefined;

function apiKeyExpression(): string {
  if (process.env[KEY_ENV_CURRENT]?.trim()) return `$${KEY_ENV_CURRENT}`;
  if (process.env[KEY_ENV_LEGACY]?.trim()) return `$${KEY_ENV_LEGACY}`;
  return `$${KEY_ENV_CURRENT}`;
}

async function fetchCatalog(signal: AbortSignal): Promise<FetchedCatalog> {
  const response = await fetch(MODELS_URL, { signal, headers: { accept: "application/json" } });
  if (!response.ok) {
    throw new Error(`MartLLM ${MODELS_URL} answered HTTP ${response.status}`);
  }
  const body = (await response.json()) as { data?: MartLLMModel[] };
  return { ...buildCatalog(body.data ?? []), fetchedAt: Date.now() };
}

/**
 * Shared catalog loader. Both providers reuse one network call within the TTL,
 * so a model-list refresh does not hit the public endpoint twice.
 */
async function loadCatalog(signal: AbortSignal, force = false): Promise<FetchedCatalog> {
  if (!force && cachedCatalog && Date.now() - cachedCatalog.fetchedAt < CATALOG_TTL_MS) {
    return cachedCatalog;
  }

  try {
    cachedCatalog = await fetchCatalog(signal);
    return cachedCatalog;
  } catch (error) {
    // A transient failure must not drop a catalog we already have. Pi aborts
    // a model-catalog refresh after 15 seconds, and one slow provider can take
    // that abort out on the others, so serving the last good catalog keeps this
    // provider usable instead of empty.
    if (cachedCatalog) {
      console.warn(`[uberllm] catalog refresh failed, serving cached catalog: ${String(error)}`);
      return cachedCatalog;
    }
    throw error;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Trace writer, enabled with MARTLLM_DEBUG=1.
 *
 * Guessing at why a failed run is not retried cost several wrong fixes, so the
 * extension can record what Pi actually reports. It writes to MARTLLM_DEBUG_FILE
 * (default: a file in the OS temp directory) and never to stdout, which Pi owns.
 */
function trace(event: string, data?: Record<string, unknown>): void {
  if (process.env.MARTLLM_DEBUG !== "1") return;
  const file =
    process.env.MARTLLM_DEBUG_FILE ??
    `${process.env.TEMP ?? process.env.TMPDIR ?? "/tmp"}/martllm-debug.log`;
  const line = `${new Date().toISOString()} ${event} ${data ? JSON.stringify(data) : ""}
`;
  try {
    appendFileSync(file, line);
  } catch {
    /* diagnostics must never break a request */
  }
}

/**
 * The last assistant message in the preview, which carries the failure.
 *
 * `agent_before_settle` exposes `context.contextMessages`; the failed turn is
 * the last assistant message in it.
 */
function lastAssistant(messages: unknown): AssistantLike | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as AssistantLike | undefined;
    if (message?.role === "assistant") return message;
  }
  return undefined;
}

export default async function martllm(pi: ExtensionAPI): Promise<void> {
  // Fetch once at load time so the catalog is available to startup model
  // selection and to `pi --list-models`, matching the documented pattern.
  let initial: FetchedCatalog | undefined;
  try {
    initial = await loadCatalog(AbortSignal.timeout(REQUEST_TIMEOUT_MS), true);
  } catch (error) {
    // A failed startup fetch must not break Pi: the providers still register
    // with an empty list and recover on the next refresh.
    console.warn(`[uberllm] startup catalog fetch failed: ${String(error)}`);
  }

  const register = (catalog: FetchedCatalog | undefined): void => {
    const apiKey = apiKeyExpression();

    pi.registerProvider(OPENAI_PROVIDER_ID, {
      name: "MartLLM (ex-UberLLM)",
      baseUrl: OPENAI_BASE_URL,
      api: "openai-completions",
      apiKey,
      models: catalog?.openAi ?? [],
      refreshModels: async (context) => (await loadCatalog(context.signal)).openAi,
    });

    pi.registerProvider(ANTHROPIC_PROVIDER_ID, {
      name: "MartLLM Anthropic (ex-UberLLM)",
      baseUrl: ANTHROPIC_BASE_URL,
      api: "anthropic-messages",
      apiKey,
      models: catalog?.anthropic ?? [],
      refreshModels: async (context) => (await loadCatalog(context.signal)).anthropic,
    });
  };

  register(initial);

  // Re-read the catalog on every session start, so a newly listed model shows
  // up without restarting Pi. `registerProvider` after init applies at once.
  pi.on("session_start", async (_event, ctx) => {
    try {
      const catalog = await loadCatalog(AbortSignal.timeout(REQUEST_TIMEOUT_MS), true);
      register(catalog);
    } catch (error) {
      if (initial) return; // Keep the startup catalog; nothing to report.
      ctx.ui.notify(`MartLLM: model catalog unavailable (${String(error)})`, "warning");
    }
  });

  // Retry a busy marketplace instead of leaving the user stuck.
  //
  // MartLLM answers `503 no_available_provider` when every seller of a model is
  // busy. A run that ends in error stops, so an interactive session is left
  // waiting for the user to send the prompt again by hand. `agent_before_settle`
  // is the last actionable boundary: a bounded continuation there resumes the
  // same request on the same model.
  //
  // The failure is read from the assistant message text, not from the HTTP
  // status: `after_provider_response` does not fire on every transport, and a
  // status-only check left the retry silently inactive.
  let lastStatus: number | undefined;
  let attemptsThisRun = 0;

  pi.on("after_provider_response", (event) => {
    lastStatus = event.status;
    trace("provider_response", { status: event.status });
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const assistant = lastAssistant((event.context as { contextMessages?: unknown })?.contextMessages);
    const errorText = assistant?.errorMessage;
    const provider = (ctx as { model?: { provider?: string } }).model?.provider;

    trace("boundary", {
      outcome: event.outcome,
      provider,
      lastStatus,
      attempts: attemptsThisRun,
      canContinue: (event.context as { canContinue?: boolean })?.canContinue,
      stopReason: assistant?.stopReason,
      hasError: errorText !== undefined,
      errorHead: typeof errorText === "string" ? errorText.slice(0, 120) : undefined,
      busyByText: isBusyMessage(errorText),
    });

    const busyByText = isBusyMessage(errorText);
    const busyByStatus = shouldRetry({
      outcome: event.outcome,
      lastStatus,
      provider,
      managedProviders: MANAGED_PROVIDERS,
      attempts: attemptsThisRun,
      maxRetries: MAX_RETRIES,
    });

    const managed = provider !== undefined && MANAGED_PROVIDERS.includes(provider as never);
    const failed = event.outcome === "error" || assistant?.stopReason === "error";
    const retry = managed && failed && attemptsThisRun < MAX_RETRIES && (busyByText || busyByStatus);

    trace("decision", { retry, managed, failed, busyByText, busyByStatus });

    if (!retry) {
      if (!failed || attemptsThisRun >= MAX_RETRIES) {
        attemptsThisRun = 0;
        lastStatus = undefined;
      }
      return;
    }

    attemptsThisRun += 1;
    const attempt = attemptsThisRun;

    // Wait before continuing: a retry sent into the same empty window fails
    // again, and MartLLM asks for roughly ten seconds.
    trace("sleeping", { attempt, delayMs: retryDelayMs(attempt) });
    await sleep(retryDelayMs(attempt));
    trace("continuing", { attempt });

    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message" as const,
          customType: "martllm-busy-retry",
          content: retryMessage(attempt, MAX_RETRIES),
          display: false,
        },
      ],
      continue: true,
    };
  });
}