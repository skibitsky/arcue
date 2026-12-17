import type { BlenderSetup, CoreClient } from "@arcue/protocol";
import { Store } from "./observable";

export interface BlenderView {
  /** Where getting Blender stands; null where the core doesn't look for Blender, as in a browser. */
  setup: BlenderSetup | null;
  /** Whether the core answered once, or failed to. */
  loaded: boolean;
  /** What the last action failed with, such as a file that isn't Blender. */
  error: string | null;
}

/** The window's view of Blender for the agent: whether Arcue found it, and the download the person started. */
export class BlenderStore {
  readonly state = new Store<BlenderView>({ setup: null, loaded: false, error: null });
  readonly #client: CoreClient;

  constructor(client: CoreClient) {
    this.#client = client;
  }

  start(): () => void {
    const stop = this.#client.subscribe("blender.changed", ({ setup }) => this.state.patch({ setup, loaded: true }));
    void this.load();
    return stop;
  }

  async load(): Promise<void> {
    try {
      const { setup } = await this.#client.query("blender.setup", {});
      this.state.patch({ setup, loaded: true });
    } catch {
      this.state.patch({ loaded: true });
    }
  }

  /** Starts the download from blender.org, showing it at once while the core starts it. */
  async download(): Promise<void> {
    const before = this.state.get().setup;
    if (before?.download) {
      this.state.patch({
        setup: { ...before, state: "downloading", received: before.received ?? 0, problem: null },
        error: null,
      });
    }
    try {
      await this.#client.execute("blender.download", {});
    } catch (error) {
      this.state.patch({ error: messageOf(error) });
      await this.load();
    }
  }

  async cancelDownload(): Promise<void> {
    try {
      await this.#client.execute("blender.cancelDownload", {});
    } catch (error) {
      this.state.patch({ error: messageOf(error) });
    }
  }

  /** Keeps the Blender the person picked; false when the core refused it, with why in `error`. */
  async locate(path: string): Promise<boolean> {
    this.state.patch({ error: null });
    try {
      await this.#client.execute("blender.locate", { path });
      return true;
    } catch (error) {
      this.state.patch({ error: messageOf(error) });
      return false;
    }
  }

  clearError(): void {
    this.state.patch({ error: null });
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
