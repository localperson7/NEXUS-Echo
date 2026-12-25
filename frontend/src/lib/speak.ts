/**
 * Speak on Speaker (ANE-TTS-01): the station says the phrase in Alice's own voice through its
 * native speech service. The backend owns the transport and the one-at-a-time rule; this module
 * mirrors its validation so the form can explain a problem before sending anything.
 */
export const SPEAK_TEXT_LIMIT = 240;
export const SPEAK_API = "/api/speak";
/** How often the page asks for the job state while Alice is speaking. */
export const SPEAK_POLL_MS = 500;

export type SpeakState = "idle" | "sending" | "speaking" | "completed" | "unconfirmed" | "failed";

export interface SpeakStatus {
  enabled: boolean;
  limit: number;
  job: number;
  state: SpeakState;
  busy: boolean;
  /** Set only for "failed": a fixed message from the backend, never the phrase. */
  message: string | null;
}

const STATES: readonly SpeakState[] = ["idle", "sending", "speaking", "completed", "unconfirmed", "failed"];
// Same set as the backend: C0/C1 controls, zero-width and bidirectional formatting characters.
const CONTROL = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/u;

/** Whitespace collapsed the way the backend does it before speaking. */
export function normalizeSpeakText(text: string): string {
  return text.split(/\s+/u).filter(Boolean).join(" ");
}

export function speakTextLength(text: string): number {
  return Array.from(normalizeSpeakText(text)).length;
}

export function validateSpeakText(text: string): string | undefined {
  const clean = normalizeSpeakText(text);
  if (!clean) return "Введите текст, который должна произнести Алиса.";
  if (Array.from(clean).length > SPEAK_TEXT_LIMIT) return `Сократите текст до ${SPEAK_TEXT_LIMIT} символов.`;
  if (CONTROL.test(clean)) return "Текст содержит управляющие символы.";
  if (/[<>]/.test(clean)) return "Разметка не поддерживается: станция прочитает теги вслух. Интонацию задают знаки препинания.";
}

export function parseSpeakStatus(raw: unknown): SpeakStatus | null {
  const v = raw as Record<string, unknown> | null;
  if (!v || typeof v !== "object") return null;
  const state = STATES.find((s) => s === v.state);
  if (typeof v.enabled !== "boolean" || typeof v.busy !== "boolean" || !state) return null;
  if (typeof v.job !== "number" || !Number.isInteger(v.job) || v.job < 0) return null;
  return {
    enabled: v.enabled,
    limit: typeof v.limit === "number" && v.limit > 0 ? v.limit : SPEAK_TEXT_LIMIT,
    job: v.job,
    state,
    busy: v.busy,
    message: state === "failed" && typeof v.message === "string" ? v.message.slice(0, 300) : null,
  };
}

function failure(raw: unknown, status: number): Error {
  const message = (raw as { message?: unknown } | null)?.message;
  if (typeof message === "string" && message) return new Error(message.slice(0, 300));
  return new Error(status === 403 ? "Озвучка выключена или запрос заблокирован." : `Бэкенд ответил HTTP ${status}.`);
}

function connection(error: unknown): Error {
  if (error instanceof DOMException && error.name === "TimeoutError") return new Error("Бэкенд ANE не ответил вовремя.");
  if (error instanceof TypeError) return new Error("Нет связи с локальным бэкендом ANE.");
  return error instanceof Error ? error : new Error("Неизвестная ошибка.");
}

export async function fetchSpeakStatus(request = fetch): Promise<SpeakStatus> {
  try {
    const res = await request(SPEAK_API, { cache: "no-store", signal: AbortSignal.timeout(5000) });
    const raw: unknown = await res.json().catch(() => null);
    const status = res.ok ? parseSpeakStatus(raw) : null;
    if (!status) throw failure(raw, res.status);
    return status;
  } catch (error) {
    throw connection(error);
  }
}

/** One POST, never retried: a retry could make the station say the phrase twice. */
export async function sendSpeak(text: string, request = fetch): Promise<{ job: number }> {
  const problem = validateSpeakText(text);
  if (problem) throw new Error(problem);
  try {
    const res = await request(SPEAK_API, {
      method: "POST",
      headers: { "X-ANE-Action": "speak", "Content-Type": "application/json" },
      body: JSON.stringify({ text: normalizeSpeakText(text) }),
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    const raw = (await res.json().catch(() => null)) as { accepted?: unknown; job?: unknown } | null;
    if (res.status !== 202 || raw?.accepted !== true || typeof raw.job !== "number") throw failure(raw, res.status);
    return { job: raw.job };
  } catch (error) {
    throw connection(error);
  }
}

export interface SpeakFeedback {
  tone: "ok" | "warn" | "bad" | "idle" | "muted";
  label: string;
  detail: string;
}

export function speakFeedback(status: SpeakStatus): SpeakFeedback {
  switch (status.state) {
    case "idle":
      return { tone: "muted", label: "Готово", detail: "Фраз в этом сеансе бэкенда ещё не было." };
    case "sending":
      return { tone: "idle", label: "Отправка", detail: "Фраза передана речевому сервису станции, ждём подтверждения." };
    case "speaking":
      return { tone: "idle", label: "Алиса говорит", detail: "Станция подтвердила начало озвучки." };
    case "completed":
      return { tone: "ok", label: "Озвучено", detail: "Станция подтвердила начало и конец озвучки." };
    case "unconfirmed":
      return { tone: "warn", label: "Без подтверждения конца", detail: "Начало озвучки подтверждено, конец станция не сообщила." };
    case "failed":
      return { tone: "bad", label: "Ошибка", detail: status.message ?? "Озвучка не выполнена." };
  }
}
