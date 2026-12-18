import type {
  AgentProviderId,
  AgentSettings,
  AgentStatus,
  AssetInspection,
  AssetSummary,
  AssetWarning,
  BlenderSetup,
  ChangeCause,
  ChangeEntry,
  ChatChange,
  ChatItem,
  ChatModel,
  ChatQueued,
  ChatState,
  ChatStatus,
  ChatSummary,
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
  /** The agents the core reports. Their chats change with `chat.send` and `simulateChat`. */
  agents?: readonly AgentStatus[];
  /** The chats the core starts with. */
  chats?: readonly FakeChatSeed[];
  /** Whether a path's file is gone, which `asset.open` refuses as not found, as the core does. */
  missing?: (path: string) => boolean;
  /** How long the core takes to answer a page of the chat list. */
  chatListDelayMs?: number;
  /** How long the agent takes to answer a message; without it, it never answers and works until `simulateChat`. */
  replyDelayMs?: number;
  /** The settings the core starts with. */
  settings?: Settings;
  /** Where getting Blender stands; null, as in a browser, unless given. */
  blender?: BlenderSetup | null;
  /**
   * Plays the first-run setup out over time: Blender's download and the agent's, and a sign-in that ends on its own.
   * Without it the agent connects at once.
   */
  simulateSetup?: boolean;
  now?: () => Date;
}

/** A chat the fake core starts with. */
export interface FakeChatSeed {
  id: string;
  title: string | null;
  preview: string;
  models: ChatModel[];
  updatedAt: number;
  status?: ChatStatus;
  unread?: boolean;
  items?: ChatItem[];
}

interface FakeChat {
  state: ChatState;
  preview: string;
  models: ChatModel[];
  updatedAt: number;
  unread: boolean;
  deleted: boolean;
}

/** The key the fake gives the nth model it keys, in the shape of a real one. */
function fakeAssetKey(n: number): string {
  return `asset_01kd${String(n).padStart(22, "0")}`;
}

/** How many chats `chat.list` reads at a time. */
export const CHATS_PAGE = 30;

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
  readonly #chats = new Map<string, FakeChat>();
  /** Where each model with a key was last seen, as the database's asset rows keep it. */
  readonly #keyed = new Map<string, ChatModel>();
  #nextKey = 1;
  readonly #calls: { name: string; input: unknown }[] = [];
  #window: WindowHandler | null = null;
  #nextAsset = 1;
  #changeNumber = 0;
  #nextComment = 1;
  #lastPrompt: string | null = null;
  /** Why the next message that starts a turn fails to reach the agent, or null when it reaches it. */
  #refusal: string | null = null;
  /** The chat work running, which the next send or resume waits for. */
  #chatWork: Promise<void> = Promise.resolve();
  #eventsMuted = false;
  #settings: Settings = { coordinates: "y-up" };
  #agents: AgentStatus[];
  #blender: BlenderSetup | null;
  #blenderTimer: ReturnType<typeof setTimeout> | null = null;
  #agentTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: FakeCoreOptions) {
    this.#options = options;
    this.#settings = structuredClone(options.settings ?? this.#settings);
    this.#agents = [...(options.agents ?? [])];
    this.#blender = options.blender ?? null;
    for (const seed of options.chats ?? []) {
      const provider = this.#agents[0]?.provider ?? "codex";
      const status = seed.status ?? "idle";
      for (const model of seed.models) if (!this.#keyed.has(model.asset)) this.#keyed.set(model.asset, model);
      this.#chats.set(seed.id, {
        state: {
          ...emptyChat(provider),
          version: 1,
          status,
          startedAt: status === "idle" ? null : seed.updatedAt,
          items: seed.items ?? [],
          title: seed.title,
          model: seed.models[0] ?? null,
        },
        preview: seed.preview,
        models: seed.models,
        updatedAt: seed.updatedAt,
        unread: seed.unread ?? false,
        deleted: false,
      });
    }
  }

  /** Reports an agent's new state to the windows, as the core does when it changes. */
  simulateAgent(status: AgentStatus): void {
    this.#agents = this.#agents.map((entry) => (entry.provider === status.provider ? status : entry));
    this.#emit("agent.changed", { status });
  }

  /** Reports where getting Blender stands, as the core does when it changes. */
  simulateBlender(setup: BlenderSetup): void {
    this.#blender = setup;
    this.#emit("blender.changed", { setup });
  }

  #downloadBlender(): void {
    const setup = this.#blender;
    if (!setup?.download) throw new ArcueError("unavailable", "Arcue can't download Blender here.");
    if (this.#blenderTimer) return;
    const offer = setup.download;
    const step = (received: number) => {
      if (received >= offer.bytes) {
        this.simulateBlender({ ...setup, state: "unpacking", received: offer.bytes, problem: null });
        this.#blenderTimer = setTimeout(() => {
          this.#blenderTimer = null;
          const install = { path: "/Arcue/blender/Blender.app", version: offer.version, source: "downloaded" as const };
          this.simulateBlender({ state: "found", installs: [install], download: offer, received: null, problem: null });
        }, 1200);
        return;
      }
      this.simulateBlender({ ...setup, state: "downloading", received, problem: null });
      this.#blenderTimer = setTimeout(() => step(Math.min(offer.bytes, received + offer.bytes / 60)), 150);
    };
    step(setup.received ?? 0);
  }

  #cancelBlender(): void {
    if (this.#blenderTimer) clearTimeout(this.#blenderTimer);
    this.#blenderTimer = null;
    const setup = this.#blender;
    if (setup?.state === "downloading") this.simulateBlender({ ...setup, state: "missing", received: null });
  }

  /** Gets the agent ready as the core would: downloads its program, then signs in when asked. */
  #connectSlowly(provider: AgentProviderId, signIn: boolean): Promise<{ url: string | null }> {
    const status = this.#agents.find((entry) => entry.provider === provider);
    if (!status) noAgents();
    if (status.state === "missing" || status.state === "outdated") {
      const bytes = 156_572_468;
      return new Promise((resolve) => {
        const step = (progress: number) => {
          if (progress >= 1) {
            this.#agentTimer = null;
            this.simulateAgent({ ...status, state: "signed-out", progress: null, problem: null });
            resolve(signIn ? this.#connectSlowly(provider, true) : { url: null });
            return;
          }
          this.simulateAgent({ ...status, state: "installing", progress, downloadBytes: bytes, problem: null });
          this.#agentTimer = setTimeout(() => step(Math.min(1, progress + 0.04)), 120);
        };
        this.#cancelAgent = () => {
          if (this.#agentTimer) clearTimeout(this.#agentTimer);
          this.#agentTimer = null;
          this.simulateAgent({ ...status, progress: null, problem: null });
          resolve({ url: null });
        };
        step(0);
      });
    }
    if (status.state !== "signed-out" || !signIn) return Promise.resolve({ url: null });
    this.simulateAgent({ ...status, state: "signing-in", ownSignIn: true });
    this.#agentTimer = setTimeout(() => {
      this.#agentTimer = null;
      this.simulateAgent({
        ...status,
        state: "ready",
        ownSignIn: true,
        account: { label: "maya@example.com", plan: "plus" },
      });
      this.#agentSettings(provider, { connected: true, ownSignIn: true });
    }, 2500);
    this.#cancelAgent = () => {
      if (this.#agentTimer) clearTimeout(this.#agentTimer);
      this.#agentTimer = null;
      this.simulateAgent({ ...status, state: "signed-out" });
    };
    return Promise.resolve({ url: "https://auth.openai.com/oauth/authorize?client=arcue" });
  }

  #cancelAgent: () => void = () => undefined;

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
    if (!UNDOABLE.has(name) || !("assetId" in args) || args.assetId === null) return handler(args);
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
  /** Changes a chat as a running agent would. A chat the core does not have starts, as a first message starts one. */
  simulateChat(chatId: string, changes: ChatChange[]): void {
    const chat = this.#chat(chatId);
    const before = summaryOf(chatId, chat);
    for (const change of changes) {
      if (change.type === "state") {
        const { type: _type, ...state } = change;
        chat.state = { ...chat.state, ...state };
        if (state.status === "idle" && before.status !== "idle") chat.unread = true;
        if (state.status === "waiting") chat.unread = true;
      } else if (change.type === "item") {
        const items = chat.state.items.filter((item) => item.id !== change.item.id);
        chat.state = { ...chat.state, items: [...items, change.item] };
        if (change.item.kind === "user" && chat.preview === "") chat.preview = change.item.text.slice(0, 200);
      } else if (change.type === "title") {
        chat.state = { ...chat.state, title: change.title };
      } else if (change.type === "reset") {
        chat.state = change.state;
      }
    }
    chat.updatedAt = Math.max(chat.updatedAt + 1, this.#now().getTime());
    this.#changeChat(chatId, chat, changes, before);
  }

  /** Every chat the core has, deleted ones too, as the list would show them. */
  chatSummaries(): ChatSummary[] {
    return [...this.#chats.entries()].map(([id, chat]) => summaryOf(id, chat));
  }

  #provider(): AgentProviderId {
    const provider = this.#agents[0]?.provider;
    if (!provider) noAgents();
    return provider;
  }

  #chat(chatId: string): FakeChat {
    const provider = this.#provider();
    let chat = this.#chats.get(chatId);
    if (!chat) {
      chat = { state: emptyChat(provider), preview: "", models: [], updatedAt: 0, unread: false, deleted: false };
      this.#chats.set(chatId, chat);
    }
    return chat;
  }

  /** Sends a chat's changes, and its new summary when the list shows it otherwise now. */
  #changeChat(chatId: string, chat: FakeChat, changes: ChatChange[], before: ChatSummary): void {
    if (changes.length > 0) {
      chat.state = { ...chat.state, version: chat.state.version + 1 };
      this.#emit("chat.changed", { chatId, version: chat.state.version, changes });
    }
    const after = summaryOf(chatId, chat);
    if (!chat.deleted && after.preview !== "" && JSON.stringify(after) !== JSON.stringify(before)) {
      this.#emit("chat.listed", { chat: after });
    }
  }

  /**
   * The model's key, which it gets now when it has none, saved in its review as the core does before a chat message
   * names it.
   */
  #keyOf(asset: FakeAsset): string {
    const known = asset.summary.key;
    if (known !== undefined) return known;
    const key = fakeAssetKey(this.#nextKey++);
    asset.review = { ...asset.review, asset: { ...asset.review.asset, key } };
    this.#keyed.set(key, { asset: key, name: asset.summary.name, path: asset.summary.path });
    this.#emitReview(asset);
    this.#setSummary(asset, { key });
    return key;
  }

  /** Records where a model with a key is now, and tells the windows when its name or path changed. */
  #moved(asset: FakeAsset): void {
    const key = asset.summary.key;
    if (key === undefined) return;
    const model: ChatModel = { asset: key, name: asset.summary.name, path: asset.summary.path };
    const known = this.#keyed.get(key);
    if (known && known.name === model.name && known.path === model.path) return;
    this.#keyed.set(key, model);
    for (const chat of this.#chats.values()) {
      chat.models = chat.models.map((entry) => (entry.asset === key ? model : entry));
      if (chat.state.model?.asset === key) chat.state = { ...chat.state, model };
    }
    this.#emit("chat.model", { model });
  }

  /** Makes the next message that starts a turn fail to reach the agent, as when its plan ran out, with why. */
  refuseNextTurn(why: string): void {
    this.#refusal = why;
  }

  /** Sends one message at a time, as the core runs a chat's work in order. */
  #send(args: CommandArgs<"chat.send">): Promise<CommandOutput<"chat.send">> {
    const run = this.#chatWork.then(() => this.#sendNow(args));
    this.#chatWork = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #sendNow(args: CommandArgs<"chat.send">): Promise<CommandOutput<"chat.send">> {
    const chat = this.#chat(args.chatId);
    const asset = args.assetId === null ? null : this.#asset(args.assetId);
    const itemId = args.itemId ?? `arcue:user:${chat.state.items.length + 1}`;
    if (chat.state.items.some((item) => item.id === itemId)) return { delivered: "turn" };
    const idle = chat.state.status === "idle";
    if (args.text.trim() === "" && (asset === null || asset.review.queue.length === 0)) {
      throw new ArcueError("invalid-input", "Write a message or add comments to send.");
    }
    const key = asset === null ? null : this.#keyOf(asset);
    const before = summaryOf(args.chatId, chat);
    if (!idle && args.when === "queue") {
      const queued: ChatQueued = { id: itemId, text: args.text, ...(key === null ? {} : { asset: key }) };
      chat.state = { ...chat.state, queue: [...chat.state.queue, queued] };
      this.#changeChat(args.chatId, chat, [{ type: "state", ...stateOf(chat.state) }], before);
      return { delivered: "queue" };
    }
    const refused = idle ? this.#refusal : null;
    this.#refusal = null;
    const queued = asset?.review.queue ?? [];
    const sent = asset === null || queued.length === 0 || refused !== null ? null : this.#saveRound(asset);
    const item: ChatItem = {
      kind: "user",
      id: itemId,
      text: args.text,
      comments: refused === null ? (sent?.comments ?? []) : [...queued],
      ...(sent ? { round: sent.round } : {}),
      delivery: idle ? "turn" : "steer",
      ...(args.comparison ? { comparison: args.comparison } : {}),
      ...(key === null ? {} : { asset: key }),
    };
    const now = this.#now().getTime();
    const count = item.comments.length;
    if (chat.preview === "") chat.preview = args.text.slice(0, 200) || `${count} comment${count === 1 ? "" : "s"}`;
    const model: ChatModel | null =
      asset === null || key === null ? null : { asset: key, name: asset.summary.name, path: asset.summary.path };
    if (model) chat.models = [model, ...chat.models.filter((entry) => entry.asset !== model.asset)];
    chat.updatedAt = Math.max(chat.updatedAt + 1, now);
    await this.#showMessage(args.chatId, chat, item, before);
    if (idle) {
      await nextTask();
      chat.state = { ...chat.state, status: "working", startedAt: now, paused: false };
      this.#changeChat(args.chatId, chat, [{ type: "state", ...stateOf(chat.state) }], before);
    }
    if (refused !== null) setTimeout(() => this.#refuse(args.chatId, itemId, refused), 0);
    else {
      const delay = this.#options.replyDelayMs;
      if (delay !== undefined && idle) setTimeout(() => this.#reply(args.chatId), delay);
    }
    return { delivered: idle ? "turn" : "steer" };
  }

  /**
   * Shows a message last in the conversation as the core does, one event at a time, each of which the window takes
   * before the next: the conversation without it when it showed before, its model line when it moves the chat on to
   * another model, the message, then the chat's model.
   */
  async #showMessage(
    chatId: string,
    chat: FakeChat,
    item: Extract<ChatItem, { kind: "user" }>,
    before: ChatSummary,
  ): Promise<void> {
    const lineId = `${item.id}:model`;
    if (chat.state.items.some((entry) => entry.id === item.id || entry.id === lineId)) {
      const items = chat.state.items.filter((entry) => entry.id !== item.id && entry.id !== lineId);
      chat.state = { ...chat.state, items };
      this.#changeChat(chatId, chat, [{ type: "reset", state: chat.state }], before);
      await nextTask();
    }
    const key = item.asset ?? null;
    if (key !== null && this.#needsLine(chat, key)) {
      const line: ChatItem = { kind: "model", id: lineId, asset: key, name: this.#keyed.get(key)?.name ?? "Model" };
      chat.state = { ...chat.state, items: [...chat.state.items, line] };
      this.#changeChat(chatId, chat, [{ type: "item", item: line }], before);
      await nextTask();
    }
    chat.state = { ...chat.state, items: [...chat.state.items, item] };
    this.#changeChat(chatId, chat, [{ type: "item", item }], before);
    const model = this.#stayingModel(chat);
    const was = chat.state.model;
    if (model?.asset !== was?.asset || model?.name !== was?.name || model?.path !== was?.path) {
      await nextTask();
      chat.state = { ...chat.state, model };
      this.#changeChat(chatId, chat, [{ type: "state", ...stateOf(chat.state) }], before);
    }
  }

  /**
   * Whether a message on the model shows a model line before it, as the core decides: when the latest line is on
   * another model, or is a failed message's, which moves or goes with it; with no line, when the chat is on another.
   */
  #needsLine(chat: FakeChat, key: string): boolean {
    const line = chat.state.items.findLast((item) => item.kind === "model");
    if (line?.kind !== "model") return key !== chat.state.model?.asset;
    return line.asset !== key || failedLines(chat).has(line.id);
  }

  /** The model of the latest line that is no failed message's, as the core names the chat's model; else the same. */
  #stayingModel(chat: FakeChat): ChatModel | null {
    const failed = failedLines(chat);
    const line = chat.state.items.findLast((item) => item.kind === "model" && !failed.has(item.id));
    return line?.kind === "model" ? (this.#keyed.get(line.asset) ?? chat.state.model) : chat.state.model;
  }

  /** The message never reached the agent: it stays with why, and the chat waits for the person. */
  #refuse(chatId: string, itemId: string, why: string): void {
    const chat = this.#chats.get(chatId);
    const item = chat?.state.items.find((entry) => entry.id === itemId);
    if (!chat || chat.deleted || item?.kind !== "user") return;
    const before = summaryOf(chatId, chat);
    const failed: ChatItem = { ...item, failed: why };
    chat.state = { ...chat.state, items: chat.state.items.map((entry) => (entry.id === itemId ? failed : entry)) };
    chat.state = { ...chat.state, status: "idle", startedAt: null, paused: true, model: this.#stayingModel(chat) };
    this.#changeChat(chatId, chat, [{ type: "item", item: failed }], before);
    this.#changeChat(chatId, chat, [{ type: "state", ...stateOf(chat.state) }], before);
  }

  /** Takes a waiting message out of the queue, or a message that failed to send out of the conversation. */
  #unqueue({ chatId, id }: CommandArgs<"chat.unqueue">): CommandOutput<"chat.unqueue"> {
    const chat = this.#chat(chatId);
    const before = summaryOf(chatId, chat);
    const waiting = chat.state.queue.find((entry) => entry.id === id);
    const item = chat.state.items.find((entry) => entry.id === id);
    const failed = item?.kind === "user" && item.failed !== undefined ? item : null;
    if (!waiting && !failed) return { queued: null };
    const lineId = `${id}:model`;
    const queue = chat.state.queue.filter((entry) => entry.id !== id);
    const items = chat.state.items.filter((entry) => entry.id !== id && entry.id !== lineId);
    chat.state = { ...chat.state, queue, items };
    const paused = chat.state.paused && (queue.length > 0 || failedLines(chat).size > 0);
    chat.state = { ...chat.state, paused, model: this.#stayingModel(chat) };
    this.#changeChat(chatId, chat, [{ type: "reset", state: chat.state }], before);
    const asset = failed?.asset === undefined ? {} : { asset: failed.asset };
    return { queued: waiting ?? (failed ? { id, text: failed.text, ...asset } : null) };
  }

  /** Sends a message that failed to send again, last in the conversation, or starts the queue after a stop. */
  #resume(args: CommandArgs<"chat.resume">): Promise<void> {
    const run = this.#chatWork.then(() => this.#resumeNow(args));
    this.#chatWork = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #resumeNow({ chatId, itemId }: CommandArgs<"chat.resume">): Promise<void> {
    const chat = this.#chat(chatId);
    const before = summaryOf(chatId, chat);
    const item = itemId === undefined ? undefined : chat.state.items.find((entry) => entry.id === itemId);
    if (item?.kind !== "user" || item.failed === undefined) {
      if (!chat.state.paused) return;
      chat.state = { ...chat.state, paused: false };
      this.#changeChat(chatId, chat, [{ type: "state", ...stateOf(chat.state) }], before);
      return;
    }
    if (chat.state.status !== "idle") throw new ArcueError("conflict", "Wait until the agent is done.");
    const { failed: _failed, ...again } = item;
    await this.#showMessage(chatId, chat, again, before);
    await nextTask();
    chat.state = { ...chat.state, status: "working", startedAt: this.#now().getTime(), paused: false };
    this.#changeChat(chatId, chat, [{ type: "state", ...stateOf(chat.state) }], before);
    const delay = this.#options.replyDelayMs;
    if (delay !== undefined) setTimeout(() => this.#reply(chatId), delay);
  }

  /** Saves the asset's queue as its next round, its comments sent, as copying its prompt or a chat message does. */
  #saveRound(asset: FakeAsset): { round: number; prompt: string; comments: string[] } {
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
    asset.undo = [];
    asset.redo = [];
    this.#emitReview(asset);
    return { round, prompt, comments: [...sent] };
  }

  /** The agent answers the chat's last message and ends its turn. */
  #reply(chatId: string): void {
    const chat = this.#chats.get(chatId);
    if (!chat || chat.deleted || chat.state.status === "idle") return;
    const before = summaryOf(chatId, chat);
    const item: ChatItem = {
      kind: "agent",
      id: `agent:${chat.state.items.length + 1}`,
      text: "Done. Open the comparison to see the change.",
    };
    chat.state = { ...chat.state, items: [...chat.state.items, item], status: "idle", startedAt: null };
    chat.unread = true;
    chat.updatedAt = Math.max(chat.updatedAt + 1, this.#now().getTime());
    const title = chat.state.title === null ? chat.preview.split("\n")[0]?.slice(0, 40) || null : null;
    const changes: ChatChange[] = [
      { type: "item", item },
      { type: "state", ...stateOf(chat.state) },
    ];
    if (title !== null) {
      chat.state = { ...chat.state, title };
      changes.push({ type: "title", title });
    }
    this.#changeChat(chatId, chat, changes, before);
  }

  #listChats({ before, search }: QueryArgs<"chat.list">): QueryOutput<"chat.list"> {
    const needle = search?.trim().toLocaleLowerCase() ?? "";
    const matches = (summary: ChatSummary) =>
      needle === "" ||
      [summary.title ?? "", summary.preview, ...summary.models.map((model) => model.name)].some((field) =>
        field.toLocaleLowerCase().includes(needle),
      );
    const all = [...this.#chats.entries()]
      .filter(([, chat]) => !chat.deleted && chat.preview !== "")
      .map(([id, chat]) => summaryOf(id, chat))
      .filter(matches)
      .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : -1));
    let start = 0;
    if (before !== undefined) {
      const [time, id] = before.split(":");
      const at = Number(time);
      start = all.findIndex(
        (chat) => chat.updatedAt < at || (chat.updatedAt === at && id !== undefined && chat.id < id),
      );
      if (start === -1) start = all.length;
    }
    const chats = all.slice(start, start + CHATS_PAGE);
    const last = chats.at(-1);
    const more = start + CHATS_PAGE < all.length;
    return { chats, next: more && last ? `${last.updatedAt}:${last.id}` : null };
  }

  #setChat(chatId: string, change: (chat: FakeChat) => ChatChange[]): void {
    const chat = this.#chats.get(chatId);
    if (!chat) throw new ArcueError("not-found", `No chat ${chatId}.`);
    const before = summaryOf(chatId, chat);
    this.#changeChat(chatId, chat, change(chat), before);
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
    this.#moved(asset);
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
    if (this.#options.missing?.(args.path)) throw new ArcueError("not-found", `${args.path} does not exist.`);
    const assetId = `a${this.#nextAsset++}`;
    const seed = this.#options.catalog(args.path);
    const name = args.path.split("/").pop() ?? args.path;
    const key = [...this.#keyed.values()].find((model) => model.path === args.path)?.asset;
    const review: ReviewFile = seed?.review ?? {
      schemaVersion: 1,
      asset: { path: args.path },
      versions: [],
      comments: [],
      queue: [],
      rounds: [],
      revision: 0,
    };
    const asset: FakeAsset = {
      summary: {
        assetId,
        ...(key === undefined ? {} : { key }),
        path: args.path,
        name,
        status: "loading",
        version: null,
        error: null,
      },
      seed,
      review: key === undefined ? review : { ...review, asset: { ...review.asset, key } },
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
      const { round, prompt } = this.#saveRound(asset);
      this.#lastPrompt = prompt;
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
    "view.compareFrames": () => {
      throw new ArcueError("unavailable", "No window to render both versions.");
    },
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
    "agent.cancelSignIn": () => {
      if (!this.#options.simulateSetup) noAgents();
      this.#cancelAgent();
    },
    "agent.cancelInstall": () => {
      if (!this.#options.simulateSetup) noAgents();
      this.#cancelAgent();
    },
    "agent.signOut": (args) => {
      if (!this.#agents.length) noAgents();
      this.#agentSettings(args.provider, { connected: false });
    },
    "agent.connect": (args) => {
      if (!this.#agents.length) noAgents();
      if (this.#options.simulateSetup) return this.#connectSlowly(args.provider, args.signIn);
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
    "blender.remember": () => noAgents(),
    "blender.download": () => this.#downloadBlender(),
    "blender.cancelDownload": () => this.#cancelBlender(),
    "blender.locate": ({ path }) => {
      if (!this.#blender) noAgents();
      if (!/blender/i.test(path)) throw new ArcueError("invalid-input", `Arcue can't tell that ${path} is Blender.`);
      const install = { path, version: /\d+\.\d+/.exec(path)?.[0] ?? "4.2.3", source: "located" as const };
      this.#cancelBlender();
      this.simulateBlender({ ...this.#blender, state: "found", installs: [install], received: null, problem: null });
      return { path, version: install.version };
    },
    "chat.send": (args) => this.#send(args),
    "chat.stop": ({ chatId }) =>
      this.#setChat(chatId, (chat) => {
        if (chat.state.status === "idle") return [];
        chat.state = { ...chat.state, status: "idle", startedAt: null };
        return [{ type: "state", ...stateOf(chat.state) }];
      }),
    "chat.resume": (args) => this.#resume(args),
    "chat.unqueue": (args) => this.#unqueue(args),
    "chat.answer": ({ chatId, itemId, answer }) =>
      this.#setChat(chatId, (chat) => {
        const request = chat.state.items.find((item) => item.id === itemId);
        if (request?.kind !== "request" || request.state !== "pending") {
          throw new ArcueError("conflict", "The agent stopped waiting for this answer.");
        }
        const state =
          answer.type === "answers"
            ? "answered"
            : answer.decision === "decline"
              ? "declined"
              : answer.decision === "accept"
                ? "accepted"
                : "accepted-always";
        const item: ChatItem = { ...request, state };
        chat.state = {
          ...chat.state,
          items: chat.state.items.map((entry) => (entry.id === itemId ? item : entry)),
          status: "working",
        };
        return [
          { type: "item", item },
          { type: "state", ...stateOf(chat.state) },
        ];
      }),
    "chat.rename": ({ chatId, title }) =>
      this.#setChat(chatId, (chat) => {
        chat.state = { ...chat.state, title };
        return [{ type: "title", title }];
      }),
    "chat.delete": ({ chatId }) => {
      const chat = this.#chats.get(chatId);
      if (!chat || chat.deleted) return;
      chat.deleted = true;
      if (chat.state.status !== "idle") {
        chat.state = { ...chat.state, status: "idle", startedAt: null, version: chat.state.version + 1 };
        this.#emit("chat.changed", {
          chatId,
          version: chat.state.version,
          changes: [{ type: "state", ...stateOf(chat.state) }],
        });
      }
      this.#emit("chat.removed", { chatId });
    },
    "chat.restore": ({ chatId }) => {
      const chat = this.#chats.get(chatId);
      if (!chat?.deleted) return;
      chat.deleted = false;
      this.#emit("chat.listed", { chat: summaryOf(chatId, chat) });
    },
    "chat.seen": ({ chatId }) => {
      const chat = this.#chats.get(chatId);
      if (!chat?.unread) return;
      chat.unread = false;
      if (!chat.deleted) this.#emit("chat.listed", { chat: summaryOf(chatId, chat) });
    },
  };

  readonly #queries: QueryHandlers = {
    "agent.status": () => ({ providers: [...this.#agents] }),
    "blender.setup": () => ({ setup: this.#blender }),
    "chat.get": ({ chatId }) => this.#chats.get(chatId)?.state ?? emptyChat(this.#provider()),
    "chat.comparison": ({ assetId, chatId, message }) => {
      const state = this.#chats.get(chatId)?.state;
      const key = this.#asset(assetId).summary.key;
      const item = state?.items.findLast(
        (entry) =>
          entry.kind === "user" &&
          (message ? entry.id === message : state.status !== "idle" && entry.delivery === "turn"),
      );
      if (!key || item?.kind !== "user" || item.asset !== key || !item.comparison || item.failed !== undefined) {
        throw new ArcueError("not-found", "There is no comparison for this turn.");
      }
      return { chatId, message: item.id, asset: key, ...item.comparison };
    },
    "chat.earlier": () => {
      this.#provider();
      return { items: [], earlier: null };
    },
    "chat.list": async (args) => {
      this.#provider();
      const delay = this.#options.chatListDelayMs ?? 0;
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      return this.#listChats(args);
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
    "scene.diff": ({ assetId, from, to, distances, pose }) => {
      const older = this.#sceneOf(assetId, from);
      const newer = this.#sceneOf(assetId, to);
      const { meshes, threshold } = diffScenes(older.scene, newer.scene, pose);
      return {
        from: older.version,
        to: newer.version,
        ...(pose ? { pose } : {}),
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

/** Lets the window take one event before the next, as a core's events arrive one message at a time. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** The model lines of the chat's messages that failed to send. */
function failedLines(chat: FakeChat): Set<string> {
  return new Set(
    chat.state.items.flatMap((item) => (item.kind === "user" && item.failed !== undefined ? [`${item.id}:model`] : [])),
  );
}

function noAgents(): never {
  throw new ArcueError("unavailable", "Agents don't run here.");
}

function emptyChat(provider: AgentProviderId): ChatState {
  return {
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
    model: null,
  };
}

function stateOf(state: ChatState): Omit<Extract<ChatChange, { type: "state" }>, "type"> {
  const { status, startedAt, queue, paused, loading, retrying, model } = state;
  return { status, startedAt, queue, paused, loading, retrying, model };
}

function summaryOf(id: string, chat: FakeChat): ChatSummary {
  return {
    id,
    title: chat.state.title,
    preview: chat.preview,
    provider: chat.state.provider,
    status: chat.state.status,
    unread: chat.unread,
    models: chat.models,
    updatedAt: chat.updatedAt,
  };
}
