import type {
  AgentProviderId,
  AgentStatus,
  ChatAnswer,
  ChatChange,
  ChatItem,
  ChatModel,
  ChatState,
  ComparisonStart,
  CoreClient,
} from "@arcue/protocol";
import { isAgentPage } from "../agents";
import type { SessionState } from "./asset-session";
import { type Readable, Store } from "./observable";

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Applies the core's changes to a chat in order. Items that did not change keep their identity, so they skip a render. */
export function applyChatChanges(state: ChatState, changes: readonly ChatChange[]): ChatState {
  let next = state;
  let items: ChatItem[] | null = null;
  const editable = () => {
    items ??= [...next.items];
    return items;
  };
  for (const change of changes) {
    switch (change.type) {
      case "reset":
        next = change.state;
        items = null;
        break;
      case "item": {
        const list = editable();
        const index = list.findIndex((item) => item.id === change.item.id);
        if (index >= 0) list[index] = change.item;
        else list.push(change.item);
        break;
      }
      case "append": {
        const list = editable();
        const index = list.findIndex((item) => item.id === change.itemId);
        const item = list[index];
        if (item?.kind === "agent") list[index] = { ...item, text: item.text + change.text };
        else if (index < 0) list.push({ kind: "agent", id: change.itemId, text: change.text });
        break;
      }
      case "state": {
        const { type: _type, ...rest } = change;
        next = { ...next, ...rest };
        break;
      }
      case "title":
        next = { ...next, title: change.title };
        break;
    }
  }
  return items ? { ...next, items } : next;
}

interface ChatBatch {
  version: number;
  changes: readonly ChatChange[];
}

/** Applies one `chat.changed` event, unless the state already holds it. */
function applyBatch(chat: ChatState, batch: ChatBatch): ChatState {
  if (batch.version <= chat.version) return chat;
  return { ...applyChatChanges(chat, batch.changes), version: batch.version };
}

/** The chat with a model's new name and path when it is on that model; the same chat otherwise. */
function withModel(chat: ChatState, model: ChatModel): ChatState {
  const on = chat.model;
  if (on?.asset !== model.asset || (on.name === model.name && on.path === model.path)) return chat;
  return { ...chat, model };
}

/** Whether the chat shows the message as one that failed to send. */
function isFailed(chat: ChatState, itemId: string): boolean {
  const item = chat.items.find((entry) => entry.id === itemId);
  return item?.kind === "user" && item.failed !== undefined;
}

export interface AgentsState {
  /** Where each agent the core runs stands, in the core's order. Null until the core answered; empty where none run. */
  providers: AgentStatus[] | null;
  /** The sign-in address while a sign-in waits for the browser, so the person can copy it. */
  signInUrl: string | null;
  /** Whether the browser opened the sign-in page; false when it blocked the window, so the person opens it. */
  signInOpened: boolean;
  /** What the last action on an agent failed with. */
  error: string | null;
  busy: boolean;
}

/** The status of one agent, or of the first when the chat names none yet. */
export function agentStatus(state: AgentsState, provider: AgentProviderId | null): AgentStatus | null {
  const providers = state.providers ?? [];
  return providers.find((status) => status.provider === provider) ?? providers[0] ?? null;
}

/** The window's view of the agents the core runs: whether they are there, signed in, and how much plan is left. */
export class AgentsStore {
  readonly state = new Store<AgentsState>({
    providers: null,
    signInUrl: null,
    signInOpened: false,
    error: null,
    busy: false,
  });
  readonly #client: CoreClient;
  readonly #openUrl: (url: string) => boolean;
  readonly #checking = new Map<AgentProviderId, Promise<void>>();
  readonly #running = new Map<string, Promise<void>>();
  /** Counts the sign-ins each agent was asked for, so one the person stopped or started again opens no browser. */
  readonly #attempts = new Map<AgentProviderId, number>();
  #busy = 0;

  constructor(client: CoreClient, openUrl: (url: string) => boolean) {
    this.#client = client;
    this.#openUrl = openUrl;
  }

  start(): () => void {
    const stop = this.#client.subscribe("agent.changed", ({ status }) => this.#set(status));
    void this.load();
    return stop;
  }

  async load(): Promise<void> {
    try {
      const { providers } = await this.#client.query("agent.status", {});
      this.state.patch({ providers });
    } catch {
      this.state.patch({ providers: null });
    }
  }

  /**
   * Starts the agent when it is not running, as when the chat shows, so it is ready for the first message. Does nothing
   * while the agent is ready or on its way there.
   */
  check(provider: AgentProviderId): Promise<void> {
    const state = this.state.get().providers?.find((status) => status.provider === provider)?.state;
    if (state === "ready" || state === "starting" || state === "installing" || state === "signing-in") {
      return Promise.resolve();
    }
    const running = this.#checking.get(provider);
    if (running) return running;
    const check = this.#client
      .execute("agent.check", { provider })
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => this.#checking.delete(provider));
    this.#checking.set(provider, check);
    return check;
  }

  /**
   * Sets the agent up to chat: the core downloads its program when needed and takes the account it is signed in to,
   * or when signed out, returns a sign-in address, which opens in the browser. Without `signIn` it stops before a
   * sign-in, which the person then starts with a click of its own.
   */
  connect(provider: AgentProviderId, options: { signIn?: boolean } = {}): Promise<void> {
    const signIn = options.signIn ?? true;
    const attempt = this.#attempt(provider);
    return this.#run(`${signIn ? "connect" : "prepare"}:${provider}`, async () => {
      const { url } = await this.#client.execute("agent.connect", { provider, signIn });
      if (url === null || this.#attempts.get(provider) !== attempt) return;
      this.state.patch({ signInUrl: url, signInOpened: this.#open(provider, url) });
    });
  }

  #attempt(provider: AgentProviderId): number {
    const attempt = (this.#attempts.get(provider) ?? 0) + 1;
    this.#attempts.set(provider, attempt);
    return attempt;
  }

  /** Stops downloading the agent's program. */
  cancelInstall(provider: AgentProviderId): Promise<void> {
    this.#attempt(provider);
    return this.#run(`cancelInstall:${provider}`, () => this.#client.execute("agent.cancelInstall", { provider }));
  }

  /** Forgets what the last action failed with, as when the person goes back to the start. */
  clearError(): void {
    this.state.patch({ error: null });
  }

  /** Opens the waiting sign-in page again, as when the browser blocked it. */
  openSignIn(provider: AgentProviderId): void {
    const url = this.state.get().signInUrl;
    if (url !== null) this.state.patch({ signInOpened: this.#open(provider, url) });
  }

  /** Downloads the agent's program Arcue supports, as when the installed one is too old. */
  install(provider: AgentProviderId): Promise<void> {
    return this.#run(`install:${provider}`, () => this.#client.execute("agent.install", { provider }));
  }

  /** Chooses the agent's model or effort; null goes back to the default, and a field left out stays as it is. */
  configure(provider: AgentProviderId, choice: { model?: string | null; effort?: string | null }): Promise<void> {
    return this.#run(null, () => this.#client.execute("agent.configure", { provider, ...choice }));
  }

  /** Opens one of the agent's pages in the browser, such as its usage page. */
  open(provider: AgentProviderId, url: string): void {
    try {
      this.#open(provider, url);
    } catch (error) {
      this.state.patch({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  #open(provider: AgentProviderId, url: string): boolean {
    if (!isAgentPage(provider, url)) throw new Error("Arcue opens only the agent's own pages.");
    return this.#openUrl(url);
  }

  cancelSignIn(provider: AgentProviderId): Promise<void> {
    this.#attempt(provider);
    return this.#run(`cancelSignIn:${provider}`, () => this.#client.execute("agent.cancelSignIn", { provider }));
  }

  signOut(provider: AgentProviderId): Promise<void> {
    return this.#run(`signOut:${provider}`, () => this.#client.execute("agent.signOut", { provider }));
  }

  /** Starts the agent's one-time Windows sandbox setup, in which Windows asks the person to allow it. */
  setUpWindowsSandbox(provider: AgentProviderId): Promise<void> {
    const before = this.state.get().providers?.find((entry) => entry.provider === provider)?.windowsSandbox ?? null;
    this.#patchStatus(provider, { windowsSandbox: "running" });
    return this.#run(`setUpWindowsSandbox:${provider}`, async () => {
      try {
        await this.#client.execute("agent.setUpWindowsSandbox", { provider });
      } catch (error) {
        const now = this.state.get().providers?.find((entry) => entry.provider === provider)?.windowsSandbox;
        if (now === "running") this.#patchStatus(provider, { windowsSandbox: before === "needed" ? "failed" : before });
        throw error;
      }
    });
  }

  /** Goes on without the agent's Windows sandbox until Arcue starts again. */
  skipWindowsSandbox(provider: AgentProviderId): Promise<void> {
    this.#patchStatus(provider, { windowsSandbox: null });
    return this.#run(`skipWindowsSandbox:${provider}`, () =>
      this.#client.execute("agent.skipWindowsSandbox", { provider }),
    );
  }

  restart(provider: AgentProviderId): Promise<void> {
    return this.#run(`restart:${provider}`, () => this.#client.execute("agent.restart", { provider }));
  }

  /** Shows a change the core is about to report at once, so the window answers the click before the core does. */
  #patchStatus(provider: AgentProviderId, change: Partial<AgentStatus>): void {
    const status = this.state.get().providers?.find((entry) => entry.provider === provider);
    if (status) this.#set({ ...status, ...change });
  }

  #set(status: AgentStatus): void {
    const providers = this.state.get().providers ?? [];
    const known = providers.some((entry) => entry.provider === status.provider);
    const next = known
      ? providers.map((entry) => (entry.provider === status.provider ? status : entry))
      : [...providers, status];
    const signInUrl = next.some((entry) => entry.state === "signing-in") ? this.state.get().signInUrl : null;
    this.state.patch({ providers: next, signInUrl });
  }

  /**
   * Runs an action, showing the store busy meanwhile. An action with a key runs once at a time, so a button clicked
   * again before it ends acts once; a choice such as a model has none, since each one counts.
   */
  #run(key: string | null, task: () => Promise<unknown>): Promise<void> {
    const running = key === null ? undefined : this.#running.get(key);
    if (running) return running;
    this.#busy++;
    this.state.patch({ busy: true, error: null });
    const run = task().then(
      () => undefined,
      (error: unknown) => this.state.patch({ error: error instanceof Error ? error.message : String(error) }),
    );
    const done = run.finally(() => {
      if (key !== null) this.#running.delete(key);
      if (--this.#busy === 0) this.state.patch({ busy: false });
    });
    if (key !== null) this.#running.set(key, done);
    return done;
  }
}

/** How long the window waits before it asks again for a page of the conversation it failed to read. */
const EARLIER_RETRY_MS = 2_000;

/** A model a tab shows, which a message sent from the tab is about. */
export interface OpenModel {
  assetId: string;
  /** The model's permanent key, once it has one: a model no chat used yet has none. */
  key: string | null;
  path: string;
  name: string;
}

/** The model a tab shows, from its summary and its review, which names its key before the summary does. */
export function openModelOf(state: Pick<SessionState, "summary" | "review">): OpenModel {
  const { summary, review } = state;
  return {
    assetId: summary.assetId,
    key: summary.key ?? review?.asset.key ?? null,
    path: summary.path,
    name: summary.name,
  };
}

/** The models the window's tabs show, by asset id. */
export type OpenModels = Readonly<Record<string, OpenModel>>;

const NO_OPEN_MODELS = new Store<OpenModels>({});

/** A model a chat is on, by its key, and its path when the window knows it. */
export interface ChatOn {
  key: string;
  name: string;
  path: string | null;
}

/** The id of the model line the core shows before a message that moves the chat on to another model. */
export function lineIdOf(itemId: string): string {
  return `${itemId}:model`;
}

/**
 * The model the chat is on: its state's model, the model of its latest message where Arcue last saw it, whatever
 * older lines say; else its latest model line in the part the window has. Null before the chat was on any model.
 */
export function chatModelOf(chat: Pick<ChatState, "items" | "model">): ChatOn | null {
  const { model } = chat;
  if (model) return { key: model.asset, name: model.name, path: model.path };
  const line = chat.items.findLast((item) => item.kind === "model");
  return line?.kind === "model" ? { key: line.asset, name: line.name, path: null } : null;
}

/**
 * The model a new message goes on from without a line it shows: that of the latest model line before it, a failed
 * message's included. That line stands for the chat's model when it is no failed message's and no tab has its key, as
 * after a relink handed the model's key over. With no line in the part the window has, the chat's model.
 */
function lineModelOf(
  chat: Pick<ChatState, "items" | "model">,
  isOpen: (key: string) => boolean,
): { key: string; path: string | null } | null {
  const { items, model } = chat;
  const line = items.findLast((item) => item.kind === "model");
  if (line?.kind !== "model") return model ? { key: model.asset, path: model.path } : null;
  const moves = items.some(
    (item) => item.kind === "user" && item.failed !== undefined && lineIdOf(item.id) === line.id,
  );
  if (model && (line.asset === model.asset || (!moves && !isOpen(line.asset)))) {
    return { key: model.asset, path: model.path };
  }
  return { key: line.asset, path: null };
}

/** Whether a tab shows the model: by key when both have one, else by path. */
function showsModel(open: OpenModel, model: { key: string | null; path: string | null }): boolean {
  if (open.key !== null && model.key !== null) return open.key === model.key;
  return model.path !== null && model.path === open.path;
}

/** Whether a tab of the window, or the one on screen, shows the model with the key. */
function opener(shown: OpenModel | null, models: OpenModels): (key: string) => boolean {
  return (key) => shown?.key === key || Object.values(models).some((model) => model.key === key);
}

/**
 * Whether a message from the tab would move the chat on to another model, which a model line marks: its model is not
 * that of the latest line before it, a failed message's included. `models` are the window's tabs; the one on screen
 * counts without them.
 */
export function movesOn(
  chat: Pick<ChatState, "items" | "model">,
  shown: OpenModel | null,
  models: OpenModels = {},
): boolean {
  if (shown === null) return false;
  const on = lineModelOf(chat, opener(shown, models));
  return on === null || !showsModel(shown, on);
}

/**
 * The model line the conversation ends with before the person sends from a tab that shows another model than the
 * chat's: the tab's model's name, or null. A message on its way counts as sent, so the line shows after it when the tab
 * shows another model than it went with.
 */
export function pendingModelLine(
  view: Pick<ChatView, "chat" | "outgoing">,
  shown: OpenModel | null,
  models: OpenModels = {},
): string | null {
  const { chat, outgoing } = view;
  if (chat === null || chat.frozen !== null || shown === null) return null;
  const sentFrom = outgoing?.model ?? null;
  if (sentFrom !== null) {
    return sentFrom.assetId === shown.assetId || showsModel(shown, sentFrom) ? null : shown.name;
  }
  return movesOn(chat, shown, models) ? shown.name : null;
}

/** A message the person sent that the chat shows before the core does. */
export interface OutgoingMessage {
  item: Extract<ChatItem, { kind: "user" }>;
  /** When the person sent it, which the working line counts from until the core says. */
  at: number;
  /** The model on screen as it was sent; null when none was. */
  model: OpenModel | null;
  /** The name in the model line before the message until the core shows its own; null when it stays on the model. */
  line: string | null;
}

/** The part of the conversation before the chat's own items that the window read as the person scrolled up. */
export interface EarlierItems {
  /** The chat's `earlier` cursor they continue: they hold only while the chat has it. */
  from: string;
  items: ChatItem[];
  /** Where the conversation before them continues, or null at its start. */
  next: string | null;
  loading: boolean;
}

export interface ChatView {
  /** Null until the core answered. */
  chat: ChatState | null;
  earlier: EarlierItems | null;
  sending: boolean;
  /** The message on its way to the core, shown at once in the conversation until the core shows it or refuses it. */
  outgoing: OutgoingMessage | null;
  /** A message that failed to send and is being sent again, shown as sending until the core shows it again. */
  retrying: string | null;
  /** Why the last send failed, shown above the composer until the next send. */
  error: string | null;
}

export const EMPTY_CHAT_VIEW: ChatView = {
  chat: null,
  earlier: null,
  sending: false,
  outgoing: null,
  retrying: null,
  error: null,
};

/** The earlier items the window read, while they still continue the chat it shows. */
export function earlierOf(view: Pick<ChatView, "chat" | "earlier">): EarlierItems | null {
  const { chat, earlier } = view;
  return earlier !== null && chat !== null && earlier.from === chat.earlier ? earlier : null;
}

/** Whether the conversation goes on before what the window has of it. */
export function hasEarlier(view: Pick<ChatView, "chat" | "earlier">): boolean {
  if (view.chat === null) return false;
  const earlier = earlierOf(view);
  return (earlier ? earlier.next : view.chat.earlier) !== null;
}

/** A chat the core has no item of yet, as a new chat shows before its first message. */
export function newChatState(provider: AgentProviderId): ChatState {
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

/**
 * One chat as the window shows it. It asks the core for the chat only once the panel shows it, and keeps its own
 * store, so streamed text renders the chat alone and never the rest of the window.
 */
export class ChatSession {
  readonly chatId: string;
  readonly state = new Store<ChatView>(EMPTY_CHAT_VIEW);
  readonly #client: CoreClient;
  /** The models the window's tabs show, which tell whether a message moves the chat on. */
  readonly #models: Readable<OpenModels>;
  /** When a page that failed to read may be asked for again. */
  #earlierAfter = 0;
  /** Whether something showed the chat, so that it is read again after a reconnect, also when its first read failed. */
  #shown = false;
  #loading: Promise<void> | null = null;
  /** Whether the chat may have missed changes, as while the window was away from the core, so it reads itself again. */
  #stale = false;
  #pending: ChatBatch[] = [];
  /** The new names and paths of models renamed while the chat was read, by key, for the state the read returns. */
  #moved = new Map<string, ChatModel>();
  #reading = 0;
  readonly #running = new Map<string, Promise<void>>();
  readonly #answering = new Map<string, Promise<boolean>>();

  constructor(chatId: string, client: CoreClient, models: Readable<OpenModels> = NO_OPEN_MODELS) {
    this.chatId = chatId;
    this.#client = client;
    this.#models = models;
  }

  /**
   * Shows the chat as a new one without asking the core, for a chat the window just named: the core has nothing of it
   * until its first message.
   */
  showNew(provider: AgentProviderId): void {
    if (this.#loading !== null) return;
    this.#shown = true;
    this.#loading = Promise.resolve();
    this.state.patch({ chat: newChatState(provider) });
  }

  /** Reads the chat once; changes that arrive meanwhile apply after it, if the state it read does not hold them yet. */
  load(): Promise<void> {
    this.#shown = true;
    this.#loading ??= this.#read();
    return this.#loading;
  }

  /**
   * Reads the chat as it shows: once, and again when it may have missed changes. A chat the window keeps follows the
   * core's changes meanwhile, so it shows as it is at once.
   */
  refresh(): Promise<void> {
    if (this.#loading === null) return this.load();
    return this.#stale ? this.reload() : this.#loading;
  }

  /** Marks the chat as one that may have missed changes, which it reads again as it shows. */
  markStale(): void {
    if (this.#loading !== null) this.#stale = true;
  }

  /** Whether the chat has nothing yet: no message on its way or in the conversation, as before its first message. */
  isEmpty(): boolean {
    const { chat } = this.state.get();
    if (this.busy()) return false;
    return chat === null || (chat.items.length === 0 && chat.queue.length === 0 && chat.earlier === null);
  }

  /** Reads the chat again, as after the window reconnects to the core. The chat it shows stays until then. */
  reload(): Promise<void> {
    if (!this.#shown) return Promise.resolve();
    this.#stale = false;
    this.#loading = this.#read();
    return this.#loading;
  }

  apply(version: number, changes: readonly ChatChange[]): void {
    if (this.#reading > 0) {
      this.#pending.push({ version, changes });
      return;
    }
    const chat = this.state.get().chat;
    if (chat === null) return;
    if (version > chat.version + 1) {
      void this.reload();
      this.#pending.push({ version, changes });
      return;
    }
    const next = applyBatch(chat, { version, changes });
    if (next !== chat) this.#show(next);
  }

  /** Takes a model's new name and path, as after a rename, when the chat is on it. */
  moveModel(model: ChatModel): void {
    if (this.#reading > 0) this.#moved.set(model.asset, model);
    const chat = this.state.get().chat;
    const moved = chat === null ? null : withModel(chat, model);
    if (moved !== null && moved !== chat) this.state.patch({ chat: moved });
  }

  /**
   * Shows the chat as the core has it, and stops showing the outgoing message on its own once the core shows it: for a
   * message that starts a turn, once the chat works on it, it failed or the core answered, since the core shows it a
   * moment before the turn starts. The earlier items it read go once they no longer continue the chat, as after it was
   * cleared.
   */
  #show(chat: ChatState): void {
    const { outgoing, retrying, earlier, sending } = this.state.get();
    const shown = outgoing === null ? undefined : chat.items.find((item) => item.id === outgoing.item.id);
    const arrived =
      shown?.kind === "user" &&
      (outgoing?.item.delivery !== "turn" || chat.status !== "idle" || shown.failed !== undefined || !sending);
    const resent = retrying !== null && !isFailed(chat, retrying);
    this.state.patch({
      chat,
      ...(arrived ? { outgoing: null } : {}),
      ...(resent ? { retrying: null } : {}),
      ...(earlier !== null && earlier.from !== chat.earlier ? { earlier: null } : {}),
    });
  }

  /**
   * Reads the part of the conversation before what the window has, as the person scrolls up, unless it has the start
   * or reads it already. A page that failed is read again as the person scrolls, a moment later.
   */
  loadEarlier(): Promise<void> {
    if (Date.now() < this.#earlierAfter) return Promise.resolve();
    return this.#once("earlier", async () => {
      const view = this.state.get();
      const from = view.chat?.earlier ?? null;
      if (from === null) return;
      const had = earlierOf(view);
      const before = had ? had.next : from;
      if (before === null) return;
      this.state.patch({ earlier: { from, items: had?.items ?? [], next: before, loading: true } });
      try {
        const page = await this.#client.query("chat.earlier", { chatId: this.chatId, before });
        const kept = earlierOf(this.state.get());
        if (kept === null || kept.from !== from) return;
        const known = new Set(kept.items.map((item) => item.id));
        const items = [...page.items.filter((item) => !known.has(item.id)), ...kept.items];
        this.state.patch({ earlier: { from, items, next: page.earlier, loading: false } });
      } catch {
        this.#earlierAfter = Date.now() + EARLIER_RETRY_MS;
        const kept = earlierOf(this.state.get());
        this.state.patch({ earlier: kept && kept.from === from ? { ...kept, loading: false } : kept });
      }
    });
  }

  async #read(): Promise<void> {
    this.#reading++;
    this.#pending = [];
    this.#moved.clear();
    try {
      const chat = await this.#client.query("chat.get", { chatId: this.chatId });
      if (--this.#reading > 0) return;
      const pending = this.#pending;
      const moved = [...this.#moved.values()];
      this.#pending = [];
      this.#moved.clear();
      this.#show(moved.reduce(withModel, pending.reduce(applyBatch, chat)));
    } catch (error) {
      if (--this.#reading > 0) return;
      this.#pending = [];
      this.#moved.clear();
      if (this.state.get().chat === null) this.#loading = null;
      else this.#stale = true;
      this.state.patch({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Sends the text with the queued comments of the model on screen, given by id, or with none when no model is on
   * screen. A message to a chat the core has no item of yet starts the chat. A message that starts or steers a turn
   * shows in the conversation at once, before the core answers, after a model line when it moves the chat on to the
   * model; one that waits for the turn to end shows in the queue once the core took it. Resolves true once the core took
   * it, also when the answer was lost but the conversation shows it, and false when it refused it, which the error says.
   */
  async send(
    model: OpenModel | null,
    text: string,
    when: "now" | "queue" = "now",
    comments: readonly string[] = [],
    comparison?: ComparisonStart,
  ): Promise<boolean> {
    if (this.busy()) return false;
    const itemId = `arcue:user:${newId()}`;
    const chat = this.state.get().chat;
    const status = chat?.status ?? "idle";
    const shows = when === "now" || status === "idle";
    const outgoing: OutgoingMessage | null = shows
      ? {
          item: {
            kind: "user",
            id: itemId,
            text,
            comments: model === null ? [] : [...comments],
            delivery: status === "idle" ? "turn" : "steer",
            ...(model?.key ? { asset: model.key } : {}),
          },
          at: Date.now(),
          model,
          line: model !== null && chat !== null && movesOn(chat, model, this.#models.get()) ? model.name : null,
        }
      : null;
    this.state.patch({ sending: true, error: null, outgoing });
    try {
      const { delivered } = await this.#client.execute("chat.send", {
        chatId: this.chatId,
        assetId: model?.assetId ?? null,
        text,
        when,
        itemId,
        ...(model && comparison ? { comparison } : {}),
      });
      const view = this.state.get();
      const shown = view.chat?.items.some((item) => item.id === itemId) ?? false;
      const mine = view.outgoing?.item.id === itemId;
      this.state.patch(
        mine && (shown || delivered === "queue") ? { sending: false, outgoing: null } : { sending: false },
      );
      return true;
    } catch (error) {
      if (this.state.get().chat?.items.some((item) => item.id === itemId)) {
        this.state.patch({ sending: false, outgoing: null });
        return true;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.state.patch({ sending: false, error: message, outgoing: null });
      return false;
    }
  }

  /** Whether a message is on its way, so that another send waits: a second click never sends it twice. */
  busy(): boolean {
    const { sending, outgoing, retrying } = this.state.get();
    return sending || outgoing !== null || retrying !== null;
  }

  /** Sends a message that failed to send again, showing it as sending at once. */
  async retry(itemId: string): Promise<void> {
    if (this.busy()) return;
    this.state.patch({ retrying: itemId, error: null });
    try {
      await this.#client.execute("chat.resume", { chatId: this.chatId, itemId });
    } catch (error) {
      this.state.patch({ retrying: null, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const chat = this.state.get().chat;
    if (this.state.get().retrying === itemId && chat?.status === "idle" && chat && isFailed(chat, itemId)) {
      this.state.patch({ retrying: null });
    }
  }

  stop(): Promise<void> {
    return this.#once("stop", () => this.#quiet(() => this.#client.execute("chat.stop", { chatId: this.chatId })));
  }

  resume(): Promise<void> {
    return this.#once("resume", () => this.#quiet(() => this.#client.execute("chat.resume", { chatId: this.chatId })));
  }

  unqueue(id: string): Promise<void> {
    return this.#once(`unqueue:${id}`, () =>
      this.#quiet(() => this.#client.execute("chat.unqueue", { chatId: this.chatId, id })),
    );
  }

  /**
   * Answers one of the agent's requests, once however fast it is asked again meanwhile. Resolves true once the core took
   * the answer, and false when it refused it, which the error says.
   */
  answer(itemId: string, answer: ChatAnswer): Promise<boolean> {
    const running = this.#answering.get(itemId);
    if (running) return running;
    const run = this.#client
      .execute("chat.answer", { chatId: this.chatId, itemId, answer })
      .then(
        () => true,
        (error: unknown) => {
          this.state.patch({ error: error instanceof Error ? error.message : String(error) });
          return false;
        },
      )
      .finally(() => this.#answering.delete(itemId));
    this.#answering.set(itemId, run);
    return run;
  }

  /** Runs the task unless the same one still runs, so a button clicked again before it ends acts once. */
  #once(key: string, task: () => Promise<void>): Promise<void> {
    const running = this.#running.get(key);
    if (running) return running;
    const run = task().finally(() => this.#running.delete(key));
    this.#running.set(key, run);
    return run;
  }

  dismissError(): void {
    this.state.patch({ error: null });
  }

  async #quiet(task: () => Promise<unknown>): Promise<void> {
    try {
      await task();
    } catch (error) {
      this.state.patch({ error: error instanceof Error ? error.message : String(error) });
    }
  }
}
