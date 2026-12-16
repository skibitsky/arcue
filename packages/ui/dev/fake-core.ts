import type {
  AgentProviderId,
  AgentSettings,
  AgentStatus,
  AssetInspection,
  AssetSummary,
  AssetWarning,
  ChangeCause,
  ChangeEntry,
  ChatChange,
  ChatState,
  CommandArgs,
  CommandInput,
  CommandName,
  CommandOutput,
  Comment,
  ConnectionState,
  CoreClient,
  EventName,
  EventPayload,
  IncomingRequest,
  QueryArgs,
  QueryInput,
  QueryName,
  QueryOutput,
  ReviewCandidate,
  ReviewFile,
  Settings,
  TimeSelection,
  ViewState,
} from "@arcue/protocol";
import { ArcueError, COMPOSITION_FILE_NAME, commands, queries, reviewFileSchema, warningId } from "@arcue/protocol";
import type { SceneDescription, SpatialAnchor, TimeAnchor, Vec3 } from "@arcue/scene";
import {
  countInRanges,
  diffScenes,
  fileNameOf,
  importWarning,
  isDefaultPartView,
  materialSlots,
  shownByDefault,
} from "@arcue/scene";

export interface FakeAssetSeed {
  scene: SceneDescription;
  review: ReviewFile;
  version: string;
  /** Screenshots of seeded comments, made when first asked for. */
  screenshot?: (comment: Comment, scene: SceneDescription) => Promise<Uint8Array | null>;
}

export interface FakeCoreOptions {
  /** The asset at a path, or null when the path cannot be opened. */
  catalog: (path: string) => FakeAssetSeed | null;
  /** How long a fake import takes. */
  loadDelayMs?: number;
  /** Whether `round.copy` reaches the clipboard itself, as the desktop core does. The web host's core cannot. */
  coreClipboard?: boolean;
  /** What `asset.inspect` reports for a path, or null when it cannot. */
  inspect?: (path: string) => AssetInspection | null;
  /** What `composition.fileRoles` reports for a file, or null when it cannot. */
  roles?: (file: string) => QueryOutput<"composition.fileRoles"> | null;
  /** The agents the core reports. Their chats start empty and change only with `simulateChat`. */
  agents?: readonly AgentStatus[];
  /** The settings the core starts with. */
  settings?: Settings;
  now?: () => Date;
}

interface FakeAsset {
  summary: AssetSummary;
  seed: FakeAssetSeed | null;
  review: ReviewFile;
  screenshots: Map<string, Uint8Array | null>;
  viewState: ViewState | null;
  /** Reviews before each undoable edit, newest last, and those undo took back. */
  undo: ReviewFile[];
  redo: ReviewFile[];
  /** Earlier reviews the core offers, best first. */
  candidates: ReviewCandidate[];
  /** The model's file is gone and was not followed. */
  missing: boolean;
  /** Scenes of the versions shown before, by version, the latest last. */
  held: Map<string, SceneDescription>;
  /** The scene of every version the asset showed, as the core keeps copies of their files. */
  copies: Map<string, SceneDescription>;
  /** The changes recorded, oldest first. */
  changes: ChangeEntry[];
}

/** How many changes `changes.list` reads at a time. */
const CHANGES_PAGE = 16;

/** The commands review.undo takes back, as the core's history records them. */
const UNDOABLE = new Set<CommandName>([
  "comment.create",
  "comment.update",
  "comment.delete",
  "comment.resolve",
  "comment.reopen",
  "comment.createFromWarning",
  "warning.dismiss",
  "warning.dismissAll",
]);

type WindowHandler = (request: IncomingRequest) => unknown;
type CommandHandlers = {
  [Name in CommandName]: (args: CommandArgs<Name>) => Promise<CommandOutput<Name>> | CommandOutput<Name>;
};
type QueryHandlers = {
  [Name in QueryName]: (args: QueryArgs<Name>) => Promise<QueryOutput<Name>> | QueryOutput<Name>;
};

/**
 * An in-memory core for the dev harness and tests. It validates every call with the protocol's schemas, keeps review
 * data in memory, checks it against `reviewFileSchema` before every event, and routes view commands to the window.
 */
export class FakeCoreClient implements CoreClient {
  #connectionState: ConnectionState = "connected";
  readonly #options: FakeCoreOptions;
  readonly #assets = new Map<string, FakeAsset>();
  readonly #listeners = new Map<string, Set<(payload: never) => void>>();
  readonly #connectionListeners = new Set<(state: ConnectionState) => void>();
  readonly #chats = new Map<string, ChatState>();
  readonly #calls: { name: string; input: unknown }[] = [];
  #window: WindowHandler | null = null;
  #nextAsset = 1;
  #changeNumber = 0;
  #nextComment = 1;
  #lastPrompt: string | null = null;
  #eventsMuted = false;
  #settings: Settings = { coordinates: "y-up" };
  #agents: AgentStatus[];

  constructor(options: FakeCoreOptions) {
    this.#options = options;
    this.#settings = structuredClone(options.settings ?? this.#settings);
    this.#agents = [...(options.agents ?? [])];
  }

  /** Reports an agent's new state to the windows, as the core does when it changes. */
  simulateAgent(status: AgentStatus): void {
    this.#agents = this.#agents.map((entry) => (entry.provider === status.provider ? status : entry));
    this.#emit("agent.changed", { status });
  }

  #agentSettings(provider: AgentProviderId, change: AgentSettings): void {
    const agents = { ...this.#settings.agents, [provider]: { ...this.#settings.agents?.[provider], ...change } };
    this.#settings = { ...this.#settings, agents };
    this.#emit("settings.changed", { settings: structuredClone(this.#settings) });
  }

  get connectionState(): ConnectionState {
    return this.#connectionState;
  }

  /** Every command and query so far, for tests. */
  get calls(): readonly { name: string; input: unknown }[] {
    return this.#calls;
  }

  get lastPrompt(): string | null {
    return this.#lastPrompt;
  }

  /** Where the core sends view commands: the window's `handleRequest`. */
  connectWindow(handler: WindowHandler): void {
    this.#window = handler;
  }

  /** Drops events instead of delivering them, as a broken connection would. */
  setEventsMuted(muted: boolean): void {
    this.#eventsMuted = muted;
  }

  setConnectionState(state: ConnectionState): void {
    this.#connectionState = state;
    for (const listener of [...this.#connectionListeners]) listener(state);
  }

  onConnectionChange(listener: (state: ConnectionState) => void): () => void {
    this.#connectionListeners.add(listener);
    return () => {
      this.#connectionListeners.delete(listener);
    };
  }

  subscribe<Name extends EventName>(name: Name, listener: (payload: EventPayload<Name>) => void): () => void {
    const set = this.#listeners.get(name) ?? new Set();
    this.#listeners.set(name, set);
    set.add(listener as (payload: never) => void);
    return () => {
      set.delete(listener as (payload: never) => void);
    };
  }

  async execute<Name extends CommandName>(name: Name, input: CommandInput<Name>): Promise<CommandOutput<Name>> {
    this.#calls.push({ name, input });
    const parsed = commands[name].input.safeParse(input);
    if (!parsed.success) throw new ArcueError("invalid-input", `Invalid input for "${name}": ${parsed.error.message}`);
    const definition = commands[name];
    if (definition.runsIn === "view" && name !== "view.showAsset") {
      if (!this.#window) throw new ArcueError("unavailable", "No window is connected.");
      return (await this.#window({ kind: "command", name, input: parsed.data })) as CommandOutput<Name>;
    }
    const handler = this.#commands[name] as (
      args: CommandArgs<Name>,
    ) => Promise<CommandOutput<Name>> | CommandOutput<Name>;
    const args = parsed.data as CommandArgs<Name>;
    if (!UNDOABLE.has(name) || !("assetId" in args)) return handler(args);
    const asset = this.#asset(args.assetId);
    const before = asset.review;
    const result = await handler(args);
    if (asset.review !== before) {
      asset.undo.push(before);
      asset.redo = [];
    }
    return result;
  }

  async query<Name extends QueryName>(name: Name, input: QueryInput<Name>): Promise<QueryOutput<Name>> {
    this.#calls.push({ name, input });
    const parsed = queries[name].input.safeParse(input);
    if (!parsed.success) throw new ArcueError("invalid-input", `Invalid input for "${name}".`);
    const handler = this.#queries[name] as (args: QueryArgs<Name>) => Promise<QueryOutput<Name>> | QueryOutput<Name>;
    return structuredClone(await handler(parsed.data as QueryArgs<Name>));
  }

  /** Simulates a new export of the file: the asset reloads with a new version, and with `scene` when given. */
  async simulateExport(
    assetId: string,
    options: { fail?: string; scene?: SceneDescription; cause?: ChangeCause } = {},
  ): Promise<void> {
    const asset = this.#asset(assetId);
    this.#setSummary(asset, { status: "loading", error: null });
    await this.#delay();
    if (options.fail) {
      this.#setSummary(asset, { status: "failed", error: options.fail });
      return;
    }
    const previous = asset.summary.version;
    if (previous !== null && asset.seed) {
      asset.held.delete(previous);
      asset.held.set(previous, asset.seed.scene);
      for (const id of asset.held.keys()) if (asset.held.size > 3) asset.held.delete(id);
    }
    if (options.scene && asset.seed) asset.seed = { ...asset.seed, scene: options.scene };
    const version = Math.random().toString(16).slice(2, 9);
    const now = this.#now().toISOString();
    asset.review = {
      ...asset.review,
      versions: [
        ...asset.review.versions,
        { id: version, fileModifiedAt: now, loadedAt: now, exporter: "Blender 5.2 FBX", meshes: [] },
      ],
    };
    this.#setSummary(asset, {
      status: "ready",
      version,
      error: null,
      earlierVersions: [...asset.held.keys()].reverse(),
    });
    this.#emitReview(asset);
    if (asset.seed) this.#recordChange(asset, version, asset.seed.scene, options.cause ?? { kind: "outside" });
  }

  #recordChange(asset: FakeAsset, version: string, scene: SceneDescription, cause: ChangeCause): void {
    asset.copies.set(version, scene);
    const from = asset.changes.at(-1)?.to ?? null;
    const number = ++this.#changeNumber;
    const change: ChangeEntry = {
      id: `change_${String(number).padStart(26, "0")}`,
      at: this.#now().toISOString(),
      from,
      to: version,
      files: [{ file: asset.summary.name, sha256: number.toString(16).padStart(64, "0"), size: 1 }],
      cause,
      shows: { from: from !== null, to: true },
    };
    asset.changes.push(change);
    this.#emit("changes.updated", { assetId: asset.summary.assetId, change });
  }

  /** Simulates the core finding an earlier review that only the meshes match, and offering it. */
  /** Changes an asset's chat as a running agent would. */
  simulateChat(assetId: string, changes: ChatChange[]): void {
    let chat = this.#chat(assetId);
    for (const change of changes) {
      if (change.type === "state") {
        const { type: _type, ...state } = change;
        chat = { ...chat, ...state };
      } else if (change.type === "item") chat = { ...chat, items: [...chat.items, change.item] };
    }
    chat = { ...chat, version: chat.version + 1 };
    this.#chats.set(assetId, chat);
    this.#emit("chat.changed", { assetId, version: chat.version, changes });
  }

  #chat(assetId: string): ChatState {
    const provider = this.#agents[0]?.provider;
    if (!provider) noAgents();
    const chat = this.#chats.get(assetId) ?? {
      version: 0,
      provider,
      status: "idle",
      startedAt: null,
      items: [],
      queue: [],
      paused: false,
      loading: false,
      retrying: null,
      title: null,
      earlier: null,
      frozen: null,
    };
    this.#chats.set(assetId, chat);
    return chat;
  }

  simulateOffer(assetId: string, candidate: ReviewCandidate): void {
    this.#asset(assetId).candidates = [candidate];
    this.#emit("review.offered", { assetId, candidate });
  }

  /** Simulates the model's file being renamed while open, and the core following it to `path`. */
  simulateRename(assetId: string, path: string): void {
    const asset = this.#asset(assetId);
    const from = asset.summary.path;
    this.#follow(asset, path);
    this.#emit("review.relinked", { assetId, from, automatic: true });
  }

  /** Simulates the model's file going away with no file to follow, which the core reports as model-not-found. */
  simulateMissing(assetId: string): void {
    const asset = this.#asset(assetId);
    asset.missing = true;
    this.#setSummary(asset, { status: "failed", error: `Model not found: ${asset.summary.name}` });
  }

  #follow(asset: FakeAsset, path: string): void {
    asset.missing = false;
    asset.candidates = [];
    this.#setSummary(asset, { path, name: fileNameOf(path), status: "ready", error: null });
  }

  /** As the core does, a time or target must be picked on the version on screen. */
  #pickedOn(asset: FakeAsset, version: string): void {
    const current = asset.summary.version;
    if (version !== current) {
      throw new ArcueError(
        "conflict",
        `The target was picked on version ${version}, but the asset now shows ${current}.`,
      );
    }
  }

  #now(): Date {
    return this.#options.now?.() ?? new Date();
  }

  #delay(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, this.#options.loadDelayMs ?? 0));
  }

  #emit<Name extends EventName>(name: Name, payload: EventPayload<Name>): void {
    if (this.#eventsMuted) return;
    const copy = structuredClone(payload);
    queueMicrotask(() => {
      for (const listener of [...(this.#listeners.get(name) ?? [])]) {
        (listener as (payload: EventPayload<Name>) => void)(copy);
      }
    });
  }

  #asset(assetId: string): FakeAsset {
    const asset = this.#assets.get(assetId);
    if (!asset) throw new ArcueError("not-found", `No open asset ${assetId}.`);
    return asset;
  }

  #setSummary(asset: FakeAsset, fields: Partial<AssetSummary>): void {
    asset.summary = { ...asset.summary, ...fields };
    this.#emit("asset.updated", { asset: asset.summary });
  }

  #sceneOf(assetId: string, version: string | undefined): { version: string; scene: SceneDescription } {
    const asset = this.#asset(assetId);
    if (!asset.seed || asset.summary.version === null) throw new ArcueError("not-found", "No scene is loaded.");
    if (version === undefined || version === asset.summary.version) {
      return { version: asset.summary.version, scene: asset.seed.scene };
    }
    const scene = asset.held.get(version) ?? asset.copies.get(version);
    if (!scene) throw new ArcueError("not-found", `No version ${version} is kept.`);
    return { version, scene };
  }

  #emitReview(asset: FakeAsset): void {
    asset.review = reviewFileSchema.parse(asset.review);
    this.#emit("review.changed", { assetId: asset.summary.assetId, review: asset.review });
  }

  #comment(asset: FakeAsset, commentId: string): Comment {
    const comment = asset.review.comments.find((candidate) => candidate.id === commentId);
    if (!comment) throw new ArcueError("not-found", `No comment ${commentId}.`);
    return comment;
  }

  #replaceComment(asset: FakeAsset, comment: Comment): void {
    asset.review = {
      ...asset.review,
      comments: asset.review.comments.map((candidate) => (candidate.id === comment.id ? comment : candidate)),
    };
  }

  #timeAnchor(asset: FakeAsset, time: TimeSelection): TimeAnchor {
    if (time.kind === "none") return time;
    const clip = asset.seed?.scene.clips.find((candidate) => candidate.name === time.clip);
    if (!clip) throw new ArcueError("not-found", `No clip named "${time.clip}".`);
    return { ...time, clipDisplayName: clip.displayName };
  }

  #restPositions(target: SpatialAnchor | null): Vec3[] {
    if (!target) return [];
    const count = target.kind === "surface" ? 3 : countInRanges(target.vertices);
    return Array.from({ length: count }, (): Vec3 => [0, 1, 0]);
  }

  async #openAsset(args: CommandArgs<"asset.open">): Promise<CommandOutput<"asset.open">> {
    const window = this.#window;
    if (!window) throw new ArcueError("unavailable", "No window is connected.");
    const existing = [...this.#assets.values()].find((asset) => asset.summary.path === args.path);
    const show = (assetId: string) =>
      window({
        kind: "command",
        name: "view.showAsset",
        input: {
          assetId,
          path: args.path,
          ...(args.clip !== undefined ? { clip: args.clip } : {}),
          ...(args.frame !== undefined ? { frame: args.frame } : {}),
        },
      });
    if (existing) {
      await show(existing.summary.assetId);
      return { assetId: existing.summary.assetId };
    }
    const assetId = `a${this.#nextAsset++}`;
    const seed = this.#options.catalog(args.path);
    const name = args.path.split("/").pop() ?? args.path;
    const asset: FakeAsset = {
      summary: { assetId, path: args.path, name, status: "loading", version: null, error: null },
      seed,
      review: seed?.review ?? {
        schemaVersion: 1,
        asset: { path: args.path },
        versions: [],
        comments: [],
        queue: [],
        rounds: [],
        revision: 0,
      },
      screenshots: new Map(),
      viewState: null,
      undo: [],
      redo: [],
      candidates: [],
      missing: false,
      held: new Map(),
      copies: new Map(),
      changes: [],
    };
    this.#assets.set(assetId, asset);
    await show(assetId);
    this.#emit("asset.opened", { asset: asset.summary });
    void this.#delay().then(() => {
      if (!this.#assets.has(assetId)) return;
      if (!seed) {
        this.#setSummary(asset, { status: "failed", error: "This file is not in the sample set." });
        return;
      }
      this.#setSummary(asset, { status: "ready", version: seed.version });
      this.#emitReview(asset);
      this.#recordChange(asset, seed.version, seed.scene, { kind: "opened" });
    });
    return { assetId };
  }

  /** The fake keeps no files; composition edits only name the file they would write in the review folder. */
  #compositionPath(assetId: string): string {
    return `.arcue/reviews/${this.#asset(assetId).review.asset.path}/${COMPOSITION_FILE_NAME}`;
  }

  #buildPrompt(asset: FakeAsset, round: number, comments: Comment[]): string {
    const lines = [
      `3D review · round ${round} · ${comments.length} comment${comments.length === 1 ? "" : "s"}`,
      `Asset: ${asset.summary.path}`,
      `Version ${asset.summary.version ?? "unknown"}`,
      `Data and screenshots: .arcue/reviews/${asset.review.asset.path}/rounds/round-${round}/`,
    ];
    comments.forEach((comment, index) => {
      const time =
        comment.time.kind === "none"
          ? "Rest pose"
          : comment.time.kind === "frame"
            ? `Clip "${comment.time.clipDisplayName}", frame ${comment.time.frame}`
            : `Clip "${comment.time.clipDisplayName}", frames ${comment.time.start}–${comment.time.end}`;
      const target = comment.target
        ? `${comment.target.kind === "region" ? "region" : "point"} on "${comment.target.mesh}"`
        : "no surface target";
      const followUp = comment.followUps[comment.followUps.length - 1];
      lines.push("", `${index + 1}. ${time} · ${target}`);
      if (comment.context.screenshot) {
        lines.push(`   View: ${comment.context.viewLabel} · screenshot: ${comment.id}.png`);
      }
      if (comment.reopenedFrom !== null && followUp) {
        lines.push(`   Follow-up to round ${followUp.afterRound}: "${followUp.text}"`);
      }
      lines.push(`   "${comment.text}"`);
    });
    return lines.join("\n");
  }

  /** The seed scene's warnings as the core lists them: errors first, with ids, dismissals, comments and fixes. */
  #warnings(asset: FakeAsset): AssetWarning[] {
    const missing = asset.missing ? [this.#modelNotFound(asset)] : [];
    return [...missing, ...this.#importWarnings(asset)];
  }

  #modelNotFound(asset: FakeAsset): AssetWarning {
    const { name, path } = asset.summary;
    const warning = importWarning("model-not-found", { kind: "file", name }, `Model not found: ${name}`, undefined, {
      detail: `${path} was removed or renamed.`,
    });
    const id = warningId(warning);
    const dismissed = (asset.review.dismissedWarnings ?? []).includes(id);
    return { id, ...warning, dismissed, commentId: null, fix: { kind: "choose-model" } };
  }

  #importWarnings(asset: FakeAsset): AssetWarning[] {
    const scene = asset.seed?.scene;
    if (!scene || asset.summary.version === null) return [];
    const dismissed = new Set(asset.review.dismissedWarnings ?? []);
    const untextured = scene.materials.filter((material) => material.baseColorTexture === null);
    const folder = asset.summary.path.slice(0, asset.summary.path.lastIndexOf("/"));
    const listed = scene.source.warnings.map((warning): AssetWarning => {
      const id = warningId(warning);
      const comment = asset.review.comments.filter((entry) => entry.warning?.id === id).at(-1);
      const use = warning.uses?.find((candidate) => scene.materials.some((entry) => entry.name === candidate.material));
      let fix: AssetWarning["fix"] = null;
      if (warning.subject.kind === "clip" && scene.clips.some((clip) => clip.name === warning.subject.name)) {
        fix = { kind: "show-clip", clip: warning.subject.name };
      } else if (warning.subject.kind === "file" && warning.file !== undefined) {
        fix = { kind: "retry" };
      } else if ((warning.code === "texture-not-found" || warning.code === "texture-path-absolute") && use) {
        fix = { kind: "choose-texture", material: use.material, slot: use.slot };
      } else if (warning.code === "texture-not-used" && warning.foundPath && untextured.length === 1) {
        fix = {
          kind: "use-as-base-color",
          material: untextured[0]?.name ?? "",
          file: `${folder}/${warning.foundPath}`,
        };
      }
      return { id, ...warning, dismissed: dismissed.has(id), commentId: comment?.id ?? null, fix };
    });
    return [...listed.filter((entry) => entry.severity === "error"), ...listed.filter((e) => e.severity !== "error")];
  }

  #warning(asset: FakeAsset, id: string): AssetWarning {
    const warning = this.#warnings(asset).find((entry) => entry.id === id);
    if (!warning) throw new ArcueError("not-found", `No import warning "${id}".`);
    return warning;
  }

  #dismiss(asset: FakeAsset, ids: readonly string[]): void {
    const current = asset.review.dismissedWarnings ?? [];
    const added = ids.filter((id) => !current.includes(id));
    if (added.length === 0) return;
    asset.review = { ...asset.review, dismissedWarnings: [...current, ...added] };
    this.#emitReview(asset);
  }

  /** An id in the core's form that no seeded review uses. */
  #commentId(): string {
    return `c${String(this.#nextComment++).padStart(26, "0")}`;
  }

  #step(asset: FakeAsset, direction: "undo" | "redo"): { changed: boolean } {
    const [from, to] = direction === "undo" ? [asset.undo, asset.redo] : [asset.redo, asset.undo];
    const review = from.pop();
    if (!review) return { changed: false };
    to.push(asset.review);
    asset.review = review;
    this.#emitReview(asset);
    return { changed: true };
  }

  readonly #commands: CommandHandlers = {
    "asset.open": (args) => this.#openAsset(args),
    "asset.openInView": async (args) => ({ ...(await this.#openAsset(args)), shown: "view" }),
    "asset.close": ({ assetId }) => {
      this.#asset(assetId);
      this.#assets.delete(assetId);
      this.#emit("asset.closed", { assetId });
    },
    "asset.reload": async ({ assetId }) => {
      const asset = this.#asset(assetId);
      if (asset.missing) {
        this.#setSummary(asset, { status: "failed", error: `${asset.summary.path} does not exist.` });
        throw new ArcueError("not-found", `${asset.summary.path} does not exist.`);
      }
      await this.simulateExport(assetId);
      return { version: this.#asset(assetId).summary.version ?? "" };
    },
    "comment.create": (args) => {
      const asset = this.#asset(args.assetId);
      this.#pickedOn(asset, args.version);
      const id = this.#commentId();
      const now = this.#now().toISOString();
      const version = asset.summary.version ?? "unknown";
      const comment: Comment = {
        id,
        text: args.text,
        status: "draft",
        createdAt: now,
        updatedAt: now,
        madeOnVersion: version,
        time: this.#timeAnchor(asset, args.time),
        target: args.target,
        anchorVersion: version,
        anchorRestPositions: this.#restPositions(args.target),
        camera: args.camera,
        context: { ...args.context, screenshot: args.screenshot ? `screenshots/${id}.png` : null },
        anchorState: "exact",
        followUps: [],
        rounds: [],
        reopenedFrom: null,
        ...(args.parts && !isDefaultPartView(args.parts) ? { parts: args.parts } : {}),
      };
      asset.screenshots.set(id, args.screenshot);
      asset.review = {
        ...asset.review,
        comments: [...asset.review.comments, comment],
        queue: [...asset.review.queue, id],
      };
      this.#emitReview(asset);
      return { commentId: id };
    },
    "comment.update": (args) => {
      const asset = this.#asset(args.assetId);
      const comment = this.#comment(asset, args.commentId);
      if (comment.status !== "draft") throw new ArcueError("conflict", "Only drafts can be edited.");
      const pending = comment.reopenedFrom === null ? undefined : comment.followUps.at(-1);
      const next: Comment = { ...comment, updatedAt: this.#now().toISOString() };
      if (args.text !== undefined) {
        if (pending) next.followUps = [...comment.followUps.slice(0, -1), { ...pending, text: args.text }];
        else next.text = args.text;
      }
      if (args.time !== undefined || args.target !== undefined) {
        if (args.version === undefined)
          throw new ArcueError("invalid-input", "A new time or target needs its version.");
        this.#pickedOn(asset, args.version);
      }
      if (args.time !== undefined) next.time = this.#timeAnchor(asset, args.time);
      if (args.target !== undefined) {
        next.target = args.target;
        next.anchorVersion = asset.summary.version ?? next.anchorVersion;
        next.anchorRestPositions = this.#restPositions(args.target);
        next.anchorState = "exact";
      }
      if (args.camera !== undefined) next.camera = args.camera;
      if (args.context !== undefined) {
        next.context = { ...args.context, screenshot: args.screenshot ? `screenshots/${comment.id}.png` : null };
      }
      if (args.screenshot !== undefined) asset.screenshots.set(comment.id, args.screenshot);
      this.#replaceComment(asset, next);
      this.#emitReview(asset);
    },
    "comment.delete": ({ assetId, commentId }) => {
      const asset = this.#asset(assetId);
      const comment = this.#comment(asset, commentId);
      if (comment.status !== "draft") throw new ArcueError("conflict", "Only drafts can be deleted.");
      const queue = asset.review.queue.filter((id) => id !== commentId);
      if (comment.reopenedFrom !== null) {
        this.#replaceComment(asset, {
          ...comment,
          status: comment.reopenedFrom,
          reopenedFrom: null,
          followUps: comment.followUps.slice(0, -1),
        });
        asset.review = { ...asset.review, queue };
      } else {
        asset.review = {
          ...asset.review,
          queue,
          comments: asset.review.comments.filter((candidate) => candidate.id !== commentId),
        };
      }
      this.#emitReview(asset);
    },
    "comment.resolve": ({ assetId, commentId }) => {
      const asset = this.#asset(assetId);
      const comment = this.#comment(asset, commentId);
      if (comment.status !== "sent") throw new ArcueError("conflict", "Only sent comments can be resolved.");
      this.#replaceComment(asset, { ...comment, status: "resolved", updatedAt: this.#now().toISOString() });
      this.#emitReview(asset);
    },
    "comment.reopen": ({ assetId, commentId, text }) => {
      const asset = this.#asset(assetId);
      const comment = this.#comment(asset, commentId);
      const afterRound = comment.rounds[comment.rounds.length - 1];
      if (comment.status === "draft" || afterRound === undefined) {
        throw new ArcueError("conflict", "Only sent or resolved comments can be reopened.");
      }
      const now = this.#now().toISOString();
      this.#replaceComment(asset, {
        ...comment,
        status: "draft",
        reopenedFrom: comment.status,
        updatedAt: now,
        followUps: [...comment.followUps, { text, createdAt: now, afterRound }],
      });
      asset.review = { ...asset.review, queue: [...asset.review.queue, commentId] };
      this.#emitReview(asset);
    },
    "round.copy": ({ assetId }) => {
      const asset = this.#asset(assetId);
      if (asset.review.queue.length === 0) throw new ArcueError("conflict", "The queue is empty.");
      const round = Math.max(0, ...asset.review.rounds.map((candidate) => candidate.number)) + 1;
      const queued = asset.review.queue.map((id) => this.#comment(asset, id));
      const prompt = this.#buildPrompt(asset, round, queued);
      const sent = new Set(asset.review.queue);
      asset.review = {
        ...asset.review,
        comments: asset.review.comments.map((comment) =>
          sent.has(comment.id)
            ? {
                ...comment,
                status: "sent",
                reopenedFrom: null,
                rounds: [...comment.rounds, round],
                context: {
                  ...comment.context,
                  screenshot: comment.context.screenshot ? `rounds/round-${round}/${comment.id}.png` : null,
                },
              }
            : comment,
        ),
        queue: [],
        rounds: [
          ...asset.review.rounds,
          {
            number: round,
            createdAt: this.#now().toISOString(),
            version: asset.summary.version ?? "unknown",
            comments: [...sent],
          },
        ],
      };
      this.#lastPrompt = prompt;
      asset.undo = [];
      asset.redo = [];
      this.#emitReview(asset);
      this.#emit("round.copied", { assetId, round });
      return { round, prompt, copiedToClipboard: this.#options.coreClipboard ?? false };
    },
    "comment.createFromWarning": ({ assetId, warningId: id }) => {
      const asset = this.#asset(assetId);
      const warning = this.#warning(asset, id);
      const queued = asset.review.comments.find((entry) => entry.id === warning.commentId && entry.status === "draft");
      if (queued) return { commentId: queued.id };
      const commentId = this.#commentId();
      const now = this.#now().toISOString();
      const version = asset.summary.version ?? "unknown";
      const comment: Comment = {
        id: commentId,
        text: warning.message,
        status: "draft",
        createdAt: now,
        updatedAt: now,
        madeOnVersion: version,
        time: { kind: "none" },
        target: null,
        anchorVersion: version,
        anchorRestPositions: [],
        camera: asset.viewState?.camera ?? { position: [0, 1, 4], target: [0, 1, 0], up: [0, 1, 0], fov: 30 },
        context: { vertexCount: 0, bones: [], centroid: null, joints: [], viewLabel: "", screenshot: null },
        anchorState: "exact",
        followUps: [],
        rounds: [],
        reopenedFrom: null,
        warning: {
          id,
          code: warning.code,
          subject: warning.subject,
          ...(warning.file !== undefined ? { file: warning.file } : {}),
          ...(warning.detail !== undefined ? { detail: warning.detail } : {}),
        },
      };
      asset.review = {
        ...asset.review,
        comments: [...asset.review.comments, comment],
        queue: [...asset.review.queue, commentId],
      };
      this.#emitReview(asset);
      return { commentId };
    },
    "warning.dismiss": ({ assetId, warningId: id }) => {
      const asset = this.#asset(assetId);
      this.#dismiss(asset, [this.#warning(asset, id).id]);
    },
    "warning.dismissAll": ({ assetId }) => {
      const asset = this.#asset(assetId);
      this.#dismiss(
        asset,
        this.#warnings(asset).flatMap((warning) => (warning.dismissed ? [] : [warning.id])),
      );
    },
    "composition.addFile": ({ assetId, role }) => ({ path: this.#compositionPath(assetId), role: role ?? "set" }),
    "composition.removeFile": ({ assetId }) => ({ path: this.#compositionPath(assetId) }),
    "composition.attachFile": ({ assetId }) => ({ path: this.#compositionPath(assetId) }),
    "material.setTexture": ({ assetId }) => ({ path: this.#compositionPath(assetId) }),
    "settings.set": (args) => {
      const versionHistory = args.versionHistory
        ? { versionHistory: { ...this.#settings.versionHistory, ...args.versionHistory } }
        : {};
      this.#settings = { ...this.#settings, ...args, ...versionHistory };
      return structuredClone(this.#settings);
    },
    "serve.stop": () => {
      throw new ArcueError("forbidden", "Only the arcue command can stop Arcue in the browser.");
    },
    "review.undo": ({ assetId }) => this.#step(this.#asset(assetId), "undo"),
    "review.redo": ({ assetId }) => this.#step(this.#asset(assetId), "redo"),
    "asset.relink": ({ assetId, path }) => {
      const asset = this.#asset(assetId);
      if (!asset.missing) throw new ArcueError("conflict", `${asset.summary.name} still exists.`);
      const from = asset.summary.path;
      this.#follow(asset, path);
      this.#emit("review.relinked", { assetId, from, automatic: false });
    },
    "asset.rename": ({ assetId, name }) => {
      const asset = this.#asset(assetId);
      const from = asset.summary.path;
      const path = `${from.slice(0, from.lastIndexOf("/") + 1)}${name}`;
      if (path !== from) {
        this.#follow(asset, path);
        this.#emit("review.relinked", { assetId, from, automatic: false });
      }
      return { path };
    },
    "review.relink": ({ assetId, from }) => {
      const asset = this.#asset(assetId);
      if (!asset.candidates.some((candidate) => candidate.path === from)) {
        throw new ArcueError("not-found", `${from} has no review to move.`);
      }
      asset.candidates = [];
      this.#emit("review.relinked", { assetId, from, automatic: false });
    },
    "view.reportState": ({ assetId, state }) => {
      this.#asset(assetId).viewState = state;
    },
    "view.reportFocus": () => {},
    "view.reportSlow": () => {},
    "view.showAsset": async (args) => {
      await this.#window?.({ kind: "command", name: "view.showAsset", input: args });
    },
    "view.moveAsset": async ({ assetId }) => {
      await this.#window?.({ kind: "command", name: "view.showAsset", input: { assetId } });
      return { held: false };
    },
    "view.releaseAsset": () => null,
    "view.setClip": () => {},
    "view.setFrame": () => {},
    "view.setPlaying": () => {},
    "view.setSpeed": () => {},
    "view.setLoop": () => {},
    "view.setRange": () => {},
    "view.setCamera": () => {},
    "view.setLayout": () => {},
    "view.split": () => {},
    "view.closePane": () => {},
    "view.compare": () => {},
    "view.frame": () => {},
    "view.setDisplayMode": () => {},
    "view.setSkeleton": () => {},
    "view.setGhosts": () => {},
    "view.setPartVisible": () => {},
    "view.isolatePart": () => {},
    "view.setLod": () => {},
    "view.setOutlineOpen": () => {},
    "view.highlightSubject": () => {},
    "view.selectComment": () => {},
    "view.screenshot": () => ({ png: new Uint8Array() }),
    "agent.check": () => {
      if (!this.#agents.length) noAgents();
    },
    "agent.cancelSignIn": () => noAgents(),
    "agent.signOut": (args) => {
      if (!this.#agents.length) noAgents();
      this.#agentSettings(args.provider, { connected: false });
    },
    "agent.connect": (args) => {
      if (!this.#agents.length) noAgents();
      this.#agentSettings(args.provider, { connected: true });
      return { url: null };
    },
    "agent.configure": (args) => {
      if (!this.#agents.length) noAgents();
      this.#agentSettings(args.provider, {
        ...(args.model === undefined ? {} : { model: args.model ?? undefined }),
        ...(args.effort === undefined ? {} : { effort: args.effort ?? undefined }),
      });
    },
    "agent.setUpWindowsSandbox": (args) => {
      const status = this.#agents.find((entry) => entry.provider === args.provider);
      if (!status) return noAgents();
      this.simulateAgent({ ...status, windowsSandbox: "running" });
      setTimeout(() => {
        const now = this.#agents.find((entry) => entry.provider === args.provider);
        if (now?.windowsSandbox === "running") this.simulateAgent({ ...now, windowsSandbox: null });
      }, 1500);
    },
    "agent.skipWindowsSandbox": (args) => {
      const status = this.#agents.find((entry) => entry.provider === args.provider);
      if (!status) return noAgents();
      this.simulateAgent({ ...status, windowsSandbox: null });
    },
    "agent.install": () => noAgents(),
    "agent.restart": () => noAgents(),
    "chat.send": () => noAgents(),
    "chat.stop": () => noAgents(),
    "chat.resume": () => noAgents(),
    "chat.unqueue": () => noAgents(),
    "chat.answer": () => noAgents(),
    "chat.clear": ({ assetId }) => {
      if (!this.#agents.length) noAgents();
      const before = this.#chat(assetId);
      const state = {
        ...before,
        items: [],
        queue: [],
        paused: false,
        status: "idle" as const,
        startedAt: null,
        retrying: null,
        title: null,
        earlier: null,
        frozen: null,
        version: before.version + 1,
      };
      this.#chats.set(assetId, state);
      this.#emit("chat.changed", { assetId, version: state.version, changes: [{ type: "reset", state }] });
    },
  };

  readonly #queries: QueryHandlers = {
    "agent.status": () => ({ providers: [...this.#agents] }),
    "chat.get": ({ assetId }) => this.#chat(assetId),
    "chat.earlier": ({ assetId }) => {
      this.#chat(assetId);
      return { items: [], earlier: null };
    },
    "settings.get": () => this.#settings,
    "asset.list": () => ({ assets: [...this.#assets.values()].map((asset) => asset.summary) }),
    "review.get": ({ assetId }) => this.#asset(assetId).review,
    "viewState.get": ({ assetId }) => this.#asset(assetId).viewState,
    "review.candidates": ({ assetId }) => ({ candidates: this.#asset(assetId).candidates }),
    "comment.screenshot": async ({ assetId, commentId }) => {
      const asset = this.#asset(assetId);
      const comment = this.#comment(asset, commentId);
      if (!asset.screenshots.has(commentId)) {
        const made =
          comment.context.screenshot && asset.seed?.screenshot
            ? await asset.seed.screenshot(comment, asset.seed.scene)
            : null;
        asset.screenshots.set(commentId, made);
      }
      return asset.screenshots.get(commentId) ?? null;
    },
    "scene.get": ({ assetId, version }) => this.#sceneOf(assetId, version),
    "changes.list": ({ assetId, before }) => {
      const { changes } = this.#asset(assetId);
      const end = before === undefined ? changes.length : Math.min(Number(before), changes.length);
      const start = Math.max(0, end - CHANGES_PAGE);
      return { changes: changes.slice(start, end).reverse(), earlier: start > 0 ? String(start) : null };
    },
    "scene.diff": ({ assetId, from, to, distances }) => {
      const older = this.#sceneOf(assetId, from);
      const newer = this.#sceneOf(assetId, to);
      const { meshes, threshold } = diffScenes(older.scene, newer.scene);
      return {
        from: older.version,
        to: newer.version,
        threshold,
        meshes: meshes.map(({ older, newer, ...mesh }) => (distances ? { ...mesh, older, newer } : mesh)),
      };
    },
    "scene.parts": ({ assetId }) => {
      const asset = this.#asset(assetId);
      if (!asset.seed) throw new ArcueError("not-found", "No scene is loaded.");
      return {
        parts: asset.seed.scene.parts.map((part) => ({
          id: part.id,
          name: part.name,
          role: part.role,
          shownByDefault: shownByDefault(part),
          levels: [],
        })),
      };
    },
    "scene.materials": ({ assetId }) => {
      const asset = this.#asset(assetId);
      if (!asset.seed) throw new ArcueError("not-found", "No scene is loaded.");
      return {
        materials: materialSlots(asset.seed.scene).map(({ material, slots }) => ({
          material,
          slots: slots.map(({ slot, state, path, overridden }) => ({ slot, state, path, overridden })),
        })),
      };
    },
    "composition.fileRoles": ({ assetId, file }) => {
      this.#asset(assetId);
      const answer = this.#options.roles?.(file);
      if (!answer) throw new ArcueError("unavailable", "The catalog does not read added files.");
      return answer;
    },
    "asset.inspect": ({ path }) => {
      const inspection = this.#options.inspect?.(path);
      if (!inspection) throw new ArcueError("unavailable", "The catalog does not inspect files.");
      return inspection;
    },
    "warning.list": ({ assetId }) => ({ warnings: this.#warnings(this.#asset(assetId)) }),
    "warning.prompt": ({ assetId }) => {
      const asset = this.#asset(assetId);
      const listed = this.#warnings(asset).filter((warning) => !warning.dismissed);
      const lines = [`Fix these import warnings for ${asset.summary.path}.`];
      listed.forEach((warning, index) => {
        const subject = `${warning.subject.kind} "${warning.subject.name}"`;
        lines.push(`${index + 1}. ${[warning.message, subject, warning.detail].filter(Boolean).join(" · ")}`);
      });
      return { prompt: lines.join("\n") };
    },
  };
}

function noAgents(): never {
  throw new ArcueError("unavailable", "Agents don't run here.");
}
