import { useEffect, useRef, useState } from "react";
import { BrandMark } from "./components/Brand";
import { Icon } from "./components/Icon";
import { Dot, StageBadge, Switch } from "./components/ui";
import { parseHash, ROUTES, routeById, type RouteDef, type RouteId } from "./lib/nav";
import { connectionView } from "./lib/status";
import type { ConnectionState, StatusPayload } from "./lib/types";
import { useStatus } from "./lib/useStatus";
import { useLive } from "./lib/useLive";
import { AddonsPage, PresetsPage } from "./pages/Placeholders";
import { MonitorPage, SpotifyPage } from "./pages/LivePanels";
import { ClockStudio } from "./pages/ClockStudio";
import { ConnectionPage } from "./pages/ConnectionPage";
import { Dashboard } from "./pages/Dashboard";
import { RgbStudio } from "./pages/RgbStudio";
import { RoadmapPage } from "./pages/RoadmapPage";
import { TerminalInfo } from "./pages/TerminalInfo";

export interface PageProps {
  conn: ConnectionState;
  status: StatusPayload | null;
  demo: boolean;
  setDemo: (v: boolean) => void;
  refresh: () => void;
  busy: boolean;
  go: (id: RouteId) => void;
}

const DEMO_KEY = "ane.demo";
const NARROW_QUERY = "(max-width: 900px)";

function readDemo(): boolean {
  try {
    return window.localStorage.getItem(DEMO_KEY) === "1";
  } catch {
    return false;
  }
}

function writeDemo(v: boolean) {
  try {
    window.localStorage.setItem(DEMO_KEY, v ? "1" : "0");
  } catch {
    /* storage unavailable — demo flag stays in memory only */
  }
}

function useMediaQuery(query: string): boolean {
  const [match, setMatch] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setMatch(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [query]);
  return match;
}

/** Sidebar groups. Unimplemented modules are collected under «Скоро» so the
 *  working sections are not diluted by placeholders. */
const GROUPS: { title: string; filter: (r: RouteDef) => boolean }[] = [
  { title: "Обзор", filter: (r) => r.group === "main" },
  { title: "Студии", filter: (r) => r.group === "studio" && r.stage !== "placeholder" },
  { title: "Система", filter: (r) => r.group === "system" && r.stage !== "placeholder" },
  { title: "Скоро", filter: (r) => r.stage === "placeholder" },
];

export function App() {
  const [route, setRoute] = useState<RouteId>(() => parseHash(window.location.hash));
  const [demo, setDemoState] = useState<boolean>(readDemo);
  const [navOpen, setNavOpen] = useState(false);
  const [terminalPrivacy, setTerminalPrivacy] = useState(true);
  const narrow = useMediaQuery(NARROW_QUERY);
  const { state, busy, refresh } = useStatus(demo);

  const menuBtn = useRef<HTMLButtonElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const firstRender = useRef(true);

  useEffect(() => {
    const onHash = () => {
      setRoute(parseHash(window.location.hash));
      setNavOpen(false);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // Title + move focus to the page heading on navigation (not on first load).
  useEffect(() => {
    document.title = `${routeById(route).title} · Untitled Echo`;
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    heading.current?.focus();
  }, [route]);

  // Drawer: focus inside on open, Esc to close, focus back to the menu button.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (!narrow) return;
    if (navOpen) {
      wasOpen.current = true;
      closeBtn.current?.focus();
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") setNavOpen(false);
      };
      document.addEventListener("keydown", onKey);
      return () => document.removeEventListener("keydown", onKey);
    }
    if (wasOpen.current) {
      wasOpen.current = false;
      // After a route change focus already went to the heading.
      if (document.activeElement === document.body || document.activeElement?.closest(".sidebar")) {
        menuBtn.current?.focus();
      }
    }
  }, [navOpen, narrow]);

  useEffect(() => {
    if (!narrow) setNavOpen(false);
  }, [narrow]);

  const setDemo = (v: boolean) => {
    writeDemo(v);
    setDemoState(v);
  };
  const go = (id: RouteId) => {
    window.location.hash = `/${id}`;
  };

  const status = state.kind === "ok" ? state.status : null;
  const terminalRoute = route === "terminal";
  const hideIdentifiers = demo || (terminalRoute && terminalPrivacy);
  const info = useLive("info", !hideIdentifiers && status?.mode === "live");
  const hostname = !hideIdentifiers && info.value?.state === "ok" ? info.value.hostname : null;
  const view = connectionView(state);
  const host = !hideIdentifiers && !status?.synthetic ? status?.device.host : null;
  const hint = hideIdentifiers ? undefined : view.hint;
  const def = routeById(route);
  const props: PageProps = { conn: state, status, demo, setDemo, refresh, busy, go };
  const drawerHidden = narrow && !navOpen;
  const mainHidden = narrow && navOpen;

  return (
    <div className={`shell${navOpen ? " shell--nav-open" : ""}${terminalRoute ? " shell--terminal" : ""}`}>
      <a
        className="skip-link"
        href="#content"
        onClick={(e) => {
          // The hash is the router — don't let "#content" navigate away.
          e.preventDefault();
          document.getElementById("content")?.focus();
        }}
      >
        Перейти к содержимому
      </a>
      <aside
        className="sidebar"
        id="sidebar"
        aria-label="Навигация"
        inert={drawerHidden}
        role={narrow ? "dialog" : undefined}
        aria-modal={narrow && navOpen ? true : undefined}
      >
        <div className="brand">
          <BrandMark size={34} />
          <div>
            <div className="brand__name">Untitled Echo</div>
            <div className="brand__sub">{hostname ?? "Пульт колонки"}</div>
          </div>
          <button ref={closeBtn} className="icon-btn sidebar__close" onClick={() => setNavOpen(false)} aria-label="Закрыть меню">
            <Icon name="close" />
          </button>
        </div>
        <nav aria-label="Разделы">
          {GROUPS.map((g) => (
            <div className="nav-group" key={g.title}>
              <div className="nav-group__title" id={`nav-${g.title}`}>
                {g.title}
              </div>
              <ul className="nav-list" aria-labelledby={`nav-${g.title}`}>
                {ROUTES.filter(g.filter).map((r) => (
                  <li key={r.id}>
                    <a
                      href={`#/${r.id}`}
                      className={`nav-item ${r.stage === "placeholder" ? "nav-item--soon" : ""}`}
                      aria-current={route === r.id ? "page" : undefined}
                    >
                      <Icon name={r.icon} size={16} />
                      <span>{r.title}</span>
                      {r.stage === "preview" && <span className="nav-item__tag">превью</span>}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
        <div className="sidebar__foot">
          <a className="device-card" href="#/connection">
            <Dot tone={view.tone} />
            <strong>{view.label}</strong>
            <span>{host ?? hint ?? (demo ? "Демо-данные" : "Идентификаторы скрыты")}</span>
          </a>
          <p className="sidebar__note">
            <Icon name="shield" size={13} />
            {status?.backend.read_only === false ? "Локальный доступ" : "Только чтение"}, без телеметрии
            {status && !hideIdentifiers && `, v${status.backend.version}`}
          </p>
        </div>
      </aside>
      <div className="scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />

      <div className="main" inert={mainHidden}>
        <header className="topbar">
          <button
            ref={menuBtn}
            className="icon-btn topbar__menu"
            onClick={() => setNavOpen(true)}
            aria-label="Открыть меню"
            aria-expanded={navOpen}
            aria-controls="sidebar"
          >
            <Icon name="menu" />
          </button>
          <div className="topbar__title">
            <h1 ref={heading} tabIndex={-1}>
              {def.title}
            </h1>
            <StageBadge stage={def.stage} data={!status ? "none" : status.synthetic ? "demo" : "real"} />
          </div>
          <div className="topbar__right">
            <a
              className="conn"
              href="#/connection"
              title={hint}
              aria-label={hint ? `Подключение: ${view.label}. ${hint}` : `Подключение: ${view.label}`}
            >
              <Dot tone={view.tone} />
              <span className="conn__label">{view.label}</span>
              {host && <span className="conn__host">{host}</span>}
            </a>
            <span className="sr-only" role="status" aria-live="polite">
              {view.label}
            </span>
            <Switch checked={demo} onChange={setDemo} label="Демо" hideLabelOnMobile title="Показывать вымышленные данные вместо опроса колонки" />
            <button className="icon-btn" onClick={refresh} disabled={busy} aria-label="Обновить статус" aria-busy={busy}>
              <Icon name="refresh" className={busy ? "spin" : ""} />
            </button>
          </div>
        </header>

        {demo && (
          <div className="demo-strip" role="note">
            <Icon name="flask" size={15} />
            <span>
              <strong>Демо-режим.</strong> Показаны вымышленные данные с пометкой [ДЕМО], колонка не опрашивается.
            </span>
            <button className="btn btn--sm btn--ghost" onClick={() => setDemo(false)}>
              Выключить демо
            </button>
          </div>
        )}

        <main className={terminalRoute ? "content content--terminal" : "content"} id="content" tabIndex={-1}>
          {route === "dashboard" && <Dashboard {...props} />}
          {route === "rgb" && <RgbStudio {...props} />}
          {route === "clock" && <ClockStudio {...props} />}
          {route === "audio" && <SpotifyPage {...props} />}
          {route === "presets" && <PresetsPage {...props} />}
          {route === "addons" && <AddonsPage {...props} />}
          {route === "monitor" && <MonitorPage {...props} />}
          {terminalRoute && (
            <TerminalInfo
              key={demo || status?.synthetic ? "demo" : "live"}
              conn={state}
              demo={demo}
              privacy={terminalPrivacy}
              onPrivacyChange={setTerminalPrivacy}
            />
          )}
          {route === "connection" && <ConnectionPage {...props} />}
          {route === "roadmap" && <RoadmapPage {...props} />}
        </main>
      </div>
    </div>
  );
}
