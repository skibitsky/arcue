import { fileNameOf } from "@arcue/scene";
import { Store } from "./observable";

export interface OpeningState {
  /** The share of the file downloaded so far, from 0 to 1, or null while no download of a known size runs. */
  progress: number | null;
}

/**
 * A tab for a file the host must download or read before the core can open it. The asset's tab takes its place when
 * the core shows the file in this window.
 */
export class OpeningTab {
  readonly id: string;
  /** The path the host opens the file at. */
  readonly path: string;
  readonly state = new Store<OpeningState>({ progress: null });
  /** When the tab appeared, in `performance.now()` time. */
  readonly startedAt: number;
  /** The empty tab this tab took the place of. */
  readonly replaced: string | null;
  #cancelled = false;
  readonly #remove: (tab: OpeningTab, ended: boolean) => void;

  constructor(id: string, path: string, replaced: string | null, remove: (tab: OpeningTab, ended: boolean) => void) {
    this.id = id;
    this.path = path;
    this.replaced = replaced;
    this.startedAt = performance.now();
    this.#remove = remove;
  }

  get name(): string {
    return fileNameOf(this.path);
  }

  /**
   * Whether the person closed the tab before the core showed the file. The host then does not open the file, or closes
   * the asset when its open was under way, since the asset gets no tab here.
   */
  get cancelled(): boolean {
    return this.#cancelled;
  }

  setProgress(progress: number | null): void {
    this.state.patch({ progress: progress === null ? null : Math.min(1, Math.max(0, progress)) });
  }

  /**
   * Removes the tab, unless the asset's tab took its place, and puts back the empty tab it replaced unless the window
   * has another. Call it once the host's open ends, however it ends.
   */
  end(): void {
    this.#remove(this, true);
  }

  /** Closes the tab, as the person does, so that the host does not open the file. */
  close(): void {
    this.#cancelled = true;
    this.#remove(this, false);
  }
}
