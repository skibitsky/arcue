import type { CoreClient, Peer } from "@arcue/protocol";
import {
  createPeer,
  createRemoteClient,
  IMAGE_FILE_EXTENSIONS,
  MODEL_FILE_EXTENSIONS,
  portEndpoint,
} from "@arcue/protocol";
import type { FileHost, FileKind, OpeningTab, SampleAsset, WorkspaceStore } from "@arcue/ui";
import { createWorkspaceStore, isImageFile, isModelFile } from "@arcue/ui";
import { chooseFiles } from "./choose-files";
import { readBody } from "./download";
import type { SampleInfo } from "./files";
import { besideAsset, openedFilePath, partitionFiles, planOpen, samplePath } from "./files";
import type {
  ImportWorkerFailed,
  PlaceFilesOutput,
  RemoveFilesInput,
  RenameFileInput,
  SeedFile,
  SeedFilesInput,
  StartImportWorker,
  StopImportWorker,
  WriteCompositionInput,
} from "./host-protocol";
import { hostEvents, hostRequests, pageEvents } from "./host-protocol";
import { PlacedCopies } from "./placed-copies";

const RELOAD_HINT = "reload the page to get the current version.";

const IMAGE_ACCEPT = IMAGE_FILE_EXTENSIONS.join(",");
/** Models come with the textures picked beside them, since the page cannot read the folder they were in. */
const ACCEPT: Record<FileKind, string> = {
  model: `${MODEL_FILE_EXTENSIONS.join(",")},${IMAGE_ACCEPT}`,
  image: IMAGE_ACCEPT,
};

/** A script that fails to load fires a plain "error" event; an uncaught error inside a running worker fires an ErrorEvent. */
function isLoadFailure(event: Event): boolean {
  return !(event instanceof ErrorEvent);
}

function sampleAsset(sample: SampleInfo): SampleAsset {
  return { name: sample.file, path: samplePath(sample.file), description: sample.description };
}

interface OpenAt {
  clip?: string;
  frame?: number;
}

declare global {
  interface Window {
    arcue: Pick<WebHost, "client" | "store" | "openSample" | "writeComposition" | "renameFile">;
  }
}

/** A sample's download until its files are written, and the tabs that show how much of it arrived. */
interface SampleDownload {
  written: Promise<void>;
  done: boolean;
  progress: number | null;
  tabs: Set<OpeningTab>;
}

/**
 * The page's side of the web host: starts the core worker, connects this page to it as a window, and seeds sample and
 * opened files into the core's in-memory platform before opening them.
 */
export class WebHost {
  readonly client: CoreClient;
  readonly store: WorkspaceStore;
  /** The samples the empty state lists. */
  readonly samples: readonly SampleAsset[];
  readonly #sampleInfo: readonly SampleInfo[];
  readonly #baseUrl: string;
  readonly #host: Peer;
  readonly #ready: Promise<unknown>;
  readonly #samples = new Map<string, SampleDownload>();
  readonly #importWorkers = new Map<number, Worker>();
  /** The copies dropped and picked files made beside assets, until they open in a tab or are dismissed. */
  readonly #copies = new PlacedCopies<File>();

  constructor(samples: readonly SampleInfo[], baseUrl: string) {
    this.#sampleInfo = samples;
    this.samples = samples.map(sampleAsset);
    this.#baseUrl = baseUrl;

    const worker = new Worker(new URL("./workers/core-worker.ts", import.meta.url), {
      type: "module",
      name: "arcue-core",
    });
    worker.addEventListener("error", (event) => {
      if (isLoadFailure(event)) this.store.notify({ message: `Arcue could not start; ${RELOAD_HINT}`, kind: "alert" });
    });
    this.#host = createPeer(portEndpoint(worker));
    this.#host.onEvent((name, payload) => {
      if (name === hostEvents.startImportWorker) this.#startImportWorker(payload as StartImportWorker);
      if (name === hostEvents.stopImportWorker) this.#stopImportWorker(payload as StopImportWorker);
    });
    const channel = new MessageChannel();
    let store: WorkspaceStore | null = null;
    const windowPeer = createPeer(portEndpoint(channel.port1), {
      handleRequest: (request) => {
        if (!store) throw new Error("The window is not ready.");
        return store.handleRequest(request);
      },
    });
    this.client = createRemoteClient(windowPeer);
    const files: FileHost = {
      pick: async (kind, assetPath) => {
        const chosen = await chooseFiles({ accept: ACCEPT[kind], multiple: kind === "model" });
        return { paths: chosen.length > 0 ? await this.placeFiles(chosen, assetPath) : [], files: chosen };
      },
      place: (dropped, assetPath) => this.placeFiles(dropped, assetPath),
      open: (dropped) => {
        this.#removeCopies(dropped)
          .then(() => this.openFiles(dropped))
          .catch((error: unknown) => this.#alert(error));
      },
      discard: (dropped) => this.#removeCopies(dropped),
    };
    store = createWorkspaceStore({ client: this.client, files });
    this.store = store;
    this.#ready = this.#host.request("command", hostRequests.connectWindow, { port: channel.port2 }, [channel.port2]);
  }

  /** Any sample, including test fixtures the empty state does not list. */
  sampleById(id: string): SampleAsset | null {
    const info = this.#sampleInfo.find((sample) => sample.id === id);
    return info ? sampleAsset(info) : null;
  }

  /**
   * Fetches the sample once, then opens it, at a clip and frame if given. A tab shows the download until the model's
   * tab takes its place. Resolves to the asset id, or null when that tab was closed first.
   */
  async openSample(sample: SampleAsset | string, at: OpenAt = {}): Promise<string | null> {
    const asset = typeof sample === "string" ? this.sampleById(sample) : sample;
    if (!asset) throw new Error(`No sample named "${String(sample)}".`);
    const opening = this.#samples.get(asset.path)?.done ? null : this.store.beginOpening(asset.path);
    try {
      await this.#download(asset, opening);
      if (opening?.cancelled) return null;
      return await this.#open(asset.path, opening, at);
    } catch (error) {
      if (opening?.cancelled) return null;
      throw error;
    } finally {
      opening?.end();
    }
  }

  /**
   * Writes each model into its own folder with copies of the files picked with it, then opens them; see `planOpen`. A
   * tab for each model shows it opening until the model's tab takes its place. Resolves to the asset ids, leaving out
   * the models whose tab was closed first.
   */
  async openFiles(files: readonly File[]): Promise<string[]> {
    const { models } = partitionFiles(files);
    if (models.length === 0) throw new Error("Choose an .fbx or .blend file. Its textures can come along with it.");
    const plans = planOpen(files);
    const openings = plans.map((plan) => this.store.beginOpening(openedFilePath(plan.open.name)));
    try {
      const seeds = await Promise.all(
        plans.flatMap((plan) =>
          plan.files.map(async (file) => ({
            path: openedFilePath(plan.open.name, file.name),
            bytes: new Uint8Array(await file.arrayBuffer()),
          })),
        ),
      );
      await this.#seed(seeds);
      const opened: string[] = [];
      for (const [index, plan] of plans.entries()) {
        const opening = openings[index] ?? null;
        if (opening?.cancelled) continue;
        const assetId = await this.#open(openedFilePath(plan.open.name), opening, {});
        if (assetId !== null) opened.push(assetId);
      }
      return opened;
    } finally {
      for (const opening of openings) opening?.end();
    }
  }

  /**
   * Copies models and images into the core's in-memory workspace beside an opened asset, where its composition may
   * name them, and returns their paths in order. Other files are left out. A different file of the same name there is
   * never replaced: the copy gets a numbered name, such as "Sword-2.fbx", and a file with the same bytes is reused.
   */
  async placeFiles(files: readonly File[], assetPath: string): Promise<string[]> {
    const usable = files.filter((file) => isModelFile(file.name) || isImageFile(file.name));
    const seeds = await Promise.all(
      usable.map(async (file) => ({
        path: besideAsset(assetPath, file.name),
        bytes: new Uint8Array(await file.arrayBuffer()),
      })),
    );
    await this.#ready;
    const input: SeedFilesInput = { files: seeds };
    const output = (await this.#host.request(
      "command",
      hostRequests.placeFiles,
      input,
      seeds.map((seed) => seed.bytes.buffer),
    )) as PlaceFilesOutput;
    output.files.forEach((placed, index) => {
      const file = usable[index];
      if (file) this.#copies.place(file, placed.path, placed.created);
    });
    return output.files.map((placed) => placed.path);
  }

  /**
   * Writes a model's composition file where the core reads it, as an agent edits the file on disk in the desktop app.
   * An open asset reloads with it.
   */
  async writeComposition(model: string, text: string): Promise<void> {
    await this.#ready;
    const input: WriteCompositionInput = { model, text };
    await this.#host.request("command", hostRequests.writeComposition, input);
  }

  /** Renames a file in the core's in-memory platform, as a person renames a model on disk in the desktop app. */
  async renameFile(from: string, to: string): Promise<void> {
    await this.#ready;
    const input: RenameFileInput = { from, to };
    await this.#host.request("command", hostRequests.renameFile, input);
  }

  /** Opens the file, and closes it again when its opening tab was closed while the core opened it. */
  async #open(path: string, opening: OpeningTab | null, at: OpenAt): Promise<string | null> {
    const { assetId } = await this.client.execute("asset.open", { path, ...at });
    if (!opening?.cancelled || this.store.state.get().tabs.some((tab) => tab.id === assetId)) return assetId;
    await this.client.execute("asset.close", { assetId });
    return null;
  }

  #alert(error: unknown): void {
    this.store.notify({ message: error instanceof Error ? error.message : String(error), kind: "alert" });
  }

  /** Removes the copies dropped or picked files made beside an asset, once they open in a tab or are dismissed. */
  async #removeCopies(files: readonly File[]): Promise<void> {
    const paths = this.#copies.release(files);
    if (paths.length === 0) return;
    const input: RemoveFilesInput = { paths };
    await this.#host.request("command", hostRequests.removeFiles, input);
  }

  #startImportWorker({ id, port }: StartImportWorker): void {
    const worker = new Worker(new URL("./workers/import-worker.ts", import.meta.url), {
      type: "module",
      name: `arcue-import-${id}`,
    });
    worker.addEventListener("error", (event) => {
      const failed: ImportWorkerFailed = { id };
      this.#host.emit(pageEvents.importWorkerFailed, failed);
      if (isLoadFailure(event)) {
        this.store.notify({ message: `The importer could not load; ${RELOAD_HINT}`, kind: "alert" });
      }
    });
    worker.postMessage(port, [port]);
    this.#importWorkers.set(id, worker);
  }

  #stopImportWorker({ id }: StopImportWorker): void {
    this.#importWorkers.get(id)?.terminate();
    this.#importWorkers.delete(id);
  }

  /**
   * Downloads and writes the sample's files once, and shows how much of them arrived in the opening tab until they are
   * written.
   */
  async #download(sample: SampleAsset, opening: OpeningTab | null): Promise<void> {
    let download = this.#samples.get(sample.path);
    if (!download) {
      const started: SampleDownload = { written: Promise.resolve(), done: false, progress: null, tabs: new Set() };
      started.written = this.#seedSample(sample, (progress) => {
        started.progress = progress;
        for (const tab of started.tabs) tab.setProgress(progress);
      }).then(
        () => {
          started.done = true;
        },
        (error: unknown) => {
          this.#samples.delete(sample.path);
          throw error;
        },
      );
      this.#samples.set(sample.path, started);
      download = started;
    }
    if (!opening) return download.written;
    download.tabs.add(opening);
    opening.setProgress(download.progress);
    try {
      await download.written;
    } finally {
      download.tabs.delete(opening);
      opening.setProgress(null);
    }
  }

  /**
   * Downloads the sample's files, its composition's members with it, and writes them beside each other, then writes its
   * composition where the core reads it. `onProgress` gets the share of the files' bytes that arrived, and null once
   * they all did.
   */
  async #seedSample(sample: SampleAsset, onProgress: (progress: number | null) => void): Promise<void> {
    const file = sample.path.slice(sample.path.lastIndexOf("/") + 1);
    const info = this.#sampleInfo.find((entry) => entry.file === file);
    const files = info?.files ?? [file];
    const received = files.map(() => 0);
    const size = info?.bytes ?? 0;
    if (size > 0) onProgress(0);
    const seeds = await Promise.all(
      files.map(async (name, index) => {
        const response = await fetch(`${this.#baseUrl}samples/${encodeURIComponent(name)}`);
        if (!response.ok) throw new Error(`Could not download ${name} (${response.status}).`);
        const bytes = await readBody(response, (arrived) => {
          received[index] = arrived;
          if (size > 0) onProgress(received.reduce((sum, count) => sum + count, 0) / size);
        });
        return { path: samplePath(name), bytes };
      }),
    );
    onProgress(null);
    await this.#seed(seeds);
    if (info?.composition) await this.writeComposition(sample.path, `${JSON.stringify(info.composition, null, 2)}\n`);
  }

  async #seed(files: SeedFile[]): Promise<void> {
    await this.#ready;
    const input: SeedFilesInput = { files };
    await this.#host.request(
      "command",
      hostRequests.seedFiles,
      input,
      files.map((file) => file.bytes.buffer),
    );
  }
}
