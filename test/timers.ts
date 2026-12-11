import { vi } from "bun:test";

/**
 * Bun's fake timers are synchronous only. These stand in for the async timer helpers it lacks by
 * letting promise reactions settle around each advancement.
 */

/** One real event-loop turn: fake timers leave `setImmediate` real, and it runs after every queued promise reaction. */
function settle(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}

/** Advance fake time by `ms`, with promise reactions settled before and after. */
export async function advanceTimersByTimeAsync(ms: number): Promise<void> {
  await settle();
  vi.advanceTimersByTime(ms);
  await settle();
}

/** Run fake timers, and the timers their promise reactions schedule, until none is left. */
export async function runAllTimersAsync(): Promise<void> {
  await settle();
  while (vi.getTimerCount() > 0) {
    vi.runAllTimers();
    await settle();
  }
}
