import { useEffect, useRef, useState } from "react";
import { BrandMark } from "./components/Brand";
import { BUILT_ROUTES, EchoMatter, HeaderNav, ToneToggle } from "./components/Chrome";
import { Icon } from "./components/Icon";
import { Breadcrumbs, RouteCollection } from "./components/Breadcrumbs";
import { Dot, StageBadge, Switch } from "./components/ui";
import { parseHash, routeById, type RouteDef, type RouteId } from "./lib/nav";
import { logEvent, describeLinkChange } from "./lib/events";
import { freshness, POLL } from "./lib/freshness";
import { deviceLink, type Link, type LinkKind } from "./lib/link";
import { useTone } from "./lib/theme";
import type { ConnectionState, StatusPayload } from "./lib/types";
import { useStatus } from "./lib/useStatus";
import { isPolled, useLive, useLiveWatch } from "./lib/useLive";
import { AddonsPage, PresetsPage } from "./pages/Placeholders";
import { MonitorPage, SpotifyPage } from "./pages/LivePanels";
import { ClockStudio } from "./pages/ClockStudio";
import { ConnectionPage } from "./pages/ConnectionPage";
import { Dashboard } from "./pages/Dashboard";
import { RgbStudio } from "./pages/RgbStudio";
import { RoadmapPage } from "./pages/RoadmapPage";
import { SoundStudio } from "./pages/SoundStudio";
import { AnimationLibrary } from "./pages/AnimationLibrary";
import { SpeakOnSpeaker } from "./pages/SpeakOnSpeaker";
import { AssistantPreview } from "./pages/AssistantPreview";
import { VoidPage } from "./pages/VoidPage";
import { TerminalInfo } from "./pages/TerminalInfo";

export interface PageProps {
  conn: ConnectionState;
  /** The shared CONNECTED / CONNECTING / STALE / OFFLINE / DEMO verdict (lib/link.ts). */
  link: Link;
  status: StatusPayload | null;
  demo: boolean;
  setDemo: (v: boolean) => void;
  refresh: () => void;
  busy: boolean;
  go: (id: RouteId) => void;
}

const DEMO_KEY = "ane.demo";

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

/** The menu holds every section that works; unbuilt modules are not offered. */
const GROUPS: { title: string; filter: (r: RouteDef) => boolean }[] = [
  { title: "Обзор", filter: (r) => r.id === "dashboard" },
  { title: "Студии", filter: (r) => r.group === "studio" },
  { title: "Система", filter: (r) => r.group === "system" },
];

const STALE_LOG_DELAY_MS = 10_000;

function useTick(intervalMs: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

/**
 * The station link as every page sees it. Telemetry freshness is read along only while a page
 * polls it (no extra ADB requests); transitions are written to the session change log.
 */
function useDeviceLink(conn: ConnectionState, demo: boolean): Link {
  const now = useTick(2000);
  const metrics = useLiveWatch("metrics");
  const telemetry = isPolled("metrics") ? freshness(metrics, now, POLL.metrics).kind : null;
  const link = deviceLink(conn, demo, telemetry, now);
  const logged = useRef<LinkKind | null>(null);
  useEffect(() => {
    const write = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      const change = describeLinkChange(logged.current, link.kind);
      if (change) logEvent("link", `${change.text} · ${link.hint}`, change.tone);
      if (logged.current === null || change) logged.current = link.kind;
    };
    if (link.kind !== "stale") {
      write();
      return;
    }
    const id = window.setTimeout(write, STALE_LOG_DELAY_MS);
    return () => window.clearTimeout(id);
  }, [link.kind, link.hint]);
  return link;
}

export function App() {
  const [route, setRoute] = useState<RouteId>(() => parseHash(window.location.hash));
  const [demo, setDemoState] = useState<boolean>(readDemo);
  const [navOpen, setNavOpen] = useState(false);
  const [terminalPrivacy, setTerminalPrivacy] = useState(true);
  const tone = useTone();
  const def = routeById(route);
  const preview = def.stage === "preview";
  const { state, busy, refresh } = useStatus(demo, !preview);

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

  // Menu: focus inside on open, Esc to close, focus back to the menu button.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (navOpen) {
      wasOpen.current = true;
      closeBtn.current?.focus();
      const onKey = (e: KeyboardEvent | globalThis.KeyboardEvent) => {
        if (e.key === "Escape") setNavOpen(false);
      };
      document.addEventListener("keydown", onKey);
      return () => document.removeEventListener("keydown", onKey);
    }
    if (wasOpen.current) {
      wasOpen.current = false;
      if (document.activeElement === document.body || document.activeElement?.closest(".sidebar")) {
        menuBtn.current?.focus();
      }
    }
  }, [navOpen]);

  const setDemo = (v: boolean) => {
    writeDemo(v);
    setDemoState(v);
  };
  const go = (id: RouteId) => {
    window.location.hash = `/${id}`;
  };

  const status = state.kind === "ok" ? state.status : null;
  const terminalRoute = route === "terminal";
  const hideIdentifiers = preview || demo || (terminalRoute && terminalPrivacy);
  const info = useLive("info", !hideIdentifiers && status?.mode === "live");
  const hostname = !hideIdentifiers && info.value?.state === "ok" ? info.value.hostname : null;
  const view = useDeviceLink(state, demo);
  const host = !hideIdentifiers && !status?.synthetic ? status?.device.host : null;
  const hint = hideIdentifiers ? undefined : view.hint;
  const props: PageProps = { conn: state, link: view, status, demo, setDemo, refresh, busy, go };

  return (
    <div className={`shell${navOpen ? " shell--nav-open" : ""}${terminalRoute ? " shell--terminal" : ""}`}>
      <EchoMatter route={route} link={view.kind} tone={tone} />
      <a
        className="skip-link"
        href="#content"
        onClick={(e) => {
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
        inert={!navOpen}
        role="dialog"
        aria-modal={navOpen ? true : undefined}
      >
        <div className="brand">
          <BrandMark size={28} />
          <div className="brand__info">
            <div className="brand__name">Untitled Echo</div>
            <div className="brand__sub">{hostname ?? "Пульт колонки"}</div>
          </div>
          <button ref={closeBtn} className="icon-btn sidebar__close" onClick={() => setNavOpen(false)} aria-label="Закрыть меню">
            <Icon name="close" />
          </button>
        </div>
        <nav className="sidebar__nav" aria-label="Разделы">
          {GROUPS.map((g) => (
            <div className="nav-group" key={g.title}>
              <div className="nav-group__title" id={`nav-${g.title}`}>
                {g.title}
              </div>
              <ul className="nav-list" aria-labelledby={`nav-${g.title}`}>
                {BUILT_ROUTES.filter(g.filter).map((r) => (
                  <li key={r.id}>
                    <a
                      href={`#/${r.id}`}
                      className="nav-item"
                      aria-current={route === r.id ? "page" : undefined}
                    >
                      <Icon name={r.icon} size={16} />
                      <span className="nav-item__label">{r.title}</span>
                      {r.stage === "preview" && <span className="nav-item__tag">превью</span>}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
        <div className="sidebar__foot">
          {!preview && (
            <a className="device-card" href="#/connection">
              <Dot tone={view.tone} />
              <strong>{view.label}</strong>
              <span>{host ?? hint ?? (demo ? "Демо-данные" : "Идентификаторы скрыты")}</span>
            </a>
          )}
          <p className="sidebar__note">
            <Icon name="shield" size={13} />
            <span>
              {preview ? "Синтетические данные" : `${status?.backend.read_only === false ? "Локальный доступ" : "Только чтение"}, без телеметрии`}
              {status && !hideIdentifiers && `, v${status.backend.version}`}
            </span>
          </p>
        </div>
      </aside>
      <div className="scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />

      <div className="main" inert={navOpen}>
        <header className="topbar">
          <a className={`brand-link brand-link--${view.kind}`} href="#/dashboard">
            <BrandMark size={30} />
            <span>Untitled Echo</span>
          </a>
          <HeaderNav route={route} />
          <div className="topbar__right">
          {!preview && (
            <>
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
              <button className="icon-btn" onClick={refresh} disabled={busy} title="Обновить статус" aria-label="Обновить статус" aria-busy={busy}>
                <Icon name="refresh" size={16} className={busy ? "spin" : ""} />
              </button>
            </>
          )}
            <ToneToggle tone={tone} />
            <button
              ref={menuBtn}
              className="icon-btn topbar__menu"
              onClick={() => setNavOpen(true)}
              aria-label="Открыть меню"
              title="Все разделы"
              aria-expanded={navOpen}
              aria-controls="sidebar"
            >
              <Icon name="menu" />
            </button>
          </div>
        </header>
        <div className="pagehead">
          <Breadcrumbs page={def} />
          <div className="pagehead__row">
            <h1 ref={heading} tabIndex={-1}>
              {def.title}
            </h1>
            <StageBadge stage={def.stage} data={!status ? "none" : status.synthetic ? "demo" : "real"} />
          </div>
        </div>

        {demo && !preview && (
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
          {(route === "studios" || route === "system") && <RouteCollection id={route} />}
          {route === "rgb" && <RgbStudio {...props} />}
          {route === "clock" && <ClockStudio {...props} />}
          {route === "audio" && <SpotifyPage {...props} />}
          {route === "sounds" && <SoundStudio demo={demo || !!status?.synthetic} />}
          {route === "animations" && <AnimationLibrary />}
          {route === "speak" && <SpeakOnSpeaker demo={demo || !!status?.synthetic} />}
          {route === "assistants" && <AssistantPreview />}
          {route === "void" && <VoidPage demo={demo || !!status?.synthetic} />}
          {route === "presets" && <PresetsPage {...props} />}
          {route === "addons" && <AddonsPage {...props} />}
          {route === "monitor" && <MonitorPage {...props} />}
          {terminalRoute && (
            <TerminalInfo
              key={demo || status?.synthetic ? "demo" : "live"}
              conn={state}
              link={view}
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
