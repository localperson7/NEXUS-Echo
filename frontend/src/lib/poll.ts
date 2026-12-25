/**
 * Sequential poller: the next request is scheduled only after the previous one
 * settles, so a slow speaker can never pile up overlapping requests.
 * `trigger()` asks for an immediate refresh; while a request is in flight it is
 * coalesced into a single follow-up run instead of a parallel one.
 */
export interface Poller {
  stop(): void;
  trigger(): void;
}

export interface PollOptions {
  /** Skip the network while this returns false (e.g. a hidden tab); the schedule keeps ticking. */
  active?: () => boolean;
}

export function startPolling(
  task: (signal: AbortSignal) => Promise<void>,
  /** A number, or a function read before each wait (lets the interval follow its subscribers). */
  intervalMs: number | (() => number),
  { active = () => true }: PollOptions = {},
): Poller {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let followUp = false;
  let stopped = false;

  async function run(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    if (stopped) return;
    if (running) {
      followUp = true;
      return;
    }
    if (active()) {
      running = true;
      try {
        await task(controller.signal);
      } catch (error) {
        // Tasks report their own failures to the UI; an escaped error is a bug,
        // but it must not silently end live monitoring.
        console.error("ANE poll task failed", error);
      } finally {
        running = false;
      }
    }
    if (stopped) return;
    if (followUp) {
      followUp = false;
      return run();
    }
    timer = setTimeout(() => void run(), typeof intervalMs === "function" ? intervalMs() : intervalMs);
  }

  void run();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      controller.abort();
    },
    trigger() {
      void run();
    },
  };
}
