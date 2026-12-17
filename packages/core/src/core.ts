import { AgentProblemError, type AgentProvider } from "@arcue/agents";
import type {
  AgentProviderId,
  AgentSettings,
  AgentStatus,
  AssetInspection,
  AssetVersion,
  AssetWarning,
  Author,
  Change,
  CommandArgs,
  CommandName,
  CommandOutput,
  Comment,
  CompositionFile,
  CoreClient,
  FileRole,
  ListenerErrorHandler,
  MeshTopology,
  MessageEndpoint,
  Peer,
  QueryArgs,
  QueryOutput,
  ReviewCandidate,
  ReviewFile,
  RoundSummary,
  Settings,
  Unsubscribe,
} from "@arcue/protocol";
import {
  ArcueError,
  agentChoice,
  animatesModel,
  COMPOSITION_FILE_NAME,
  COMPOSITION_VERSION,
  commands,
  DEFAULT_VERSIONS_KEPT,
  DEFAULT_VERSIONS_LIMIT_MB,
  isCommandName,
  keysModelBones,
  memberRoles,
  reportListenerError,
  viewStateSchema,
  withTransfer,
} from "@arcue/protocol";
import type { SceneDescription, SceneNode } from "@arcue/scene";
import { findNode, materialSlots, splitMemberPath } from "@arcue/scene";
import { AssetKeys } from "./asset-keys";
import { BlenderSetupService } from "./blender-setup";
import { changesFolder, changesNewestFirst } from "./change-log";
import { blockedBy, type ChatAsset, ChatService, type SentRound } from "./chat";
import { describeHistory, describeScreen, names, sceneFacts } from "./chat-context";
import { ChatStore } from "./chat-store";
import { CommentIds, Ulids } from "./comment-ids";
import {
  hasExtension,
  isConventionAnimation,
  listsMember,
  MODEL_EXTENSIONS,
  readComposition,
  serializeComposition,
  withAttachBone,
  withMember,
  withoutMember,
  withTexture,
} from "./composition-file";
import type { AssetFiles, FileStats, ReadFile } from "./composition-load";
import { buildAssetScene, readAssetFiles, sameStats } from "./composition-load";
import { withCopies } from "./copies-platform";
import type { ArcueDatabase } from "./database";
import { startDatabase } from "./database";
import { isReadableImage, readableImageExtensions } from "./file-search";
import { versionIdOf } from "./hash";
import type { CompositionEdit } from "./history";
import { applySnapshot, editBetween, withDismissedWarnings } from "./history";
import { fileIdentity, filesMatching } from "./identity";
import { importAsset } from "./import";
import { ImportFiles } from "./import-files";
import { exporterName, inspectMembers, inspectScene } from "./inspect";
import { insideWithoutLinks } from "./links";
import type { LostFile } from "./lost-files";
import { findLostFiles, lostFiles, withMovedFiles } from "./lost-files";
import { LOOK_SIZE, ModelLooks } from "./model-looks";
import type { Retry, RetryKind, ShowAt } from "./open-asset";
import { FIRST_RETRY_MS, findComment, LAST_RETRY_MS, OpenAsset, readRootFor } from "./open-asset";
import { basename, dirname, joinPath, normalizePath, pathInside, relativePath } from "./paths";
import type { FileStat, Platform } from "./platform";
import { renderPrompt } from "./prompt";
import { Reanchorer } from "./reanchor";
import type { CallContext } from "./registry";
import { CommandRegistry } from "./registry";
import type { EarlierReview } from "./relink";
import {
  findEarlierReviews,
  matchByIdentity,
  matchByStructure,
  rankCandidates,
  reviewedModelGone,
  volumeThere,
} from "./relink";
import type { ReviewMove } from "./review-move";
import { isUntouched, relabelMembers } from "./review-move";
import type { ReviewChange } from "./review-session";
import { ReviewSession } from "./review-session";
import type { ReviewLocation } from "./review-store";
import {
  checkReviewPath,
  compositionFilePath,
  loadReview,
  locateReview,
  reviewFilePath,
  reviewLocationIn,
  roundFolder,
} from "./review-store";
import { lockReviews, type ReviewFiles } from "./review-writer";
import { buildRoundData } from "./round-data";
import {
  anchorRestPositions,
  checkTarget,
  findClip,
  meshesOf,
  partsOf,
  resolveTime,
  storedGhosts,
  storedPartView,
} from "./scene-lookup";
import { readScreenshot, UNSENT_SCREENSHOT_NAME } from "./screenshots";
import { Serial } from "./serial";
import type { ServeOptions } from "./serve";
import { serveEndpoint } from "./serve";
import { SettingsStore } from "./settings";
import { type KnownCause, VersionHistory, type VersionSource } from "./version-history";
import {
  commentWarning,
  findWarning,
  frontCamera,
  listWarnings,
  modelNotFound,
  warningClip,
  warningPrompt,
} from "./warnings";
import { WindowRegistry } from "./windows";

export interface ArcueCoreOptions {
  platform: Platform;
  /** Defaults to a new registry. */
  registry?: CommandRegistry;
  /** How long a changed asset file must keep its size and modification time before it is parsed. Defaults to 300. */
  stabilityIntervalMs?: number;
  /** Gives up on a parse after this many milliseconds. Defaults to two minutes. */
  importTimeoutMs?: number;
  /** How long a window has to answer "view.showAsset" before opening fails as "unavailable". Defaults to 10 s. */
  showAssetTimeoutMs?: number;
  /** Formats the time an asset version was written for the prompt, such as "14:02". Defaults to the local clock. */
  formatClockTime?: (epochMs: number) => string;
  /**
   * Receives errors from work no caller waits for, such as screenshot cleanup and review files changed by other
   * programs. By default they surface as unhandled rejections; the desktop host logs them instead.
   */
  onError?: ListenerErrorHandler;
  /** Receives what agents report that helps explain a failure later, such as their program's last words. */
  log?: (message: string) => void;
}

const VIEW_SHOW_ASSET = "view.showAsset";
/** How long a page that reopens a saved tab may take its asset back from a page of its view that adopted it. */
const TAKE_BACK_MS = 30_000;
/** How long a window has to answer a command the core passes on, such as a screenshot, before the caller hears it failed. */
const WINDOW_ANSWER_MS = 30_000;
/** The prefix of the log lines that say what a window found slow. */
const UI_TRACE_PREFIX = "ui-trace ";
/** A window's answer this slow goes to the log. */
const SLOW_WINDOW_MS = 1000;
const VIEW_RELEASE_ASSET = "view.releaseAsset";
/** How many changes back a chat looks for the version its agent last heard of, to say what made the changes since. */
const HISTORY_CHANGES = 20;

/** Where an asset shows: a window and its view, or with a null window the view whose page the core holds it for. */
interface Place {
  view: string | null;
  window: string | null;
}

/** Who asks to show an asset: a window for itself, or with a null window a caller for an agent session's view or none. */
type Requester = Place;

type Shown = CommandOutput<"asset.openInView">["shown"];

/**
 * Why an asset follows its model to a new path: Arcue found the file under a new name, the person chose the file, or
 * the person asked to rename the model at `from`, which the follow renames on disk.
 */
type Follow = { kind: "automatic" } | { kind: "chosen" } | { kind: "rename"; from: string };

/** The most files in a missing model's folder that the core checks for the model under a new name. */
const MAX_RENAME_CANDIDATES = 256;

/**
 * How long a model's file must stay missing before the core looks for it under a new name or says it is not found,
 * so a slow export that removes the file before writing it again is never taken for a rename.
 */
const MISSING_MODEL_MS = 2000;

/** How many times a version is read again when its files change while it loads, before the load fails. */
const VERSION_PASSES = 3;

/** How many rounds of waiting for its work `idle` takes before it gives up, far past what any finite work needs. */
const IDLE_ROUNDS = 1000;

const BYTES_PER_MB = 1024 * 1024;

const encoder = new TextEncoder();

/** How many versions of each model the settings keep, and how much space they may take. */
/** The version id of the files with the files each importer read besides them, as the import of each file found them. */
function versionWithDependencies(
  files: AssetFiles,
  imported: (path: string) => { id: string; files: ImportFiles } | undefined,
): string {
  const dependencies = [files.model, ...files.members.values()].flatMap((file) => {
    const cached = imported(file.path);
    const identity = cached?.id === file.id ? cached.files.identity : null;
    return identity === null ? [] : [[file.label, identity]];
  });
  return dependencies.length === 0
    ? files.versionId
    : versionIdOf(encoder.encode(JSON.stringify([files.versionId, dependencies])));
}

/**
 * Arcue's own change, when the version's composition file is the one Arcue last wrote, or removed, and none of its other
 * files was written after that; null otherwise.
 */
function ownEdit(asset: OpenAsset, files: AssetFiles): KnownCause | null {
  const own = asset.ownComposition;
  if (own === null || files.unreadComposition !== null || (files.composition?.file.id ?? null) !== own.id) return null;
  for (const [path, stat] of files.stats) {
    if (path !== asset.compositionPath && stat !== null && stat.modifiedMs > own.at) return null;
  }
  return { kind: "arcue" };
}

/**
 * When the newest of the files a version was built from was written, its textures and the files its importers read
 * included, or null when none was there to tell.
 */
async function lastWritten(
  platform: Platform,
  files: AssetFiles,
  sources: readonly VersionSource[],
): Promise<number | null> {
  const times = [...files.stats.values()].flatMap((stat) => (stat ? [stat.modifiedMs] : []));
  for (const source of sources) {
    if (files.stats.has(source.path)) continue;
    const stat = await platform.stat(source.path).catch(() => null);
    if (stat?.kind === "file") times.push(stat.modifiedMs);
  }
  return times.length === 0 ? null : Math.max(...times);
}

function keepLimits(settings: Settings): { versions: number; bytes: number } {
  return {
    versions: settings.versionHistory?.maxVersionsPerModel ?? DEFAULT_VERSIONS_KEPT,
    bytes: (settings.versionHistory?.maxMegabytesPerModel ?? DEFAULT_VERSIONS_LIMIT_MB) * BYTES_PER_MB,
  };
}

/** Why chats don't work in a core whose database couldn't open. */
const CHATS_UNOPENED = "Arcue couldn't open its saved chats. Restart Arcue to chat.";

/**
 * All review state, behind the command registry. Hosts start it with a platform and connect each window and bridge
 * with `connect`; calls inside the host's own process go through `client`.
 */
export class ArcueCore {
  readonly registry: CommandRegistry;
  readonly #platform: Platform;
  readonly #settings: SettingsStore;
  readonly #windows = new WindowRegistry();
  readonly #log: (message: string) => void;
  readonly #connections = new Set<string>();
  /** Opens run one at a time, so two opens of one file share a tab. */
  readonly #opening = new Serial();
  readonly #assets = new Map<string, OpenAsset>();
  readonly #pending = new Set<Promise<unknown>>();
  readonly #unregister: Unsubscribe[] = [];
  readonly #stabilityIntervalMs: number;
  readonly #importTimeoutMs: number;
  readonly #showAssetTimeoutMs: number;
  readonly #formatClockTime: (epochMs: number) => string;
  readonly #onError: ListenerErrorHandler;
  readonly #commentIds = new CommentIds();
  readonly #providers = new Map<AgentProviderId, AgentProvider>();
  /** Agents whose sign-in `agent.connect` started, which become connected once it ends. */
  readonly #connecting = new Set<AgentProviderId>();
  /**
   * Agents that `agent.connect` or `agent.signOut` is setting up, whose sign-in the settings don't choose meanwhile, by
   * how many setups run.
   */
  readonly #settingUp = new Map<AgentProviderId, number>();
  /** The setups `agent.connect` runs for each agent before a sign-in, which `agent.cancelInstall` stops. */
  readonly #preparing = new Map<AgentProviderId, Set<AbortController>>();
  /** Agents whose sign-in `agent.connect` is starting. */
  readonly #startingSignIn = new Set<AgentProviderId>();
  readonly #chats: ChatService;
  readonly #blenderSetup: BlenderSetupService;
  /** Arcue's own database, where the host keeps one; null in a browser. */
  #database: ArcueDatabase | null = null;
  /** The chats of the database, as this core reads and writes them. */
  #chatStore: ChatStore | null = null;
  /** Whether the host keeps a database, but it couldn't open. */
  #databaseFailed = false;
  readonly #history: VersionHistory;
  readonly #assetKeys: AssetKeys;
  readonly #looks: ModelLooks;
  #nextAssetNumber = 1;
  /** How many times the core held an asset for a view's page, which gives each hold its place. */
  #holds = 0;
  #stopping = false;

  /** Creates the core, reads its settings and watches them. */
  static async start(options: ArcueCoreOptions): Promise<ArcueCore> {
    const core = new ArcueCore(options);
    core.#findBlender();
    await core.#openDatabase();
    await core.#settings.start(core.#onError);
    await core.#applySignIns();
    return core;
  }

  private constructor(options: ArcueCoreOptions) {
    this.#platform = options.platform;
    this.registry = options.registry ?? new CommandRegistry();
    let versions = JSON.stringify(keepLimits({ coordinates: "y-up" }));
    this.#settings = new SettingsStore(options.platform, (settings) => {
      this.registry.emit("settings.changed", { settings });
      this.#applySignIns().catch(this.#onError);
      const kept = JSON.stringify(keepLimits(settings));
      if (kept !== versions) {
        for (const asset of this.#assets.values())
          void this.#track(this.#history.collect(asset.session.location, true));
      }
      versions = kept;
    });
    this.#stabilityIntervalMs = options.stabilityIntervalMs ?? 300;
    this.#importTimeoutMs = options.importTimeoutMs ?? 120_000;
    this.#showAssetTimeoutMs = options.showAssetTimeoutMs ?? 10_000;
    this.#formatClockTime = options.formatClockTime ?? localClockTime;
    this.#onError = options.onError ?? reportListenerError;
    const log = options.log ?? (() => undefined);
    this.#log = log;
    this.#assetKeys = new AssetKeys(
      options.platform,
      () => this.#database,
      (error) => this.#onError(error),
      {
        by: () => this.#chatStore?.core ?? null,
        moved: (key, path) => this.#chats.modelMoved(key, path),
        handedOver: (from, to, chats) => this.#chats.keyHandedOver(from, to, chats),
      },
    );
    this.#history = new VersionHistory(options.platform, {
      limits: () => keepLimits(this.#settings.current),
      collected: (location) => this.#copiesCollected(location),
      onError: (error) => this.#onError(error),
    });
    for (const provider of options.platform.agents?.createProviders({ clock: options.platform.clock, log }) ?? []) {
      this.#providers.set(provider.id, provider);
      provider.onStatus((status) => {
        this.registry.emit("agent.changed", { status });
        this.#settleConnect(status);
        this.#adoptSignIn(status);
      });
    }
    this.#looks = new ModelLooks({
      platform: options.platform,
      database: () => this.#database,
      agent: () => this.#lookAgent(),
      log,
    });
    this.#chats = new ChatService({
      platform: options.platform,
      store: () => this.#chatStore,
      storeProblem: () => (this.#databaseFailed ? CHATS_UNOPENED : null),
      providers: [...this.#providers.values()],
      log,
      connected: (provider) => this.#settings.current.agents?.[provider.id]?.connected === true,
      tools: options.platform.agents?.tools ?? null,
      choice: (provider) => {
        const { model, effort } = agentChoice(provider.status, this.#settings.current.agents?.[provider.id]);
        return { ...(model ? { model: model.id } : {}), ...(effort ? { effort: effort.id } : {}) };
      },
      open: async (assetId) => {
        const key = await this.assetKey(assetId);
        return { key, asset: this.#chatAsset(this.#asset(assetId)) };
      },
      asset: (key) => {
        for (const asset of this.#assets.values()) {
          if (!asset.ending && asset.session.review.asset.key === key) return this.#chatAsset(asset);
        }
        return null;
      },
      openModels: () => {
        const models = new Map<string, { name: string; path: string }>();
        for (const asset of this.#assets.values()) {
          if (!asset.ending) models.set(asset.path, { name: asset.name, path: asset.path });
        }
        return [...models.values()];
      },
      modelMoved: (model) => this.registry.emit("chat.model", { model }),
      sendRound: (assetId) => {
        const asset = this.#asset(assetId);
        return this.#inCompositionLine(asset, async () => {
          const sent = await this.#saveRound(asset, this.#localUser(), true);
          if (sent !== null) this.registry.emit("round.copied", { assetId: asset.id, round: sent.round });
          return sent;
        });
      },
      changed: (chatId, version, changes) => this.registry.emit("chat.changed", { chatId, version, changes }),
      listed: (chat) => this.registry.emit("chat.listed", { chat }),
      removed: (chatId) => this.registry.emit("chat.removed", { chatId }),
      onError: (error) => this.#onError(error),
    });
    this.#blenderSetup = new BlenderSetupService({
      host: options.platform.agents?.blender ?? null,
      emit: (setup) => this.registry.emit("blender.changed", { setup }),
      log,
      locate: (path) => this.#chats.locateBlender(path),
    });
    this.#registerHandlers();
  }

  /** The in-process client, which runs the same validation as every other caller. */
  get client(): CoreClient {
    return this.registry;
  }

  /**
   * Serves a window or a bridge on the endpoint. The core sends view commands to windows over the returned peer.
   * Connection names must be unique among the open connections. Without a `user`, a window acts as the person the
   * `authorName` setting names, and a bridge as nobody.
   */
  connect(endpoint: MessageEndpoint, options: ServeOptions): Peer {
    if (this.#connections.has(options.connection)) {
      throw new ArcueError("conflict", `A connection named "${options.connection}" is already open.`);
    }
    const user = options.user ?? (options.caller === "window" ? () => this.#localUser() : undefined);
    const peer = serveEndpoint(this.registry, endpoint, {
      ...options,
      user,
      onUnreadable: (message) =>
        this.#log(`${options.connection} sent a message Arcue can't read: ${describeUnreadable(message)}`),
    });
    this.#connections.add(options.connection);
    peer.onClose(() => this.#connections.delete(options.connection));
    if (options.caller === "window") {
      this.#windows.add(options.connection, peer, { view: options.view ?? null, browser: options.browser ?? false });
      peer.onClose(() => {
        this.#windows.remove(options.connection);
        for (const asset of this.#assets.values()) if (asset.window === options.connection) asset.window = null;
      });
    }
    return peer;
  }

  /**
   * Resolves once no parse, file check or background save is running. Waiting timers do not count. Rejects when work
   * still runs after `IDLE_ROUNDS` rounds of waiting for it, as when two cores keep answering each other's saves.
   */
  async idle(): Promise<void> {
    for (let round = 0; this.#pending.size > 0; round++) {
      if (round === IDLE_ROUNDS) {
        throw new Error(`The core never went idle: its work went on for ${IDLE_ROUNDS} rounds.`);
      }
      await Promise.allSettled([...this.#pending]);
    }
    await this.#chats.idle();
  }

  /**
   * Refuses new opens and settings changes, waits for opens in flight, closes every asset and waits for pending chat
   * and settings saves, then disposes. Parses in flight are not waited for: they save nothing once their asset is closed.
   */
  async shutdown(): Promise<void> {
    this.#stopping = true;
    await this.#opening.run(async () => undefined);
    await Promise.all([...this.#assets.keys()].map((id) => this.#close(id).catch(() => undefined)));
    await this.#chats.idle();
    await this.#settings.idle();
    this.dispose();
  }

  /**
   * Stops watching files and removes the handlers. Open assets are dropped without events, and their reviews save
   * nothing from now on, not even a change already in flight.
   */
  dispose(): void {
    this.#chats.dispose();
    this.#blenderSetup.dispose();
    this.#platform.agents?.blender?.dispose?.();
    this.#looks.dispose();
    this.#history.dispose();
    for (const provider of this.#providers.values()) provider.dispose();
    for (const asset of this.#assets.values()) {
      asset.session.dispose();
      this.#stop(asset);
    }
    this.#assets.clear();
    this.#settings.dispose();
    this.#chatStore = null;
    this.#database?.close();
    this.#database = null;
    for (const unregister of this.#unregister.splice(0)) unregister();
  }

  /**
   * The permanent key of an open asset's model, which outlives its tab and follows its review through renames. A model
   * without one gets it now, saved in its review.json.
   */
  async assetKey(assetId: string): Promise<string> {
    return this.#track(this.#assetKeys.key(this.#asset(assetId).session));
  }

  /**
   * Opens Arcue's database where the host keeps one, on this build's schema. What went wrong with it goes to `onError`,
   * and the core starts without it or with it read only.
   */
  async #openDatabase(): Promise<void> {
    this.#database = await startDatabase(this.#platform, {
      log: this.#log,
      warn: (message) => this.#onError(new Error(message)),
    });
    if (this.#database !== null) {
      this.#chatStore = new ChatStore(this.#database, new Ulids("core_").next(this.#platform.clock.now()));
    } else this.#databaseFailed = this.#platform.openDatabase !== undefined;
  }

  /** What a chat needs to know about an open asset, read as the chat asks for it. */
  #chatAsset(asset: OpenAsset): ChatAsset {
    const clock = this.#platform.clock;
    const platform = this.#platform;
    const looks = this.#looks;
    return {
      id: asset.id,
      path: asset.path,
      name: asset.name,
      cwd: asset.session.location.workspaceRoot ?? dirname(asset.path),
      get reviewFolder() {
        return asset.session.location.folder;
      },
      get queued() {
        return asset.session.review.queue;
      },
      commentText: (commentId) =>
        asset.session.review.comments.find((comment) => comment.id === commentId)?.text ?? null,
      startTurn: (cause, startedAt, baseline) => asset.startTurn(cause, startedAt, baseline),
      endTurn: (cause) => asset.endTurn(cause, clock.now()),
      get version() {
        return asset.version;
      },
      get facts() {
        if (asset.scene === null || asset.version === null) return null;
        const folder = dirname(asset.path);
        const files = [...asset.loadedFiles]
          .filter((path) => path !== asset.path)
          .map((path) => relativePath(folder, path) ?? path)
          .sort();
        const openComments = asset.session.review.comments.filter((comment) => comment.status === "sent").length;
        return { ...sceneFacts(asset.scene), files: names(files), openComments };
      },
      screen: (sent) => describeScreen(asset, asset.scene, asset.viewState, sent),
      changesSince: async (version, chatId) => {
        const since: Change[] = [];
        try {
          for await (const change of changesNewestFirst(platform, changesFolder(asset.session.location))) {
            if (change.to === version) return describeHistory(since.reverse(), chatId);
            since.push(change);
            if (change.from === version) return describeHistory(since.reverse(), chatId);
            if (since.length >= HISTORY_CHANGES) return null;
          }
        } catch (error) {
          this.#log(`Arcue couldn't read the changes of ${asset.name}: ${String(error)}`);
        }
        return null;
      },
      get look() {
        const key = asset.session.review.asset.key;
        return key === undefined || asset.scene === null ? null : looks.look(key, asset.scene);
      },
    };
  }

  /**
   * The agent that writes models' looks: the one new chats use, while the person set it up, it can chat and its plan's
   * usage has not run out.
   */
  #lookAgent(): AgentProvider | null {
    const [provider] = this.#providers.values();
    if (!provider || this.#settings.current.agents?.[provider.id]?.connected !== true) return null;
    const { status } = provider;
    if (blockedBy(status, provider.name) !== null || usedUp(status, this.#platform.clock.now())) return null;
    return provider;
  }

  /** Starts writing the look of an open model with a key in the background, while a window shows its version. */
  #lookAt(asset: OpenAsset | undefined): void {
    const key = asset?.session.review.asset.key;
    if (!asset || key === undefined || asset.ending || !this.#windows.has(asset.window)) return;
    const { scene, version } = asset;
    if (scene === null || version === null) return;
    this.#looks.want({
      key,
      name: asset.name,
      scene,
      screenshot: async (camera) => {
        const shot = await this.registry.execute("view.screenshot", {
          assetId: asset.id,
          width: LOOK_SIZE,
          height: LOOK_SIZE,
          time: { kind: "none" },
          camera,
          ghosts: null,
          neutral: true,
          version,
        });
        return shot.png;
      },
    });
  }

  #registerHandlers(): void {
    const registry = this.registry;
    this.#unregister.push(
      registry.handleCommand("asset.open", (args, context) =>
        this.#opening.run(async () => {
          const { assetId } = await this.#open(args, this.#requester(context), false);
          return { assetId };
        }),
      ),
      registry.handleCommand("asset.openInView", (args) =>
        this.#opening.run(() => this.#open(args, { view: args.view, window: null }, args.move)),
      ),
      registry.handleCommand("asset.close", (args) => this.#close(args.assetId)),
      registry.handleCommand("asset.relink", (args) => this.#relinkAsset(args.assetId, args.path)),
      registry.handleCommand("asset.rename", (args) => this.#renameAsset(args.assetId, args.name)),
      registry.handleCommand("asset.reload", async (args) => {
        const asset = this.#asset(args.assetId);
        if (asset.ending) throw new ArcueError("conflict", `${asset.name} is closing.`);
        asset.searched.clear();
        return { version: await this.#load(asset) };
      }),
      registry.handleCommand("comment.create", (args, context) => this.#createComment(args, context.user)),
      registry.handleCommand("comment.update", (args) => this.#updateComment(args)),
      registry.handleCommand("comment.delete", (args) => this.#deleteComment(args)),
      registry.handleCommand("comment.resolve", (args) => this.#resolveComment(args)),
      registry.handleCommand("comment.reopen", (args, context) => this.#reopenComment(args, context.user)),
      registry.handleCommand("comment.createFromWarning", (args, context) =>
        this.#createFromWarning(args, context.user),
      ),
      registry.handleCommand("warning.dismiss", (args) => this.#dismissWarnings(args.assetId, [args.warningId])),
      registry.handleCommand("warning.dismissAll", (args) => this.#dismissWarnings(args.assetId, null)),
      registry.handleCommand("round.copy", (args, context) =>
        this.#inCompositionLine(this.#asset(args.assetId), () =>
          this.#copyRound(args.assetId, args.clipboard, context.user),
        ),
      ),
      registry.handleCommand("review.undo", (args) => this.#undo(args.assetId, "undo")),
      registry.handleCommand("review.redo", (args) => this.#undo(args.assetId, "redo")),
      registry.handleCommand("review.relink", (args) => this.#relinkReview(args.assetId, args.from)),
      registry.handleCommand("composition.addFile", (args) => this.#addCompositionFile(args)),
      registry.handleCommand("composition.removeFile", (args) => this.#removeCompositionFile(args)),
      registry.handleCommand("composition.attachFile", (args) => this.#attachCompositionFile(args)),
      registry.handleCommand("material.setTexture", (args) => this.#setMaterialTexture(args)),
      registry.handleCommand("settings.set", (args) => {
        if (this.#stopping) throw new ArcueError("unavailable", "Arcue is stopping.");
        return this.#settings.update(args);
      }),
      registry.handleCommand("view.reportState", (args, context) => {
        const asset = this.#asset(args.assetId);
        if (context.caller === "window" && this.#windows.has(context.connection)) {
          this.#checkSameView(asset, context.connection);
          this.#shownIn(asset, context.connection);
        }
        asset.viewState = args.state;
      }),
      registry.handleCommand("view.moveAsset", (args, context) =>
        this.#opening.run(() => this.#move(args.assetId, context, args)),
      ),
      registry.handleCommand("view.reportSlow", (args, context) => {
        for (const entry of args.slow)
          this.#log(`${UI_TRACE_PREFIX}${JSON.stringify({ window: context.connection, ...entry })}`);
      }),
      registry.handleCommand("view.reportFocus", (_args, context) => {
        if (context.caller === "window" && context.connection !== null) this.#windows.focus(context.connection);
      }),
      registry.handleCommand(VIEW_SHOW_ASSET, (args, context) =>
        this.#opening.run(async () => {
          const asset = this.#asset(args.assetId);
          if (context.caller === "window" && this.#windows.has(context.connection)) {
            this.#checkSameView(asset, context.connection);
            await this.#showAsset(asset, context.connection, args);
          } else {
            await this.#reveal(asset, { view: this.#ownerOf(asset), window: null }, args, false);
          }
        }),
      ),
      registry.handleQuery("agent.status", () => ({
        providers: [...this.#providers.values()].map((provider) => provider.status),
      })),
      registry.handleCommand("agent.check", async (args) => {
        await this.#agent(args.provider, (provider) => provider.check());
      }),
      registry.handleCommand("agent.cancelSignIn", (args) => {
        this.#connecting.delete(args.provider);
        return this.#agent(args.provider, async (provider) => {
          await provider.cancelSignIn();
          await provider.useOwnSignIn(this.#ownSignIn(args.provider));
        });
      }),
      registry.handleCommand("agent.connect", (args) => this.#connect(args.provider, args.signIn)),
      registry.handleCommand("agent.cancelInstall", async (args) => {
        for (const stop of this.#preparing.get(args.provider) ?? []) stop.abort();
        await this.#agent(args.provider, async (provider) => provider.cancelInstall());
      }),
      registry.handleCommand("agent.configure", async (args) => {
        const provider = this.#providers.get(args.provider);
        if (!provider) throw new ArcueError("unavailable", "Agents don't run here. Use the Arcue desktop app to chat.");
        const { model, effort } = args;
        if (typeof model === "string" && !provider.status.models.some((offered) => offered.id === model)) {
          throw new ArcueError("invalid-input", `${provider.name} doesn't offer ${model}.`);
        }
        if (typeof effort === "string") {
          const chosen = this.#settings.current.agents?.[args.provider];
          const inUse = agentChoice(
            provider.status,
            model === undefined ? chosen : { model: model ?? undefined },
          ).model;
          if (!inUse?.efforts.some((offered) => offered.id === effort)) {
            throw new ArcueError(
              "invalid-input",
              `${inUse?.name ?? provider.name} doesn't offer the effort ${effort}.`,
            );
          }
        }
        await this.#agentSettings(args.provider, {
          ...(model === undefined ? {} : { model: model ?? undefined }),
          ...(effort === undefined ? {} : { effort: effort ?? undefined }),
        });
      }),
      registry.handleCommand("agent.signOut", (args) =>
        this.#settingUpAgent(args.provider, async (provider) => {
          this.#connecting.delete(args.provider);
          const own = provider.status.ownSignIn;
          await this.#agentSettings(args.provider, { connected: false, ownSignIn: undefined });
          if (own) await provider.signOut();
          await provider.useOwnSignIn(true);
        }),
      ),
      registry.handleCommand("agent.setUpWindowsSandbox", async (args) => {
        await this.#agent(args.provider, (provider) => provider.setUpWindowsSandbox());
      }),
      registry.handleCommand("agent.skipWindowsSandbox", async (args) => {
        await this.#agent(args.provider, async (provider) => provider.skipWindowsSandbox());
      }),
      registry.handleCommand("agent.install", async (args) => {
        await this.#agent(args.provider, (provider) => provider.install());
      }),
      registry.handleCommand("agent.restart", async (args) => {
        await this.#agent(args.provider, (provider) => provider.restart());
      }),
      registry.handleCommand("blender.remember", (args) => this.#chats.rememberBlender(args.path)),
      registry.handleQuery("blender.setup", async () => ({ setup: await this.#blenderSetup.current() })),
      registry.handleCommand("blender.download", () => this.#blenderSetup.download()),
      registry.handleCommand("blender.cancelDownload", () => this.#blenderSetup.cancelDownload()),
      registry.handleCommand("blender.locate", (args) => this.#blenderSetup.locate(args.path)),
      registry.handleQuery("chat.get", (args) => {
        const state = this.#chats.get(args.chatId);
        const key = state.model?.asset;
        if (key !== undefined) {
          const shown = [...this.#assets.values()].filter((asset) => asset.session.review.asset.key === key);
          this.#lookAt(shown.find((asset) => this.#windows.has(asset.window)));
        }
        return state;
      }),
      registry.handleQuery("chat.earlier", (args) => this.#chats.earlier(args.chatId, args.before)),
      registry.handleQuery("chat.comparison", ({ assetId, chatId, message }) => {
        const key = this.#asset(assetId).session.review.asset.key;
        if (!key) throw new ArcueError("not-found", "There is no chat comparison for this model.");
        return this.#chats.comparison(chatId, key, message);
      }),
      registry.handleQuery("chat.list", (args) => this.#chats.list(args)),
      registry.handleCommand("chat.send", (args) => {
        const { assetId } = args;
        const asset = assetId === null ? undefined : this.#assets.get(assetId);
        const look = () => this.#lookAt(assetId === null ? undefined : this.#assets.get(assetId));
        const view = asset?.viewState;
        const comparison =
          args.comparison ??
          (asset?.version && view && !view.unseen
            ? { version: asset.version, clip: view.clip, frame: view.frame, camera: view.camera }
            : undefined);
        look();
        return this.#chats.send(args.chatId, assetId, args.text, args.when, args.itemId, comparison).finally(look);
      }),
      registry.handleCommand("chat.stop", (args) => this.#chats.stop(args.chatId)),
      registry.handleCommand("chat.resume", (args) => this.#chats.resume(args.chatId, args.itemId)),
      registry.handleCommand("chat.unqueue", (args) => ({ queued: this.#chats.unqueue(args.chatId, args.id) })),
      registry.handleCommand("chat.answer", (args) => this.#chats.answer(args.chatId, args.itemId, args.answer)),
      registry.handleCommand("chat.rename", (args) => this.#chats.rename(args.chatId, args.title)),
      registry.handleCommand("chat.delete", (args) => this.#chats.delete(args.chatId)),
      registry.handleCommand("chat.restore", (args) => this.#chats.restore(args.chatId)),
      registry.handleCommand("chat.seen", (args) => this.#chats.seen(args.chatId)),
      registry.handleQuery("asset.list", () => ({ assets: [...this.#assets.values()].map((asset) => asset.summary) })),
      registry.handleQuery("review.get", (args) => this.#asset(args.assetId).session.review),
      registry.handleQuery("review.candidates", (args) => ({ candidates: this.#asset(args.assetId).candidates })),
      registry.handleQuery("viewState.get", (args) => this.#asset(args.assetId).viewState),
      registry.handleQuery("changes.list", (args) => {
        const asset = this.#asset(args.assetId);
        return this.#history.page(asset.session.location, args.before, (version) => asset.holds(version));
      }),
      registry.handleQuery("scene.get", async (args) => {
        const asset = this.#asset(args.assetId);
        await this.#earlier(asset, args.version);
        return asset.sceneOf(args.version);
      }),
      registry.handleQuery("scene.diff", async (args) => {
        const asset = this.#asset(args.assetId);
        await this.#earlier(asset, args.from);
        await this.#earlier(asset, args.to);
        const { from, to, diff } = asset.diffOf(args.from, args.to, args.pose);
        return {
          from,
          to,
          ...(args.pose ? { pose: args.pose } : {}),
          threshold: diff.threshold,
          meshes: diff.meshes.map(({ mesh, change, vertices, moved, maxDistance, older, newer }) => ({
            mesh,
            change,
            vertices,
            moved,
            maxDistance,
            ...(args.distances ? { older, newer } : {}),
          })),
        };
      }),
      registry.handleQuery("scene.parts", (args) => ({ parts: partsOf(this.#asset(args.assetId).loaded().scene) })),
      registry.handleQuery("scene.materials", (args) => ({
        materials: materialSlots(this.#asset(args.assetId).loaded().scene).map(({ material, slots }) => ({
          material,
          slots: slots.map(({ slot, state, path, overridden }) => ({ slot, state, path, overridden })),
        })),
      })),
      registry.handleQuery("settings.get", () => this.#settings.current),
      registry.handleQuery("warning.list", (args) => ({ warnings: this.#warnings(this.#asset(args.assetId)) })),
      registry.handleQuery("warning.prompt", (args) => {
        const asset = this.#asset(args.assetId);
        return { prompt: warningPrompt(asset.path, this.#warnings(asset)) };
      }),
      registry.handleQuery("asset.inspect", (args) => this.#track(this.#inspect(args.path))),
      registry.handleQuery("composition.fileRoles", (args) => this.#compositionFileRoles(args)),
      registry.handleQuery("comment.screenshot", async (args) => {
        const asset = this.#asset(args.assetId);
        await checkReviewPath(this.#platform, asset.location, asset.location.folder);
        const comment = findComment(asset.session.review, args.commentId);
        return readScreenshot(this.#platform, asset.location.folder, comment.id, comment.context.screenshot);
      }),
    );
    for (const name of Object.keys(commands)) {
      if (!isCommandName(name)) continue;
      const definition: { runsIn: string; internal?: true } = commands[name];
      if (definition.runsIn === "view" && !definition.internal) this.#forwardView(name);
    }
  }

  #forwardView<Name extends CommandName>(name: Name): void {
    this.#unregister.push(
      this.registry.handleCommand(name, async (args) => {
        const asset = this.#asset(assetIdOf(args));
        if (!this.#windows.has(asset.window)) throw new ArcueError("unavailable", `No window shows ${asset.name}.`);
        const clock = this.#platform.clock;
        const started = clock.now();
        const took = () => clock.now() - started;
        const output = await this.#windows
          .request(asset.window, name, args, { ms: WINDOW_ANSWER_MS, clock })
          .catch((error: unknown) => {
            this.#log(`The window failed "${name}" after ${took()} ms: ${errorText(error)}`);
            throw error;
          });
        if (took() >= SLOW_WINDOW_MS) this.#log(`The window answered "${name}" in ${took()} ms`);
        if (output === undefined) return output as CommandOutput<Name>;
        const checked = commands[name].output.safeParse(output);
        if (!checked.success) throw new ArcueError("internal", `The window answered "${name}" with an invalid result.`);
        return withTransfer(checked.data as object, buffersIn(checked.data)) as CommandOutput<Name>;
      }),
    );
  }

  #asset(assetId: string): OpenAsset {
    const asset = this.#assets.get(assetId);
    if (!asset) throw new ArcueError("not-found", `No asset with id "${assetId}" is open.`);
    return asset;
  }

  /** Tells the windows of the assets under the location's reviews root that some copies of earlier versions are gone. */
  #copiesCollected(location: ReviewLocation): void {
    for (const asset of this.#assets.values()) {
      if (asset.session.location.workspaceRoot === location.workspaceRoot && !asset.ending) {
        this.registry.emit("changes.updated", { assetId: asset.id, change: null });
      }
    }
  }

  /**
   * Makes sure the asset holds a version, reading it back from the copies Arcue kept of its files when it does not.
   * Each version is read once however many ask for it at a time.
   */
  async #earlier(asset: OpenAsset, version: string | undefined): Promise<void> {
    if (version === undefined || asset.holds(version)) return;
    let reading = asset.reading.get(version);
    if (!reading) {
      reading = this.#track(this.#readEarlier(asset, version)).finally(() => asset.reading.delete(version));
      asset.reading.set(version, reading);
    }
    await reading;
  }

  async #readEarlier(asset: OpenAsset, version: string): Promise<void> {
    const location = asset.session.location;
    const gone = () =>
      new ArcueError("not-found", `Arcue no longer keeps version ${version} of ${asset.name} to compare with.`);
    const change = await this.#history.find(location, version);
    if (!change) throw gone();
    const copies = new Map<string, string>();
    const folder = normalizePath(dirname(asset.path));
    const model = joinPath(folder, change.files[0]?.file ?? asset.name);
    if (dirname(model) !== folder) throw gone();
    for (const [index, file] of change.files.entries()) {
      const copy = await this.#history.objectPath(location, file);
      if (copy === null) {
        this.registry.emit("changes.updated", { assetId: asset.id, change: null });
        throw gone();
      }
      const path =
        index === 0 ? model : file.file === COMPOSITION_FILE_NAME ? asset.compositionPath : joinPath(folder, file.file);
      if (pathInside(asset.readRoot, path) === null && path !== asset.compositionPath) throw gone();
      copies.set(normalizePath(path), copy);
    }
    const composition = normalizePath(asset.compositionPath);
    const platform = withCopies(
      this.#platform,
      copies,
      (path) => path === composition || hasExtension(path, MODEL_EXTENSIONS) || isReadableImage(basename(path)),
    );
    const inexact = new ArcueError(
      "not-found",
      `Arcue can no longer rebuild version ${version} of ${asset.name} exactly.`,
    );
    let scene: SceneDescription;
    try {
      const files = await readAssetFiles(platform, model, asset.compositionPath, asset.readRoot, {
        brokenComposition: "warn",
      });
      const imports = new Map<string, { id: string; files: ImportFiles }>();
      scene = await buildAssetScene(files, async (file) => {
        const dependencies = new ImportFiles(platform, file.path, asset.readRoot);
        const parsed = await importAsset(platform, file.path, file.bytes, {
          files: dependencies,
          readRoot: asset.readRoot,
          timeoutMs: this.#importTimeoutMs,
        });
        imports.set(file.path, { id: file.id, files: dependencies });
        return parsed;
      });
      if (versionWithDependencies(files, (path) => imports.get(path)) !== version) throw inexact;
    } catch (error) {
      if (error !== inexact && hasCode(error, "not-found")) throw gone();
      throw error;
    }
    if (asset.ending) throw new ArcueError("not-found", `${asset.name} is closed.`);
    const exportedAt = asset.session.review.versions.find((entry) => entry.id === version)?.fileModifiedAt ?? null;
    asset.hold(version, scene, exportedAt);
    this.registry.emit("asset.updated", { asset: asset.summary });
  }

  /**
   * Records the change that put `version` on screen, once it shows: reads its files, works out their SHA-256 and writes
   * their missing copies first, then holds the reviews lock only to check the copies and write the change, while the
   * files are still the ones the version was read from. A retry after a held lock records nothing once another version
   * shows, so the log never goes back to it out of order. When the log ends at the version already, as after another
   * Arcue recorded it, the windows hear of that change.
   */
  #recordChange(
    asset: OpenAsset,
    version: string,
    sources: readonly VersionSource[],
    stats: FileStats,
    cause: KnownCause | null,
    retried = false,
  ): Promise<void> {
    const holds = (held: string) => asset.holds(held);
    const recorded = async () => {
      const entry = await this.#history.latest(asset.session.location, version, holds);
      if (entry === null) return false;
      this.#retrySucceeded(asset, "change");
      this.registry.emit("changes.updated", { assetId: asset.id, change: entry });
      return true;
    };
    return this.#track(
      asset.recording.run(async () => {
        if (asset.ending || (retried && asset.version !== version)) return;
        try {
          if (await recorded()) return;
          const read = await this.#history.prepare(asset.session.location, sources);
          if (read === null || asset.ending) return;
          const location = asset.session.location;
          const written = await lockReviews(this.#platform, location, async (writer) => {
            if (asset.ending || asset.session.location.folder !== location.folder) return false;
            if (!(await this.#platform.exists(reviewFilePath(location)))) return false;
            if (!(await sameStats(this.#platform, stats))) return false;
            const key = asset.session.review.asset.key;
            const change = await this.#history.plan(
              writer,
              version,
              read,
              cause,
              holds,
              (id) => key !== undefined && this.#chats.needsVersion(key, id),
            );
            if (change === null) {
              await recorded();
              return false;
            }
            try {
              await change.write();
            } catch (error) {
              await change.rollback().catch(() => undefined);
              throw error;
            }
            this.#retrySucceeded(asset, "change");
            this.registry.emit("changes.updated", { assetId: asset.id, change: change.entry });
            return true;
          });
          if (written) void this.#track(this.#history.collect(location));
        } catch (error) {
          if (hasCode(error, "timeout")) {
            this.#retryLater(asset, "change", () => this.#recordChange(asset, version, sources, stats, cause, true));
          } else if (!asset.ending) {
            this.#onError(error);
          }
        }
      }),
    );
  }

  /** Every file the version on screen was built from, as the load read it, for the change that records it. */
  #versionSources(asset: OpenAsset, files: AssetFiles): VersionSource[] {
    const sources = new Map<string, VersionSource>();
    const folder = dirname(asset.path);
    const add = (label: string, path: string, hash: string | null | undefined) => {
      if (hash === undefined) return;
      const known = sources.get(path);
      if (!known || (known.hash === null && hash !== null)) sources.set(path, { label, path, hash });
    };
    add(files.model.label, files.model.path, files.model.hash);
    if (files.composition) add(COMPOSITION_FILE_NAME, files.composition.file.path, files.composition.file.id);
    for (const member of files.members.values()) add(member.label, member.path, member.hash);
    for (const texture of files.textures) add(texture.label, texture.path, texture.hash);
    for (const file of [files.model, ...files.members.values()]) {
      const parsed = asset.imported.get(file.path);
      if (parsed === undefined || parsed.id !== file.id) continue;
      for (const [path, hash] of parsed.files.dependencies) add(relativePath(folder, path) ?? path, path, hash);
    }
    return [...sources.values()];
  }

  #track<Value>(promise: Promise<Value>): Promise<Value> {
    this.#pending.add(promise);
    void promise.then(
      () => this.#pending.delete(promise),
      () => this.#pending.delete(promise),
    );
    return promise;
  }

  #now(): string {
    return new Date(this.#platform.clock.now()).toISOString();
  }

  #newCommentId(): string {
    return this.#commentIds.next(this.#platform.clock.now());
  }

  /**
   * Gets the agent ready to chat: downloads its program when it can and needs to, then takes the account it is signed
   * in to, or starts a sign-in that `#settleConnect` finishes. Without `signIn` it stops before a sign-in, so that the
   * window asks for one with its own button, and after a download the person stopped.
   */
  #connect(id: AgentProviderId, signIn = true): Promise<{ url: string | null }> {
    return this.#settingUpAgent(id, async (provider) => {
      const stop = new AbortController();
      const preparing = this.#preparing.get(id) ?? new Set();
      this.#preparing.set(id, preparing.add(stop));
      let status: AgentStatus;
      try {
        status = await readied(provider, stop.signal);
      } finally {
        preparing.delete(stop);
        if (preparing.size === 0 && this.#preparing.get(id) === preparing) this.#preparing.delete(id);
      }
      if (stop.signal.aborted) return { url: null };
      if (!signIn && (status.state === "signed-out" || status.state === "signing-in")) return { url: null };
      if (status.state === "signed-out" && !status.ownSignIn) {
        await provider.useOwnSignIn(true);
        status = await readied(provider);
      }
      if (status.state === "ready") {
        this.#connecting.delete(id);
        await this.#agentSettings(id, { connected: true, ownSignIn: status.ownSignIn || undefined });
        return { url: null };
      }
      if (status.state !== "signed-out" && status.state !== "signing-in") {
        const reason = status.problem?.message ?? blockedBy(status, provider.name);
        throw new ArcueError("unavailable", reason ?? `${provider.name} isn't ready yet. Try again.`);
      }
      this.#connecting.add(id);
      this.#startingSignIn.add(id);
      let url: string;
      try {
        url = await provider.signIn();
      } catch (error) {
        this.#connecting.delete(id);
        throw error;
      } finally {
        this.#startingSignIn.delete(id);
      }
      this.#settleConnect(provider.status);
      return { url };
    });
  }

  /**
   * Marks an agent connected once the sign-in `#connect` started ends signed in. What the agent reports while the
   * sign-in starts, such as the end of an earlier sign-in it replaces, doesn't count.
   */
  #settleConnect(status: AgentStatus): void {
    if (!this.#connecting.has(status.provider) || this.#startingSignIn.has(status.provider)) return;
    if (status.state === "signing-in" || status.state === "starting" || status.state === "installing") return;
    const id = status.provider;
    this.#connecting.delete(id);
    if (status.state !== "ready") return;
    const release = this.#holdSetUp(id);
    this.#agentSettings(id, { connected: true, ownSignIn: status.ownSignIn || undefined })
      .catch(this.#onError)
      .finally(release);
  }

  /**
   * Takes the account the agent's other apps on this computer are signed in to, until the person sets the agent up or
   * signs out in Arcue.
   */
  #adoptSignIn(status: AgentStatus): void {
    const id = status.provider;
    if (status.state !== "ready" || status.ownSignIn || this.#stopping) return;
    if (this.#connecting.has(id) || this.#settingUp.has(id)) return;
    if (this.#settings.current.agents?.[id]?.connected !== undefined) return;
    const release = this.#holdSetUp(id);
    this.#agentSettings(id, { connected: true }).catch(this.#onError).finally(release);
  }

  /**
   * Whether the settings choose Arcue's own sign-in for the agent: once it is set up with one, and after the person
   * signed out in Arcue, so that the next sign-in can be another account.
   */
  #ownSignIn(id: AgentProviderId): boolean {
    const entry = this.#settings.current.agents?.[id];
    return entry?.connected === false || (entry?.connected === true && entry.ownSignIn === true);
  }

  /** Puts each agent on the sign-in its settings choose, unless it is being set up or signing in. */
  /** Starts looking for Blender in the background, for chats' agents; a host that fails to start only logs it. */
  #findBlender(): void {
    try {
      this.#platform.agents?.blender?.find();
    } catch (error) {
      this.#log(`Arcue couldn't start looking for Blender: ${errorText(error)}`);
    }
  }

  async #applySignIns(): Promise<void> {
    for (const provider of this.#providers.values()) {
      if (this.#settingUp.has(provider.id) || this.#connecting.has(provider.id)) continue;
      await provider.useOwnSignIn(this.#ownSignIn(provider.id));
    }
  }

  async #settingUpAgent<Result>(
    id: AgentProviderId,
    task: (provider: AgentProvider) => Promise<Result>,
  ): Promise<Result> {
    const release = this.#holdSetUp(id);
    try {
      return await this.#agent(id, task);
    } finally {
      release();
    }
  }

  /** Counts one more setup of the agent until the returned function is called. */
  #holdSetUp(id: AgentProviderId): () => void {
    this.#settingUp.set(id, (this.#settingUp.get(id) ?? 0) + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const left = (this.#settingUp.get(id) ?? 1) - 1;
      if (left > 0) this.#settingUp.set(id, left);
      else this.#settingUp.delete(id);
    };
  }

  /** Changes one agent's settings, keeping what `change` leaves out. */
  async #agentSettings(id: AgentProviderId, change: AgentSettings): Promise<void> {
    if (this.#stopping) throw new ArcueError("unavailable", "Arcue is stopping.");
    await this.#settings.update({ agents: { [id]: change } });
  }

  async #agent<Result>(id: AgentProviderId, task: (provider: AgentProvider) => Promise<Result>): Promise<Result> {
    const provider = this.#providers.get(id);
    if (!provider) throw new ArcueError("unavailable", "Agents don't run here. Use the Arcue desktop app to chat.");
    try {
      return await task(provider);
    } catch (error) {
      if (error instanceof AgentProblemError) {
        throw new ArcueError("unavailable", error.problem.message, { cause: error });
      }
      throw error;
    }
  }

  /** The person the `authorName` setting names, who acts through the windows. */
  #localUser(): Author | undefined {
    const name = this.#settings.current.authorName;
    return name === undefined ? undefined : { name };
  }

  /** Who asks to show an asset: a window for itself, or a caller outside the windows for an agent session's view or none. */
  #requester(context: CallContext): Requester {
    if (context.caller === "window" && this.#windows.has(context.connection)) {
      return { view: this.#windows.viewOf(context.connection), window: context.connection };
    }
    return { view: null, window: null };
  }

  /**
   * Where an open shows an asset. A window's open shows it in that window. An open for a view shows it in the view's
   * page; while that page is not connected, in a desktop window outside views; and with neither, in no window yet, as
   * the core holds the asset for the page. It never shows in a browser page outside views, which may be another agent
   * session's. An open without a view shows it in any window outside views, and with none is null.
   */
  #placeFor(requester: Requester): Place | null {
    if (requester.window !== null) return requester;
    if (requester.view === null) {
      const window = this.#windows.inView(null);
      return window === null ? null : { view: null, window };
    }
    const page = this.#windows.inView(requester.view);
    if (page !== null) return { view: requester.view, window: page };
    const window = this.#windows.inView(null, { desktopOnly: true });
    return window === null ? requester : { view: null, window };
  }

  /** The window that shows the asset, while it is connected. */
  #windowOf(asset: OpenAsset): string | null {
    return this.#windows.has(asset.window) ? asset.window : null;
  }

  /** The view the asset is in: its window's, or while no window shows it, the view it belongs to. */
  #ownerOf(asset: OpenAsset): string | null {
    const window = this.#windowOf(asset);
    return window === null ? asset.view : this.#windows.viewOf(window);
  }

  /** Refuses a window that asks for an asset of another view, or for an asset of no view from a view's page. */
  #checkSameView(asset: OpenAsset, window: string): void {
    const owner = this.#ownerOf(asset);
    if (owner !== this.#windows.viewOf(window)) throw new ArcueError("conflict", openElsewhere(asset.name, owner));
  }

  #shownIn(asset: OpenAsset, window: string): void {
    asset.window = window;
    asset.view = this.#windows.viewOf(window);
    asset.waiting = null;
  }

  async #showAsset(asset: OpenAsset, window: string, { clip, frame }: ShowAt): Promise<void> {
    const input: CommandArgs<"view.showAsset"> = { assetId: asset.id, path: asset.path };
    if (clip !== undefined) input.clip = clip;
    if (frame !== undefined) input.frame = frame;
    await this.#windows.request(window, VIEW_SHOW_ASSET, input, {
      ms: this.#showAssetTimeoutMs,
      clock: this.#platform.clock,
    });
    if (!this.#windows.has(window)) {
      throw new ArcueError("unavailable", `The window closed as it showed ${asset.name}.`);
    }
    this.#shownIn(asset, window);
    asset.adoptedAt = null;
  }

  /** Shows the asset at the place, or holds it there for the view's page. */
  async #place(asset: OpenAsset, place: Place, at: ShowAt): Promise<void> {
    if (place.window !== null) {
      await this.#showAsset(asset, place.window, at);
      return;
    }
    asset.window = null;
    asset.view = place.view;
    asset.waiting = { at: showAt(at), order: ++this.#holds };
  }

  /**
   * Removes the asset's tab from its window, keeping the view state the window returns. A window refuses while the tab's
   * comment box has unsaved text.
   */
  async #release(asset: OpenAsset, window: string): Promise<void> {
    const released = await this.#windows.request(
      window,
      VIEW_RELEASE_ASSET,
      { assetId: asset.id },
      { ms: this.#showAssetTimeoutMs, clock: this.#platform.clock },
    );
    const state = viewStateSchema.nullable().safeParse(released);
    if (state.success && state.data) asset.viewState = state.data;
    asset.window = null;
  }

  /** Shows the asset at the place, after releasing its tab from the window that shows it, which gets it back on failure. */
  async #relocateTab(asset: OpenAsset, from: string | null, place: Place, at: ShowAt): Promise<void> {
    if (from === null || from === place.window) {
      await this.#place(asset, place, at);
      return;
    }
    await this.#release(asset, from);
    try {
      await this.#place(asset, place, at);
    } catch (error) {
      if (this.#windows.has(from)) await this.#showAsset(asset, from, {}).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Shows an open asset for the requester. A window of the requester's place that shows it focuses its tab. An asset in
   * another view, or in a window outside views while the requester's place is in a view, its page or held for it, stays
   * there unless `move` takes it. One that no window shows goes to the requester's place, unless it belongs to another
   * view.
   */
  async #reveal(asset: OpenAsset, requester: Requester, at: ShowAt, move: boolean): Promise<Shown> {
    const place = this.#placeFor(requester);
    const window = this.#windowOf(asset);
    const owner = this.#ownerOf(asset);
    if (window !== null && place !== null && owner === place.view) {
      await this.#showAsset(asset, window, at);
      return shownAs({ view: owner, window });
    }
    const free = window === null && (owner === null || owner === requester.view);
    if (!free && !move) throw new ArcueError("conflict", openElsewhere(asset.name, owner));
    if (place === null) throw new ArcueError("unavailable", "No window is open to show the asset.");
    await this.#relocateTab(asset, window, place, at);
    return shownAs(place);
  }

  /**
   * Moves an asset's tab to the calling window, within the window's view. The window that shows it releases the tab
   * first and returns its view state, so the receiving window starts from the same camera, clip and frame. An asset the
   * core holds for the view shows at the clip and frame its open asked for, which the result says with the place of
   * that open among the core's holds; it starts from the view state the page kept for its tab when the core keeps none.
   * With `unlessShown`, a page takes an asset that another page shows only when that page adopted it in the last
   * `TAKE_BACK_MS`.
   */
  async #move(
    assetId: string,
    context: CallContext,
    { unlessShown = false, adopt = false, viewState }: CommandArgs<"view.moveAsset">,
  ): Promise<CommandOutput<"view.moveAsset">> {
    if (context.caller !== "window" || !this.#windows.has(context.connection)) {
      throw new ArcueError("forbidden", "Only a window can take an asset's tab.");
    }
    const asset = this.#asset(assetId);
    if (asset.closing) throw new ArcueError("conflict", `${asset.name} is closing, so its tab cannot move.`);
    const target = context.connection;
    const source = this.#windowOf(asset);
    const owner = this.#ownerOf(asset);
    const quietly = unlessShown || adopt;
    if (owner !== this.#windows.viewOf(target)) {
      if (quietly) return { held: false };
      throw new ArcueError("conflict", openElsewhere(asset.name, owner));
    }
    const takesBack = !adopt && asset.adoptedAt !== null && this.#platform.clock.now() - asset.adoptedAt < TAKE_BACK_MS;
    if (quietly && source !== null && source !== target && !takesBack) return { held: false };
    const waiting = source === null ? asset.waiting : null;
    if (viewState !== undefined && asset.viewState === null) asset.viewState = viewState;
    await this.#relocateTab(asset, source, { view: owner, window: target }, waiting?.at ?? {});
    if (adopt && source === null) asset.adoptedAt = this.#platform.clock.now();
    return waiting === null ? { held: false } : { held: true, heldOrder: waiting.order };
  }

  async #open(
    args: CommandArgs<"asset.open">,
    requester: Requester,
    move: boolean,
  ): Promise<{ assetId: string; shown: Shown }> {
    if (this.#stopping) throw new ArcueError("unavailable", "Arcue is stopping.");
    const path = normalizePath(args.path);
    const existing = [...this.#assets.values()].find((asset) => asset.path === path && !asset.closing);
    if (existing) return { assetId: existing.id, shown: await this.#reveal(existing, requester, args, move) };
    const stat = await this.#platform.stat(path);
    if (!stat) throw new ArcueError("not-found", `${path} does not exist.`);
    if (stat.kind !== "file") throw new ArcueError("invalid-input", `${path} is not an asset file.`);
    const place = this.#placeFor(requester);
    if (place === null) throw new ArcueError("unavailable", "No window is open to show the asset.");
    const location = await locateReview(this.#platform, path);
    const reviewPath = reviewFilePath(location);
    await checkReviewPath(this.#platform, location, reviewPath);
    const earlier = await this.#earlierReview(location, path, stat.size);
    const loaded = await loadReview(this.#platform, location);
    const id = `a${this.#nextAssetNumber++}`;
    let shownKey = loaded.review.asset.key;
    const session = new ReviewSession(
      this.#platform,
      location,
      loaded,
      (review) => {
        this.registry.emit("review.changed", { assetId: id, review });
        if (review.asset.key === shownKey || !asset.opened || this.#assets.get(id) !== asset) return;
        shownKey = review.asset.key;
        this.registry.emit("asset.updated", { asset: asset.summary });
      },
      { adopted: (review, before) => this.#reanchorAdopted(asset, review, before) },
    );
    const asset = new OpenAsset(id, path, location, session);
    if (args.viewState) asset.viewState = args.viewState;
    asset.candidates = earlier.candidates;
    asset.earlier = earlier.unmatched;
    this.#assets.set(asset.id, asset);
    let placed: Place;
    try {
      placed = await this.#placeOpened(asset, requester, place, args);
    } catch (error) {
      this.#assets.delete(asset.id);
      throw error;
    }
    asset.opened = true;
    this.#chats.assetOpened(asset.id);
    this.registry.emit("asset.opened", { asset: asset.summary });
    if (asset.closing) throw new ArcueError("conflict", `${asset.name} was closed as it opened.`);
    if (earlier.moved !== null) {
      this.registry.emit("review.relinked", { assetId: asset.id, from: earlier.moved, automatic: true });
    }
    this.#offer(asset);
    this.#watchAsset(asset);
    void this.#load(asset)
      .catch(() => undefined)
      .then(() => this.#recordSeen(asset));
    return { assetId: asset.id, shown: shownAs(placed) };
  }

  /**
   * Places an asset that an open just opened, and returns where it went. When the page of a view that an open from
   * outside the windows picked closes before it shows the asset, as when the page reloads into a new build, the asset
   * goes where that open would put it now: another page of the view, a desktop window, or held for the view's page.
   */
  async #placeOpened(asset: OpenAsset, requester: Requester, place: Place, at: ShowAt): Promise<Place> {
    for (let next = place; ; ) {
      try {
        await this.#place(asset, next, at);
        return next;
      } catch (error) {
        const gone = next.window !== null && !this.#windows.has(next.window);
        if (requester.window !== null || next.view === null || !gone) throw error;
        next = this.#placeFor(requester) ?? requester;
      }
    }
  }

  /**
   * For a file without a review: finds the reviews whose model is gone and, when exactly one has a version with the
   * file's bytes or the file's Unity GUID, moves it to the file's review folder. Several such reviews become candidates
   * to offer, and so does a single one when the search stopped at a bound or the move was refused; with none, the
   * reviews are kept to compare meshes with once the file loads. A failure leaves the file without a review rather
   * than failing the open. The move checks again under the reviews lock, so when another Arcue gave the file a review
   * or took the earlier one meanwhile, the file opens with what is on disk.
   */
  async #earlierReview(
    location: ReviewLocation,
    path: string,
    size: number,
  ): Promise<{ moved: string | null; candidates: ReviewCandidate[]; unmatched: EarlierReview[] }> {
    const none = { moved: null, candidates: [], unmatched: [] };
    try {
      if ((await this.#platform.stat(reviewFilePath(location))) !== null) return none;
      const open = new Set([...this.#assets.values()].map((asset) => asset.location.folder));
      const { reviews: earlier, complete } = await findEarlierReviews(this.#platform, location, open);
      if (earlier.length === 0) return none;
      const matches = await matchByIdentity(earlier, fileIdentity(this.#platform, path, size));
      const [only] = matches;
      if (only && matches.length === 1 && complete) {
        const { location: from, model } = only.earlier;
        const taken = await this.#takeEarlierReview({ from, fromModel: model, to: location, toModel: path });
        if (taken === "moved") return { ...none, moved: model };
        if (taken === "none") return none;
      }
      return { ...none, candidates: offered(matches), unmatched: matches.length === 0 ? earlier : [] };
    } catch (error) {
      this.#onError(error);
      return none;
    }
  }

  /**
   * Moves the earlier review under the reviews lock: "none" when the file got a review or the earlier one went
   * meanwhile, and "refused" when its model is back, the move was refused or the lock stayed busy.
   */
  async #takeEarlierReview(move: ReviewMove): Promise<"moved" | "none" | "refused"> {
    try {
      return await lockReviews(this.#platform, move.to, async (writer) => {
        if ((await this.#platform.stat(reviewFilePath(move.to))) !== null) return "none";
        if (!(await reviewedModelGone(this.#platform, move.from, move.fromModel))) return "refused";
        await this.#assetKeys.moveReview(writer, move);
        return "moved";
      });
    } catch (error) {
      if (hasCode(error, "not-found")) return "none";
      if (!hasCode(error, "conflict") && !hasCode(error, "timeout")) this.#onError(error);
      return "refused";
    }
  }

  /** Compares the first version's meshes with the earlier reviews no file identity matched, rule 3, and offers the best. */
  #matchStructure(asset: OpenAsset, meshes: readonly MeshTopology[]): void {
    if (asset.earlier.length === 0) return;
    asset.candidates = offered(matchByStructure(asset.earlier, meshes));
    asset.earlier = [];
    this.#offer(asset);
  }

  #offer(asset: OpenAsset): void {
    const [candidate] = asset.candidates;
    if (candidate) this.registry.emit("review.offered", { assetId: asset.id, candidate });
  }

  /**
   * Moves the review of an earlier path of the asset's model onto the asset, as `review.relink` asks, replacing the
   * review that opening the asset wrote while that holds nothing but versions. The earlier model must be gone under
   * every path its review folder stands for, and its review folder inside the asset's reviews root. The checks and
   * the move run with the opens, so no tab opens that review meanwhile, and the asset reloads to re-anchor the comments.
   */
  #relinkReview(assetId: string, given: string): Promise<void> {
    const asset = this.#asset(assetId);
    return this.#inCompositionLine(asset, async () => {
      const from = normalizePath(given);
      await this.#opening.run(async () => {
        const earlier = reviewLocationIn(this.#platform.appDataDir, asset.location.workspaceRoot, from);
        if (earlier === null || earlier.folder === asset.location.folder) {
          throw new ArcueError(
            "invalid-input",
            `${given} is not an earlier path of ${asset.name} in the same reviews.`,
          );
        }
        if (!(await volumeThere(this.#platform, earlier, from))) {
          throw new ArcueError(
            "unavailable",
            `The drive of ${basename(from)} is not connected, so its review stays where it is.`,
          );
        }
        if (!(await reviewedModelGone(this.#platform, earlier, from))) {
          throw new ArcueError("conflict", `${basename(from)} still exists, so its review stays with it.`);
        }
        if ([...this.#assets.values()].some((open) => open.location.folder === earlier.folder)) {
          throw new ArcueError("conflict", `The review of ${basename(from)} is open in a tab.`);
        }
        await asset.session.moveTo(asset.location, async (writer) => {
          if (!(await reviewedModelGone(this.#platform, earlier, from))) {
            throw new ArcueError("conflict", `${basename(from)} still exists, so its review stays with it.`);
          }
          await this.#assetKeys.moveReview(writer, {
            from: earlier,
            fromModel: from,
            to: asset.location,
            toModel: asset.path,
            replaceUntouched: true,
          });
        });
      });
      asset.candidates = [];
      asset.earlier = [];
      this.registry.emit("review.relinked", { assetId: asset.id, from, automatic: false });
      await this.#load(asset, true).catch(() => undefined);
      this.#recordSeen(asset);
    });
  }

  /** Watches the model file, its review file, and its composition file until it loads the files that one names. */
  #watchAsset(asset: OpenAsset): void {
    if (asset.ending) return;
    for (const stop of asset.stopWatching.splice(0)) stop();
    asset.stopWatching.push(
      this.#platform.watch(asset.path, () => this.#fileChanged(asset)),
      this.#platform.watch(reviewFilePath(asset.location), () => {
        void this.#track(asset.session.refresh().catch((error: unknown) => this.#onError(error)));
      }),
    );
    this.#watchComposition(asset, [asset.compositionPath]);
  }

  /** Watches the composition file and the files it names, and stops watching files it no longer names. */
  #watchComposition(asset: OpenAsset, paths: readonly string[]): void {
    if (asset.ending) return;
    const wanted = new Set(paths);
    for (const [path, stop] of asset.compositionWatchers) {
      if (wanted.has(path)) continue;
      stop();
      asset.compositionWatchers.delete(path);
    }
    for (const path of wanted) {
      if (!asset.compositionWatchers.has(path)) {
        asset.compositionWatchers.set(
          path,
          this.#platform.watch(path, () => this.#fileChanged(asset)),
        );
      }
    }
  }

  /**
   * Parses a file in its own import worker, composed with its composition's files as opening it would be, without
   * opening a tab or touching review data.
   */
  async #inspect(given: string): Promise<AssetInspection> {
    const path = normalizePath(given);
    const stat = await this.#platform.stat(path);
    if (!stat) throw new ArcueError("not-found", `${path} does not exist.`);
    if (stat.kind !== "file") throw new ArcueError("invalid-input", `${path} is not an asset file.`);
    const location = await locateReview(this.#platform, path);
    const readRoot = readRootFor(location.workspaceRoot, path);
    const files = await readAssetFiles(this.#platform, path, compositionFilePath(location), readRoot, {
      brokenComposition: "warn",
    });
    const bytes = files.model.bytes.byteLength;
    const scene = await buildAssetScene(files, (file) =>
      importAsset(this.#platform, file.path, file.bytes, { readRoot, timeoutMs: this.#importTimeoutMs }),
    );
    return inspectScene(scene, {
      path,
      bytes,
      composition: files.composition?.file.path ?? null,
      members: inspectMembers(files),
    });
  }

  /**
   * Closes the asset once the edits in flight are saved. An asset whose open is still placing it closes once that open
   * ends: after "asset.opened" when the open placed it, and without any event when the open failed.
   */
  #close(assetId: string): Promise<void> {
    const asset = this.#asset(assetId);
    asset.closing ??= (async () => {
      if (!asset.opened) await this.#opening.run(async () => undefined);
      await asset.session.close();
      this.#stop(asset);
      if (this.#assets.get(assetId) !== asset) return;
      this.#assets.delete(assetId);
      this.registry.emit("asset.closed", { assetId });
    })();
    return asset.closing;
  }

  #stop(asset: OpenAsset): void {
    asset.closed = true;
    for (const stop of asset.stopWatching.splice(0)) stop();
    for (const stop of asset.compositionWatchers.values()) stop();
    asset.compositionWatchers.clear();
    asset.cancelStabilityCheck();
    for (const retry of asset.retries.values()) retry.cancel();
    asset.retries.clear();
  }

  /**
   * Runs background work again later, after it met a reviews lock another Arcue kept busy: after one second at first,
   * then twice as long each time up to thirty seconds, until the asset starts closing. Each kind of work has its own
   * retry and wait: a retry replaces only a pending retry of the same kind, and that kind's wait starts from one
   * second again once `#retrySucceeded` reports its work done.
   */
  #retryLater(asset: OpenAsset, kind: RetryKind, task: () => Promise<unknown>): void {
    if (asset.ending) return;
    const earlier = asset.retries.get(kind);
    earlier?.cancel();
    const delay = earlier?.delayMs ?? FIRST_RETRY_MS;
    const retry: Retry = { cancel: () => undefined, delayMs: Math.min(delay * 2, LAST_RETRY_MS) };
    retry.cancel = this.#platform.clock.setTimer(delay, () => {
      retry.cancel = () => undefined;
      void task().catch(() => undefined);
    });
    asset.retries.set(kind, retry);
  }

  /**
   * Records in Arcue's database where the asset's model is, when it has a key, in the background. Callers run it after
   * the model loads, so it never holds up what the person waits for. A reviews lock another Arcue kept busy makes it
   * try again later.
   */
  #recordSeen(asset: OpenAsset): void {
    void this.#track(
      this.#assetKeys.record(asset.session).then(
        () => this.#retrySucceeded(asset, "seen"),
        (error: unknown) => {
          if (hasCode(error, "timeout")) this.#retryLater(asset, "seen", async () => this.#recordSeen(asset));
          else if (
            !asset.ending &&
            !hasCode(error, "conflict") &&
            !hasCode(error, "forbidden") &&
            !hasCode(error, "not-found")
          ) {
            this.#onError(error);
          }
        },
      ),
    );
  }

  /** Lets the next retry of a kind of work wait one second again, since that work succeeded. */
  #retrySucceeded(asset: OpenAsset, kind: RetryKind): void {
    const retry = asset.retries.get(kind);
    if (retry) retry.delayMs = FIRST_RETRY_MS;
  }

  #fileChanged(asset: OpenAsset): void {
    if (asset.ending) return;
    asset.cancelStabilityCheck();
    const check = ++asset.stabilityCheck;
    void this.#track(this.#checkStable(asset, check, undefined));
  }

  /**
   * Parses the files once two checks a short interval apart see the same size and modification time for the model
   * and every file of its composition, so an export that writes several files reloads once. A model that stays
   * missing for `MISSING_MODEL_MS`, as when anything but a file stands at its path, is looked for under a new name.
   */
  async #checkStable(
    asset: OpenAsset,
    check: number,
    previous: ReadonlyMap<string, FileStat | null> | undefined,
    missingSince: number | null = null,
  ): Promise<void> {
    const paths = [asset.path, ...asset.compositionWatchers.keys()];
    const stats = await Promise.all(paths.map((path) => this.#platform.stat(path)));
    const current = new Map(paths.map((path, index) => [path, stats[index] ?? null]));
    if (asset.ending || check !== asset.stabilityCheck) return;
    const model = current.get(asset.path) ?? null;
    const now = this.#platform.clock.now();
    const missing = model?.kind === "file" ? null : (missingSince ?? now);
    if (missing !== null && now - missing >= MISSING_MODEL_MS) {
      void this.#track(this.#modelGone(asset));
      return;
    }
    if (previous !== undefined) {
      const settled = paths.every(
        (path) => previous.has(path) && sameStat(current.get(path) ?? null, previous.get(path) ?? null),
      );
      if (model?.kind === "file" && settled) {
        void this.#load(asset).catch(() => undefined);
        return;
      }
    }
    asset.cancelStabilityCheck = this.#platform.clock.setTimer(this.#stabilityIntervalMs, () => {
      void this.#track(this.#checkStable(asset, check, current, missing));
    });
  }

  /**
   * Starts looking for the composition's lost files under new names, each once until the next `asset.reload`. It runs
   * beside the load, since writing the composition file waits for the asset's edits, and those may wait for loads. A
   * reviews lock another Arcue kept busy makes it look again later.
   */
  #searchLostFiles(asset: OpenAsset, files: AssetFiles): void {
    const lost = lostFiles(files, asset.session.review).filter((file) => !asset.searched.has(file.path));
    if (lost.length === 0) return;
    for (const file of lost) asset.searched.add(file.path);
    const taken = new Set([asset.path, ...files.members.keys(), ...files.textures.map((texture) => texture.path)]);
    const relinked = this.#relinkLostFiles(asset, lost, taken).then(
      () => this.#retrySucceeded(asset, "lost-files"),
      (error: unknown) => {
        if (hasCode(error, "timeout")) {
          for (const file of lost) asset.searched.delete(file.path);
          this.#retryLater(asset, "lost-files", () => this.#load(asset, true));
        } else if (!hasCode(error, "conflict")) {
          this.#onError(error);
        }
      },
    );
    void this.#track(relinked);
  }

  /**
   * Writes each lost file found under a new name into the composition file at its new path, renames the review's ids
   * for it, and reloads. A composition file that changed meanwhile keeps any entry that no longer names the old path.
   * The composition file is written as the review is saved, so a retry after another program changed the review
   * computes both again.
   */
  async #relinkLostFiles(asset: OpenAsset, lost: readonly LostFile[], taken: ReadonlySet<string>): Promise<void> {
    const moved = await findLostFiles(this.#platform, asset.path, asset.readRoot, lost, taken);
    if (moved.size === 0) return;
    const changed = await this.#inCompositionLine(asset, () =>
      asset.session.run<boolean>(async (review) => {
        await this.#checkCompositionPath(asset);
        const path = asset.compositionPath;
        const found = await readComposition(this.#platform, path, "conflict");
        if (!found) return { next: null, result: false };
        const { composition, labels } = withMovedFiles(found.composition, dirname(asset.path), moved);
        const text = serializeComposition(composition);
        if (text === serializeComposition(found.composition)) return { next: null, result: false };
        return {
          next: relabelMembers(review, labels),
          result: true,
          clearHistory: true,
          prepare: (files) => files.write(path, text),
          rollback: (files) => files.write(path, found.text),
        };
      }),
    );
    if (changed) await this.#load(asset).catch(() => undefined);
  }

  /**
   * The model stayed missing for `MISSING_MODEL_MS`, so an export did not replace it. When exactly one file in its
   * folder has the bytes of the version on screen or of the last parse, or the model's Unity GUID, the asset follows
   * that file; otherwise the asset reports "model-not-found", after the loads in flight, so none of them replaces that
   * error with its own. A folder that is gone, a tab that closed meanwhile and a refused move are expected, so they only
   * end the search. A reviews lock another Arcue kept busy makes it look again later.
   */
  async #modelGone(asset: OpenAsset): Promise<void> {
    try {
      const renamed = await this.#findRenamed(asset);
      if (renamed !== null) {
        await this.#follow(asset, renamed, { kind: "automatic" });
        this.#retrySucceeded(asset, "model-gone");
        return;
      }
    } catch (error) {
      if (hasCode(error, "timeout")) {
        this.#retryLater(asset, "model-gone", () => this.#track(this.#modelGone(asset)));
        return;
      }
      if (!hasCode(error, "conflict") && !hasCode(error, "not-found")) this.#onError(error);
    }
    this.#retrySucceeded(asset, "model-gone");
    await asset.loads.run(async () => {
      if (asset.ending || asset.missing || (await this.#isFile(asset.path))) return;
      asset.missing = true;
      this.#failed(asset, new Error(`Model not found: ${asset.name}`));
    });
  }

  async #isFile(path: string): Promise<boolean> {
    return (await this.#platform.stat(path))?.kind === "file";
  }

  /**
   * The one file in the model's folder with the model's extension and a name the folder did not have when the model
   * last loaded, that has the size and full hash of the file the version on screen was read from or of the one the
   * last parse read, or the model's Unity GUID in its `.meta` file. A rename makes a new name, while a backup copy that
   * was already there never matches. Null when there is none or more than one, or before the folder's names are known.
   * It checks at most `MAX_RENAME_CANDIDATES` files, compares sizes before it hashes, and skips files other tabs show.
   */
  async #findRenamed(asset: OpenAsset): Promise<string | null> {
    const { siblings } = asset;
    const recorded = [asset.identity, asset.lastParsed].filter((entry) => entry !== null);
    const guid = asset.session.review.asset.guid ?? null;
    if (siblings === null || (recorded.length === 0 && guid === null)) return null;
    const folder = dirname(asset.path);
    const extension = extensionOf(asset.name);
    const open = new Set([...this.#assets.values()].map((other) => other.path));
    const candidates = (await this.#platform.list(folder))
      .filter((entry) => entry.kind === "file" && hasExtension(entry.name, [extension]) && !siblings.has(entry.name))
      .map((entry) => joinPath(folder, entry.name))
      .filter((path) => !open.has(path))
      .slice(0, MAX_RENAME_CANDIDATES);
    const found = await filesMatching(this.#platform, candidates, recorded, guid);
    const [only] = found;
    return found.length === 1 && only !== undefined ? only : null;
  }

  /** Points an asset whose model is gone at a model file the caller chose, as `asset.relink` asks. */
  #relinkAsset(assetId: string, given: string): Promise<void> {
    const asset = this.#asset(assetId);
    const path = normalizePath(given);
    if (path === asset.path) throw new ArcueError("invalid-input", `${asset.name} is already at ${path}.`);
    if (!hasExtension(path, MODEL_EXTENSIONS)) {
      throw new ArcueError("invalid-input", `${basename(path)} is not one of ${MODEL_EXTENSIONS.join(", ")}.`);
    }
    return this.#follow(asset, path, { kind: "chosen" });
  }

  /**
   * Renames the asset's model file in its folder, and its Unity `.meta` file with it, as `asset.rename` asks. The name
   * keeps the model's extension, and a name that differs only in case is refused, since the review folder could not
   * take it on a file system that ignores case.
   */
  async #renameAsset(assetId: string, name: string): Promise<{ path: string }> {
    const asset = this.#asset(assetId);
    const from = asset.path;
    checkFileName(name, asset.name);
    const path = joinPath(dirname(from), name);
    if (path !== from) await this.#follow(asset, path, { kind: "rename", from });
    return { path };
  }

  /**
   * Points the asset at its model's new path, which must be in the same reviews root. The checks, a rename and the
   * move of the review folder run with the opens, so no other tab opens the new path meanwhile. The move refuses a file
   * that has a review of its own, except, when the person chose or named the file, a review that holds nothing but
   * versions. A rename that the review cannot follow is undone. The asset keeps its id, watches the new files and
   * reloads. Windows retitle the tab on "asset.updated" and learn of the move from "review.relinked". An automatic
   * follow stops when the old file is back; anything but a file there counts as gone. The asset stays where it is when
   * its review is gone from disk while its reviews root is still there, since another Arcue moved it to another model.
   */
  #follow(asset: OpenAsset, path: string, how: Follow): Promise<void> {
    const automatic = how.kind === "automatic";
    return this.#inCompositionLine(asset, async () => {
      const from = asset.path;
      const followed = await this.#opening.run(async () => {
        if (how.kind === "rename") {
          await this.#checkRename(asset, how.from, path);
        } else {
          if (await this.#isFile(from)) {
            if (automatic) return false;
            throw new ArcueError("conflict", `${asset.name} still exists, so its review stays with it.`);
          }
          if ((await this.#platform.stat(path))?.kind !== "file") {
            throw new ArcueError("not-found", `${path} does not exist.`);
          }
        }
        if (
          how.kind !== "rename" &&
          [...this.#assets.values()].some((other) => other.path === path && !other.closing)
        ) {
          throw new ArcueError(
            "conflict",
            `${basename(path)} is open in another tab. Close it, then choose the file again.`,
          );
        }
        const location = await locateReview(this.#platform, path);
        if (location.root !== asset.location.root) {
          throw new ArcueError(
            "invalid-input",
            `${basename(path)} is not in the same repository as ${asset.name}, so the review cannot move to it.`,
          );
        }
        await checkReviewPath(this.#platform, location, location.folder);
        if (how.kind === "rename") await this.#checkReviewTaken(asset, location, path);
        const renamed: { undo?: () => Promise<void> } = {};
        try {
          await asset.session.moveTo(location, async (writer) => {
            if (how.kind === "rename") renamed.undo = await this.#renameModel(from, path);
            if (!(await this.#platform.exists(reviewFilePath(asset.location)))) return;
            await this.#assetKeys.moveReview(writer, {
              from: asset.location,
              fromModel: from,
              to: location,
              toModel: path,
              replaceUntouched: !automatic,
            });
          });
        } catch (error) {
          if (how.kind !== "rename" || asset.session.location.folder !== location.folder) {
            const { undo } = renamed;
            if (undo && !(await this.#reviewMoved(asset.location, location))) {
              await undoAfter(
                error,
                undo,
                `${basename(path)} keeps its new name, and its review stays with ${asset.name}.`,
              );
            }
            throw error;
          }
          this.#onError(error);
        }
        if (asset.ending) return false;
        asset.cancelStabilityCheck();
        asset.stabilityCheck++;
        asset.relocate(path, location);
        asset.missing = false;
        asset.status = "loading";
        asset.error = null;
        asset.candidates = [];
        asset.earlier = [];
        this.#watchAsset(asset);
        return true;
      });
      if (!followed) return;
      this.registry.emit("asset.updated", { asset: asset.summary });
      this.registry.emit("review.relinked", { assetId: asset.id, from, automatic });
      await this.#load(asset, true).catch(() => undefined);
      this.#recordSeen(asset);
    });
  }

  /**
   * Refuses a rename onto a name that has a review while the asset's own review is gone from disk, since the asset would
   * take that review as its own.
   */
  async #checkReviewTaken(asset: OpenAsset, location: ReviewLocation, path: string): Promise<void> {
    if (await this.#platform.exists(reviewFilePath(asset.location))) return;
    if (await this.#platform.exists(reviewFilePath(location))) {
      throw new ArcueError("conflict", `${basename(path)} already has a review, so ${asset.name} keeps its name.`);
    }
  }

  /** Whether a review left `from` for `to`, so a rename that it followed must stay. A check that fails counts as moved. */
  async #reviewMoved(from: ReviewLocation, to: ReviewLocation): Promise<boolean> {
    try {
      return !(await this.#platform.exists(reviewFilePath(from))) && (await this.#platform.exists(reviewFilePath(to)));
    } catch {
      return true;
    }
  }

  /**
   * Checks that the asset's model is still at `from` and that nothing has the new name yet, in any case: no file, no
   * Unity `.meta` file and no other tab, so the folder never holds two names that differ only in case.
   */
  async #checkRename(asset: OpenAsset, from: string, path: string): Promise<void> {
    if (asset.path !== from) {
      throw new ArcueError("conflict", `${basename(from)} moved meanwhile, so it keeps its name.`);
    }
    if (!(await this.#isFile(from))) throw new ArcueError("not-found", `${asset.name} is not on disk.`);
    const name = basename(path).toLowerCase();
    const taken = (await this.#platform.list(dirname(path))).find(
      (entry) => entry.name.toLowerCase() === name || entry.name.toLowerCase() === `${name}.meta`,
    );
    if (taken) throw new ArcueError("conflict", `${taken.name} already exists.`);
    const key = path.toLowerCase();
    if ([...this.#assets.values()].some((other) => other.path.toLowerCase() === key && !other.closing)) {
      throw new ArcueError("conflict", `${basename(path)} is open in another tab.`);
    }
  }

  /**
   * Renames the model file and then its Unity `.meta` file, when it has one, so Unity keeps the model's GUID. Returns
   * the undo, which renames them back. A `.meta` file that cannot take the new name puts the model back.
   */
  async #renameModel(from: string, path: string): Promise<() => Promise<void>> {
    const meta = (await this.#platform.stat(`${from}.meta`))?.kind === "file";
    await this.#platform.rename(from, path);
    if (meta) {
      try {
        await this.#platform.rename(`${from}.meta`, `${path}.meta`);
      } catch (error) {
        await undoAfter(
          error,
          () => this.#platform.rename(path, from),
          `${basename(path)} keeps its new name, and its .meta file the old one.`,
        );
      }
    }
    return async () => {
      await this.#platform.rename(path, from);
      if (meta) await this.#platform.rename(`${path}.meta`, `${from}.meta`);
    };
  }

  /** Loads the asset's files, and with `force` records and re-anchors even a version that is already on screen. */
  #load(asset: OpenAsset, force = false): Promise<string> {
    return this.#track(asset.loads.run(() => this.#loadVersion(asset, force)));
  }

  /**
   * Reads and parses the asset's files and records the version, reading them again when they changed on disk before
   * the version was recorded, so a version is never recorded for files that are gone. A version record that meets a
   * reviews lock another Arcue kept busy leaves the asset as it is and tries again later.
   */
  async #loadVersion(asset: OpenAsset, force: boolean): Promise<string> {
    for (let pass = 1; ; pass++) {
      const versionId = await this.#loadPass(asset, force);
      if (versionId !== null) return versionId;
      if (pass === VERSION_PASSES) {
        const error = new ArcueError(
          "conflict",
          `${asset.name} keeps changing on disk; Arcue loads it once it settles.`,
        );
        this.#failed(asset, error);
        throw error;
      }
    }
  }

  /** One read of the asset's files: the version on screen, or null when the files changed before it was recorded. */
  async #loadPass(asset: OpenAsset, force: boolean): Promise<string | null> {
    if (asset.ending) throw new ArcueError("not-found", `${asset.name} is closed.`);
    const loadStarted = this.#platform.clock.now();
    let files: AssetFiles;
    try {
      files = await readAssetFiles(this.#platform, asset.path, asset.compositionPath, asset.readRoot, {
        brokenComposition: asset.composition === null ? "warn" : "reject",
      });
      await this.#refreshImports(asset, files);
    } catch (error) {
      this.#failed(asset, error);
      throw error;
    }
    asset.missing = false;
    const own = ownEdit(asset, files);
    const named = files.siblings.filter((name) => hasExtension(name, [extensionOf(asset.name)]));
    asset.siblings = named.length <= MAX_RENAME_CANDIDATES ? new Set(named) : null;
    this.#watchComposition(asset, [...files.watch, ...asset.compositionWatchers.keys()]);
    this.#searchLostFiles(asset, files);
    let versionId = this.#versionWithDependencies(asset, files);
    if (versionId === asset.version && !force) {
      this.#watchImportedFiles(asset, files);
      asset.loadedStats = files.stats;
      if (asset.reanchorPending) await this.#reanchorOnScreen(asset);
      if (asset.status !== "ready") {
        asset.status = "ready";
        asset.error = null;
        this.registry.emit("asset.updated", { asset: asset.summary });
      }
      return versionId;
    }
    asset.status = "loading";
    this.registry.emit("asset.updated", { asset: asset.summary });
    let meshes: MeshTopology[] = [];
    let recording = false;
    try {
      const scene = await buildAssetScene(files, (file) => this.#importFile(asset, file), {
        parsed: (file) => asset.parsed(file.path, file.id),
      });
      asset.lastParsed = { hash: files.model.hash, size: files.model.size };
      versionId = this.#versionWithDependencies(asset, files);
      this.#watchImportedFiles(asset, files);
      meshes = meshesOf(scene).map((entry) => ({ mesh: entry.path, topology: entry.mesh.topology }));
      recording = true;
      const sources = this.#versionSources(asset, files);
      const local = own ?? asset.turnAt((await lastWritten(this.#platform, files, sources)) ?? loadStarted);
      const key = asset.session.review.asset.key;
      const cause = local?.kind === "chat" && key && this.#chats.workingInAnotherCore(key, local.chat) ? null : local;
      const outcome = await asset.session.run(async (review) => {
        if (!(await sameStats(this.#platform, files.stats))) return { next: null, result: "superseded" as const };
        const record: AssetVersion = {
          id: versionId,
          fileModifiedAt: new Date(files.model.modifiedMs).toISOString(),
          loadedAt: this.#now(),
          exporter: exporterName(scene),
          meshes,
          hash: files.model.hash,
          size: files.model.size,
        };
        if (files.versionFiles) record.files = files.versionFiles;
        const versions = withVersion(review.versions, record);
        const guid = files.model.guid;
        const reanchorer = new Reanchorer(versions, versionId, scene);
        return {
          next: {
            ...review,
            asset: guid === undefined ? review.asset : { ...review.asset, guid },
            versions,
            comments: review.comments.map((comment) => reanchorer.reanchor(comment)),
          },
          result: "recorded" as const,
          apply: () => {
            asset.session.history.mapComments((comment) => reanchorer.reanchor(comment));
            asset.show(versionId, scene, new Date(files.model.modifiedMs).toISOString());
            asset.identity = { hash: files.model.hash, size: files.model.size };
            asset.composition = files.composition?.file.path ?? null;
            asset.status = "ready";
            asset.error = null;
            const kept = new Set([asset.path, ...files.members.keys()]);
            for (const path of asset.imported.keys()) if (!kept.has(path)) asset.imported.delete(path);
            asset.loadedFiles = kept;
            asset.loadedStats = files.stats;
            asset.reanchorPending = false;
            this.#retrySucceeded(asset, "version");
          },
        };
      });
      if (outcome === "superseded") return null;
      if (asset.ownComposition?.id === (files.composition?.file.id ?? null)) asset.ownComposition = null;
      void this.#recordChange(asset, versionId, sources, files.stats, cause);
    } catch (error) {
      if (recording && hasCode(error, "timeout")) {
        this.#retryLater(asset, "version", () => this.#load(asset, force));
      } else {
        this.#failed(asset, error);
      }
      throw error;
    }
    this.registry.emit("asset.updated", { asset: asset.summary });
    this.#matchStructure(asset, meshes);
    return versionId;
  }

  /**
   * Re-anchors the comments of a review another Arcue saved when it holds a pinned comment that is new or newly
   * anchored and should move onto the version on screen, as when that Arcue still showed an older version.
   */
  #reanchorAdopted(asset: OpenAsset, review: ReviewFile, before: ReviewFile): void {
    const version = asset.version;
    if (asset.ending || version === null || asset.scene === null) return;
    const earlier = new Map(before.comments.map((comment) => [comment.id, comment.anchorVersion]));
    const stale = review.comments.some(
      (comment) =>
        comment.target !== null &&
        movesOnto(comment, version, review.versions) &&
        earlier.get(comment.id) !== comment.anchorVersion,
    );
    if (stale) void this.#track(asset.loads.run(() => this.#reanchorOnScreen(asset)));
  }

  /**
   * Moves the comments that should move onto the version on screen, while its files are still the ones it was read
   * from. Otherwise it waits for the files to be read again: the load their change queued re-anchors them, even when
   * the files turn out to hold the version on screen.
   */
  async #reanchorOnScreen(asset: OpenAsset): Promise<void> {
    try {
      const outcome = await asset.session.run<"unchanged" | "stale" | "reanchored">(async (review) => {
        const { version, scene } = asset;
        if (asset.ending || version === null || scene === null) return { next: null, result: "unchanged" };
        if (!(await sameStats(this.#platform, asset.loadedStats))) return { next: null, result: "stale" };
        const reanchorer = new Reanchorer(review.versions, version, scene);
        const reanchor = (comment: Comment) =>
          movesOnto(comment, version, review.versions) ? reanchorer.reanchor(comment) : comment;
        return {
          next: { ...review, comments: review.comments.map(reanchor) },
          result: "reanchored",
          apply: () => {
            asset.session.history.mapComments(reanchor);
            asset.reanchorPending = false;
            this.#retrySucceeded(asset, "reanchor");
          },
        };
      });
      if (outcome === "stale") asset.reanchorPending = true;
    } catch (error) {
      if (hasCode(error, "timeout")) this.#retryLater(asset, "reanchor", () => this.#load(asset, true));
      else if (!asset.ending && !hasCode(error, "conflict")) this.#onError(error);
    }
  }

  /** Parses one file of the asset, or takes the scene parsed from the same bytes before. */
  async #importFile(asset: OpenAsset, file: ReadFile & { bytes: Uint8Array; id: string }): Promise<SceneDescription> {
    const cached = asset.parsed(file.path, file.id);
    if (cached) return cached;
    const dependencies = new ImportFiles(this.#platform, file.path, asset.readRoot);
    const scene = await importAsset(this.#platform, file.path, file.bytes, {
      files: dependencies,
      readRoot: asset.readRoot,
      timeoutMs: this.#importTimeoutMs,
    });
    asset.imported.set(file.path, { id: file.id, scene, files: dependencies });
    return scene;
  }

  async #refreshImports(asset: OpenAsset, files: AssetFiles): Promise<void> {
    for (const file of [files.model, ...files.members.values()]) {
      const cached = asset.imported.get(file.path);
      if (!cached || cached.id !== file.id) continue;
      const current = await cached.files.refresh(file.path, asset.readRoot);
      if (current.identity !== cached.files.identity) asset.imported.delete(file.path);
      else cached.files = current;
    }
  }

  #versionWithDependencies(asset: OpenAsset, files: AssetFiles): string {
    return versionWithDependencies(files, (path) => asset.imported.get(path));
  }

  #watchImportedFiles(asset: OpenAsset, files: AssetFiles): void {
    const imported = [files.model, ...files.members.values()].flatMap((file) => {
      const cached = asset.imported.get(file.path);
      return cached?.id === file.id ? [...cached.files.watch] : [];
    });
    this.#watchComposition(asset, [...files.watch, ...imported]);
  }

  #failed(asset: OpenAsset, error: unknown): void {
    if (asset.ending) return;
    asset.status = "failed";
    asset.error = error instanceof Error ? error.message : String(error);
    this.registry.emit("asset.updated", { asset: asset.summary });
  }

  /** A free screenshot path for the comment, refusing a review folder reached through a link. */
  async #screenshotSlot(asset: OpenAsset, commentId: string): Promise<{ relative: string; path: string }> {
    const folder = asset.location.folder;
    let relative = `screenshots/${commentId}.png`;
    for (let copy = 2; await this.#platform.exists(joinPath(folder, relative)); copy++) {
      relative = `screenshots/${commentId}-${copy}.png`;
    }
    const path = joinPath(folder, relative);
    await checkReviewPath(this.#platform, asset.location, path);
    return { relative, path };
  }

  #screenshotWrite(
    slot: { path: string } | null,
    png: Uint8Array | null | undefined,
  ): Pick<ReviewChange<unknown>, "prepare" | "rollback"> {
    if (!slot || !png) return {};
    return {
      prepare: (files) => files.write(slot.path, png),
      rollback: (files) => files.remove(slot.path),
    };
  }

  /**
   * Runs a composition command after the asset's earlier composition edits and undo steps, and before later ones, so
   * each checks its input against the version the edit before it loaded.
   */
  #inCompositionLine<Result>(asset: OpenAsset, task: () => Promise<Result>): Promise<Result> {
    return asset.compositionEdits.run(async () => {
      if (asset.closing) throw new ArcueError("conflict", `${asset.name} is closing.`);
      return task();
    });
  }

  /**
   * Changes the asset's composition file, creating it in the review folder on the first change, records the change in
   * the asset's undo history and reloads the asset. It works on the file as it is on disk, and never overwrites a file
   * it cannot read. Call it inside `#inCompositionLine`.
   */
  async #editComposition(
    asset: OpenAsset,
    change: (composition: CompositionFile, same: (path: string) => (written: string) => boolean) => CompositionFile,
  ): Promise<{ path: string }> {
    const path = asset.compositionPath;
    const folder = dirname(asset.path);
    const changed = await asset.session.run<boolean>(async () => {
      await this.#checkCompositionPath(asset);
      const found = await readComposition(this.#platform, path, "conflict");
      const current: CompositionFile = found?.composition ?? { version: COMPOSITION_VERSION };
      const same = (target: string) => (written: string) => joinPath(folder, written) === target;
      const text = serializeComposition(change(current, same));
      if (text === serializeComposition(current)) return { next: null, result: false };
      return {
        next: null,
        result: true,
        edit: { kind: "composition", path, before: found?.text ?? null, after: text },
        prepare: (files) => this.#writeComposition(files, asset, path, text),
      };
    });
    if (changed) await this.#load(asset).catch(() => undefined);
    return { path };
  }

  /** Refuses a composition file reached through a link, as opening refuses a review folder reached through one. */
  async #checkCompositionPath(asset: OpenAsset): Promise<void> {
    await checkReviewPath(this.#platform, asset.location, asset.compositionPath);
  }

  /**
   * Puts back the composition file's text from one side of an edit, or removes the file where it did not exist. It
   * writes only when the file still holds the other side's text, so a change made since then is never lost.
   */
  async #restoreComposition(
    files: ReviewFiles,
    asset: OpenAsset,
    edit: CompositionEdit,
    direction: "undo" | "redo",
  ): Promise<void> {
    const expected = direction === "undo" ? edit.after : edit.before;
    const restored = direction === "undo" ? edit.before : edit.after;
    await this.#checkCompositionPath(asset);
    const stat = await this.#platform.stat(edit.path);
    if (stat !== null && stat.kind !== "file") {
      throw new ArcueError("conflict", `${edit.path} is not a plain file.`);
    }
    const current = stat === null ? null : await this.#platform.readText(edit.path);
    if (current !== expected) {
      throw new ArcueError("conflict", `${basename(edit.path)} changed since then, so it was left as it is.`);
    }
    await this.#writeComposition(files, asset, edit.path, restored);
  }

  async #writeComposition(files: ReviewFiles, asset: OpenAsset, path: string, text: string | null): Promise<void> {
    const at = this.#platform.clock.now();
    if (text === null) await files.remove(path);
    else await files.write(path, text);
    asset.ownComposition = { id: text === null ? null : versionIdOf(encoder.encode(text)), at };
  }

  /** A path a composition command names: absolute, or relative to the model's folder. */
  #resolveCompositionPath(asset: OpenAsset, file: string): string {
    const slashed = file.replaceAll("\\", "/");
    return /^(?:[A-Za-z]:)?\//.test(slashed) ? normalizePath(slashed) : joinPath(dirname(asset.path), slashed);
  }

  /**
   * A file to add to the composition: inside the asset's workspace, reached without symbolic links, and an existing
   * file of one of the `extensions`. Returns its path and how the composition file writes it.
   */
  async #newCompositionFile(
    asset: OpenAsset,
    file: string,
    extensions: readonly string[],
  ): Promise<{ path: string; written: string }> {
    const path = this.#resolveCompositionPath(asset, file);
    const name = basename(path);
    const written = relativePath(dirname(asset.path), path);
    if (written === null || pathInside(asset.readRoot, path) === null) {
      throw new ArcueError("invalid-input", `${name} is outside the asset's workspace.`);
    }
    if (!hasExtension(path, extensions)) {
      throw new ArcueError("invalid-input", `${name} is not one of ${extensions.join(", ")}.`);
    }
    if (!(await insideWithoutLinks(this.#platform, asset.readRoot, path))) {
      throw new ArcueError("invalid-input", `${name} is reached through a symbolic link.`);
    }
    if ((await this.#platform.stat(path))?.kind !== "file") {
      throw new ArcueError("not-found", `${path} does not exist.`);
    }
    return { path, written };
  }

  #addCompositionFile(args: CommandArgs<"composition.addFile">): Promise<CommandOutput<"composition.addFile">> {
    const asset = this.#asset(args.assetId);
    return this.#inCompositionLine(asset, async () => {
      const { path, written } = await this.#newCompositionFile(asset, args.file, MODEL_EXTENSIONS);
      if (path === asset.path) throw new ArcueError("invalid-input", `${asset.name} is the model itself.`);
      const bone = args.bone;
      const model = asset.imported.get(asset.path)?.scene;
      if (bone !== undefined && model && !model.nodes.some((node) => node.name === bone || node.path === bone)) {
        throw new ArcueError("invalid-input", `${asset.name} has no bone "${bone}".`);
      }
      const role = args.role ?? (await this.#rolesOf(asset, path)).role;
      const result = await this.#editComposition(asset, (composition, same) =>
        withMember(composition, { file: written, role, node: args.node, bone }, same(path)),
      );
      return { ...result, role };
    });
  }

  #compositionFileRoles(args: QueryArgs<"composition.fileRoles">): Promise<QueryOutput<"composition.fileRoles">> {
    const asset = this.#asset(args.assetId);
    return this.#inCompositionLine(asset, async () => {
      const { path } = await this.#newCompositionFile(asset, args.file, MODEL_EXTENSIONS);
      if (path === asset.path) throw new ArcueError("invalid-input", `${asset.name} is the model itself.`);
      const earlier = asset.asked;
      if (earlier !== null && earlier !== path && earlier !== asset.path) {
        await asset.loads.run(async () => {
          if (!asset.loadedFiles.has(earlier)) asset.imported.delete(earlier);
        });
      }
      asset.asked = path;
      return this.#rolesOf(asset, path);
    });
  }

  /** How a file joins the view when the caller names no role, and the roles a caller may name for it. */
  async #rolesOf(asset: OpenAsset, path: string): Promise<{ role: FileRole; roles: FileRole[] }> {
    const bytes = await this.#platform.readFile(path);
    const scene = await this.#importFile(asset, {
      path,
      label: basename(path),
      bytes,
      id: versionIdOf(bytes),
      problem: null,
    });
    const model = asset.imported.get(asset.path)?.scene ?? asset.scene ?? { nodes: [], meshes: [], parts: [] };
    const roles = memberRoles({
      meshes: scene.meshes.length,
      clips: scene.clips.length,
      keysModelBones: keysModelBones(scene, model),
      animatesModel: animatesModel(scene, model),
    });
    if (roles === null) throw new ArcueError("invalid-input", `${basename(path)} has no meshes or clips.`);
    return roles;
  }

  #removeCompositionFile(args: CommandArgs<"composition.removeFile">): Promise<{ path: string }> {
    const asset = this.#asset(args.assetId);
    const path = this.#resolveCompositionPath(asset, args.file);
    const label = relativePath(dirname(asset.path), path);
    return this.#inCompositionLine(asset, () =>
      this.#editComposition(asset, (composition, same) => {
        if (!listsMember(composition, same(path))) {
          if (dirname(path) === dirname(asset.path) && isConventionAnimation(asset.path, basename(path))) {
            throw new ArcueError(
              "invalid-input",
              `${basename(path)} joins by its name. Rename or move it to take it out of the view.`,
            );
          }
          throw new ArcueError("not-found", `${args.file} is not in the composition.`);
        }
        return withoutMember(composition, same(path), (id) => label !== null && splitMemberPath(id).file === label);
      }),
    );
  }

  /**
   * Moves an added file's attached entries onto a bone of the model, written by its name when the name finds it, or
   * off their bone, in one edit. `nodes` picks the entries whose node names one of those nodes of the file.
   */
  #attachCompositionFile(args: CommandArgs<"composition.attachFile">): Promise<{ path: string }> {
    const asset = this.#asset(args.assetId);
    return this.#inCompositionLine(asset, () => {
      const path = this.#resolveCompositionPath(asset, args.file);
      const model = asset.imported.get(asset.path)?.scene;
      let bone: string | undefined;
      if (args.bone !== null) {
        bone = model ? boneReference(model.nodes, args.bone) : args.bone;
        if (bone === undefined) throw new ArcueError("invalid-input", `${asset.name} has no bone "${args.bone}".`);
      }
      const member = asset.imported.get(path)?.scene;
      const sameNode = (wanted: string, written: string | undefined): boolean => {
        if (written === undefined) return false;
        if (written === wanted) return true;
        if (!member) return false;
        const index = findNode(member.nodes, written, false);
        return index !== null && index === findNode(member.nodes, wanted, false);
      };
      const wanted = args.nodes;
      const picked = (written: string | undefined): boolean =>
        wanted === undefined || wanted.some((node) => sameNode(node, written));
      return this.#editComposition(asset, (composition, same) => {
        const entries = (composition.attach ?? []).filter((entry) => same(path)(entry.file));
        if (entries.length === 0 && (composition.animations ?? []).some(same(path))) {
          throw new ArcueError("invalid-input", `${args.file} is an animation file, so it has nothing to attach.`);
        }
        const lost = (wanted ?? []).find((node) => !entries.some((entry) => sameNode(node, entry.node)));
        if (lost !== undefined) {
          throw new ArcueError("not-found", `Node ${lost} of ${args.file} is not attached or set in the composition.`);
        }
        const moved = withAttachBone(composition, same(path), picked, bone);
        if (moved) return moved;
        throw new ArcueError("not-found", `${args.file} is not attached or set in the composition.`);
      });
    });
  }

  #setMaterialTexture(args: CommandArgs<"material.setTexture">): Promise<{ path: string }> {
    const asset = this.#asset(args.assetId);
    return this.#inCompositionLine(asset, async () => {
      if (!asset.loaded().scene.materials.some((material) => material.name === args.material)) {
        throw new ArcueError("not-found", `${asset.name} has no material "${args.material}".`);
      }
      const written =
        args.file === null ? null : (await this.#newCompositionFile(asset, args.file, readableImageExtensions)).written;
      return this.#editComposition(asset, (composition) => withTexture(composition, args.material, args.slot, written));
    });
  }

  #createComment(
    args: CommandArgs<"comment.create">,
    author: Author | undefined,
  ): Promise<CommandOutput<"comment.create">> {
    const asset = this.#asset(args.assetId);
    return asset.session.run(async (review) => {
      const { scene, version } = asset.pickedOn(args.version);
      const time = resolveTime(scene, args.time);
      const entry = args.target ? checkTarget(scene, args.target) : null;
      const id = this.#newCommentId();
      const slot = args.screenshot ? await this.#screenshotSlot(asset, id) : null;
      const now = this.#now();
      const comment: Comment = {
        id,
        text: args.text,
        status: "draft",
        createdAt: now,
        updatedAt: now,
        madeOnVersion: version,
        time,
        target: args.target,
        anchorVersion: version,
        anchorRestPositions: entry ? anchorRestPositions(entry.mesh, args.target) : [],
        camera: args.camera,
        context: { ...args.context, screenshot: slot?.relative ?? null },
        anchorState: "exact",
        followUps: [],
        rounds: [],
        reopenedFrom: null,
      };
      const parts = storedPartView(scene, args.parts);
      if (parts) comment.parts = parts;
      const ghosts = slot ? storedGhosts(scene, time, args.ghosts) : undefined;
      if (ghosts) comment.ghosts = ghosts;
      if (author) comment.author = author;
      const next: ReviewFile = { ...review, comments: [...review.comments, comment], queue: [...review.queue, id] };
      return {
        next,
        result: { commentId: id },
        edit: editBetween(review, next, { comments: [id] }),
        ...this.#screenshotWrite(slot, args.screenshot),
      };
    });
  }

  #updateComment(args: CommandArgs<"comment.update">): Promise<void> {
    const asset = this.#asset(args.assetId);
    return asset.session.run(async (review) => {
      const comment = findComment(review, args.commentId);
      if (comment.status !== "draft") {
        throw new ArcueError("conflict", `${comment.id} was sent; reopen it with a follow-up instead.`);
      }
      const updated: Comment = { ...comment, updatedAt: this.#now() };
      if (args.text !== undefined) {
        const pending = comment.reopenedFrom === null ? undefined : comment.followUps.at(-1);
        if (pending) updated.followUps = [...comment.followUps.slice(0, -1), { ...pending, text: args.text }];
        else updated.text = args.text;
      }
      if (args.camera !== undefined) updated.camera = args.camera;
      if (args.time !== undefined || args.target !== undefined) {
        if (args.version === undefined)
          throw new ArcueError("invalid-input", "A new time or target needs its version.");
        const { scene, version } = asset.pickedOn(args.version);
        if (args.time !== undefined) updated.time = resolveTime(scene, args.time);
        if (args.target !== undefined) {
          const entry = args.target ? checkTarget(scene, args.target) : null;
          updated.target = args.target;
          updated.anchorVersion = version;
          updated.anchorRestPositions = entry ? anchorRestPositions(entry.mesh, args.target) : [];
          updated.anchorState = "exact";
        }
      }
      if (args.parts !== undefined) {
        const parts = storedPartView(asset.loaded().scene, args.parts);
        if (parts) updated.parts = parts;
        else delete updated.parts;
      }
      const slot = args.screenshot ? await this.#screenshotSlot(asset, comment.id) : null;
      const screenshot = args.screenshot === undefined ? comment.context.screenshot : (slot?.relative ?? null);
      updated.context = { ...(args.context ?? comment.context), screenshot };
      if (args.screenshot !== undefined) {
        const ghosts = slot ? storedGhosts(asset.loaded().scene, updated.time, args.ghosts) : undefined;
        if (ghosts) updated.ghosts = ghosts;
        else delete updated.ghosts;
      }
      const next = replaceComment(review, updated);
      return {
        next,
        result: undefined,
        edit: editBetween(review, next, { comments: [comment.id] }),
        ...this.#screenshotWrite(slot, args.screenshot),
      };
    });
  }

  /** Deletes a draft. A reopened draft loses only its pending follow-up and returns to the status it had. */
  #deleteComment(args: CommandArgs<"comment.delete">): Promise<void> {
    const asset = this.#asset(args.assetId);
    return asset.session.run((review) => {
      const comment = findComment(review, args.commentId);
      if (comment.status !== "draft") throw new ArcueError("conflict", "Only draft comments can be deleted.");
      const queue = review.queue.filter((id) => id !== comment.id);
      const next: ReviewFile =
        comment.reopenedFrom === null
          ? { ...review, queue, comments: review.comments.filter((entry) => entry.id !== comment.id) }
          : {
              ...replaceComment(review, {
                ...comment,
                status: comment.reopenedFrom,
                reopenedFrom: null,
                followUps: comment.followUps.slice(0, -1),
                updatedAt: this.#now(),
              }),
              queue,
            };
      return { next, result: undefined, edit: editBetween(review, next, { comments: [comment.id] }) };
    });
  }

  #resolveComment(args: CommandArgs<"comment.resolve">): Promise<void> {
    const asset = this.#asset(args.assetId);
    return asset.session.run((review) => {
      const comment = findComment(review, args.commentId);
      if (comment.status !== "sent") throw new ArcueError("conflict", "Only sent comments can be resolved.");
      const next = replaceComment(review, { ...comment, status: "resolved", updatedAt: this.#now() });
      return { next, result: undefined, edit: editBetween(review, next, { comments: [comment.id] }) };
    });
  }

  #reopenComment(args: CommandArgs<"comment.reopen">, author: Author | undefined): Promise<void> {
    const asset = this.#asset(args.assetId);
    return asset.session.run((review) => {
      const comment = findComment(review, args.commentId);
      const afterRound = comment.rounds.at(-1);
      if (comment.status === "draft" || afterRound === undefined) {
        throw new ArcueError("conflict", "Only sent or resolved comments can be reopened.");
      }
      const now = this.#now();
      const reopened = replaceComment(review, {
        ...comment,
        status: "draft",
        reopenedFrom: comment.status,
        updatedAt: now,
        followUps: [
          ...comment.followUps,
          { text: args.text, createdAt: now, afterRound, ...(author ? { author } : {}) },
        ],
      });
      const next = { ...reopened, queue: [...reopened.queue, comment.id] };
      return { next, result: undefined, edit: editBetween(review, next, { comments: [comment.id] }) };
    });
  }

  /** The import warnings of the version on screen; none before the first version loads. */
  #warnings(asset: OpenAsset, review: ReviewFile = asset.session.review): AssetWarning[] {
    const listed = asset.scene ? listWarnings(asset.scene, review, asset.path) : [];
    return asset.missing ? [modelNotFound(review, asset.path), ...listed] : listed;
  }

  /** Dismisses the listed warnings, or every warning not dismissed yet for null, as one undoable edit. */
  #dismissWarnings(assetId: string, ids: readonly string[] | null): Promise<void> {
    const asset = this.#asset(assetId);
    return asset.session.run((review) => {
      const warnings = this.#warnings(asset, review);
      const chosen =
        ids === null
          ? warnings.filter((warning) => !warning.dismissed).map((warning) => warning.id)
          : ids.map((id) => findWarning(warnings, id).id);
      const current = review.dismissedWarnings ?? [];
      const added = chosen.filter((id) => !current.includes(id));
      if (added.length === 0) return { next: null, result: undefined };
      const next = withDismissedWarnings(review, [...current, ...added]);
      return { next, result: undefined, edit: editBetween(review, next, { warnings: added }) };
    });
  }

  /**
   * Adds a draft about an import warning, without a surface target, from the view the window last reported. A clip's
   * warning is made at the clip's first frame. While a draft made from the warning is queued, returns that draft.
   */
  #createFromWarning(
    args: CommandArgs<"comment.createFromWarning">,
    author: Author | undefined,
  ): Promise<CommandOutput<"comment.createFromWarning">> {
    const asset = this.#asset(args.assetId);
    return asset.session.run((review) => {
      const { scene, version } = asset.loaded();
      const warning = findWarning(this.#warnings(asset, review), args.warningId);
      const queued = review.comments.find((comment) => comment.id === warning.commentId && comment.status === "draft");
      if (queued) return { next: null, result: { commentId: queued.id } };
      const id = this.#newCommentId();
      const now = this.#now();
      const clipName = warningClip(warning);
      const clip = clipName === null ? null : findClip(scene, clipName);
      const comment: Comment = {
        id,
        text: warning.message,
        status: "draft",
        createdAt: now,
        updatedAt: now,
        madeOnVersion: version,
        time: clip ? { kind: "frame", clip: clip.name, clipDisplayName: clip.displayName, frame: 0 } : { kind: "none" },
        target: null,
        anchorVersion: version,
        anchorRestPositions: [],
        camera: asset.viewState?.camera ?? frontCamera(scene),
        context: { vertexCount: 0, bones: [], centroid: null, joints: [], viewLabel: "", screenshot: null },
        anchorState: "exact",
        followUps: [],
        rounds: [],
        reopenedFrom: null,
        warning: commentWarning(warning),
      };
      if (author) comment.author = author;
      const next: ReviewFile = { ...review, comments: [...review.comments, comment], queue: [...review.queue, id] };
      return { next, result: { commentId: id }, edit: editBetween(review, next, { comments: [id] }) };
    });
  }

  /**
   * Steps the asset's history back or forward. It runs in line with composition edits, so a composition step and an
   * edit never interleave, and reloads the asset after a composition step. A composition step whose file changed since
   * then rejects with conflict and leaves the history, so the next step reaches the edits behind it.
   */
  #undo(assetId: string, direction: "undo" | "redo"): Promise<{ changed: boolean }> {
    const asset = this.#asset(assetId);
    const history = asset.session.history;
    return asset.compositionEdits.run(async () => {
      const step = await asset.session.run<{ changed: boolean; reload: boolean }>((review) => {
        const edit = direction === "undo" ? history.peekUndo() : history.peekRedo();
        if (!edit) return { next: null, result: { changed: false, reload: false } };
        const apply = () => (direction === "undo" ? history.undone() : history.redone());
        if (edit.kind === "composition") {
          return {
            next: null,
            result: { changed: true, reload: true },
            prepare: async (files) => {
              try {
                await this.#restoreComposition(files, asset, edit, direction);
              } catch (error) {
                if (error instanceof ArcueError && error.code === "conflict") history.drop(direction);
                throw error;
              }
            },
            apply,
          };
        }
        return {
          next: applySnapshot(review, direction === "undo" ? edit.before : edit.after),
          result: { changed: true, reload: false },
          apply,
        };
      });
      if (step.reload) await this.#load(asset).catch(() => undefined);
      return { changed: step.changed };
    });
  }

  async #copyRound(
    assetId: string,
    clipboard: boolean,
    author: Author | undefined,
  ): Promise<CommandOutput<"round.copy">> {
    const asset = this.#asset(assetId);
    const { round, prompt } = await this.#saveRound(asset, author);
    let copiedToClipboard = false;
    if (clipboard) {
      try {
        await this.#platform.writeClipboard(prompt);
        copiedToClipboard = true;
      } catch {
        copiedToClipboard = false;
      }
    }
    this.registry.emit("round.copied", { assetId: asset.id, round });
    return { round, prompt, copiedToClipboard };
  }

  /**
   * Saves the queued comments as the next round, with its screenshots, `round.json` and `prompt.md`. With `orNone`, null
   * when none are queued, which otherwise throws.
   */
  async #saveRound(asset: OpenAsset, author: Author | undefined): Promise<SentRound>;
  async #saveRound(asset: OpenAsset, author: Author | undefined, orNone: true): Promise<SentRound | null>;
  async #saveRound(asset: OpenAsset, author: Author | undefined, orNone = false): Promise<SentRound | null> {
    const reviewFolder = asset.location.folder;
    await this.#settings.reload();
    return asset.session.run(async (review): Promise<ReviewChange<SentRound | null>> => {
      if (review.queue.length === 0 && orNone) return { next: null, result: null };
      const { scene, version } = asset.loaded();
      if (review.queue.length === 0) throw new ArcueError("conflict", "The queue has no comments to copy.");
      const folderOf = (number: number) => roundFolder(reviewFolder, number);
      let round = Math.max(0, ...review.rounds.map((entry) => entry.number)) + 1;
      while (await this.#platform.exists(folderOf(round))) round++;
      const folder = folderOf(round);
      await checkReviewPath(this.#platform, asset.location, joinPath(folder, "round.json"));

      const screenshots = new Map<string, Uint8Array>();
      const queued: Comment[] = [];
      for (const id of review.queue) {
        const comment = findComment(review, id);
        const bytes = await readScreenshot(this.#platform, reviewFolder, id, comment.context.screenshot);
        if (bytes) screenshots.set(id, bytes);
        queued.push(bytes ? comment : { ...comment, context: { ...comment.context, screenshot: null } });
      }
      const convention = this.#settings.current.coordinates;
      const data = buildRoundData({ round, review, version, scene, comments: queued, convention });
      const fileModifiedAt = review.versions.find((entry) => entry.id === version)?.fileModifiedAt;
      const prompt = renderPrompt({
        data,
        assetPath: asset.path,
        roundFolder: folder,
        exportedAt: fileModifiedAt ? this.#formatClockTime(Date.parse(fileModifiedAt)) : "at an unknown time",
        partNames: new Map(scene.parts.map((part) => [part.id, part.name])),
      });

      const now = this.#now();
      const sent = new Set(review.queue);
      const comments = review.comments.map((comment): Comment => {
        if (!sent.has(comment.id)) return comment;
        return {
          ...comment,
          status: "sent",
          reopenedFrom: null,
          updatedAt: now,
          rounds: [...comment.rounds, round],
          context: {
            ...comment.context,
            screenshot: screenshots.has(comment.id) ? `rounds/round-${round}/${comment.id}.png` : null,
          },
        };
      });
      const summary: RoundSummary = { number: round, createdAt: now, version, comments: [...review.queue] };
      if (author) summary.author = author;
      const next: ReviewFile = { ...review, comments, queue: [], rounds: [...review.rounds, summary] };
      const images = [...screenshots.keys()].map((id) => joinPath(folder, `${id}.png`));
      return {
        next,
        result: { round, prompt, comments: [...review.queue], images },
        clearHistory: true,
        prepare: async (files) => {
          for (const [id, bytes] of screenshots) await files.write(joinPath(folder, `${id}.png`), bytes);
          await files.write(joinPath(folder, "round.json"), `${JSON.stringify(data, null, 2)}\n`);
          await files.write(joinPath(folder, "prompt.md"), prompt);
        },
        rollback: (files) => files.remove(folder),
        afterSave: (files) =>
          this.#removeUnusedScreenshots(files, asset, next).catch((error: unknown) => this.#onError(error)),
      };
    });
  }

  /**
   * Removes unsent screenshots that no comment of the saved review uses and undo cannot bring back, and only files named
   * like screenshots. Runs inside the round's save, under the reviews lock, so no core can be saving a screenshot
   * meanwhile and nothing another core can undo still refers to one.
   */
  async #removeUnusedScreenshots(files: ReviewFiles, asset: OpenAsset, review: ReviewFile): Promise<void> {
    const folder = joinPath(asset.location.folder, "screenshots");
    await checkReviewPath(this.#platform, asset.location, folder);
    const stat = await this.#platform.stat(folder);
    if (stat?.kind !== "directory" || !(await insideWithoutLinks(this.#platform, asset.location.folder, folder)))
      return;
    const kept = asset.session.history.screenshots();
    for (const comment of review.comments) if (comment.context.screenshot) kept.add(comment.context.screenshot);
    for (const entry of await this.#platform.list(folder)) {
      if (entry.kind !== "file" || !UNSENT_SCREENSHOT_NAME.test(entry.name)) continue;
      if (!kept.has(`screenshots/${entry.name}`)) await files.remove(joinPath(folder, entry.name));
    }
  }
}

function hasCode(error: unknown, code: ArcueError["code"]): boolean {
  return error instanceof ArcueError && error.code === code;
}

function shownAs(place: Place): Shown {
  if (place.window === null) return "held";
  return place.view === null ? "window" : "view";
}

function showAt({ clip, frame }: ShowAt): ShowAt {
  return { ...(clip !== undefined ? { clip } : {}), ...(frame !== undefined ? { frame } : {}) };
}

function openElsewhere(name: string, view: string | null): string {
  return view === null
    ? `${name} is open in a window outside agent sessions' views.`
    : `${name} is open in another agent session's view, "${view}".`;
}

/** A file name's extension in lowercase, such as ".fbx". */
function extensionOf(name: string): string {
  return name.slice(name.lastIndexOf(".")).toLowerCase();
}

/** Characters a file name can't hold on Windows, which Arcue refuses everywhere so a repository works on every system. */
const FORBIDDEN_NAME_CHARACTERS = /[<>:"/\\|?*]/;
/** Names Windows keeps for devices, with any extension. */
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;
/** The longest file name most file systems take, 255 bytes of UTF-8, less the room a Unity `.meta` file needs. */
const MAX_NAME_BYTES = 250;

/**
 * Refuses a new name for the model `current` that is no plain file name on every system, changes its extension, or
 * only its case.
 */
function checkFileName(name: string, current: string): void {
  if (FORBIDDEN_NAME_CHARACTERS.test(name) || [...name].some((character) => character < " ")) {
    throw new ArcueError("invalid-input", "A file name can't contain < > : \" / \\ | ? * or control characters.");
  }
  if (DEVICE_NAME.test(name)) throw new ArcueError("invalid-input", `Windows keeps ${name} for a device.`);
  if (new TextEncoder().encode(name).length > MAX_NAME_BYTES) {
    throw new ArcueError("invalid-input", "That name is too long.");
  }
  const extension = extensionOf(current);
  if (extensionOf(name) !== extension) throw new ArcueError("invalid-input", `Keep the ${extension} extension.`);
  if (name.slice(0, -extension.length).trim() === "") {
    throw new ArcueError("invalid-input", `Give the file a name before ${extension}.`);
  }
  if (name !== current && name.toLowerCase() === current.toLowerCase()) {
    throw new ArcueError("invalid-input", `${name} differs from ${current} only in case, which Arcue can't rename.`);
  }
}

/** Undoes a step after `error` and rethrows it, saying what is left where when the undo fails too. */
async function undoAfter(error: unknown, undo: () => Promise<void>, left: string): Promise<never> {
  try {
    await undo();
  } catch (undoError) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ArcueError(hasCode(error, "timeout") ? "timeout" : "conflict", `${message} ${left}`, {
      cause: undoError,
    });
  }
  throw error;
}

/** The matches worth offering, best first: reviews that hold comments, rounds or dismissed warnings. */
function offered(matches: Parameters<typeof rankCandidates>[0]): ReviewCandidate[] {
  return rankCandidates(matches.filter(({ earlier }) => !isUntouched(earlier.review)));
}

function replaceComment(review: ReviewFile, updated: Comment): ReviewFile {
  return { ...review, comments: review.comments.map((comment) => (comment.id === updated.id ? updated : comment)) };
}

/**
 * Whether a comment another Arcue saved moves onto the version on screen. Nothing moves onto a version the review does
 * not record. A comment moves from any version recorded before that one, and from a later one read from other bytes of
 * the model or of a model file of its composition, as after the files went back to earlier bytes. It stays on a later
 * version read from the same bytes, as when the other Arcue read a texture this one has not read again yet, or another
 * build read the same bytes into other meshes or could not parse a file of the composition, so two Arcues never move
 * comments to and fro.
 */
function movesOnto(comment: Comment, version: string, versions: readonly AssetVersion[]): boolean {
  if (comment.anchorVersion === version) return false;
  const shown = versions.findIndex((entry) => entry.id === version);
  const anchored = versions.findIndex((entry) => entry.id === comment.anchorVersion);
  const onScreen = versions[shown];
  const anchoredOn = versions[anchored];
  if (onScreen === undefined) return false;
  if (anchoredOn === undefined || anchored < shown) return true;
  return !sameMeshBytes(anchoredOn, onScreen);
}

/**
 * Whether two versions were read from the same bytes of the model and of each model file of the composition that both
 * record the full hash of. Textures change no mesh, and a file only one of them records does not count, since another
 * build may read the composition another way.
 */
function sameMeshBytes(a: AssetVersion, b: AssetVersion): boolean {
  if (a.hash !== b.hash || a.size !== b.size) return false;
  const read = new Map((b.files ?? []).map((entry) => [entry.file, entry]));
  return (a.files ?? []).every((entry) => {
    const other = read.get(entry.file);
    if (!hasExtension(entry.file, MODEL_EXTENSIONS) || entry.hash === undefined || other?.hash === undefined) {
      return true;
    }
    return entry.hash === other.hash && entry.size === other.size;
  });
}

/**
 * The versions with the record added, or with the file identity filled in when an older build recorded the same
 * version without it.
 */
function withVersion(versions: readonly AssetVersion[], record: AssetVersion): AssetVersion[] {
  const known = versions.find((version) => version.id === record.id);
  if (!known) return [...versions, record];
  if (known.hash !== undefined) return [...versions];
  const filled: AssetVersion = { ...known, hash: record.hash, size: record.size };
  if (record.files) filled.files = record.files;
  return versions.map((version) => (version === known ? filled : version));
}

/** How a composition names a model bone: by its name when the name finds it, else by its path. */
function boneReference(nodes: readonly SceneNode[], given: string): string | undefined {
  const index = findNode(nodes, given, true);
  const node = index === null ? undefined : nodes[index];
  if (!node) return undefined;
  return findNode(nodes, node.name, true) === index ? node.name : node.path;
}

function sameStat(a: FileStat | null, b: FileStat | null): boolean {
  if (a === null || b === null) return a === b;
  return a.kind === b.kind && a.size === b.size && a.modifiedMs === b.modifiedMs;
}

function assetIdOf(args: unknown): string {
  const assetId = typeof args === "object" && args !== null && "assetId" in args ? args.assetId : undefined;
  if (typeof assetId !== "string") throw new ArcueError("invalid-input", "The command needs an assetId.");
  return assetId;
}

function buffersIn(value: unknown): ArrayBuffer[] {
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap((entry) =>
    entry instanceof Uint8Array && entry.buffer instanceof ArrayBuffer ? [entry.buffer] : [],
  );
}

function localClockTime(epochMs: number): string {
  const date = new Date(epochMs);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Whether the agent's plan ran out of usage until a time still to come, or until a time it didn't say. */
function usedUp(status: AgentStatus, now: number): boolean {
  const until = (resetsAt: number | null) => resetsAt === null || resetsAt > now;
  if (status.problem?.code === "limit" && until(status.problem.resetsAt)) return true;
  return status.usage?.windows.some((window) => window.usedPercent >= 100 && until(window.resetsAt)) ?? false;
}

/**
 * Where the agent stands once it runs: started again after it gave up, and downloaded when missing or outdated. Once
 * `stop` aborts, it goes no further.
 */
async function readied(provider: AgentProvider, stop?: AbortSignal): Promise<AgentStatus> {
  let status = await provider.check();
  if (stop?.aborted) return status;
  if (status.state === "failed") status = await provider.restart();
  if (stop?.aborted) return status;
  if ((status.state === "missing" || status.state === "outdated") && status.installable) {
    status = await provider.install();
  }
  return status;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What a dropped message was, in a few words, without its content. */
function describeUnreadable(message: unknown): string {
  if (message === null || typeof message !== "object") return String(message);
  return `an object with ${Object.keys(message).slice(0, 8).join(", ") || "no keys"}`;
}
