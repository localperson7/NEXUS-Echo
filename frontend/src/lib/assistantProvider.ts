// Alice + Max: routing and the AI-provider boundary (ANE-LIVE-01, prepared, not wired to a real model).
//
// • "Алиса" stays the speaker's own assistant. ANE never intercepts the microphone, never answers
//   for Alice and never replaces her wake word or smart-home functions: the route only records
//   that the request belongs to the station.
// • "Макс" goes to an AssistantProvider. Today only the demo provider exists. A real provider will
//   run behind the local backend (loopback only): API keys stay server-side and never reach the
//   browser, as for every other ANE secret.
// • Every request is bounded: a timeout and a caller-controlled cancel, with distinct outcomes.

import type { AssistantRequest } from "./assistants";

export interface AssistantProvider {
  id: string;
  label: string;
  /** True only for providers that answer with synthetic text. */
  demo: boolean;
  ask(request: AssistantRequest, signal: AbortSignal): Promise<string>;
}

export type AskOutcome =
  | { kind: "ok"; reply: string; provider: string; demo: boolean }
  | { kind: "station"; note: string }
  | { kind: "timeout" }
  | { kind: "cancelled" }
  | { kind: "error"; message: string };

export const ASK_TIMEOUT_MS = 15_000;

/** Fixed, clearly synthetic answers; resolves after `delayMs` unless aborted. */
export function demoProvider(delayMs = 300): AssistantProvider {
  return {
    id: "demo", label: "Демо-ответ", demo: true,
    ask: (request, signal) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(`[ДЕМО] Макс получил: «${request.text.slice(0, 80)}»`), delayMs);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(signal.reason);
      }, { once: true });
    }),
  };
}

/**
 * Route one parsed request. Alice → the station itself (nothing is sent anywhere by ANE);
 * Max → the provider, bounded by `timeoutMs` and the caller's `signal`.
 */
export async function routeRequest(
  request: AssistantRequest,
  provider: AssistantProvider,
  { signal, timeoutMs = ASK_TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<AskOutcome> {
  if (request.assistant === "alice") {
    return { kind: "station", note: "Обращения к Алисе обрабатывает сама колонка. ANE их не перехватывает и не отвечает за неё." };
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const reply = await provider.ask(request, combined);
    if (signal?.aborted) return { kind: "cancelled" };
    return { kind: "ok", reply, provider: provider.id, demo: provider.demo };
  } catch (error) {
    if (signal?.aborted) return { kind: "cancelled" };
    if (timeout.aborted) return { kind: "timeout" };
    return { kind: "error", message: error instanceof Error && error.message ? error.message : "Провайдер не ответил." };
  }
}
