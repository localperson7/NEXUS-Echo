import type {
  Capability,
  CapStatus,
  ConnectionState,
  Mode,
  Overall,
  ProbeState,
  ServiceStatus,
  StatusPayload,
} from "./types";

export class PayloadError extends Error {}

const MODES: Mode[] = ["live", "unconfigured", "demo"];
const OVERALLS: Overall[] = ["online", "partial", "offline", "unknown"];
const PROBES: ProbeState[] = ["reachable", "refused", "timeout", "unresolved", "error"];
const CAPS: CapStatus[] = ["available", "unavailable", "locked", "planned"];

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown, field: string): string {
  if (typeof v !== "string") throw new PayloadError(`поле ${field}: ожидалась строка`);
  return v;
}
function num(v: unknown, field: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new PayloadError(`поле ${field}: ожидалось число`);
  return v;
}
function oneOf<T extends string>(v: unknown, allowed: readonly T[], field: string): T {
  if (typeof v !== "string" || !allowed.includes(v as T)) {
    throw new PayloadError(`поле ${field}: недопустимое значение`);
  }
  return v as T;
}
function nullable<T>(v: unknown, f: (x: unknown) => T): T | null {
  return v === null || v === undefined ? null : f(v);
}

/** Strictly validate the backend payload. Anything unexpected is an error,
 *  never silently "filled in" — we must not invent telemetry. */
export function parseStatus(raw: unknown): StatusPayload {
  if (!isObj(raw)) throw new PayloadError("ответ не является объектом");
  if (raw.schema !== 1) throw new PayloadError("неподдерживаемая версия схемы");
  const backend = raw.backend;
  const device = raw.device;
  if (!isObj(backend) || !isObj(device)) throw new PayloadError("нет блоков backend/device");
  if (!Array.isArray(raw.services) || !Array.isArray(raw.capabilities)) {
    throw new PayloadError("нет списков services/capabilities");
  }
  const mode = oneOf(raw.mode, MODES, "mode");
  const synthetic = raw.synthetic === true;
  if ((mode === "demo") !== synthetic) {
    throw new PayloadError("несогласованные флаги demo/synthetic");
  }
  const services: ServiceStatus[] = raw.services.map((s, i) => {
    if (!isObj(s)) throw new PayloadError(`services[${i}]`);
    return {
      id: str(s.id, "service.id"),
      label: str(s.label, "service.label"),
      port: num(s.port, "service.port"),
      method: str(s.method, "service.method"),
      state: oneOf(s.state, PROBES, "service.state"),
      latency_ms: nullable(s.latency_ms, (x) => num(x, "service.latency_ms")),
      detail: nullable(s.detail, (x) => str(x, "service.detail")),
    };
  });
  const capabilities: Capability[] = raw.capabilities.map((c, i) => {
    if (!isObj(c)) throw new PayloadError(`capabilities[${i}]`);
    return {
      id: str(c.id, "cap.id"),
      title: str(c.title, "cap.title"),
      status: oneOf(c.status, CAPS, "cap.status"),
      note: str(c.note, "cap.note"),
    };
  });
  return {
    schema: 1,
    mode,
    synthetic,
    checked_at_ms: num(raw.checked_at_ms, "checked_at_ms"),
    backend: {
      version: str(backend.version, "backend.version"),
      bind: str(backend.bind, "backend.bind"),
      read_only: backend.read_only === true,
      config_file_found: backend.config_file_found === true,
      probe_timeout_ms: num(backend.probe_timeout_ms, "backend.probe_timeout_ms"),
    },
    device: {
      host: nullable(device.host, (x) => str(x, "device.host")),
      configured: device.configured === true,
      overall: oneOf(device.overall, OVERALLS, "device.overall"),
    },
    services,
    capabilities,
  };
}

export type Tone = "ok" | "warn" | "bad" | "idle" | "demo";

export interface ConnectionView {
  tone: Tone;
  label: string;
  hint: string;
}

/** Single source of truth for the connection indicator wording. */
export function connectionView(state: ConnectionState): ConnectionView {
  switch (state.kind) {
    case "loading":
      return { tone: "idle", label: "Проверка…", hint: "Запрашиваю состояние у локального бэкенда." };
    case "backend-error":
      return { tone: "bad", label: "Бэкенд недоступен", hint: state.message };
    case "ok": {
      const s = state.status;
      if (s.mode === "demo") {
        return { tone: "demo", label: "Демо", hint: "Данные вымышлены. Колонка не опрашивается." };
      }
      if (s.mode === "unconfigured") {
        return { tone: "idle", label: "Не настроено", hint: "Укажите ANE_DEVICE_HOST в ane.local.conf." };
      }
      switch (s.device.overall) {
        case "online":
          return { tone: "ok", label: "В сети", hint: "Все проверяемые сервисы отвечают." };
        case "partial":
          return { tone: "warn", label: "Частично", hint: "Часть сервисов не отвечает." };
        case "offline":
          return { tone: "bad", label: "Не в сети", hint: "Ни один сервис колонки не ответил." };
        default:
          return { tone: "idle", label: "Неизвестно", hint: "Нет данных проверки." };
      }
    }
  }
}

export const PROBE_LABEL: Record<ProbeState, string> = {
  reachable: "Отвечает",
  refused: "Отказ в подключении",
  timeout: "Таймаут",
  unresolved: "Хост не найден",
  error: "Ошибка",
};

export const CAP_LABEL: Record<CapStatus, string> = {
  available: "Доступно",
  unavailable: "Недоступно",
  locked: "Заблокировано",
  planned: "В планах",
};

export function probeTone(state: ProbeState): Tone {
  if (state === "reachable") return "ok";
  if (state === "timeout") return "warn";
  return "bad";
}

export function formatLatency(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1) return "<1 мс";
  return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} мс`;
}

export function formatAgo(thenMs: number, nowMs: number): string {
  const s = Math.max(0, Math.round((nowMs - thenMs) / 1000));
  if (s < 5) return "только что";
  if (s < 60) return `${s} с назад`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} мин назад`;
  return `${Math.round(m / 60)} ч назад`;
}

export function capability(status: StatusPayload | null, id: string): Capability | undefined {
  return status?.capabilities.find((c) => c.id === id);
}
