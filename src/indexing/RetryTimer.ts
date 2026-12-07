// Back-off timer for automatic retries (SPEC §8.9). No Obsidian dependencies.

/** Waits between attempts; the last one repeats. */
export const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000, 600_000];

/**
 * Runs `attempt` after a growing delay. The attempt returns true when there is nothing left to
 * retry (the delay starts over next time) and false to try again after the next delay.
 */
export class RetryTimer {
  private timer: number | null = null;
  private running = false;
  private failures = 0;

  constructor(
    private readonly attempt: () => Promise<boolean>,
    private readonly delays: readonly number[] = RETRY_DELAYS_MS,
  ) {}

  /** A retry is waiting or running. */
  get pending(): boolean {
    return this.timer !== null || this.running;
  }

  /** Retry after the next delay, unless a retry is already waiting or running. */
  schedule(): void {
    if (this.pending) return;
    const delay = this.delays[Math.min(this.failures, this.delays.length - 1)];
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.fire();
    }, delay);
  }

  /** Run a waiting retry at once (e.g. the network came back). */
  now(): void {
    if (this.timer === null) return;
    window.clearTimeout(this.timer);
    this.timer = null;
    void this.fire();
  }

  /** Drop a waiting retry and start the delays over. */
  reset(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    this.failures = 0;
  }

  private async fire(): Promise<void> {
    this.running = true;
    let done = false;
    try {
      done = await this.attempt();
    } catch (e) {
      console.warn("[semantic-vault-search] automatic retry failed", e);
    } finally {
      this.running = false;
    }
    if (done) this.failures = 0;
    else {
      this.failures++;
      this.schedule();
    }
  }
}
