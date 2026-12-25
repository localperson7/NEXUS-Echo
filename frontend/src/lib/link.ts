// One answer to "is the station connected right now?", shared by the top bar, the Dashboard and
// the web terminal so they can never disagree. Pure functions: the rules are testable without a DOM.
//
// connected  — the backend's latest network probe reached the speaker and, when device telemetry is
//              being read, that telemetry is current.
// connecting — nothing conclusive yet (first status or first telemetry still on its way).
// stale      — the speaker answered before, but the newest data is not current (missed refreshes,
//              or the probe answers while ADB telemetry does not). Old values are shown marked.
// offline    — the backend is unreachable, no speaker is configured, or the speaker does not answer.
// demo       — synthetic data: the demo switch is on or the backend serves demo data.

import type { FreshnessKind } from "./freshness";
import type { Tone } from "./status";
import type { ConnectionState } from "./types";

export type LinkKind = "connected" | "connecting" | "stale" | "offline" | "demo";

export interface Link {
  kind: LinkKind;
  /** Short state word, as shown on badges. */
  label: string;
  /** Why, for people. */
  hint: string;
  tone: Tone;
}

export const LINK_LABEL: Record<LinkKind, string> = {
  connected: "Подключено",
  connecting: "Подключение…",
  stale: "Устарело",
  offline: "Не в сети",
  demo: "Демо",
};

/** Same codes the launcher prints (alice-status, alicefetch). */
export const LINK_CODE: Record<LinkKind, string> = {
  connected: "CONNECTED",
  connecting: "CONNECTING",
  stale: "STALE",
  offline: "OFFLINE",
  demo: "DEMO",
};

const TONE: Record<LinkKind, Tone> = { connected: "ok", connecting: "idle", stale: "warn", offline: "bad", demo: "demo" };

/** /api/status is polled every 15 s; two missed polls plus the request timeout make it old. */
export const STATUS_MAX_AGE_MS = 15_000 * 2 + 8_000;

const link = (kind: LinkKind, hint: string): Link => ({ kind, label: LINK_LABEL[kind], hint, tone: TONE[kind] });

/**
 * @param telemetry freshness of device telemetry (metrics) when some page is reading it, else null:
 *                  the probe result alone then decides.
 */
export function deviceLink(conn: ConnectionState, demo: boolean, telemetry: FreshnessKind | null, now: number): Link {
  if (demo) return link("demo", "Демо-режим: данные вымышлены, колонка не опрашивается.");
  if (conn.kind === "loading") return link("connecting", "Запрашиваю состояние у локального бэкенда.");
  if (conn.kind === "backend-error") return link("offline", `Бэкенд ANE недоступен: ${conn.message}`);
  const s = conn.status;
  if (s.synthetic || s.mode === "demo") return link("demo", "Бэкенд отдаёт демо-данные, колонка не опрашивается.");
  if (s.mode === "unconfigured") return link("offline", "Адрес колонки не задан (ane.local.conf).");
  if (s.device.overall === "offline") return link("offline", "Колонка не ответила ни на одну проверку.");
  if (s.device.overall === "unknown") return link("connecting", "Проверка сервисов колонки ещё не завершена.");
  if (now - s.checked_at_ms > STATUS_MAX_AGE_MS) {
    return link("stale", "Проверка подключения давно не обновлялась.");
  }
  // All device telemetry goes through ADB: without it the station answers, but nothing current
  // can be read — never green.
  const adb = s.services.find((x) => x.id === "adb");
  if (adb && adb.state !== "reachable") {
    return link("stale", "Колонка отвечает по сети, но ADB недоступен: телеметрия не читается.");
  }
  // "waiting" (first telemetry still on its way) does not downgrade a successful probe: otherwise
  // the badge would flap connected → connecting → connected whenever a page starts reading.
  switch (telemetry) {
    case "stale":
      return link("stale", "Телеметрия не обновлялась по расписанию.");
    case "offline":
      return link("stale", "Колонка отвечает на проверки, но телеметрия через ADB сейчас недоступна.");
    default: {
      const up = s.services.filter((x) => x.state === "reachable").length;
      const part = s.device.overall === "partial" ? ` Отвечают ${up} из ${s.services.length} сервисов.` : "";
      return link("connected", `Колонка отвечает, данные только для чтения.${part}`);
    }
  }
}
