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

/** How long a page that could not be read waits before it may be asked for again, unless someone asks to retry. */
const RETRY_MS = 2000;

/** The change at the top, in place of the one with its id: the core tells only of the newest change. */
function withNewest(entries: readonly ChangeEntry[], change: ChangeEntry): ChangeEntry[] {
  return [change, ...entries.filter((entry) => entry.id !== change.id)];
}

/**
 * An asset's change history, as the core records it, read a page at a time from the newest. `changes.updated` events
 * keep the newest change current; the rest is read only as someone scrolls to it. Reading again keeps what shows until
 * the new pages land, so nothing flickers.
 */
export class ChangeList {
  readonly state = new Store<ChangesState>(INITIAL);
  readonly #client: () => CoreClient;
  readonly #assetId: string;
  readonly #setTimer: (delayMs: number, callback: () => void) => () => void;
  /** Counts reads started again from the newest page, so a page asked for before one lands nowhere. */
  #generation = 0;
  #reading: Promise<void> | null = null;
  /** The changes the core told of while a page was on its way, which that page may not have yet. */
  #arrived: ChangeEntry[] = [];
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

  /** Reads the newest page, once; resolves when it is read, also when another call started reading it. */
  load(): Promise<void> {
    if (this.state.get().loaded) return Promise.resolve();
    return this.#reading ?? this.#run((generation) => this.#readNewest(0, generation));
  }

  /** Reads the list again, as deep as it was read, as after Arcue reconnected or let go of copies. */
  reload(): Promise<void> {
    const { loaded, entries } = this.state.get();
    this.#generation++;
    this.#arrived = [];
    this.#clearRetry();
    const depth = loaded ? entries.length : 0;
    return this.#run((generation) => this.#readNewest(depth, generation));
  }

  /** Reads the page before the oldest read, when there is one and none is on its way. */
  more(): Promise<void> {
    const { loaded, earlier } = this.state.get();
    if (this.#reading) return this.#reading;
    if (!loaded || earlier === null || this.#retryAfter !== null) return Promise.resolve();
    return this.#run((generation) => this.#readOlder(earlier, generation));
  }

  /** Reads again the page that could not be read, at once. */
  retry(): Promise<void> {
    this.#clearRetry();
    return this.state.get().loaded ? this.more() : this.load();
  }

  /** Takes in the change the core recorded or moved on; null reads the list again, as after copies were let go. */
  apply(change: ChangeEntry | null): void {
    if (this.#disposed) return;
    if (change === null) {
      void this.reload();
      return;
    }
    const state = this.state.get();
    if (!state.loaded) void this.load();
    if (this.#reading) this.#arrived.push(change);
    if (state.loaded) this.state.patch({ entries: withNewest(state.entries, change) });
  }

  dispose(): void {
    this.#disposed = true;
    this.#clearRetry();
  }

  #clearRetry(): void {
    this.#retryAfter?.();
    this.#retryAfter = null;
  }

  #run(read: (generation: number) => Promise<void>): Promise<void> {
    const generation = this.#generation;
    this.state.patch({ loading: true });
    const reading: Promise<void> = read(generation)
      .then(() => {
        if (this.#current(generation)) this.#clearRetry();
      })
      .catch((error: unknown) => {
        if (!this.#current(generation)) return;
        this.state.patch({ failed: error instanceof Error ? error.message : String(error) });
        this.#clearRetry();
        this.#retryAfter = this.#setTimer(RETRY_MS, () => {
          this.#retryAfter = null;
        });
      })
      .finally(() => {
        if (this.#reading !== reading) return;
        this.#reading = null;
        this.#arrived = [];
        if (!this.#disposed) this.state.patch({ loading: false });
      });
    this.#reading = reading;
    return reading;
  }

  #current(generation: number): boolean {
    return !this.#disposed && generation === this.#generation;
  }

  #page(before: string | undefined) {
    return this.#client().query("changes.list", {
      assetId: this.#assetId,
      ...(before === undefined ? {} : { before }),
    });
  }

  /** Reads from the newest page down to at least `depth` changes, and shows them all at once. */
  async #readNewest(depth: number, generation: number): Promise<void> {
    let page = await this.#page(undefined);
    let entries: ChangeEntry[] = page.changes;
    while (page.earlier !== null && entries.length < depth && this.#current(generation)) {
      const known = new Set(entries.map((entry) => entry.id));
      page = await this.#page(page.earlier);
      entries = [...entries, ...page.changes.filter((entry) => !known.has(entry.id))];
    }
    if (!this.#current(generation)) return;
    for (const change of this.#arrived) entries = withNewest(entries, change);
    this.state.patch({ entries, earlier: page.earlier, loaded: true, failed: null });
  }

  async #readOlder(before: string, generation: number): Promise<void> {
    const page = await this.#page(before);
    if (!this.#current(generation)) return;
    const { entries } = this.state.get();
    const known = new Set(entries.map((entry) => entry.id));
    this.state.patch({
      entries: [...entries, ...page.changes.filter((entry) => !known.has(entry.id))],
      earlier: page.earlier,
      failed: null,
    });
  }
}
