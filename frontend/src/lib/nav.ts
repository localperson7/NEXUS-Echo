export type RouteId =
  | "dashboard"
  | "studios"
  | "system"
  | "rgb"
  | "clock"
  | "audio"
  | "sounds"
  | "animations"
  | "speak"
  | "assistants"
  | "void"
  | "addons"
  | "monitor"
  | "terminal"
  | "presets"
  | "connection"
  | "roadmap";

export type IconName =
  | "grid"
  | "sliders"
  | "palette"
  | "clock"
  | "music"
  | "audio-lines"
  | "sparkles"
  | "bot"
  | "send"
  | "puzzle"
  | "activity"
  | "terminal"
  | "bookmark"
  | "link"
  | "map";

export interface RouteDef {
  id: RouteId;
  title: string;
  icon: IconName;
  group: "main" | "studio" | "system";
  /** "preview" = local-only preview, "placeholder" = not implemented */
  stage: "live" | "preview" | "placeholder" | "docs";
}

export const ROUTES: RouteDef[] = [
  { id: "dashboard", title: "Обзор", icon: "grid", group: "main", stage: "live" },
  { id: "studios", title: "Студии", icon: "sliders", group: "main", stage: "docs" },
  { id: "system", title: "Система", icon: "activity", group: "main", stage: "docs" },
  { id: "void", title: "Void", icon: "bot", group: "studio", stage: "live" },
  { id: "rgb", title: "RGB Studio", icon: "palette", group: "studio", stage: "live" },
  { id: "clock", title: "Clock Studio", icon: "clock", group: "studio", stage: "live" },
  { id: "audio", title: "Spotify", icon: "music", group: "studio", stage: "live" },
  { id: "sounds", title: "Sound Studio", icon: "audio-lines", group: "studio", stage: "live" },
  { id: "animations", title: "Animation Library", icon: "sparkles", group: "studio", stage: "preview" },
  { id: "speak", title: "Speak on Speaker", icon: "send", group: "studio", stage: "live" },
  { id: "assistants", title: "Alice + Max", icon: "bot", group: "studio", stage: "preview" },
  { id: "presets", title: "Пресеты и автоматизации", icon: "bookmark", group: "studio", stage: "placeholder" },
  { id: "addons", title: "Дополнения", icon: "puzzle", group: "system", stage: "placeholder" },
  { id: "monitor", title: "Системный монитор", icon: "activity", group: "system", stage: "live" },
  { id: "terminal", title: "Терминал Алисы", icon: "terminal", group: "system", stage: "live" },
  { id: "connection", title: "Подключение", icon: "link", group: "system", stage: "live" },
  { id: "roadmap", title: "Дорожная карта", icon: "map", group: "system", stage: "docs" },
];

export function parseHash(hash: string): RouteId {
  const id = hash.replace(/^#\/?/, "").split(/[/?]/)[0] ?? "";
  return (ROUTES.find((r) => r.id === id)?.id ?? "dashboard") as RouteId;
}

export function routeById(id: RouteId): RouteDef {
  return ROUTES.find((r) => r.id === id) ?? ROUTES[0]!;
}

export const COLLECTION_GROUP = { studios: "studio", system: "system" } as const;

export function routeTrail(page: RouteDef): { label: string; href?: string }[] {
  const home = { label: "Echo", href: "#/dashboard" };
  const current = { label: page.title };
  if (page.group === "main") return [home, current];
  const parent = routeById(page.group === "studio" ? "studios" : "system");
  return [home, { label: parent.title, href: `#/${parent.id}` }, current];
}
