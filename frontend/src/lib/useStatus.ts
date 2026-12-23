import { useCallback, useEffect, useRef, useState } from "react";
import { fetchStatus } from "./api";
import type { ConnectionState, StatusPayload } from "./types";

const POLL_MS = 15_000;

export function useStatus(demo: boolean) {
  const [state, setState] = useState<ConnectionState>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  const lastGood = useRef<StatusPayload | null>(null);
  const seq = useRef(0);

  const load = useCallback(
    async (refresh = false) => {
      const my = ++seq.current;
      setBusy(true);
      try {
        const status = await fetchStatus({ demo, refresh });
        if (my !== seq.current) return;
        // Never keep a demo payload as "last known good" real data.
        if (!status.synthetic) lastGood.current = status;
        setState({ kind: "ok", status });
      } catch (e) {
        if (my !== seq.current) return;
        setState({
          kind: "backend-error",
          message: e instanceof Error ? e.message : String(e),
          lastGood: lastGood.current,
        });
      } finally {
        if (my === seq.current) setBusy(false);
      }
    },
    [demo],
  );

  useEffect(() => {
    setState({ kind: "loading" });
    void load();
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, POLL_MS);
    return () => window.clearInterval(id);
  }, [load]);

  return { state, busy, refresh: () => load(true) };
}
