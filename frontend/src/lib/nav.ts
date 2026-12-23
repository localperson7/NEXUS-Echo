export type RouteId =
  | "dashboard"
  | "rgb"
  | "clock"
  | "audio"
  | "addons"
  | "monitor"
  | "terminal"
  | "presets"
  | "connection"
  | "roadmap";

export type IconName =
  | "grid"
  | "palette"
  | "clock"
  | "music"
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
  { id: "dashboard", title: "Дашборд", icon: "grid", group: "main", stage: "live" },
  { id: "rgb", title: "RGB Studio", icon: "palette", group: "studio", stage: "live" },
  { id: "clock", title: "Clock Studio", icon: "clock", group: "studio", stage: "live" },
  { id: "audio", title: "Spotify", icon: "music", group: "studio", stage: "live" },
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
