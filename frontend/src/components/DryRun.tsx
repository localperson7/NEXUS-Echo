// "Check without writing": asks the backend what a write would send (a GET that never reaches
// the speaker) and shows the answer. Works while writes are locked, so the owner can review a
// request before approving a physical test.

import { useState } from "react";
import { Icon } from "./Icon";

export function DryRunButton({ run, disabled = false }: { run: () => Promise<string>; disabled?: boolean }) {
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{ tone: "info" | "bad"; text: string } | null>(null);

  async function check() {
    setPending(true);
    setResult(null);
    try {
      setResult({ tone: "info", text: await run() });
    } catch (error) {
      setResult({ tone: "bad", text: error instanceof Error ? error.message : "Проверка не удалась." });
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="dryrun">
      <button className="btn" onClick={() => void check()} disabled={disabled || pending} aria-busy={pending}>
        <Icon name="eye" size={15} />
        {pending ? "Проверяю…" : "Проверить без записи"}
      </button>
      <div aria-live="polite">
        {result && <p className={`feedback feedback--${result.tone === "bad" ? "bad" : "info"}`}>{result.text}</p>}
      </div>
    </div>
  );
}
