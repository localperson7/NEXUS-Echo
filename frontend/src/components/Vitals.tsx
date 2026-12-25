import type { ReactNode } from "react";
import { Icon, type IconId } from "./Icon";
import { freshnessLabel, readingAge, type Freshness } from "../lib/freshness";
import { history } from "../lib/history";
import { bytesParts, formatBytes, percentOf, usageTone, type Info, type Metrics } from "../lib/live";
import { Sparkline } from "./Visuals";

const whole = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 });
const oneDecimal = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 });

/** Big-number device vitals with session sparklines, shared by the dashboard and the monitor. */

function Vital({
  icon, label, value, unit, detail, tone, spark, stale,
}: {
  icon: IconId;
  stale: Freshness["kind"] | null;
  label: string;
  value: string | null;
  unit?: string;
  detail?: string | null;
  tone?: "ok" | "warn" | "bad";
  spark?: ReactNode;
}) {
  return (
    <div className={`vital glass${tone && tone !== "ok" ? ` vital--${tone}` : ""}`}>
      <dt className="vital__label">
        <span className="vital__title">
          <Icon name={icon} size={14} className="vital__icon" />
          <span>{label}</span>
        </span>
        {stale && value !== null && (
          <span className={`stale-tag${stale === "offline" ? " stale-tag--offline" : ""}`}>
            {stale === "offline" ? "нет связи" : "устарело"}
          </span>
        )}
      </dt>
      <dd className="vital__value">
        {value ?? "—"}
        {value !== null && unit && <span className="vital__unit">{unit}</span>}
      </dd>
      {detail && <dd className="vital__detail">{detail}</dd>}
      {spark && <dd className="vital__spark">{spark}</dd>}
    </div>
  );
}

/**
 * One sentence under the vitals. For a cached reading it always says it is not current
 * and when it was taken.
 */
export function vitalsNote(f: Freshness & { now: number }, liveNote: string | null): string | null {
  if (f.kind === "live") return liveNote;
  if (f.kind === "waiting") return null;
  const when = f.okAt === null ? "" : ` Показаны последние значения: ${readingAge(f.okAt, f.now)}.`;
  return `${f.kind === "offline" ? "Нет связи." : "Устарело."} ${f.reason ?? ""}${when}`.replace(/\s+/g, " ").trim();
}

export function Vitals({ metrics, info, note, fresh = null }: {
  metrics: Metrics | null;
  info: Info | null;
  note: string | null;
  /** Freshness of `metrics`; anything but live marks every value. */
  fresh?: (Freshness & { now: number }) | null;
}) {
  const m = metrics;
  const stale = fresh && fresh.kind !== "live" && fresh.kind !== "waiting" && m ? fresh.kind : null;
  const ram = m ? percentOf(m.ram_used_bytes, m.ram_total_bytes) : null;
  const storageUsed = m && m.storage_total_bytes !== null && m.storage_available_bytes !== null
    ? m.storage_total_bytes - m.storage_available_bytes : null;
  const storage = m ? percentOf(storageUsed, m.storage_total_bytes) : null;
  const cpuNote = [
    info?.cpu_cores && `${info.cpu_cores} ядра`,
    info?.cpu_max_mhz && `до ${oneDecimal.format(info.cpu_max_mhz / 1000)} ГГц`,
  ].filter(Boolean).join(", ");
  return (
    <section aria-label="Показатели колонки" data-freshness={fresh?.kind ?? undefined}>
      <dl className={`vitals${stale ? ` vitals--${stale}` : ""}`}>
        <Vital icon="cpu" stale={stale} label="Процессор" value={m?.cpu_percent == null ? null : whole.format(m.cpu_percent)} unit="%"
          detail={m && m.cpu_percent === null ? "нужен второй замер" : cpuNote || null}
          tone={m?.cpu_percent == null ? undefined : usageTone(m.cpu_percent)}
          spark={<Sparkline points={history("cpu")} max={100} label="Загрузка процессора за сеанс" />} />
        <Vital icon="memory" stale={stale} label="Память" value={m?.ram_used_bytes == null ? null : whole.format(m.ram_used_bytes / 1024 ** 2)}
          unit={m?.ram_total_bytes ? `из ${whole.format(m.ram_total_bytes / 1024 ** 2)} МиБ` : "МиБ"}
          detail={ram === null ? null : `занято ${whole.format(ram)}%`}
          tone={ram === null ? undefined : usageTone(ram)}
          spark={<Sparkline points={history("ram")} max={100} label="Занятая память за сеанс" />} />
        <Vital icon="thermometer" stale={stale} label="Температура" value={m?.temperature_c == null ? null : whole.format(m.temperature_c)} unit="°C"
          detail={m?.temperature_sensor ? `датчик ${m.temperature_sensor}` : m ? "датчик не найден" : null}
          spark={<Sparkline points={history("temp")} min={20} max={90} label="Температура за сеанс" />} />
        <Vital icon="hard-drive" stale={stale} label="Свободно на /data"
          value={m?.storage_available_bytes == null ? null : bytesParts(m.storage_available_bytes)[0]}
          unit={m?.storage_available_bytes == null ? undefined : bytesParts(m.storage_available_bytes)[1]}
          detail={storage === null || m?.storage_total_bytes == null ? null
            : `занято ${whole.format(storage)}% из ${formatBytes(m.storage_total_bytes)}`}
          tone={storage === null ? undefined : usageTone(storage)}
          spark={storage === null ? undefined
            : <meter className="meter" min={0} max={100} low={80} high={90} optimum={0} value={storage} aria-label="Заполнение /data" />} />
      </dl>
      {note && (
        <p className={`vitals__note${stale ? ` vitals__note--${stale}` : ""}`} role={stale ? "status" : undefined}
          title={fresh && stale ? freshnessLabel(fresh, fresh.now) : undefined}>
          {note}
        </p>
      )}
    </section>
  );
}
