import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RetryTimer } from "../src/indexing/RetryTimer";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("waits longer after each failure and starts over after a success", async () => {
  const results = [false, false, true];
  const attempt = vi.fn(async () => results.shift() ?? true);
  const r = new RetryTimer(attempt, [10, 20, 40]);
  r.schedule();
  r.schedule(); // already waiting
  await vi.advanceTimersByTimeAsync(10);
  expect(attempt).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(19);
  expect(attempt).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(attempt).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(40);
  expect(attempt).toHaveBeenCalledTimes(3);
  expect(r.pending).toBe(false);
  r.schedule();
  await vi.advanceTimersByTimeAsync(10); // the first delay again
  expect(attempt).toHaveBeenCalledTimes(4);
});

it("keeps the last delay, runs a waiting retry on request and can be cancelled", async () => {
  const attempt = vi.fn(async () => false);
  const r = new RetryTimer(attempt, [10, 20]);
  r.schedule();
  await vi.advanceTimersByTimeAsync(10 + 20 + 20);
  expect(attempt).toHaveBeenCalledTimes(3);
  r.now();
  await vi.advanceTimersByTimeAsync(0);
  expect(attempt).toHaveBeenCalledTimes(4);
  r.reset();
  await vi.advanceTimersByTimeAsync(100);
  expect(attempt).toHaveBeenCalledTimes(4);
  r.now(); // nothing waiting
  expect(attempt).toHaveBeenCalledTimes(4);
});
