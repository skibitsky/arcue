import type { Clock } from "./platform";

interface Timer {
  id: number;
  due: number;
  callback: () => void;
}

/** A clock that moves only when told to, for deterministic tests. */
export class ManualClock implements Clock {
  #epoch: number;
  #elapsed = 0;
  #nextId = 1;
  #timers: Timer[] = [];

  constructor(startMs = Date.UTC(2026, 0, 1)) {
    this.#epoch = startMs;
  }

  now(): number {
    return this.#epoch + this.#elapsed;
  }

  monotonicMs(): number {
    return this.#elapsed;
  }

  setTimer(delayMs: number, callback: () => void): () => void {
    const timer = { id: this.#nextId++, due: this.#elapsed + Math.max(0, delayMs), callback };
    this.#timers.push(timer);
    return () => {
      this.#timers = this.#timers.filter((other) => other !== timer);
    };
  }

  get pendingTimers(): number {
    return this.#timers.length;
  }

  /** Moves time forward without running timers, as a computer that sleeps: those that fell due run at the next `advance`. */
  sleep(ms: number): void {
    this.#elapsed += ms;
    for (const timer of this.#timers) timer.due = Math.max(timer.due, this.#elapsed);
  }

  /** Sets the wall clock by `ms`, as a clock that is set; timers stay as far off as they were. */
  jump(ms: number): void {
    this.#epoch += ms;
  }

  /** Moves time forward, running each timer that falls due in order of due time. */
  advance(ms: number): void {
    const target = this.#elapsed + ms;
    for (;;) {
      const next = this.#timers.filter((timer) => timer.due <= target).sort((a, b) => a.due - b.due || a.id - b.id)[0];
      if (!next) break;
      this.#timers = this.#timers.filter((timer) => timer !== next);
      this.#elapsed = next.due;
      next.callback();
    }
    this.#elapsed = target;
  }
}
