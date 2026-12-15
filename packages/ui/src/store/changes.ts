import type { ChangeEntry, CoreClient } from "@arcue/protocol";
import { Store } from "./observable";

export interface ChangesState {
  /** The changes read so far, newest first. */
  entries: readonly ChangeEntry[];
  /** The cursor of the page before the oldest read, or null once the original is read. */
  earlier: string | null;
  /** Whether the newest page was read. */
  loaded: boolean;
  /** Whether a page is on its way. */
  loading: boolean;
  /** Why the last page could not be read, or null. */
  failed: string | null;
}

const INITIAL: ChangesState = { entries: [], earlier: null, loaded: false, loading: false, failed: null };

/** How long a page that could not be read waits before it may be asked for again. */
const RETRY_MS = 2000;

/**
 * An asset's change history, as the core records it, read a page at a time from the newest. `changes.updated` events
 * keep the newest change current; the rest is read only as someone scrolls to it.
 */
export class ChangeList {
  readonly state = new Store<ChangesState>(INITIAL);
  readonly #client: () => CoreClient;
  readonly #assetId: string;
  readonly #setTimer: (delayMs: number, callback: () => void) => () => void;
  /** Counts resets, so a page asked for before one lands nowhere. */
  #generation = 0;
  #retryAfter: (() => void) | null = null;
  #disposed = false;

  constructor(
    assetId: string,
    client: () => CoreClient,
    setTimer: (delayMs: number, callback: () => void) => () => void,
  ) {
    this.#assetId = assetId;
    this.#client = client;
    this.#setTimer = setTimer;
  }

  /** Reads the newest page, once. */
  load(): Promise<void> {
    const { loaded, loading } = this.state.get();
    if (loaded || loading) return Promise.resolve();
    return this.#read(undefined);
  }

  /** Reads the page before the oldest read, when there is one and none is on its way. */
  more(): Promise<void> {
    const { loaded, loading, earlier } = this.state.get();
    if (!loaded || loading || earlier === null || this.#retryAfter !== null) return Promise.resolve();
    return this.#read(earlier);
  }

  /** Reads again the page that could not be read, at once. */
  retry(): Promise<void> {
    this.#retryAfter?.();
    this.#retryAfter = null;
    return this.state.get().loaded ? this.more() : this.load();
  }

  /** Takes in a change the core recorded or moved on; null reads the newest page again, as after copies were let go. */
  apply(change: ChangeEntry | null): void {
    if (this.#disposed) return;
    const state = this.state.get();
    if (change === null || !state.loaded) {
      this.#reset();
      if (state.loaded || state.loading) void this.#read(undefined);
      return;
    }
    const entries = state.entries.filter((entry) => entry.id !== change.id);
    this.state.patch({ entries: [change, ...entries] });
  }

  dispose(): void {
    this.#disposed = true;
    this.#retryAfter?.();
    this.#retryAfter = null;
  }

  #reset(): void {
    this.#generation++;
    this.#retryAfter?.();
    this.#retryAfter = null;
    this.state.set(INITIAL);
  }

  async #read(before: string | undefined): Promise<void> {
    const generation = this.#generation;
    this.state.patch({ loading: true });
    try {
      const page = await this.#client().query("changes.list", {
        assetId: this.#assetId,
        ...(before === undefined ? {} : { before }),
      });
      if (this.#disposed || generation !== this.#generation) return;
      const known = new Set(this.state.get().entries.map((entry) => entry.id));
      const entries =
        before === undefined
          ? page.changes
          : [...this.state.get().entries, ...page.changes.filter((entry) => !known.has(entry.id))];
      this.state.patch({ entries, earlier: page.earlier, loaded: true, loading: false, failed: null });
    } catch (error) {
      if (this.#disposed || generation !== this.#generation) return;
      this.state.patch({ loading: false, failed: error instanceof Error ? error.message : String(error) });
      this.#retryAfter = this.#setTimer(RETRY_MS, () => {
        this.#retryAfter = null;
      });
    }
  }
}
