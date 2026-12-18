import { ArcueError, type BlenderInstallInfo, type BlenderSetup } from "@arcue/protocol";
import type { BlenderHost, BlenderInstall, BlenderOffer } from "./platform";

/**
 * Why Arcue couldn't get Blender: "network" when the download stopped and can pick up again, "unsupported" where
 * blender.org has no build for this computer, "cancelled" when the person stopped it, "other" otherwise.
 */
export class BlenderInstallError extends Error {
  override readonly name = "BlenderInstallError";
  readonly reason: "network" | "unsupported" | "cancelled" | "other";
  constructor(reason: "network" | "unsupported" | "cancelled" | "other", message: string) {
    super(message);
    this.reason = reason;
  }
}

const NO_OFFER = "Blender has no download for this computer.";
const STOPPED = "The download stopped. Check your connection.";

export interface BlenderSetupOptions {
  host: BlenderHost | null;
  /** Tells the windows where Blender stands now. */
  emit(setup: BlenderSetup): void;
  log(message: string): void;
  /** Keeps a Blender the person showed Arcue, after the checks an agent's goes through. */
  locate(path: string): Promise<BlenderInstall>;
}

/**
 * Where Blender stands for the person setting Arcue up: still looking, found, missing, or on its way from blender.org.
 * Arcue downloads it only when the person asks, and one download runs at a time.
 */
export class BlenderSetupService {
  readonly #options: BlenderSetupOptions;
  #setup: BlenderSetup | null = null;
  #looking: Promise<BlenderSetup> | null = null;
  #downloading: AbortController | null = null;
  #disposed = false;

  constructor(options: BlenderSetupOptions) {
    this.#options = options;
  }

  /** Where Blender stands now, checked again; null where Arcue doesn't look for Blender. */
  async current(): Promise<BlenderSetup | null> {
    if (this.#options.host === null) return null;
    if (this.#downloading !== null && this.#setup !== null) return this.#setup;
    return this.#look();
  }

  /** Starts downloading the offered Blender, which goes on in the background, unless a download already runs. */
  download(): void {
    const host = this.#options.host;
    const offer = host?.offer ?? null;
    if (host === null || !host.install) throw new ArcueError("unavailable", "Arcue can't download Blender here.");
    if (offer === null) throw new ArcueError("unavailable", host.noOffer ?? NO_OFFER);
    if (this.#downloading !== null) return;
    const controller = new AbortController();
    this.#downloading = controller;
    const received = this.#setup?.state === "failed" ? (this.#setup.received ?? 0) : 0;
    this.#progress(offer, received);
    void this.#install(host, offer, controller);
  }

  /** Stops the download, keeping what arrived for the next one. */
  cancelDownload(): void {
    this.#downloading?.abort();
  }

  /** Keeps the Blender the person showed Arcue, and shows it as found. */
  async locate(path: string): Promise<BlenderInstall> {
    if (this.#options.host === null) throw new ArcueError("unavailable", "Arcue doesn't look for Blender here.");
    const install = await this.#options.locate(path);
    await this.#look();
    return { path: install.path, version: install.version };
  }

  dispose(): void {
    this.#disposed = true;
    this.#downloading?.abort();
  }

  async #install(host: BlenderHost, offer: BlenderOffer, controller: AbortController): Promise<void> {
    const install = host.install;
    if (!install) return;
    try {
      const kept = (await host.partial?.().catch(() => 0)) ?? 0;
      if (this.#downloading === controller && !controller.signal.aborted) this.#progress(offer, kept);
      const done = await install.call(host, {
        signal: controller.signal,
        progress: (received) => {
          if (this.#downloading === controller) this.#progress(offer, received);
        },
      });
      this.#options.log(`Arcue downloaded Blender ${done.version} to ${done.path}`);
      this.#downloading = null;
      await this.#look();
    } catch (error) {
      if (this.#downloading !== controller) return;
      this.#downloading = null;
      const reason = error instanceof BlenderInstallError ? error.reason : "other";
      if (reason === "cancelled" || controller.signal.aborted) {
        await this.#look();
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.#options.log(`Arcue couldn't download Blender: ${message}`);
      const kept = (await host.partial?.().catch(() => 0)) ?? 0;
      this.#update({
        state: "failed",
        installs: this.#setup?.installs ?? [],
        download: offer,
        received: kept,
        problem:
          reason === "network"
            ? STOPPED
            : error instanceof BlenderInstallError
              ? error.message
              : `Arcue couldn't get Blender: ${message}`,
      });
    } finally {
      if (this.#downloading === controller) this.#downloading = null;
    }
  }

  #progress(offer: BlenderOffer, received: number): void {
    this.#update({
      state: received >= offer.bytes ? "unpacking" : "downloading",
      installs: this.#setup?.installs ?? [],
      download: offer,
      received: Math.min(received, offer.bytes),
      problem: null,
    });
  }

  #look(): Promise<BlenderSetup> {
    this.#looking ??= this.#lookOnce().finally(() => {
      this.#looking = null;
    });
    return this.#looking;
  }

  async #lookOnce(): Promise<BlenderSetup> {
    const host = this.#options.host;
    if (host === null) throw new ArcueError("unavailable", "Arcue doesn't look for Blender here.");
    const offer = host.offer ?? null;
    let installs = await this.#installs(host);
    if (installs === null || (installs.length === 0 && host.searched)) {
      const checking: BlenderSetup = {
        state: "checking",
        installs: [],
        download: offer,
        received: null,
        problem: null,
      };
      if (this.#downloading === null && (installs === null || this.#setup === null)) this.#update(checking);
      if (!host.searched) return this.#setup ?? checking;
      // What Arcue remembered may be out of date, as when Blender was installed since: the search running now tells.
      await host.searched().catch(() => undefined);
      installs = (await this.#installs(host)) ?? [];
    }
    if (this.#downloading !== null && this.#setup !== null) return this.#setup;
    const failed = this.#setup?.state === "failed" ? this.#setup : null;
    let setup: BlenderSetup;
    if (installs.length > 0) {
      setup = { state: "found", installs, download: offer, received: null, problem: null };
    } else if (failed !== null) {
      setup = { ...failed, installs };
    } else {
      setup = {
        state: "missing",
        installs,
        download: offer,
        received: null,
        problem: offer === null ? (host.noOffer ?? NO_OFFER) : null,
      };
    }
    this.#update(setup);
    return setup;
  }

  async #installs(host: BlenderHost): Promise<BlenderInstallInfo[] | null> {
    try {
      const installs = await host.installs();
      return (
        installs?.map(({ path, version, source }) => ({ path, version, source: source ?? ("found" as const) })) ?? null
      );
    } catch (error) {
      this.#options.log(`Arcue couldn't tell where Blender is: ${error instanceof Error ? error.message : error}`);
      return [];
    }
  }

  #update(setup: BlenderSetup): void {
    if (this.#disposed) return;
    const before = this.#setup;
    this.#setup = setup;
    if (before === null || JSON.stringify(before) !== JSON.stringify(setup)) this.#options.emit(setup);
  }
}
