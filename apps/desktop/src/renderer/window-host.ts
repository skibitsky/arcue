import type { CoreChannel } from "@arcue/protocol";
import { ReconnectingClient } from "@arcue/protocol";
import type { FileHost, WorkspaceStore } from "@arcue/ui";
import { createWorkspaceStore, Store, TabRestore } from "@arcue/ui";
import type { DesktopBridge, MenuCommand, TextEdit, UpdateAction, UpdateState, WindowTabs } from "../shared/ipc";

export interface WindowHostOptions {
  bridge: DesktopBridge;
  /** Calls the listener with each port to the core the main process sends this window. */
  onPort(listener: (channel: CoreChannel) => void): () => void;
  closeWindow(): void;
  /** Whether this window has the keyboard focus, so a new core learns which window the user works in. */
  hasFocus?: () => boolean;
  /** Whether the keyboard focus is in a text field, which keeps its own undo. */
  inTextField?: () => boolean;
  setTimer?: (delayMs: number, callback: () => void) => () => void;
}

const REPORT_DELAY_MS = 300;
const FROM_DISK_ONLY = "Arcue can open files from your disk only.";
const REPORT_INTERVAL_MS = 5000;

const defaultTimer = (delayMs: number, callback: () => void) => {
  const handle = setTimeout(callback, delayMs);
  return () => clearTimeout(handle);
};

/**
 * One window's side of the desktop app: connects the Workspace to the core, reopens its tabs after a relaunch, a reload
 * or a core restart, moves tabs between windows, and keeps the main process's copy of its tabs current for session
 * restore.
 */
export class WindowHost {
  readonly client: ReconnectingClient;
  readonly store: WorkspaceStore;
  /** The app's update, which the title bar offers to restart into. */
  readonly update = new Store<{ state: UpdateState }>({ state: { status: "none" } });
  readonly #bridge: DesktopBridge;
  readonly #options: WindowHostOptions;
  readonly #setTimer: (delayMs: number, callback: () => void) => () => void;
  readonly #stops: (() => void)[] = [];
  readonly #restore: TabRestore;
  #adopt: string | null = null;
  #ready = false;
  #closing = false;
  #reopening: Promise<void> = Promise.resolve();
  #cancelReport: (() => void) | null = null;
  #lastActive: string | null = null;
  #lastReport: string | null = null;

  constructor(options: WindowHostOptions) {
    this.#options = options;
    this.#bridge = options.bridge;
    this.#setTimer = options.setTimer ?? defaultTimer;
    this.client = new ReconnectingClient({
      handleRequest: (request) => this.store.handleRequest(request),
      onLost: () => this.#bridge.connectCore(),
      onListenerError: (error) => console.error(error),
    });
    const files: FileHost = {
      pick: async (kind) => ({ paths: await this.#bridge.pickFiles(kind), files: [] }),
      place: async (dropped) => this.#paths(dropped),
      open: (dropped) => this.openFiles(dropped),
    };
    this.store = createWorkspaceStore({
      client: this.client,
      setTimer: this.#setTimer,
      files,
      openUrl: (url) => {
        this.#bridge.openSignIn(url);
        return true;
      },
    });
    this.#restore = new TabRestore(this.store, this.client);
  }

  async start(): Promise<void> {
    const init = await this.#bridge.init();
    if (init.restore) this.#restore.restoreSession(init.restore);
    this.#adopt = init.adopt;
    const bridge = this.#bridge;
    this.#stops.push(
      this.#options.onPort((channel) => this.#connect(channel)),
      bridge.onCoreLost(() => this.client.lost()),
      bridge.onOpenPaths((paths) => {
        for (const path of paths) void this.store.openPath(path);
      }),
      bridge.onAdoptTab((assetId) => void this.moveHere(assetId)),
      bridge.onMenuCommand((command) => this.#menu(command)),
      bridge.onCloseRequest(() => void this.#close()),
      bridge.onUpdateState((state) => this.update.set({ state })),
      bridge.onNotice((notice) => this.store.notify(notice)),
      this.store.state.subscribe(() => this.#onStateChange()),
      this.store.subscribeTyped(() => this.#scheduleReport()),
      this.#interval(),
    );
    bridge.connectCore();
  }

  /** Takes an asset's tab from the window that shows it, and places it at `index` in this window's strip. */
  async moveHere(assetId: string, index?: number): Promise<void> {
    try {
      await this.client.execute("view.moveAsset", { assetId });
      if (index !== undefined) this.store.moveTab(assetId, index);
    } catch (error) {
      this.store.notify({ message: error instanceof Error ? error.message : String(error), kind: "alert" });
    }
  }

  /** Restarts into the ready update, which reopens this window's tabs as they are, or opens its release page. */
  updateAction(action: UpdateAction): void {
    this.#bridge.updateAction(action);
  }

  /**
   * Shows a tab's model file in the system's file manager, or says that it is gone. The tabs are reported first, since
   * the main process shows only the files of the tabs it knows.
   */
  async revealFile(path: string): Promise<void> {
    this.#report();
    if (await this.#bridge.revealFile(path)) return;
    const name = path.slice(path.lastIndexOf("/") + 1);
    this.store.notify({ message: `${name} is not on disk anymore.`, kind: "alert" });
  }

  async openDialog(): Promise<void> {
    for (const path of await this.#bridge.openDialog()) await this.store.openPath(path);
  }

  openFiles(files: readonly File[]): void {
    const paths = files.map((file) => this.#bridge.pathForFile(file)).filter((path) => path !== "");
    if (paths.length === 0) this.store.notify({ message: FROM_DISK_ONLY, kind: "alert" });
    for (const path of paths) void this.store.openPath(path);
  }

  /** The paths of dropped files, which the core reads where they are. */
  #paths(files: readonly File[]): string[] {
    const paths = files.map((file) => this.#bridge.pathForFile(file)).filter((path) => path !== "");
    if (paths.length === 0) throw new Error(FROM_DISK_ONLY);
    return paths;
  }

  /**
   * The asset tabs in order with what each shows, for session restore. Saved tabs that are not open again yet after a
   * core restart follow the open ones, so a report never drops them.
   */
  tabs(): WindowTabs {
    return this.#restore.tabs();
  }

  dispose(): void {
    for (const stop of this.#stops.splice(0)) stop();
    this.#cancelReport?.();
    this.client.dispose();
    this.store.dispose();
  }

  /**
   * A new port to the core. After the first connection the core may be a fresh process that knows none of this window's
   * assets, so the window drops its tabs and opens them again by path, starting each from the view it showed. A window
   * that closes opens nothing again.
   */
  #connect(channel: CoreChannel): void {
    if (this.#closing) {
      channel.close();
      return;
    }
    const generation = this.#restore.detach();
    this.client.attach(channel);
    if (this.#hasFocus()) this.store.reportFocus();
    this.#reopening = this.#reopening.then(async () => {
      await this.#restore.reopen(generation, {
        open: async (tab) => {
          await this.client.execute("asset.open", { path: tab.path, ...(tab.view ? { viewState: tab.view } : {}) });
        },
      });
      if (generation !== this.#restore.generation) return;
      const adopt = this.#adopt;
      this.#adopt = null;
      if (adopt) await this.moveHere(adopt);
      if (!this.#ready) {
        this.#ready = true;
        this.#bridge.windowReady();
      }
      this.#report();
    });
  }

  #hasFocus(): boolean {
    return this.#options.hasFocus?.() ?? false;
  }

  #menu(command: MenuCommand): void {
    if (this.store.setupShowing) {
      if ((command === "undo" || command === "redo") && this.#options.inTextField?.()) this.#bridge.editText(command);
      return;
    }
    if (command === "undo" || command === "redo") {
      this.#history(command);
      return;
    }
    if (command === "new-tab") {
      this.store.openNewTab();
      return;
    }
    const { active, tabs } = this.store.state.get();
    if (active !== null) void this.store.closeTab(active);
    else if (tabs.length === 0) this.#options.closeWindow();
  }

  /** Edit > Undo or Redo: the focused text field's own undo, or the visible tab's review history. */
  #history(edit: TextEdit): void {
    if (this.#options.inTextField?.()) {
      this.#bridge.editText(edit);
      return;
    }
    const session = this.store.activeSession();
    if (session) void (edit === "undo" ? session.undo() : session.redo());
  }

  /** Closes this window's assets in the core, so their writes finish, and hands the main process the final tabs. */
  async #close(): Promise<void> {
    this.#closing = true;
    this.#cancelReport?.();
    await this.#reopening;
    const tabs = this.tabs();
    await Promise.all(
      this.store.state
        .get()
        .tabs.filter((tab) => tab.kind === "asset")
        .map((tab) => this.client.execute("asset.close", { assetId: tab.id }).catch(() => undefined)),
    );
    this.#bridge.closeReady(tabs);
  }

  #onStateChange(): void {
    const { active } = this.store.state.get();
    if (active !== this.#lastActive) {
      this.#lastActive = active;
      this.#pauseHiddenTabs(active);
    }
    this.#scheduleReport();
  }

  /** Only the visible tab renders, so playback stops in a tab that goes to the background. */
  #pauseHiddenTabs(active: string | null): void {
    for (const tab of this.store.state.get().tabs) {
      if (tab.kind !== "asset" || tab.id === active) continue;
      const session = this.store.session(tab.id);
      if (session?.time.get().playing) session.setPlaying(false);
    }
  }

  #scheduleReport(): void {
    if (!this.#ready || this.#closing) return;
    this.#cancelReport?.();
    this.#cancelReport = this.#setTimer(REPORT_DELAY_MS, () => {
      this.#cancelReport = null;
      this.#report();
    });
  }

  /** Sends the tabs when they differ from the last report, since every report rewrites the saved session. */
  #report(): void {
    if (!this.#ready || this.#closing) return;
    const tabs = this.tabs();
    const json = JSON.stringify(tabs);
    if (json === this.#lastReport) return;
    this.#lastReport = json;
    this.#bridge.reportTabs(tabs);
  }

  /** Camera and frame changes do not touch the tab list, so the tabs are also reported every few seconds. */
  #interval(): () => void {
    let cancel = () => {};
    const loop = () => {
      this.#report();
      cancel = this.#setTimer(REPORT_INTERVAL_MS, loop);
    };
    cancel = this.#setTimer(REPORT_INTERVAL_MS, loop);
    return () => cancel();
  }
}
