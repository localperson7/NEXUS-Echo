export interface VoidSettings {
  name: string;
  wake: boolean;
  speak: boolean;
  sink: string;
  ring: string;
  station: boolean;
  model: string;
  cloud: boolean;
  cloud_url: string;
  cloud_model: string;
  key_set: boolean;
}

export interface VoidStatus {
  settings: VoidSettings;
  models: { name: string; size: number }[];
  sinks: string[];
  pull: { model: string; percent: number; state: string } | null;
}

export type VoidRequest =
  | { op: "status" }
  | { op: "set"; values: Partial<Omit<VoidSettings, "key_set" | "station">> & { key?: string } }
  | { op: "ask"; text: string; aloud: boolean }
  | { op: "say"; text: string }
  | { op: "pull"; model: string }
  | { op: "station"; on: boolean };

export async function callVoid<T>(body: VoidRequest, request = fetch): Promise<T> {
  let res: Response;
  try {
    res = await request("/api/void", {
      method: "POST",
      headers: { "X-ANE-Action": "void", "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(190_000),
    });
  } catch {
    throw new Error("Нет связи с панелью.");
  }
  const data = (await res.json().catch(() => ({}))) as { error?: unknown; message?: unknown };
  const why = typeof data.error === "string" ? data.error : typeof data.message === "string" ? data.message : "";
  if (res.status !== 200) throw new Error(why.slice(0, 300) || `Ошибка HTTP ${res.status}.`);
  return data as T;
}

export const sinkLabel = (sink: string) =>
  sink.startsWith("bluez_output") ? `Bluetooth ${sink.split(".")[1]?.replace(/_/g, ":") ?? ""}` : sink.replace(/^alsa_output\./, "").replace(/[-_.]+/g, " ");

export const gigabytes = (bytes: number) => (bytes > 1e6 ? `${(bytes / 1e9).toFixed(1)} ГБ` : "в облаке");

/** Small models that run well on a home computer. */
export const SUGGESTED_MODELS = ["qwen3.5:4b", "qwen3.5:9b", "gemma4:e4b"] as const;
