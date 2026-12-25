import { useLayoutEffect, useRef, useState } from "react";
import { fetchStatus } from "./api";
import type { ConnectionState, StatusPayload } from "./types";

const POLL_MS = 15_000;
const LOADING: ConnectionState = { kind: "loading" };

export function useStatus(demo: boolean, enabled = true) {
  const [state, setState] = useState<ConnectionState>(LOADING);
  const [busy, setBusy] = useState(false);
  const lastGood = useRef<StatusPayload | null>(null);
  const refresh = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    setState(LOADING);
    if (!enabled) {
      setBusy(false);
      return;
    }
    let request: AbortController | undefined;
    async function load(refresh = false) {
      request?.abort();
      request = new AbortController();
      const { signal } = request;
      setBusy(true);
      try {
        const status = await fetchStatus({ demo, refresh, signal });
        if (signal.aborted) return;
        // Never keep a demo payload as "last known good" real data.
        if (!status.synthetic) lastGood.current = status;
        setState({ kind: "ok", status });
      } catch (e) {
        if (signal.aborted) return;
        setState({
          kind: "backend-error",
          message: e instanceof Error ? e.message : String(e),
          lastGood: lastGood.current,
        });
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    }
    refresh.current = () => void load(true);
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, POLL_MS);
    // Back from a hidden tab: check at once instead of showing an old probe for up to 15 s.
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      refresh.current = null;
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(timer);
      request?.abort();
    };
  }, [demo, enabled]);

  return {
    state: enabled ? state : LOADING,
    busy: enabled && busy,
    refresh() {
      if (enabled) refresh.current?.();
    },
  };
}
