import type {
  AssetSummary,
  CommandArgs,
  CommandName,
  CommandOutput,
  ConnectionState,
  CoordinateConvention,
  CoreClient,
  FileRole,
  IncomingRequest,
  Settings,
  VersionHistorySettings,
  ViewLayout,
  ViewState,
  WindowTabs,
} from "@arcue/protocol";
import { ArcueError, commands, isCommandName, MAX_CHAT_DRAFTS, MAX_PANES, withTransfer } from "@arcue/protocol";
import type { TextureSlot } from "@arcue/scene";
import { fileNameOf, materialSlots, missingSlots } from "@arcue/scene";
import type { ImageUrls } from "../image-urls";
import { objectUrls } from "../image-urls";
import type { SlowMoment } from "../slowness";
import type { RoundSender, SessionHost, ToastInput } from "./asset-session";
import { AssetSession, messageOf, NEW_COMMENT_OVERLAY } from "./asset-session";
import { BlenderStore } from "./blender";
import type { OpenModel } from "./chat";
import { AgentsStore, ChatSession, chatModelOf, openModelOf } from "./chat";
import { newChatId } from "./chat-ids";
import { ChatList, UNDO_MS } from "./chat-list";
import { Store } from "./observable";
import { OpeningTab } from "./opening-tab";
import type { DropChoice, DropPrompt, DroppedModel, FileHost } from "./view-files";
import {
  besideModel,
  isImageFile,
  isModelFile,
  offersAnimation,
  onlyAnimation,
  slotLabel,
  sortDropped,
} from "./view-files";

export type TabEntry = { kind: "asset"; id: string } | { kind: "empty"; id: string } | { kind: "opening"; id: string };

export interface Toast extends ToastInput {
  id: number;
}

export interface CopySheet {
  /** The round the prompt was saved as, or null for a prompt that is not a round, such as the warnings. */
  round: number | null;
  prompt: string;
}

/** The pages of the settings dialog. */
export type SettingsPage = "general" | "agents";

/** The agent chat beside a window's tabs, which stays as the person moves between tabs. */
export interface WindowChat {
  /** The chat the window shows: one the core has, or a new one the window named, which starts with its first message. */
  id: string;
  /** Whether the list of chats shows in the chat's place. */
  list: boolean;
}

/** A chat's name as the person types it, before they name the chat with it; no chat while none is renamed. */
export interface ChatRenaming {
  chatId: string | null;
  name: string;
}

const NOT_RENAMING: ChatRenaming = { chatId: null, name: "" };
const NOT_BRINGING = { chatId: null, path: null } as const;

/**
 * A chat's model on its way into a tab: the chat that asked last and the tab that was active then. It takes the active
 * tab as it lands only while the person stays on both.
 */
interface BringAsk {
  chatId: string;
  active: string | null;
  stays: boolean;
}

/** Answers started for the agent's questions in one chat, by the request's item id and the question's id. */
export type ChatAnswers = Readonly<Record<string, Readonly<Record<string, string>>>>;

const NO_ANSWERS: ChatAnswers = {};

const NO_REQUEST_ANSWERS: Readonly<Record<string, string>> = {};

/** The last `MAX_CHAT_DRAFTS` entries, by chat, with the shown chat's in place of the oldest when it would drop out. */
function latest<T>(entries: readonly (readonly [string, T])[], shown: string): (readonly [string, T])[] {
  const kept = entries.slice(-MAX_CHAT_DRAFTS);
  const current = entries.find(([chatId]) => chatId === shown);
  if (current && !kept.includes(current)) kept.splice(0, 1, current);
  return kept;
}

function answerKey(chatId: string, itemId: string, questionId: string): string {
  return `${chatId}\u0000${itemId}\u0000${questionId}`;
}

/** The longest text the window keeps typed in a chat's box. */
const MAX_DRAFT_CHARS = 100_000;
/** How long the window keeps what was typed in a chat another window deleted: that window's Undo, and time for its restore. */
const LEAVING_MS = 2 * UNDO_MS;

/** Whether the person can see the window, which tells the core when a chat that shows is seen. */
export interface WindowVisibility {
  visible(): boolean;
  /** Calls the listener whenever the window shows or hides; returns a function that stops it. */
  subscribe(listener: () => void): () => void;
}

export interface WorkspaceState {
  tabs: readonly TabEntry[];
  active: string | null;
  toast: Toast | null;
  copySheet: CopySheet | null;
  connection: ConnectionState;
  /** Null until the core answers, or when it has no settings. */
  settings: Settings | null;
  /** A model dropped on a model's tab, waiting for "New tab" or "Add to view". */
  dropPrompt: DropPrompt | null;
  /** Whether the chat beside the window shows, where agents run. */
  chatOpen: boolean;
  /** Whether the chat shows the model's history of changes in place of the conversation. */
  chatHistory: boolean;
  chat: WindowChat;
  /** The page of the settings dialog while it is open. */
  settingsPage: SettingsPage | null;
}

export interface WorkspaceWindow {
  client: CoreClient;
  store: WorkspaceStore;
}

export interface WorkspaceStoreOptions {
  client: CoreClient;
  /** Writes text to the clipboard when the core could not. Defaults to the browser's clipboard. */
  writeClipboard?: (text: string) => Promise<void>;
  setTimer?: (delayMs: number, callback: () => void) => () => void;
  /** The host's open dialog and dropped files. Without it the window adds no files to a view. */
  files?: FileHost;
  /** Sends a model's queue to the agent in place of copying its prompt. */
  sendRound?: RoundSender;
  /** Makes the addresses of screenshots and texture previews. Defaults to object URLs. */
  imageUrls?: ImageUrls;
  /**
   * Opens an agent's page in the person's browser, such as its sign-in. Defaults to a new browser tab. Returns false
   * when the browser refused to open it.
   */
  openUrl?: (url: string) => boolean;
  /** Whether the person can see the window. Defaults to the document's visibility. */
  visibility?: WindowVisibility;
}

/** The commands with runsIn "view", which the core routes to the window that shows the asset. */
export const VIEW_COMMANDS = [
  "view.showAsset",
  "view.releaseAsset",
  "view.setClip",
  "view.setFrame",
  "view.setPlaying",
  "view.setSpeed",
  "view.setLoop",
  "view.setRange",
  "view.setCamera",
  "view.setLayout",
  "view.split",
  "view.closePane",
  "view.compare",
  "view.compareFrames",
  "view.frame",
  "view.setDisplayMode",
  "view.setSkeleton",
  "view.setGhosts",
  "view.setPartVisible",
  "view.isolatePart",
  "view.setLod",
  "view.setOutlineOpen",
  "view.highlightSubject",
  "view.selectComment",
  "view.screenshot",
] as const satisfies readonly CommandName[];

export type ViewCommandName = (typeof VIEW_COMMANDS)[number];

type ViewHandlers = {
  [Name in ViewCommandName]: (args: CommandArgs<Name>) => CommandOutput<Name> | Promise<CommandOutput<Name>>;
};

const TOAST_MS = 3200;
const PANE_COUNTS: Record<ViewLayout, number> = { single: 1, columns: 2, rows: 2, quad: 4 };
/** Windows this narrow show the chat over the model rather than beside it, as `workspace.css` lays them out. */
const NARROW_WINDOW = "(max-width: 760px)";

/** Whether the window is too narrow to show the chat beside the model, so it starts hidden. */
function narrowWindow(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(NARROW_WINDOW).matches
    : false;
}

const defaultTimer = (delayMs: number, callback: () => void) => {
  const handle = setTimeout(callback, delayMs);
  return () => clearTimeout(handle);
};

function browserOpen(url: string): boolean {
  if (typeof window === "undefined") return false;
  const opened = window.open(url, "_blank");
  if (opened === null) return false;
  opened.opener = null;
  return true;
}

/** How many chats the window keeps what it read of, beside the one it shows. */
const KEPT_CHATS = 16;

const documentVisibility: WindowVisibility = {
  visible: () => typeof document === "undefined" || document.visibilityState === "visible",
  subscribe: (listener) => {
    if (typeof document === "undefined") return () => {};
    document.addEventListener("visibilitychange", listener);
    return () => document.removeEventListener("visibilitychange", listener);
  },
};

async function browserClipboard(text: string): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.clipboard) throw new Error("No clipboard.");
  await navigator.clipboard.writeText(text);
}

/**
 * The state of one window: its tabs, one `AssetSession` per asset tab, toasts, and the handler for the view commands
 * the core sends to this window.
 */
export class WorkspaceStore {
  readonly client: CoreClient;
  readonly imageUrls: ImageUrls;
  readonly state: Store<WorkspaceState>;
  readonly agents: AgentsStore;
  /** Blender for the agent, which the first-run setup gets. */
  readonly blender: BlenderStore;
  /**
   * Whether the first-run setup shows in place of the workspace, which then takes no commands from the keyboard or the
   * app's menu.
   */
  setupShowing = false;
  /** The list of chats, which the window reads as it starts so it opens at once. */
  readonly chats: ChatList;
  /** Text typed in each chat's box and not sent yet, by chat, the most recently typed last. */
  readonly drafts = new Store<Readonly<Record<string, string>>>({});
  /** The chat being renamed, in its row in the list or in the chat's title, with the name typed so far. */
  readonly renaming = new Store<ChatRenaming>(NOT_RENAMING);
  /** Answers started for the agent's questions and not sent yet, by chat, the most recently typed last. */
  readonly answers = new Store<Readonly<Record<string, ChatAnswers>>>({});
  /** The models the window's tabs show, by asset id, which chats find by key. */
  readonly models = new Store<Readonly<Record<string, OpenModel>>>({});
  /** The chat whose model comes forward in a tab while its file opens, and the file; nulls when none does. */
  readonly bringing = new Store<{ chatId: string | null; path: string | null }>(NOT_BRINGING);
  /** Stops following each tab's model, by asset id. */
  readonly #modelWatches = new Map<string, () => void>();
  /** The answers that hide what is typed, which the saved session leaves out. */
  readonly #secretAnswers = new Set<string>();
  readonly #sessions = new Map<string, AssetSession>();
  /** The chats the window read, the one shown last at the end. */
  readonly #chats = new Map<string, ChatSession>();
  readonly #visibility: WindowVisibility;
  /** The models chats bring forward that are opening, by path. */
  readonly #asks = new Map<string, BringAsk>();
  /** Stops watching whether the person moved on from the chats that bring a model forward. */
  #stopAsks: (() => void) | null = null;
  /** The new chats the window named, which the core has nothing of until their first message. */
  readonly #named = new Set<string>();
  /** The chats that left the list for good while the window had them, whose returned text goes to the chat it shows. */
  readonly #gone = new Set<string>();
  /** The chats another window deleted, whose text and answers the window keeps while that window's Undo may restore them. */
  readonly #leaving = new Map<string, () => void>();
  /** The new chat the window named last, which New chat shows again, with its text, while the core has nothing of it. */
  #fresh: string | null = null;
  #chatRestored = false;
  readonly #summaries = new Map<string, AssetSummary>();
  readonly #openings = new Map<string, OpeningTab>();
  /** The opening tabs that asset tabs took the place of, by asset id. */
  readonly #openedFrom = new Map<string, OpeningTab>();
  readonly #setTimer: (delayMs: number, callback: () => void) => () => void;
  readonly #writeClipboard: (text: string) => Promise<void>;
  readonly #host: SessionHost;
  readonly #files: FileHost | null;
  #nextEmptyTab = 1;
  #nextOpeningTab = 1;
  #nextToast = 1;
  #cancelToast: (() => void) | null = null;
  #stop: (() => void) | null = null;
  #dropCleanup: Promise<void> = Promise.resolve();
  #dropWork: Promise<void> = Promise.resolve();
  #historyView = "";

  constructor(options: WorkspaceStoreOptions) {
    this.client = options.client;
    this.imageUrls = options.imageUrls ?? objectUrls;
    this.#setTimer = options.setTimer ?? defaultTimer;
    this.#writeClipboard = options.writeClipboard ?? browserClipboard;
    this.#files = options.files ?? null;
    this.state = new Store<WorkspaceState>({
      tabs: [],
      active: null,
      toast: null,
      copySheet: null,
      connection: options.client.connectionState,
      settings: null,
      dropPrompt: null,
      chatOpen: !narrowWindow(),
      chatHistory: false,
      chat: { id: this.#name(), list: false },
      settingsPage: null,
    });
    this.#historyView = `${this.state.get().chat.id}:false`;
    this.agents = new AgentsStore(options.client, options.openUrl ?? browserOpen);
    this.blender = new BlenderStore(options.client);
    this.#visibility = options.visibility ?? documentVisibility;
    this.chats = new ChatList(options.client, {
      setTimer: this.#setTimer,
      alert: (message) => this.notify({ message, kind: "alert" }),
      gone: (chatId, elsewhere) => this.#chatGone(chatId, elsewhere),
    });
    this.#host = {
      client: this.client,
      notify: (toast) => this.notify(toast),
      writeClipboard: async (text) => {
        try {
          await this.#writeClipboard(text);
          return true;
        } catch {
          return false;
        }
      },
      showCopySheet: (sheet) => this.state.patch({ copySheet: sheet }),
      setTimer: this.#setTimer,
      sendRound: options.sendRound ?? null,
      imageUrls: this.imageUrls,
    };
  }

  /** Subscribes to the core's events. Returns a function that stops listening. */
  start(): () => void {
    if (this.#stop) return this.#stop;
    const { client } = this;
    const unsubscribers = [
      client.subscribe("asset.opened", ({ asset }) => this.#onSummary(asset)),
      client.subscribe("asset.updated", ({ asset }) => this.#onSummary(asset)),
      client.subscribe("asset.closed", ({ assetId }) => {
        this.#removeAsset(assetId);
        this.#summaries.delete(assetId);
      }),
      client.subscribe("review.changed", ({ assetId, review }) => this.#sessions.get(assetId)?.setReview(review)),
      client.subscribe("changes.updated", ({ assetId, change }) => this.#sessions.get(assetId)?.changes.apply(change)),
      client.subscribe("review.relinked", ({ assetId, from, automatic }) => this.#onRelinked(assetId, from, automatic)),
      client.subscribe("review.offered", ({ assetId, candidate }) => this.#sessions.get(assetId)?.setOffer(candidate)),
      client.subscribe("settings.changed", ({ settings }) => this.state.patch({ settings })),
      client.subscribe("chat.changed", ({ chatId, version, changes }) =>
        this.#chats.get(chatId)?.apply(version, changes),
      ),
      client.subscribe("chat.listed", ({ chat }) => {
        this.#cameBack(chat.id);
        this.chats.listed(chat);
      }),
      client.subscribe("chat.removed", ({ chatId }) => this.chats.removed(chatId)),
      client.subscribe("chat.model", ({ model }) => {
        this.chats.modelMoved(model);
        for (const chat of this.#chats.values()) chat.moveModel(model);
      }),
      this.agents.start(),
      this.blender.start(),
      this.agents.state.subscribe(() => this.#onAgents()),
      this.state.subscribe(() => this.#closeHistoryOnMove()),
      this.state.subscribe(() => this.#updateSeen()),
      this.chats.state.subscribe(() => this.#updateSeen()),
      this.#visibility.subscribe(() => this.#updateSeen()),
      client.onConnectionChange((connection) => this.#onConnection(connection)),
    ];
    this.#stop = () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
      this.#stop = null;
    };
    void this.loadSettings();
    return this.#stop;
  }

  session(assetId: string): AssetSession | null {
    return this.#sessions.get(assetId) ?? null;
  }

  /** A chat, which reads itself from the core once something shows it. The window keeps the chats it showed last. */
  chat(chatId: string): ChatSession {
    let chat = this.#chats.get(chatId);
    if (chat) return chat;
    chat = new ChatSession(chatId, this.client, this.models);
    this.#chats.set(chatId, chat);
    this.#trimChats();
    return chat;
  }

  /** The chat the window shows. */
  currentChat(): ChatSession {
    return this.chat(this.state.get().chat.id);
  }

  /**
   * Shows a chat in the window, at once with what the window has of it, then as the core has it now. An earlier chat
   * brings its latest model forward: the tab that shows it, or a new tab that opens it. Showing the chat it shows
   * again only goes back to it from the list.
   */
  openChat(chatId: string): void {
    this.#gone.delete(chatId);
    const { chat } = this.state.get();
    if (chat.id === chatId) {
      if (chat.list) this.#setChat({ ...chat, list: false });
      return;
    }
    const session = this.#show(chatId);
    void session.refresh();
    this.#setChat({ id: chatId, list: false });
    this.#bringForward(chatId);
  }

  /**
   * Shows a new chat, which the window names itself and which starts with its first message. A new chat with nothing
   * in it yet stays: asking again only goes back to it.
   */
  newChat(): void {
    const { chat } = this.state.get();
    if (this.#isNew(chat.id)) {
      if (chat.list) this.#setChat({ ...chat, list: false });
      return;
    }
    this.#startNewChat();
  }

  /** Shows the list of chats in the chat's place. */
  showChatList(): void {
    const { chat } = this.state.get();
    void this.chats.load();
    if (!chat.list) this.#setChat({ ...chat, list: true });
  }

  /** Opens the field that renames a chat, in its row while the list shows, or in the title of the chat that shows. */
  startRename(chatId: string, name: string): void {
    this.renaming.set({ chatId, name });
  }

  /** Keeps the name typed for the chat being renamed. */
  typeRename(name: string): void {
    const renaming = this.renaming.get();
    if (renaming.chatId !== null && renaming.name !== name) this.renaming.set({ ...renaming, name });
  }

  /** Closes the rename field, naming the chat with `name` unless it is null. */
  endRename(name: string | null): void {
    const { chatId } = this.renaming.get();
    if (chatId === null) return;
    this.renaming.set(NOT_RENAMING);
    if (name !== null) void this.chats.rename(chatId, name);
  }

  /** The text typed in a chat's box and not sent yet. */
  draft(chatId: string): string {
    return this.drafts.get()[chatId] ?? "";
  }

  setDraft(chatId: string, text: string): void {
    const { [chatId]: before, ...rest } = this.drafts.get();
    if (before === text || (before === undefined && text === "")) return;
    this.drafts.set(text === "" ? rest : { ...rest, [chatId]: text });
  }

  /**
   * Moves text a tab kept for a comment without a pin into the box of the chat the window shows, after what was typed
   * there, as where the agent chat takes the place of that field and the text came back with a view saved where it
   * showed.
   */
  moveNoteToChat(session: AssetSession): void {
    const { note } = session.state.get();
    if (note === "") return;
    const chatId = this.state.get().chat.id;
    const typed = this.draft(chatId);
    this.setDraft(chatId, typed.trim() === "" ? note : `${typed}\n\n${note}`);
    session.setNoteText("");
  }

  /**
   * Puts text that did not reach a chat back in its box, before what was typed there since. Once the person can't go
   * back to the chat, as when another window deleted it meanwhile or when it was a new chat this text would have
   * started, the text goes to the box of the chat the window shows.
   */
  returnDraft(chatId: string, text: string): void {
    if (text === "") return;
    const shown = this.state.get().chat.id;
    const lost = this.#gone.has(chatId) || (chatId !== shown && this.#isNew(chatId));
    const target = lost ? shown : chatId;
    const typed = this.draft(target);
    this.setDraft(target, typed.trim() === "" ? text : `${text}\n\n${typed}`);
  }

  /** The answers started for one of the agent's requests in a chat. */
  answersOf(chatId: string, itemId: string): Readonly<Record<string, string>> {
    return this.answers.get()[chatId]?.[itemId] ?? NO_REQUEST_ANSWERS;
  }

  /**
   * Keeps a started answer to one of the agent's questions until it is sent. A secret one, such as a password, stays
   * out of the window's saved session.
   */
  setAnswer(chatId: string, itemId: string, questionId: string, value: string, secret = false): void {
    const key = answerKey(chatId, itemId, questionId);
    if (secret) this.#secretAnswers.add(key);
    else this.#secretAnswers.delete(key);
    const { [chatId]: chat = NO_ANSWERS, ...rest } = this.answers.get();
    if (chat[itemId]?.[questionId] === value) return;
    this.answers.set({ ...rest, [chatId]: { ...chat, [itemId]: { ...chat[itemId], [questionId]: value } } });
  }

  /** Drops the answers started for one of the agent's requests in a chat, as once they were sent. */
  forgetAnswers(chatId: string, itemId: string): void {
    const all = this.answers.get();
    const chat = all[chatId];
    if (!chat || !(itemId in chat)) return;
    const { [itemId]: _sent, ...kept } = chat;
    const { [chatId]: _chat, ...rest } = all;
    const prefix = answerKey(chatId, itemId, "");
    for (const key of [...this.#secretAnswers]) if (key.startsWith(prefix)) this.#secretAnswers.delete(key);
    this.answers.set(Object.keys(kept).length > 0 ? { ...rest, [chatId]: kept } : rest);
  }

  /** Calls the listener whenever text typed in the window's chats changes: in a box, an answer or a chat's name. */
  subscribeTyped(listener: () => void): () => void {
    const stops = [
      this.drafts.subscribe(listener),
      this.answers.subscribe(listener),
      this.renaming.subscribe(listener),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  }

  /**
   * The chat a restored window showed and the text typed in its chats, from the window's saved session. It applies once,
   * before the person chose a chat or typed in one. A chat being renamed other than the one that shows is renamed in
   * the list.
   */
  restoreChat({
    chat,
    newChat,
    drafts,
    answers,
    renaming,
  }: Pick<WindowTabs, "chat" | "newChat" | "drafts" | "answers" | "renaming">): void {
    if (this.#chatRestored) return;
    this.#chatRestored = true;
    const current = this.state.get().chat;
    const typed =
      Object.keys(this.drafts.get()).length > 0 ||
      Object.keys(this.answers.get()).length > 0 ||
      this.renaming.get().chatId !== null;
    if (typed || !this.#isNew(current.id)) return;
    if (drafts) this.drafts.set({ ...drafts });
    if (answers) this.answers.set({ ...answers });
    if (newChat !== undefined && newChat !== chat && drafts?.[newChat] !== undefined) {
      this.#named.add(newChat);
      this.#fresh = newChat;
    } else if (chat && drafts?.[chat] !== undefined) {
      this.#fresh = chat;
    }
    const id = chat ?? current.id;
    this.#setChat({ id, list: renaming !== undefined && renaming.chatId !== id });
    if (renaming) this.renaming.set({ ...renaming });
  }

  /** The window's chat and the text typed in its chats, for the window's saved session. */
  savedChat(): Pick<WindowTabs, "chat" | "newChat" | "drafts" | "answers" | "renaming"> {
    const id = this.state.get().chat.id;
    const drafts = latest(
      Object.entries(this.drafts.get()).filter(([, text]) => text.length <= MAX_DRAFT_CHARS),
      id,
    );
    const answers = latest(
      Object.entries(this.answers.get()).flatMap(([chatId, chat]) => {
        const shown = this.#shownAnswers(chatId, chat);
        return shown ? [[chatId, shown] as const] : [];
      }),
      id,
    );
    const { chatId, name } = this.renaming.get();
    const fresh = this.#fresh;
    const keepsFresh =
      fresh !== null && fresh !== id && drafts.some(([draft]) => draft === fresh) && this.#isNew(fresh);
    return {
      chat: id,
      ...(keepsFresh ? { newChat: fresh } : {}),
      ...(drafts.length === 0 ? {} : { drafts: Object.fromEntries(drafts) }),
      ...(answers.length === 0 ? {} : { answers: Object.fromEntries(answers) }),
      ...(chatId === null ? {} : { renaming: { chatId, name: name.slice(0, 200) } }),
    };
  }

  /** The started answers of a chat that its saved session keeps: all but the empty and secret ones, or null. */
  #shownAnswers(chatId: string, chat: ChatAnswers): ChatAnswers | null {
    const kept: Record<string, Record<string, string>> = {};
    for (const [itemId, questions] of Object.entries(chat)) {
      for (const [questionId, value] of Object.entries(questions)) {
        if (value === "" || this.#secretAnswers.has(answerKey(chatId, itemId, questionId))) continue;
        kept[itemId] = { ...kept[itemId], [questionId]: value };
      }
    }
    return Object.keys(kept).length > 0 ? kept : null;
  }

  /**
   * Shows a chat or the list. A rename field closes as the list opens or closes, and one in the title as another
   * chat shows.
   */
  #setChat(next: WindowChat): void {
    const before = this.state.get().chat;
    this.state.patch({ chat: next });
    const { chatId } = this.renaming.get();
    if (chatId !== null && (before.list !== next.list || (!next.list && chatId !== next.id))) {
      this.renaming.set(NOT_RENAMING);
    }
  }

  /** Whether the chat has nothing yet, so the core has none: one the window named, or one it read empty. */
  #isNew(chatId: string): boolean {
    if (this.chats.summary(chatId) !== null) return false;
    const session = this.#chats.get(chatId);
    if (!session) return true;
    return session.isEmpty() && (this.#named.has(chatId) || session.state.get().chat !== null);
  }

  #name(): string {
    const id = newChatId();
    this.#named.add(id);
    this.#fresh = id;
    return id;
  }

  /** Shows a new chat: the one the window named last while the core has nothing of it, with its text, or another. */
  #startNewChat(list = false): void {
    const fresh = this.#fresh;
    const id = fresh !== null && this.#isNew(fresh) ? fresh : this.#name();
    const session = this.#show(id);
    const provider = this.agents.state.get().providers?.[0]?.provider;
    if (provider) session.showNew(provider);
    this.#setChat({ id, list });
  }

  /** Takes the chat as the one shown last, so the window keeps what it read of it longest. */
  #show(chatId: string): ChatSession {
    const session = this.chat(chatId);
    this.#chats.delete(chatId);
    this.#chats.set(chatId, session);
    return session;
  }

  /** Forgets the chats the window showed longest ago, beyond the few it keeps, but never one it shows or sends to. */
  #trimChats(): void {
    const current = this.state.get().chat.id;
    for (const [chatId, session] of this.#chats) {
      if (this.#chats.size <= KEPT_CHATS) return;
      if (chatId !== current && !session.busy()) this.#chats.delete(chatId);
    }
  }

  /** The open model with the key, or null when no tab shows it. */
  openModel(key: string): OpenModel | null {
    for (const model of Object.values(this.models.get())) if (model.key === key) return model;
    return null;
  }

  /**
   * The model a chat is on, by key and where Arcue last saw it: its latest model line or state as far as the window
   * read the chat, else the first model of its row in the list.
   */
  #modelOfChat(chatId: string): { key: string; path: string | null } | null {
    const state = this.#chats.get(chatId)?.state.get().chat ?? null;
    const on = state === null ? null : chatModelOf(state);
    const listed = this.chats.summary(chatId)?.models ?? [];
    if (on !== null)
      return { key: on.key, path: on.path ?? listed.find((model) => model.asset === on.key)?.path ?? null };
    const first = listed[0];
    return first ? { key: first.asset, path: first.path } : null;
  }

  /**
   * Brings the chat's model forward, so the next message is about it: the tab that shows it, by key or else by path, or
   * a new tab, quietly when the file is gone. A new tab takes the active tab as it lands only while the chat still
   * shows and the person stayed on the tab they were on; otherwise it opens behind it.
   */
  #bringForward(chatId: string): void {
    const model = this.#modelOfChat(chatId);
    if (model === null) return;
    const shown =
      this.openModel(model.key) ??
      Object.values(this.models.get()).find((open) => open.key === null && open.path === model.path);
    if (shown) {
      this.activate(shown.assetId);
      return;
    }
    const { path } = model;
    if (!path) return;
    const opening = this.#asks.has(path);
    this.#asks.set(path, { chatId, active: this.state.get().active, stays: true });
    this.bringing.set({ chatId, path });
    this.#watchAsks();
    if (opening) return;
    void this.client
      .execute("asset.open", { path })
      .catch(() => undefined)
      .finally(() => {
        this.#asks.delete(path);
        if (this.bringing.get().path === path) this.bringing.set(NOT_BRINGING);
        if (this.#asks.size === 0) {
          this.#stopAsks?.();
          this.#stopAsks = null;
        }
      });
  }

  /**
   * Lets a model on its way go behind the active tab once the person moves on from the chat that asked for it or from
   * the tab they were on, and lets that chat send again at once.
   */
  #watchAsks(): void {
    if (this.#stopAsks) return;
    this.#stopAsks = this.state.subscribe(() => {
      const { active, chat } = this.state.get();
      for (const [path, ask] of this.#asks) {
        if (!ask.stays || (ask.active === active && ask.chatId === chat.id)) continue;
        ask.stays = false;
        const bringing = this.bringing.get();
        if (bringing.path === path && bringing.chatId === ask.chatId) this.bringing.set(NOT_BRINGING);
      }
    });
  }

  /** Whether an asset that opens at `path` lands behind the active tab, as a model the person moved on from. */
  #landsBehind(path: string | undefined): boolean {
    const ask = path === undefined ? undefined : this.#asks.get(path);
    return ask !== undefined && !ask.stays;
  }

  /** Follows the model a new tab shows, as its file is renamed or gets its key. */
  #watchModel(session: AssetSession): void {
    const { assetId } = session;
    const update = () => {
      const next = openModelOf(session.state.get());
      const known = this.models.get()[assetId];
      if (known && known.key === next.key && known.path === next.path && known.name === next.name) return;
      this.models.set({ ...this.models.get(), [assetId]: next });
    };
    update();
    this.#modelWatches.get(assetId)?.();
    this.#modelWatches.set(assetId, session.state.subscribe(update));
  }

  /** Stops following a tab's model once the tab goes. */
  #unwatchModel(assetId: string): void {
    this.#modelWatches.get(assetId)?.();
    this.#modelWatches.delete(assetId);
    const { [assetId]: gone, ...rest } = this.models.get();
    if (gone) this.models.set(rest);
  }

  /**
   * A chat left the list for good. The window forgets it; when it showed it, it shows a new chat with its text. What was
   * typed in a chat another window deleted stays until that window's Undo ended, so that it comes back with the chat.
   */
  #chatGone(chatId: string, elsewhere: boolean): void {
    this.#gone.add(chatId);
    const shown = this.state.get().chat.id === chatId;
    const text = shown ? this.draft(chatId) : "";
    if (shown) this.setDraft(chatId, "");
    this.#leaving.get(chatId)?.();
    this.#leaving.delete(chatId);
    const forget = () => this.#forgetTyped(chatId);
    if (elsewhere) this.#leaving.set(chatId, this.#setTimer(LEAVING_MS, forget));
    else forget();
    if (this.renaming.get().chatId === chatId) this.renaming.set(NOT_RENAMING);
    this.#chats.delete(chatId);
    if (!shown) return;
    this.#startNewChat(this.state.get().chat.list);
    if (text !== "") this.returnDraft(chatId, text);
  }

  /** A chat came back into the list, as when another window's Undo brought it back: it keeps what was typed in it. */
  #cameBack(chatId: string): void {
    this.#gone.delete(chatId);
    this.#leaving.get(chatId)?.();
    this.#leaving.delete(chatId);
  }

  #forgetTyped(chatId: string): void {
    this.#leaving.delete(chatId);
    this.setDraft(chatId, "");
    this.#forgetChatAnswers(chatId);
  }

  #forgetChatAnswers(chatId: string): void {
    const { [chatId]: gone, ...rest } = this.answers.get();
    if (!gone) return;
    const prefix = `${chatId}\u0000`;
    for (const key of [...this.#secretAnswers]) if (key.startsWith(prefix)) this.#secretAnswers.delete(key);
    this.answers.set(rest);
  }

  /** Once the core reports an agent, reads the list of chats and shows a new chat as new without asking. */
  #onAgents(): void {
    const provider = this.agents.state.get().providers?.[0]?.provider;
    if (!provider) return;
    void this.chats.load();
    const current = this.state.get().chat.id;
    if (this.#named.has(current)) this.chat(current).showNew(provider);
  }

  /** Goes back from the History view to the conversation once the window shows another chat or the list. */
  #closeHistoryOnMove(): void {
    const { chat, chatHistory } = this.state.get();
    const view = `${chat.id}:${chat.list}`;
    if (view === this.#historyView) return;
    this.#historyView = view;
    if (chatHistory) this.state.patch({ chatHistory: false });
  }

  /** Tells the core the person sees the window's chat once it finished, stopped or asked something they did not see. */
  #updateSeen(): void {
    const { chat, chatOpen, chatHistory } = this.state.get();
    if (!chatOpen || chat.list || chatHistory || !this.#visibility.visible()) return;
    if (this.chats.summary(chat.id)?.unread && !this.chats.state.get().deleted[chat.id]) this.chats.seen(chat.id);
  }

  openSettings(page: SettingsPage): void {
    this.state.patch({ settingsPage: page });
  }

  closeSettings(): void {
    this.state.patch({ settingsPage: null });
  }

  toggleChat(): void {
    this.state.patch({ chatOpen: !this.state.get().chatOpen, chatHistory: false });
  }

  showChatHistory(shown: boolean): void {
    this.state.patch({ chatHistory: shown });
  }

  activeSession(): AssetSession | null {
    const { active, tabs } = this.state.get();
    const tab = tabs.find((entry) => entry.id === active);
    return tab?.kind === "asset" ? this.session(tab.id) : null;
  }

  #onConnection(connection: ConnectionState): void {
    const previous = this.state.get().connection;
    this.state.patch({ connection });
    if (connection === "connected" && previous !== "connected") void this.resync();
  }

  /**
   * Reads everything again after the connection to the core comes back, since events may have been missed. Other chats
   * the window keeps read themselves again when they show.
   */
  async resync(): Promise<void> {
    await this.loadSettings();
    await Promise.all([this.agents.load(), this.blender.load()]);
    await Promise.all(
      [...this.#sessions.values()].map(async (session) => {
        if (!(await session.refresh())) this.#removeAsset(session.assetId);
      }),
    );
    const shown = this.state.get().chat.id;
    for (const [chatId, chat] of this.#chats) if (chatId !== shown) chat.markStale();
    const current = this.#chats.get(shown);
    const unsent = this.#named.has(shown) && (current?.isEmpty() ?? true);
    await Promise.all([unsent ? undefined : current?.reload(), this.chats.reload()]);
  }

  /** An asset took over an earlier review. A relink nobody asked for gets a toast that names the earlier file. */
  #onRelinked(assetId: string, from: string, automatic: boolean): void {
    const session = this.#sessions.get(assetId);
    if (!session) return;
    session.setOffer(null);
    if (automatic) this.notify({ message: `Continued the review of ${fileNameOf(from)}`, kind: "info" });
  }

  #onSummary(asset: AssetSummary): void {
    this.#summaries.set(asset.assetId, asset);
    this.#sessions.get(asset.assetId)?.setSummary(asset);
  }

  /**
   * Forgets the summaries of every asset the core announced. Call it when the window may reach a new core, which numbers
   * its assets from a1 again, so a new tab never starts with another asset's name.
   */
  forgetSummaries(): void {
    this.#summaries.clear();
  }

  activate(id: string): void {
    if (this.state.get().tabs.some((tab) => tab.id === id)) this.state.patch({ active: id });
  }

  openNewTab(): string {
    const existing = this.state.get().tabs.find((tab) => tab.kind === "empty");
    if (existing) {
      this.activate(existing.id);
      return existing.id;
    }
    const id = `new-${this.#nextEmptyTab++}`;
    this.state.patch({ tabs: [...this.state.get().tabs, { kind: "empty", id }], active: id });
    return id;
  }

  /** Closes an empty or opening tab, or asks the core to close an asset. */
  async closeTab(id: string): Promise<void> {
    const tab = this.state.get().tabs.find((entry) => entry.id === id);
    if (!tab) return;
    if (tab.kind === "empty") {
      this.#removeTab(id);
      return;
    }
    if (tab.kind === "opening") {
      this.#openings.get(id)?.close();
      return;
    }
    try {
      await this.client.execute("asset.close", { assetId: id });
      this.#removeAsset(id);
      this.#summaries.delete(id);
    } catch (error) {
      this.notify({ message: messageOf(error), kind: "alert" });
    }
  }

  /**
   * Removes an asset's tab without closing the asset, as when the tab moves to another window, and returns what the tab
   * showed. It reports nothing to the core, so a late report cannot claim the asset back for this window.
   */
  releaseAsset(assetId: string): ViewState | null {
    const session = this.#sessions.get(assetId);
    const state = session?.viewState() ?? null;
    session?.dispose();
    this.#sessions.delete(assetId);
    this.#unwatchModel(assetId);
    this.#openedFrom.delete(assetId);
    this.#removeTab(assetId);
    return state;
  }

  moveTab(id: string, toIndex: number): void {
    const tabs = [...this.state.get().tabs];
    const from = tabs.findIndex((tab) => tab.id === id);
    const [tab] = from === -1 ? [] : tabs.splice(from, 1);
    if (!tab) return;
    tabs.splice(Math.max(0, Math.min(tabs.length, toIndex)), 0, tab);
    this.state.patch({ tabs });
  }

  #removeAsset(assetId: string): void {
    const session = this.#sessions.get(assetId);
    if (session) {
      void session.reportState();
      session.dispose();
      this.#sessions.delete(assetId);
      this.#unwatchModel(assetId);
    }
    this.#openedFrom.delete(assetId);
    this.#removeTab(assetId);
  }

  #removeTab(id: string): void {
    const { tabs, active, dropPrompt } = this.state.get();
    const index = tabs.findIndex((tab) => tab.id === id);
    if (index === -1) return;
    if (dropPrompt?.assetId === id) this.dismissDrop();
    const remaining = tabs.filter((tab) => tab.id !== id);
    const neighbor = remaining[Math.min(index, remaining.length - 1)]?.id ?? null;
    this.state.patch({ tabs: remaining, active: active === id ? neighbor : active });
  }

  /** Renames an asset's model file in its folder. Its tab takes the new name once the core reports the move. */
  async renameAsset(assetId: string, name: string): Promise<void> {
    try {
      await this.client.execute("asset.rename", { assetId, name });
    } catch (error) {
      this.notify({ message: messageOf(error), kind: "alert" });
    }
  }

  async openPath(path: string): Promise<void> {
    try {
      await this.client.execute("asset.open", { path });
    } catch (error) {
      this.notify({ message: messageOf(error), kind: "alert" });
    }
  }

  /**
   * Adds a tab for the asset, or focuses its tab, at a clip and frame if given. A new asset's tab takes the place of the
   * tab opening its file, and is focused only when that tab was; it gets no tab when that tab was closed meanwhile.
   */
  showAsset(args: CommandArgs<"view.showAsset">): void {
    const { assetId, path } = args;
    let session = this.#sessions.get(assetId);
    const behind = session === undefined && this.#landsBehind(path);
    let focus = !behind;
    if (!session) {
      const summary = this.#summaries.get(assetId) ?? {
        assetId,
        path: path ?? "",
        name: path === undefined ? "" : fileNameOf(path),
        status: "loading" as const,
        version: null,
        error: null,
      };
      session = new AssetSession(summary, this.#host);
      this.#sessions.set(assetId, session);
      this.#watchModel(session);
      const { tabs, active } = this.state.get();
      const opening = path === undefined ? undefined : this.#openingOf(path);
      const entry: TabEntry = { kind: "asset", id: assetId };
      let next: TabEntry[];
      if (opening?.cancelled) {
        focus = false;
        next = [...tabs];
      } else if (opening) {
        this.#openings.delete(opening.id);
        this.#openedFrom.set(assetId, opening);
        focus = !behind && active === opening.id;
        next = tabs.map((tab) => (tab.id === opening.id ? entry : tab));
      } else {
        const activeTab = tabs.find((tab) => tab.id === active);
        next =
          activeTab?.kind === "empty" && !behind
            ? tabs.map((tab) => (tab.id === activeTab.id ? entry : tab))
            : [...tabs, entry];
      }
      this.state.patch({ tabs: next });
      void session.refresh();
    }
    session.show({
      ...(args.clip !== undefined ? { clip: args.clip } : {}),
      ...(args.frame !== undefined ? { frame: args.frame } : {}),
    });
    if (focus) this.state.patch({ active: assetId });
  }

  /**
   * Shows a tab for a file the host must download or read before the core can open it at `path`, in place of the
   * active empty tab. The asset's tab takes its place when the core shows the file here. The tab already opening the
   * file is focused and returned; null when a tab shows the file already.
   */
  beginOpening(path: string): OpeningTab | null {
    if ([...this.#sessions.values()].some((session) => session.state.get().summary.path === path)) return null;
    const existing = this.#openingOf(path);
    if (existing && !existing.cancelled) {
      this.activate(existing.id);
      return existing;
    }
    const { tabs, active } = this.state.get();
    const activeTab = tabs.find((tab) => tab.id === active);
    const replaced = activeTab?.kind === "empty" ? activeTab.id : null;
    const opening = new OpeningTab(`opening-${this.#nextOpeningTab++}`, path, replaced, (tab, ended) =>
      this.#removeOpening(tab, ended),
    );
    this.#openings.set(opening.id, opening);
    const entry: TabEntry = { kind: "opening", id: opening.id };
    this.state.patch({
      tabs: replaced === null ? [...tabs, entry] : tabs.map((tab) => (tab.id === replaced ? entry : tab)),
      active: opening.id,
    });
    return opening;
  }

  openingTab(id: string): OpeningTab | null {
    return this.#openings.get(id) ?? null;
  }

  /**
   * When the tab that showed the asset opening appeared, in `performance.now()` time, for an asset whose tab took the
   * place of an opening tab; otherwise null.
   */
  openedSince(assetId: string): number | null {
    return this.#openedFrom.get(assetId)?.startedAt ?? null;
  }

  /** The key a tab renders with, which an asset's tab keeps from the opening tab it took the place of. */
  tabKey(id: string): string {
    return this.#openedFrom.get(id)?.id ?? id;
  }

  /** The tab opening the file at `path`, one the person did not close first. */
  #openingOf(path: string): OpeningTab | undefined {
    const openings = [...this.#openings.values()].filter((tab) => tab.path === path);
    return openings.find((tab) => !tab.cancelled) ?? openings[0];
  }

  /**
   * Takes an opening tab out of the window. A closed one stays known until its open `ended`, so the asset it opens
   * meanwhile gets no tab. An ended one puts back the empty tab it replaced, unless the window has another.
   */
  #removeOpening(opening: OpeningTab, ended: boolean): void {
    if (!this.#openings.has(opening.id)) return;
    if (ended) this.#openings.delete(opening.id);
    const { tabs, active } = this.state.get();
    const replaced = opening.replaced;
    if (!tabs.some((tab) => tab.id === opening.id)) return;
    if (!ended || replaced === null || tabs.some((tab) => tab.kind === "empty")) {
      this.#removeTab(opening.id);
      return;
    }
    const empty: TabEntry = { kind: "empty", id: replaced };
    this.state.patch({
      tabs: tabs.map((tab) => (tab.id === opening.id ? empty : tab)),
      active: active === opening.id ? replaced : active,
    });
  }

  /**
   * Answers a request the core sends to this window. Pass it as the peer's `handleRequest`: it runs the commands with
   * runsIn "view" and refuses everything else. A command that finishes at once returns its result rather than a
   * promise, so the peer answers before the render its change sets off; a refusal is a rejected promise.
   */
  handleRequest = (request: IncomingRequest): unknown => {
    try {
      const { name } = request;
      if (request.kind !== "command" || !isCommandName(name) || commands[name].runsIn !== "view") {
        throw new ArcueError("unknown-command", `This window does not run "${name}".`);
      }
      const parsed = commands[name].input.safeParse(request.input);
      if (!parsed.success) {
        const issues = parsed.error.issues.map((issue) => ({
          path: issue.path.filter((part): part is string | number => typeof part !== "symbol"),
          message: issue.message,
        }));
        throw new ArcueError("invalid-input", `Invalid input for "${name}".`, { issues });
      }
      const handler = this.#viewHandlers[name as ViewCommandName] as (args: unknown) => unknown;
      return handler(parsed.data);
    } catch (error) {
      return Promise.reject(error);
    }
  };

  runViewCommand<Name extends ViewCommandName>(name: Name, args: CommandArgs<Name>): Promise<CommandOutput<Name>> {
    const handler = this.#viewHandlers[name] as (
      args: CommandArgs<Name>,
    ) => CommandOutput<Name> | Promise<CommandOutput<Name>>;
    return Promise.resolve(handler(args));
  }

  #require(assetId: string): AssetSession {
    const session = this.#sessions.get(assetId);
    if (!session) throw new ArcueError("not-found", `Asset ${assetId} is not open in this window.`);
    return session;
  }

  /** A session whose 3D view is ready, and that has the given pane. */
  #requireView(assetId: string, pane?: number): AssetSession {
    const session = this.#require(assetId);
    const viewport = session.viewport;
    if (!viewport || !session.state.get().viewportReady) {
      throw new ArcueError("unavailable", `The 3D view of asset ${assetId} is not ready.`);
    }
    if (pane !== undefined && pane >= viewport.getLayout().cameras.length) {
      throw new ArcueError("invalid-input", `The view has no pane ${pane}.`);
    }
    return session;
  }

  #requireViewport(assetId: string) {
    const viewport = this.#require(assetId).viewport;
    if (!viewport) throw new ArcueError("unavailable", `The 3D view of asset ${assetId} is not ready.`);
    return viewport;
  }

  readonly #viewHandlers: ViewHandlers = {
    "view.showAsset": (args) => this.showAsset(args),
    "view.releaseAsset": ({ assetId }) => {
      const session = this.#sessions.get(assetId);
      if (session?.hasUnsavedBox()) {
        session.nudgeBox();
        const { name } = session.state.get().summary;
        throw new ArcueError("conflict", `${name} has unsaved comment text where it is open, so it stays there.`);
      }
      return this.releaseAsset(assetId);
    },
    "view.setClip": ({ assetId, clip }) => {
      const session = this.#require(assetId);
      if (clip !== null && !session.clipInfo(clip)) throw new ArcueError("not-found", `No clip named "${clip}".`);
      session.setClip(clip);
    },
    "view.setFrame": ({ assetId, frame }) => this.#require(assetId).setFrame(frame),
    "view.setPlaying": ({ assetId, playing }) => this.#require(assetId).setPlaying(playing),
    "view.setSpeed": ({ assetId, speed }) => this.#require(assetId).setSpeed(speed),
    "view.setLoop": ({ assetId, loop }) => this.#require(assetId).setLoop(loop),
    "view.setRange": ({ assetId, range }) => this.#require(assetId).setRange(range),
    "view.setCamera": ({ assetId, camera, animate }) => this.#require(assetId).setCamera(camera, animate),
    "view.setLayout": ({ assetId, layout, focused }) => {
      const session = this.#require(assetId);
      if (!session.state.get().viewportReady) {
        throw new ArcueError("unavailable", `The 3D view of asset ${assetId} is not ready.`);
      }
      if (focused !== undefined && focused >= PANE_COUNTS[layout]) {
        throw new ArcueError("invalid-input", `The ${layout} layout has no pane ${focused}.`);
      }
      session.setLayout(layout, focused === undefined ? {} : { focused });
    },
    "view.split": ({ assetId, direction, pane }) => {
      const session = this.#requireView(assetId, pane);
      if (!session.split(direction, pane)) {
        throw new ArcueError("unavailable", `The view has ${MAX_PANES} panes, or the pane is too small to split.`);
      }
    },
    "view.closePane": ({ assetId, pane }) => {
      const session = this.#requireView(assetId, pane);
      if (!session.closePane(pane)) throw new ArcueError("invalid-input", "The view has one pane.");
    },
    "view.compare": ({ assetId, version, heatmap }) =>
      this.#require(assetId).compare(version, heatmap === undefined ? {} : { heatmap }),
    "view.compareFrames": async ({ assetId, ...pair }) => {
      const { before, after } = await this.#require(assetId).compareFrames(pair);
      return withTransfer({ ...pair, before, after }, [before.buffer, after.buffer]);
    },
    "view.frame": ({ assetId, commentId }) => this.#require(assetId).frameComment(commentId),
    "view.setDisplayMode": ({ assetId, mode }) => this.#require(assetId).setDisplayMode(mode),
    "view.setSkeleton": ({ assetId, visible }) => this.#require(assetId).setSkeleton(visible),
    "view.setGhosts": ({ assetId, ...ghosts }) => this.#require(assetId).setGhosts(ghosts),
    "view.setPartVisible": ({ assetId, part, visible }) => this.#require(assetId).setPartVisible(part, visible),
    "view.isolatePart": ({ assetId, part }) => this.#require(assetId).isolatePart(part),
    "view.setLod": ({ assetId, level }) => this.#require(assetId).setLod(level),
    "view.setOutlineOpen": ({ assetId, open }) => this.#require(assetId).setOutlineOpen(open),
    "view.highlightSubject": ({ assetId, subject }) => this.#require(assetId).highlightSubject(subject),
    "view.selectComment": ({ assetId, commentId }) => {
      const session = this.#require(assetId);
      if (commentId === null && session.hasUnsavedBox()) {
        throw new ArcueError("conflict", "The comment box has unsaved text.");
      }
      const result = session.selectComment(commentId);
      if (result === "not-found") throw new ArcueError("not-found", `No comment ${commentId}.`);
      if (result === "refused") throw new ArcueError("conflict", "The comment box has unsaved text.");
    },
    "view.screenshot": async ({ assetId, width, height, time, camera, drawComments, ghosts, neutral, version }) => {
      const session = this.#require(assetId);
      const viewport = this.#requireViewport(assetId);
      if (!session.showsCurrentScene() || (version !== undefined && session.state.get().version !== version)) {
        throw new ArcueError("unavailable", `The 3D view of asset ${assetId} is not ready.`);
      }
      const overlays = drawComments
        ? session
            .overlays()
            .filter((overlay) => overlay.id !== NEW_COMMENT_OVERLAY)
            .map((overlay) => ({ ...overlay, number: null, selected: false }))
        : [];
      const still = { ...(time ? { time } : {}), ...(ghosts !== undefined ? { ghosts } : {}) };
      const frames = viewport.ghostFrames(still);
      const png = await viewport.screenshot({
        width,
        height,
        overlays,
        ...still,
        ...(camera ? { camera } : {}),
        ...(neutral ? { neutral } : {}),
      });
      const shown = frames.before.length + frames.after.length > 0;
      return withTransfer({ png, ...(shown ? { ghosts: frames } : {}) }, [png.buffer]);
    },
  };

  async loadSettings(): Promise<void> {
    try {
      const settings = await this.client.query("settings.get", {});
      this.state.patch({ settings });
    } catch {
      this.state.patch({ settings: null });
    }
  }

  async setCoordinates(coordinates: CoordinateConvention): Promise<void> {
    const previous = this.state.get().settings;
    if (!previous || previous.coordinates === coordinates) return;
    const optimistic = { ...previous, coordinates };
    this.state.patch({ settings: optimistic });
    try {
      this.state.patch({ settings: await this.client.execute("settings.set", { coordinates }) });
    } catch (error) {
      if (this.state.get().settings === optimistic) this.state.patch({ settings: previous });
      this.notify({ message: messageOf(error), kind: "alert" });
    }
  }

  /** Sets how many versions of each model Arcue keeps copies of, or how much space they may take. */
  async setVersionHistory(change: VersionHistorySettings): Promise<void> {
    const previous = this.state.get().settings;
    if (!previous) return;
    const versionHistory: VersionHistorySettings = { ...previous.versionHistory, ...change };
    const before = previous.versionHistory;
    if (
      before?.maxVersionsPerModel === versionHistory.maxVersionsPerModel &&
      before?.maxMegabytesPerModel === versionHistory.maxMegabytesPerModel
    ) {
      return;
    }
    const optimistic = { ...previous, versionHistory };
    this.state.patch({ settings: optimistic });
    try {
      this.state.patch({ settings: await this.client.execute("settings.set", { versionHistory: change }) });
    } catch (error) {
      if (this.state.get().settings === optimistic) this.state.patch({ settings: previous });
      this.notify({ message: messageOf(error), kind: "alert" });
    }
  }

  /** Marks the first-run setup done, so the window shows the workspace from now on. */
  async finishSetup(): Promise<boolean> {
    const previous = this.state.get().settings;
    const optimistic = previous ? { ...previous, setupDone: true } : null;
    if (optimistic) this.state.patch({ settings: optimistic });
    try {
      this.state.patch({ settings: await this.client.execute("settings.set", { setupDone: true }) });
      return true;
    } catch (error) {
      if (optimistic && this.state.get().settings === optimistic) this.state.patch({ settings: previous });
      this.notify({ message: messageOf(error), kind: "alert" });
      return false;
    }
  }

  notify(toast: ToastInput): void {
    this.#cancelToast?.();
    const id = this.#nextToast++;
    this.state.patch({ toast: { ...toast, id } });
    this.#cancelToast = this.#setTimer(TOAST_MS, () => {
      if (this.state.get().toast?.id === id) this.state.patch({ toast: null });
    });
  }

  closeCopySheet(): void {
    this.state.patch({ copySheet: null });
  }

  /** Whether the host lets the window pick and drop files into a view. */
  get canAddFiles(): boolean {
    return this.#files !== null;
  }

  /**
   * Opens the host's dialog for model files and adds each picked one to the asset's view in the role the core gives it.
   * When one of them can also join as an animation file, it asks "Add to view" or "Add as animation" first. An
   * unanswered drop prompt closes before the dialog opens.
   */
  async addFileToView(assetId: string): Promise<void> {
    const host = this.#files;
    if (!host) return;
    try {
      this.dismissDrop();
      await this.#dropCleanup;
      const session = this.#sessions.get(assetId);
      const picked = await host.pick("model", this.#assetPath(assetId));
      if (picked.paths.length === 0) return;
      const paths = picked.paths.filter(isModelFile);
      if (paths.length === 0) {
        this.#discard(picked.files);
        throw new ArcueError("invalid-input", "Choose an FBX or Blender file.");
      }
      const models = await this.#rolesOf(assetId, paths);
      if (!session || this.#sessions.get(assetId) !== session) {
        this.#discard(picked.files);
        return;
      }
      if (offersAnimation(models)) {
        this.#ask({ assetId, at: null, files: picked.files, models });
        return;
      }
      await this.#addModels(assetId, models, undefined, picked.files);
    } catch (error) {
      this.notify({ message: messageOf(error), kind: "alert" });
    }
  }

  /** Opens the host's dialog for images and shows the picked one in a material's slot. */
  async chooseTexture(assetId: string, material: string, slot: TextureSlot): Promise<void> {
    const host = this.#files;
    if (!host) return;
    try {
      const picked = await host.pick("image", this.#assetPath(assetId));
      const [image] = picked.paths.filter(isImageFile);
      await this.#takeOrDiscard(image, picked.files, (path) => this.#setTexture(assetId, material, slot, path));
    } catch (error) {
      this.notify({ message: messageOf(error), kind: "alert" });
    }
  }

  /** Opens the host's dialog for a model file and points the asset, whose model is gone, at the picked one. */
  async chooseModel(assetId: string): Promise<void> {
    const host = this.#files;
    if (!host) return;
    try {
      const picked = await host.pick("model", this.#assetPath(assetId));
      const [model] = picked.paths.filter(isModelFile);
      await this.#takeOrDiscard(model, picked.files, (path) => this.client.execute("asset.relink", { assetId, path }));
    } catch (error) {
      this.notify({ message: messageOf(error), kind: "alert" });
    }
  }

  /** Shows an image dropped on a material's slot in that slot. */
  async dropTexture(assetId: string, material: string, slot: TextureSlot, files: readonly File[]): Promise<void> {
    const host = this.#files;
    if (!host) return;
    try {
      const [image] = sortDropped(files).images;
      if (!image) throw new ArcueError("invalid-input", "Drop an image.");
      const [path] = await host.place([image], this.#assetPath(assetId));
      await this.#takeOrDiscard(path, [image], (placed) => this.#setTexture(assetId, material, slot, placed));
    } catch (error) {
      this.notify({ message: messageOf(error), kind: "alert" });
    }
  }

  /** Takes the composition's texture out of a slot, so the model's own texture shows again. */
  async restoreTexture(assetId: string, material: string, slot: TextureSlot): Promise<void> {
    try {
      await this.client.execute("material.setTexture", { assetId, material, slot, file: null });
    } catch (error) {
      this.notify({ message: messageOf(error), kind: "alert" });
    }
  }

  /** Takes a file out of the asset's view and its composition file. `file` is relative to the model's folder. */
  async removeFileFromView(assetId: string, file: string): Promise<void> {
    try {
      await this.client.execute("composition.removeFile", {
        assetId,
        file: besideModel(this.#assetPath(assetId), file),
      });
    } catch (error) {
      this.notify({ message: messageOf(error), kind: "alert" });
    }
  }

  /**
   * Files dropped on an asset's 3D view at a point. Animation-only models join the view at once; other models ask
   * "New tab" or "Add to view" there, and "Add as animation" when one of them can also join as an animation file. An
   * image goes to the only slot whose texture is missing.
   */
  dropOnView(assetId: string, files: readonly File[], at: { x: number; y: number }): Promise<void> {
    this.#dropWork = this.#dropWork.then(() => this.#placeDrop(assetId, files, at));
    return this.#dropWork;
  }

  async #placeDrop(assetId: string, files: readonly File[], at: { x: number; y: number }): Promise<void> {
    const host = this.#files;
    if (!host) return;
    const { models, images } = sortDropped(files);
    try {
      this.dismissDrop();
      await this.#dropCleanup;
      if (models.length > 0) {
        const session = this.#sessions.get(assetId);
        const placed = (await host.place(files, this.#assetPath(assetId))).filter(isModelFile);
        const models = await this.#rolesOf(assetId, placed);
        if (!session || this.#sessions.get(assetId) !== session) {
          this.#discard(files);
          return;
        }
        if (models.length > 0 && models.every(onlyAnimation)) {
          await this.#addModels(assetId, models, "animation", files);
          return;
        }
        this.#ask({ assetId, at, files: [...files], models });
        return;
      }
      const [image] = images;
      if (!image) throw new ArcueError("invalid-input", "Drop an FBX or Blender file, or an image.");
      await this.#imageOnView(assetId, image);
    } catch (error) {
      this.notify({ message: messageOf(error), kind: "alert" });
    }
  }

  /**
   * Answers the drop prompt: opens the dropped files in new tabs, or adds the models to the view, each in its own role
   * or, for "animation", as an animation file wherever the core allows it.
   */
  async answerDrop(choice: DropChoice): Promise<void> {
    const prompt = this.state.get().dropPrompt;
    if (!prompt) return;
    this.state.patch({ dropPrompt: null });
    if (choice === "tab") {
      this.#files?.open(prompt.files);
      return;
    }
    let added = 0;
    for (const model of prompt.models) {
      const role = choice === "animation" && model.roles.includes("animation") ? "animation" : model.role;
      try {
        await this.#addFile(prompt.assetId, model.path, role ?? undefined);
        added += 1;
      } catch (error) {
        this.notify({ message: messageOf(error), kind: "alert" });
      }
    }
    if (added === 0) this.#discard(prompt.files);
  }

  /** Closes the drop prompt without an answer, and lets the host remove the files it placed for the prompt. */
  dismissDrop(): void {
    const prompt = this.state.get().dropPrompt;
    if (!prompt) return;
    this.state.patch({ dropPrompt: null });
    this.#discard(prompt.files);
  }

  /** Shows a drop prompt in place of any open one, whose files the host may then remove. */
  #ask(prompt: DropPrompt): void {
    this.dismissDrop();
    this.state.patch({ dropPrompt: prompt });
  }

  #discard(files: readonly File[]): void {
    if (files.length === 0) return;
    const discarding = (async () => this.#files?.discard?.(files))().catch((error: unknown) => {
      this.notify({ message: messageOf(error), kind: "alert" });
    });
    this.#dropCleanup = Promise.all([this.#dropCleanup, discarding]).then(() => undefined);
  }

  #assetPath(assetId: string): string {
    const path = this.#sessions.get(assetId)?.state.get().summary.path || this.#summaries.get(assetId)?.path;
    if (!path) throw new ArcueError("unavailable", "The asset is still opening.");
    return path;
  }

  /** Adds the models in order until the core refuses one, and lets the host remove `files` when none was added. */
  async #addModels(
    assetId: string,
    models: readonly DroppedModel[],
    role: FileRole | undefined,
    files: readonly File[],
  ): Promise<void> {
    let added = 0;
    try {
      for (const model of models) {
        await this.#addFile(assetId, model.path, role);
        added += 1;
      }
    } finally {
      if (added === 0) this.#discard(files);
    }
  }

  /** Hands `path` to `take`, and lets the host remove `files` when there is no path or `take` fails. */
  async #takeOrDiscard(
    path: string | undefined,
    files: readonly File[],
    take: (path: string) => Promise<unknown>,
  ): Promise<void> {
    let taken = false;
    try {
      if (path) {
        await take(path);
        taken = true;
      }
    } finally {
      if (!taken) this.#discard(files);
    }
  }

  async #addFile(assetId: string, file: string, role?: FileRole): Promise<void> {
    await this.client.execute("composition.addFile", { assetId, file, ...(role ? { role } : {}) });
    this.notify({ message: `Added ${fileNameOf(file)}`, kind: "info" });
  }

  async #setTexture(assetId: string, material: string, slot: TextureSlot, file: string): Promise<void> {
    await this.client.execute("material.setTexture", { assetId, material, slot, file });
    this.notify({ message: `${fileNameOf(file)} on ${slotLabel(slot).toLowerCase()}`, kind: "info" });
  }

  /**
   * How each model would join the asset's view, as the core tells, with no roles where it cannot. The core keeps the
   * last model it parsed here, so adding a single model does not parse it again.
   */
  async #rolesOf(assetId: string, models: readonly string[]): Promise<DroppedModel[]> {
    const answers: DroppedModel[] = [];
    for (const path of models) {
      const answer = await this.client.query("composition.fileRoles", { assetId, file: path }).catch(() => null);
      answers.push({ path, role: answer?.role ?? null, roles: answer?.roles ?? [] });
    }
    return answers;
  }

  async #imageOnView(assetId: string, image: File): Promise<void> {
    const scene = this.#sessions.get(assetId)?.state.get().scene;
    if (!scene) throw new ArcueError("unavailable", "The model is still loading.");
    const missing = missingSlots(materialSlots(scene));
    const [only] = missing;
    if (!only || missing.length > 1) {
      this.notify({
        message: only ? `${missing.length} textures are missing. Drop on one in asset info.` : "No texture is missing.",
        kind: "info",
      });
      return;
    }
    const [path] = (await this.#files?.place([image], this.#assetPath(assetId))) ?? [];
    await this.#takeOrDiscard(path, [image], (placed) =>
      this.#setTexture(assetId, only.material, only.slot.slot, placed),
    );
  }

  /** Tells the core this window has focus, so new assets open here. */
  reportFocus(): void {
    this.client.execute("view.reportFocus", {}).catch(() => {});
  }

  /** Tells the core what the person may have felt as slow, for its log. */
  reportSlow(slow: SlowMoment[]): void {
    this.client.execute("view.reportSlow", { slow }).catch(() => {});
  }

  dispose(): void {
    this.#stop?.();
    this.#cancelToast?.();
    this.chats.dispose();
    for (const session of this.#sessions.values()) session.dispose();
    this.#sessions.clear();
    for (const unwatch of this.#modelWatches.values()) unwatch();
    this.#modelWatches.clear();
    this.#openings.clear();
    this.#openedFrom.clear();
  }
}

export function createWorkspaceStore(options: WorkspaceStoreOptions): WorkspaceStore {
  return new WorkspaceStore(options);
}
