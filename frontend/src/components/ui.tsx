import { useId, type ReactNode } from "react";
import { CAP_LABEL, type Tone } from "../lib/status";
import type { Capability, CapStatus } from "../lib/types";
import { Icon, type IconId } from "./Icon";

/* ---------- Containers ---------- */

export function Panel({
  title,
  desc,
  actions,
  children,
  flush = false,
  className = "",
  labelledBy,
}: {
  title?: ReactNode;
  desc?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  /** body without padding — for lists/tables that draw their own rows */
  flush?: boolean;
  className?: string;
  labelledBy?: string;
}) {
  const autoId = useId();
  const headingId = title ? autoId : labelledBy;
  return (
    <section className={`panel ${className}`} aria-labelledby={headingId}>
      {(title || actions) && (
        <header className="panel__head">
          <div>
            {title && (
              <h2 className="panel__title" id={autoId}>
                {title}
              </h2>
            )}
            {desc && <p className="panel__desc">{desc}</p>}
          </div>
          {actions && <div className="panel__actions">{actions}</div>}
        </header>
      )}
      <div className={flush ? "panel__body panel__body--flush" : "panel__body"}>{children}</div>
    </section>
  );
}

export function Callout({
  tone = "info",
  icon = "info",
  title,
  children,
}: {
  tone?: "info" | "warn" | "bad" | "plain";
  icon?: IconId;
  title?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className={`callout callout--${tone}`} role={tone === "bad" ? "alert" : undefined}>
      <Icon name={icon} size={16} />
      <div>
        {title && <strong className="callout__title">{title}</strong>}
        {children}
      </div>
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  children,
  actions,
  tone,
}: {
  icon: IconId;
  title: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  tone?: "bad";
}) {
  return (
    <div className={`empty ${tone ? `empty--${tone}` : ""}`}>
      <div className="empty__icon" aria-hidden="true">
        <Icon name={icon} size={18} />
      </div>
      <h2 className="empty__title">{title}</h2>
      {children && <div className="empty__body">{children}</div>}
      {actions && <div className="row">{actions}</div>}
    </div>
  );
}

/* ---------- Status ---------- */

export function Dot({ tone }: { tone: Tone }) {
  return <span className={`dot dot--${tone}`} aria-hidden="true" />;
}

export function Badge({ tone, children }: { tone: Tone | "muted"; children: ReactNode }) {
  return <span className={`badge badge--${tone}`}>{children}</span>;
}

const CAP_TONE: Record<CapStatus, Tone | "muted"> = {
  available: "ok",
  unavailable: "bad",
  locked: "muted",
  planned: "idle",
};

export function CapBadge({ status }: { status: CapStatus }) {
  return (
    <Badge tone={CAP_TONE[status]}>
      {status === "locked" && <Icon name="lock" size={12} />}
      {CAP_LABEL[status]}
    </Badge>
  );
}

export function StageBadge({
  stage,
  data,
}: {
  stage: "live" | "preview" | "placeholder" | "docs";
  /** where page data currently comes from — never claim "real" for demo/no data */
  data: "real" | "demo" | "none";
}) {
  switch (stage) {
    case "live":
      if (data === "demo") return <Badge tone="demo">Демо-данные</Badge>;
      if (data === "none") return <Badge tone="muted">Нет данных</Badge>;
      return <Badge tone="ok">Реальные данные</Badge>;
    case "preview":
      return <Badge tone="idle">Локальный предпросмотр</Badge>;
    case "placeholder":
      return <Badge tone="muted">Не реализовано</Badge>;
    case "docs":
      return <Badge tone="muted">Документация</Badge>;
  }
}

export function KV({ rows }: { rows: [ReactNode, ReactNode][] }) {
  return (
    <dl className="kv">
      {rows.map(([k, v], i) => (
        <div className="kv__row" key={i}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/* ---------- Controls ---------- */

export function Switch({
  checked,
  onChange,
  label,
  row = false,
  hideLabelOnMobile = false,
  title,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  row?: boolean;
  hideLabelOnMobile?: boolean;
  title?: string;
}) {
  return (
    <label className={`switch ${row ? "switch--row" : ""}`} title={title}>
      <input type="checkbox" role="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="switch__track" aria-hidden="true" />
      <span className={hideLabelOnMobile ? "switch__label" : undefined}>{label}</span>
    </label>
  );
}

/** Segmented control built on native radios: arrow keys, focus and
 *  screen-reader semantics come from the browser. */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  wide = false,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  /** Stretch to the container, options share the width equally. */
  wide?: boolean;
}) {
  const name = useId();
  return (
    <fieldset className={wide ? "segmented segmented--wide" : "segmented"}>
      <legend className="sr-only">{label}</legend>
      {options.map((o) => (
        <label key={o.value}>
          <input type="radio" name={name} value={o.value} checked={value === o.value} onChange={() => onChange(o.value)} />
          <span>{o.label}</span>
        </label>
      ))}
    </fieldset>
  );
}

export function RangeField({
  label,
  value,
  display,
  min,
  max,
  step,
  onChange,
}: {
  label: string;
  value: number;
  display: string;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
}) {
  const id = useId();
  return (
    <div className="field">
      <div className="field__head">
        <label htmlFor={id}>{label}</label>
        <output className="field__value" htmlFor={id}>
          {display}
        </output>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-valuetext={display}
        onChange={(e) => onChange(+e.target.value)}
      />
    </div>
  );
}

/** A device-write action that is intentionally unavailable. The reason is
 *  visible text (not a tooltip) and is linked to the button for AT. */
export function WriteLock({ label, cap, next }: { label: string; cap: Capability | undefined; next?: string }) {
  const id = useId();
  return (
    <div className="write-lock">
      <div className="row">
        <span className="subtle small">Статус</span>
        {cap ? <CapBadge status={cap.status} /> : <Badge tone="muted">Нет данных</Badge>}
      </div>
      <p className="write-lock__reason" id={id}>
        <Icon name="lock" size={14} />
        <span>
          {cap?.note ?? "Бэкенд не сообщил статус этой операции."}
          {next && <> {next}</>}
        </span>
      </p>
      <button className="btn" disabled aria-describedby={id}>
        {label}
      </button>
    </div>
  );
}

/* ---------- Placeholder module ---------- */

/** Honest placeholder for a module that has no verified API yet. */
export function ModulePlaceholder({
  intro,
  needs,
  sources,
  planned,
}: {
  intro: ReactNode;
  needs: string[];
  sources: string[];
  planned: string[];
}) {
  const cols: [string, string[]][] = [
    ["Что нужно проверить", needs],
    ["Где искать API", sources],
    ["Что появится", planned],
  ];
  return (
    <div className="panel">
      <div className="module-intro">
        <div className="row">
          <Badge tone="muted">
            <Icon name="lock" size={12} /> Модуль ещё не реализован
          </Badge>
        </div>
        <p>{intro}</p>
      </div>
      <div className="module-cols">
        {cols.map(([title, items]) => (
          <section key={title}>
            <h2>{title}</h2>
            <ul className="list">
              {items.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
