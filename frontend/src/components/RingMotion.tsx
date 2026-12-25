import { useState } from "react";
import { animationQuery, RING_EFFECTS, sendRingAnimation, type RingAnimation } from "../lib/ringMotion";
import { Icon } from "./Icon";
import { RangeField, Segmented } from "./ui";

const HOLDS = [{ value: "10", label: "10 с" }, { value: "60", label: "1 мин" }, { value: "300", label: "5 мин" }, { value: "900", label: "15 мин" }];

/** A real animation on the speaker's ring. The loop runs on the speaker and leaves when Alice draws. */
export function RingMotion({ color, percent, refresh }: { color: string; percent: number; refresh: () => void }) {
  const [effect, setEffect] = useState<RingAnimation["effect"]>("spin");
  const [second, setSecond] = useState("#000000");
  const [speed, setSpeed] = useState(3);
  const [duration, setDuration] = useState(60);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  const info = RING_EFFECTS.find((e) => e.id === effect)!;

  async function run(action: RingAnimation | "stop") {
    setBusy(true);
    setNote(null);
    try {
      await sendRingAnimation(action);
      setNote({ tone: "ok", text: action === "stop" ? "Анимация остановлена, кольцо погашено." : "Колонка крутит анимацию." });
    } catch (error) {
      setNote({ tone: "bad", text: error instanceof Error ? error.message : "Не получилось." });
    } finally {
      setBusy(false);
      refresh();
    }
  }

  return (
    <div className="devact ringmotion">
      <h3 className="ringmotion__title">Анимация на колонке</h3>
      <div className="chips" role="group" aria-label="Анимация">
        {RING_EFFECTS.map((e) => (
          <button key={e.id} type="button" className="chip-btn" aria-pressed={effect === e.id} onClick={() => setEffect(e.id)}>{e.name}</button>
        ))}
      </div>
      <p className="field__help">{info.help} Цвет и яркость берутся из настроек выше.</p>
      {effect !== "rainbow" && effect !== "timer" && (
        <label className="ringmotion__color">
          <span>Второй цвет</span>
          <input type="color" value={second} onChange={(e) => setSecond(e.target.value)} />
        </label>
      )}
      {effect !== "timer" && <RangeField label="Скорость" value={speed} display={`${speed} из 5`} min={1} max={5} step={1} onChange={(v) => setSpeed(Math.round(v))} />}
      <Segmented<string> wide label="Сколько крутить" value={String(duration)} onChange={(v) => setDuration(Number(v))} options={HOLDS} />
      <button type="button" className="btn btn--primary" disabled={busy} aria-busy={busy}
        onClick={() => void run({ effect, color, second, percent, speed, duration })}>
        <Icon name="send" size={15} /> Запустить
      </button>
      <button type="button" className="btn" disabled={busy} onClick={() => void run("stop")}>Остановить</button>
      <p className="field__help" aria-live="polite">{note?.text}</p>
    </div>
  );
}

export { animationQuery };
