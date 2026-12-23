// Shapes returned by the ANE backend (schema 1). Kept in sync with
// backend/src/api.rs by hand — see tests/status.test.ts.

export type Mode = "live" | "unconfigured" | "demo";
export type Overall = "online" | "partial" | "offline" | "unknown";
export type ProbeState = "reachable" | "refused" | "timeout" | "unresolved" | "error";
export type CapStatus = "available" | "unavailable" | "locked" | "planned";

export interface ServiceStatus {
  id: "adb" | "ssh" | "luna" | string;
  label: string;
  port: number;
  method: string;
  state: ProbeState;
  latency_ms: number | null;
  detail: string | null;
}

export interface Capability {
  id: string;
  title: string;
  status: CapStatus;
  note: string;
}

export interface StatusPayload {
  schema: number;
  mode: Mode;
  synthetic: boolean;
  checked_at_ms: number;
  backend: {
    version: string;
    bind: string;
    read_only: boolean;
    config_file_found: boolean;
    probe_timeout_ms: number;
  };
  device: { host: string | null; configured: boolean; overall: Overall };
  services: ServiceStatus[];
  capabilities: Capability[];
}

/** What the UI knows about the connection at a given moment. */
export type ConnectionState =
  | { kind: "loading" }
  | { kind: "backend-error"; message: string; lastGood: StatusPayload | null }
  | { kind: "ok"; status: StatusPayload };
