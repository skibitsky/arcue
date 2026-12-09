/** Requests the page sends to the core worker over the worker itself, outside the core's command protocol. */
export const hostRequests = {
  /** Connects a window to the core over the given port. Input: `ConnectWindowInput`. */
  connectWindow: "host.connectWindow",
  /** Writes files into the core's in-memory platform. Input: `SeedFilesInput`. */
  seedFiles: "host.seedFiles",
  /**
   * Writes files beside an asset without replacing a different file of the same name, which keeps its name while the
   * copy gets a numbered one. Input: `SeedFilesInput`; output: `PlaceFilesOutput`.
   */
  placeFiles: "host.placeFiles",
  /** Removes files from the core's in-memory platform. Input: `RemoveFilesInput`. */
  removeFiles: "host.removeFiles",
  /** Renames a file in the core's in-memory platform, never over another one. Input: `RenameFileInput`. */
  renameFile: "host.renameFile",
  /**
   * Writes a model's composition file where the core reads it, in the model's review folder. Input:
   * `WriteCompositionInput`.
   */
  writeComposition: "host.writeComposition",
} as const;

/** Events the page sends the core worker. */
export const pageEvents = {
  /** The import worker with this id could not start, so its import fails now. Payload: `ImportWorkerFailed`. */
  importWorkerFailed: "host.importWorkerFailed",
} as const;

/**
 * Events the core worker sends the page. The page starts each import worker, because some embedded browsers cannot
 * start a worker from inside a worker.
 */
export const hostEvents = {
  /** Start an import worker and hand it the port. Payload: `StartImportWorker`. */
  startImportWorker: "host.startImportWorker",
  /** Terminate the import worker with this id. Payload: `StopImportWorker`. */
  stopImportWorker: "host.stopImportWorker",
} as const;

export interface ConnectWindowInput {
  port: MessagePort;
}

export interface SeedFile {
  /** Absolute virtual path, such as "/samples/stone-striker.fbx". */
  path: string;
  bytes: Uint8Array;
}

export interface SeedFilesInput {
  files: SeedFile[];
}

export interface PlacedFile {
  /** Where the file is: the path asked for, or a numbered one beside a different file of that name. */
  path: string;
  /** False when a file with the same bytes was already there, so nothing was written. */
  created: boolean;
}

export interface PlaceFilesOutput {
  files: PlacedFile[];
}

export interface RemoveFilesInput {
  paths: string[];
}

export interface RenameFileInput {
  /** Absolute virtual paths, such as "/samples/stone-striker.fbx". */
  from: string;
  to: string;
}

export interface WriteCompositionInput {
  /** Absolute virtual path of the model, such as "/samples/beetle.fbx". */
  model: string;
  /** The composition file's text. */
  text: string;
}

export interface StartImportWorker {
  id: number;
  port: MessagePort;
}

export interface StopImportWorker {
  id: number;
}

export interface ImportWorkerFailed {
  id: number;
}
