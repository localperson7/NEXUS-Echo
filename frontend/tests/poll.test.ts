import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { startPolling } from "../src/lib/poll";

/** A task whose completion the test controls, to simulate a slow speaker. */
function controllable() {
  let calls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const pending: Array<() => void> = [];
  const task = async () => {
    calls++;
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise<void>((resolve) => pending.push(resolve));
    inFlight--;
  };
  const settle = async () => {
    pending.shift()?.();
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return { task, settle, stats: () => ({ calls, inFlight, maxInFlight }) };
}

test("a slow request is never overlapped by the schedule or by manual refreshes", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { task, settle, stats } = controllable();
    const poller = startPolling(task, 1000);
    assert.equal(stats().calls, 1);
    mock.timers.tick(5000); // request still pending: no timer was armed
    poller.trigger();
    poller.trigger();
    assert.deepEqual(stats(), { calls: 1, inFlight: 1, maxInFlight: 1 });
    await settle(); // the two triggers coalesce into exactly one follow-up
    assert.equal(stats().calls, 2);
    await settle();
    assert.equal(stats().calls, 2, "next run waits for the interval");
    mock.timers.tick(999);
    assert.equal(stats().calls, 2);
    mock.timers.tick(1);
    assert.equal(stats().calls, 3);
    assert.equal(stats().maxInFlight, 1);
    poller.stop();
  } finally {
    mock.timers.reset();
  }
});

test("stop aborts the in-flight request and cancels the schedule", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let signal: AbortSignal | undefined;
    let calls = 0;
    const poller = startPolling(async (s) => { calls++; signal = s; }, 1000);
    await Promise.resolve();
    poller.stop();
    assert.equal(signal?.aborted, true);
    mock.timers.tick(10_000);
    poller.trigger();
    assert.equal(calls, 1);
  } finally {
    mock.timers.reset();
  }
});

test("inactive (hidden) periods skip the network but keep the schedule alive", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let visible = false;
    let calls = 0;
    const poller = startPolling(async () => { calls++; }, 1000, { active: () => visible });
    mock.timers.tick(3000);
    assert.equal(calls, 0);
    visible = true;
    poller.trigger(); // what the visibilitychange handler does
    assert.equal(calls, 1);
    poller.stop();
  } finally {
    mock.timers.reset();
  }
});

test("a task that throws is logged and polling continues", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const logged = mock.method(console, "error", () => {});
  try {
    let calls = 0;
    const poller = startPolling(async () => { calls++; throw new Error("boom"); }, 1000);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal(logged.mock.callCount(), 1);
    mock.timers.tick(1000);
    assert.equal(calls, 2);
    poller.stop();
  } finally {
    logged.mock.restore();
    mock.timers.reset();
  }
});

test("the poll interval can follow its subscribers (read before each wait)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let interval = 5000;
  let runs = 0;
  const poller = startPolling(async () => { runs += 1; }, () => interval);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(runs, 1);
  interval = 15000;
  t.mock.timers.tick(5000); // the wait was scheduled with 5 s before the change
  await Promise.resolve(); await Promise.resolve();
  assert.equal(runs, 2);
  t.mock.timers.tick(5000);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(runs, 2, "now waits 15 s");
  t.mock.timers.tick(10000);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(runs, 3);
  poller.stop();
});
