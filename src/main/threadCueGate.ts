// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-49 CueGenerationGate translated from macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/App/AppModel+ThreadCue.swift
// A small FIFO pool bounds concurrent one-shot cue generations so background
// summaries never starve user turns.

/** FIFO concurrency gate matching the frozen two-slot cue-generation pool. */
export class CueGenerationGate {
  readonly limit: number;
  private activeCount = 0;
  private readonly waiters: Array<{
    isCancelled: (() => boolean) | undefined;
    grant: () => void;
  }> = [];

  constructor(limit = 2) {
    this.limit = Math.max(1, limit);
  }

  /** Run inside a FIFO slot. The cancellation probe is logical cancellation:
   *  a waiter cancelled while queued is skipped without consuming a slot, and
   *  one invalidated just after acquisition releases the slot without starting. */
  async withCueGenerationSlot<T>(
    operation: () => Promise<T>,
    isCancelled?: () => boolean,
  ): Promise<T | null> {
    if (isCancelled?.() === true) return null;
    await this.acquire(isCancelled);
    if (isCancelled?.() === true) {
      this.release();
      return null;
    }
    try {
      return await operation();
    } finally {
      this.release();
    }
  }

  private acquire(isCancelled?: () => boolean): Promise<void> {
    if (this.activeCount < this.limit) {
      this.activeCount += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiters.push({
        isCancelled,
        grant: () => {
          this.activeCount += 1;
          resolve();
        },
      });
    });
  }

  private release(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      if (next.isCancelled?.() === true) continue;
      next.grant();
      return;
    }
    this.activeCount = Math.max(0, this.activeCount - 1);
  }
}
