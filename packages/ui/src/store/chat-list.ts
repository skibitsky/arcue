import type { ChatModel, ChatStatus, ChatSummary, CoreClient } from "@arcue/protocol";
import { Store } from "./observable";

/** How long the list waits after the last key before it asks the core to search. */
export const SEARCH_DELAY_MS = 150;
/** How long a deleted chat's row offers Undo before it goes. */
export const UNDO_MS = 5000;
/** How long the list waits before it asks again for a page it failed to read. */
const RETRY_MS = 2000;

type SetTimer = (delayMs: number, callback: () => void) => () => void;

/** Chats read a page at a time, the one that changed last first. */
export interface ChatPages {
  chats: readonly ChatSummary[];
  /** Where the next page starts; null after the last page. */
  next: string | null;
  /** Whether the first page arrived. */
  loaded: boolean;
  loading: boolean;
  /** Whether the last read failed. */
  failed: boolean;
}

export interface ChatListState {
  /** Every chat, as far as the window read them. */
  all: ChatPages;
  /** The text in the search field. */
  search: string;
  /** The chats the search finds; null while the field is empty. Until the core answers, the matches among `all`. */
  found: (ChatPages & { search: string }) | null;
  /** The chats deleted from this window that still offer Undo, which keep their row until then. */
  deleted: Readonly<Record<string, true>>;
  /** The names the person gave chats that the core has not taken yet. */
  renamed: Readonly<Record<string, string>>;
}

export interface ChatListHost {
  setTimer: SetTimer;
  /** Says why an action on a chat failed. */
  alert(message: string): void;
  /**
   * A chat left the list for good: its Undo ended, or with `elsewhere` another window deleted it, whose Undo may still
   * bring it back for a few seconds.
   */
  gone(chatId: string, elsewhere: boolean): void;
}

const EMPTY_PAGES: ChatPages = { chats: [], next: null, loaded: false, loading: false, failed: false };

/** Orders chats as the core lists them: the one that changed last first, then by id. */
export function byRecent(a: ChatSummary, b: ChatSummary): number {
  if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** The name a row shows: the chat's name, or its first message until it has one. */
export function chatName(chat: Pick<ChatSummary, "title" | "preview">): string {
  const title = chat.title?.trim();
  if (title) return title;
  const line = chat.preview.trim().split("\n")[0]?.trim();
  return line || "Untitled chat";
}

/** Whether a search holds a chat, as the core decides it: in its name, its first message or its models' names. */
export function chatMatches(chat: ChatSummary, search: string): boolean {
  const needle = search.trim().toLocaleLowerCase();
  if (needle === "") return true;
  const fields = [chat.title ?? "", chat.preview, ...chat.models.map((model) => model.name)];
  return fields.some((field) => field.toLocaleLowerCase().includes(needle));
}

/** What a chat needs from the person: an answer while it waits, a look once it finished unread. */
export type ChatAttention = "waiting" | "unread";

export function attentionOf(chat: ChatSummary): ChatAttention | null {
  if (chat.status === "waiting") return "waiting";
  return chat.unread && chat.status === "idle" ? "unread" : null;
}

type Change =
  | { type: "listed"; chat: ChatSummary }
  | { type: "removed"; chatId: string }
  | { type: "model"; model: ChatModel };

/**
 * One list of chats as the core pages it: every chat, or the chats one search finds. Events apply to the pages read so
 * far, and again to each page that arrives after them, so a page read before an event never undoes it.
 */
class PagedChats {
  readonly search: string;
  #pages: ChatPages;
  /** The changes that arrived while a page was on its way, in order. */
  #changes: Change[] = [];
  #reading = 0;
  #retryAfter = 0;
  #read: Promise<void> | null = null;

  constructor(search: string, provisional: readonly ChatSummary[] = []) {
    this.search = search;
    this.#pages = { ...EMPTY_PAGES, chats: provisional };
  }

  get pages(): ChatPages {
    return this.#pages;
  }

  /** Applies a change from the core to the chats read so far. */
  apply(change: Change, keep: (chatId: string) => boolean): boolean {
    if (this.#reading > 0) this.#changes.push(change);
    const chats = applyChange(this.#pages, change, this.search, keep);
    if (chats === this.#pages.chats) return false;
    this.#pages = { ...this.#pages, chats };
    return true;
  }

  /** Changes the chats read so far without the core, as a rename does before it answers. */
  update(map: (chat: ChatSummary) => ChatSummary): boolean {
    let changed = false;
    const chats = this.#pages.chats.map((chat) => {
      const next = map(chat);
      if (next !== chat) changed = true;
      return next;
    });
    if (changed) this.#pages = { ...this.#pages, chats };
    return changed;
  }

  remove(chatId: string): boolean {
    const chats = this.#pages.chats.filter((chat) => chat.id !== chatId);
    if (chats.length === this.#pages.chats.length) return false;
    this.#pages = { ...this.#pages, chats };
    return true;
  }

  /**
   * Reads the first page in place of what was read, or the next page. A first read goes on to the pages after it until
   * it holds `rows` chats, and keeps the rows that `keep` holds, as a deleted chat that offers Undo, which the core no
   * longer lists. Calls `changed` whenever the pages change; does nothing while a read runs, after the last page, or
   * shortly after a page failed.
   */
  read(
    client: CoreClient,
    first: boolean,
    keep: (chatId: string) => boolean,
    changed: () => void,
    now: number,
    rows = 0,
  ): Promise<void> {
    if (this.#read) return this.#read;
    const pages = this.#pages;
    if (!first && (!pages.loaded || pages.next === null || now < this.#retryAfter)) return Promise.resolve();
    const held = first ? pages.chats.filter((chat) => keep(chat.id)) : [];
    this.#reading++;
    this.#pages = { ...pages, loading: true };
    changed();
    const run = async () => {
      try {
        let chats: readonly ChatSummary[] = [];
        let before = first ? null : pages.next;
        do {
          const page = await client.query("chat.list", {
            ...(before === null ? {} : { before }),
            ...(this.search === "" ? {} : { search: this.search }),
          });
          chats = mergePage(first ? chats : this.#pages.chats, page.chats);
          before = page.next;
        } while (first && before !== null && chats.length < rows);
        const undoable = held.filter((chat) => keep(chat.id));
        let next: ChatPages = {
          chats: mergePage(chats, undoable),
          next: before,
          loaded: true,
          loading: false,
          failed: false,
        };
        for (const change of this.#changes) {
          const chats = applyChange(next, change, this.search, keep);
          if (chats !== next.chats) next = { ...next, chats };
        }
        this.#pages = next;
      } catch {
        this.#retryAfter = now + RETRY_MS;
        this.#pages = { ...this.#pages, loading: false, failed: true };
      } finally {
        if (--this.#reading === 0) this.#changes = [];
        this.#read = null;
      }
      changed();
    };
    this.#read = run();
    return this.#read;
  }

  /** Lets the next read start at once, as for a retry the person asks for. */
  allowRetry(): void {
    this.#retryAfter = 0;
  }
}

/** The page's chats after the ones read before it, each chat once, in the core's order. */
function mergePage(kept: readonly ChatSummary[], page: readonly ChatSummary[]): ChatSummary[] {
  const byId = new Map(kept.map((chat) => [chat.id, chat]));
  for (const chat of page) {
    const known = byId.get(chat.id);
    if (!known || chat.updatedAt > known.updatedAt) byId.set(chat.id, chat);
  }
  return [...byId.values()].sort(byRecent);
}

/**
 * The chats after one change. A chat that changed takes its place by when it changed, as long as that place is among
 * the pages read; one the search no longer holds leaves. A removed chat stays while `keep` says so, as a deleted row
 * that still offers Undo.
 */
function applyChange(
  pages: ChatPages,
  change: Change,
  search: string,
  keep: (chatId: string) => boolean,
): readonly ChatSummary[] {
  const { chats } = pages;
  if (change.type === "model") return withModel(chats, change.model);
  if (change.type === "removed") {
    if (keep(change.chatId) || !chats.some((chat) => chat.id === change.chatId)) return chats;
    return chats.filter((chat) => chat.id !== change.chatId);
  }
  const chat = change.chat;
  const present = chats.some((entry) => entry.id === chat.id);
  const rest = present ? chats.filter((entry) => entry.id !== chat.id) : chats;
  if (!chatMatches(chat, search)) return rest;
  if (!present && !pages.loaded) return chats;
  const last = rest.at(-1);
  const inRange = present || pages.next === null || (last !== undefined && byRecent(chat, last) < 0);
  if (!inRange) return chats;
  const index = rest.findIndex((entry) => byRecent(chat, entry) < 0);
  return index === -1 ? [...rest, chat] : [...rest.slice(0, index), chat, ...rest.slice(index)];
}

/** The chats with a model's new name and path where they name it by its key; the same array when none does. */
function withModel(chats: readonly ChatSummary[], model: ChatModel): readonly ChatSummary[] {
  const moved = (entry: ChatModel) =>
    entry.asset === model.asset && (entry.name !== model.name || entry.path !== model.path);
  if (!chats.some((chat) => chat.models.some(moved))) return chats;
  return chats.map((chat) =>
    chat.models.some(moved)
      ? { ...chat, models: chat.models.map((entry) => (entry.asset === model.asset ? model : entry)) }
      : chat,
  );
}

/**
 * The list of chats as the window shows it: read a page at a time, kept current by the core's events, searched by the
 * core after a short pause in typing, with deletes that offer Undo and renames that show at once.
 */
export class ChatList {
  readonly state = new Store<ChatListState>({
    all: EMPTY_PAGES,
    search: "",
    found: null,
    deleted: {},
    renamed: {},
  });
  /** Where the list of all chats was scrolled, so it opens there again, also after a search. */
  scrollTop = 0;
  readonly #client: CoreClient;
  readonly #host: ChatListHost;
  #all = new PagedChats("");
  #found: PagedChats | null = null;
  #cancelSearch: (() => void) | null = null;
  readonly #undoTimers = new Map<string, () => void>();
  readonly #deleting = new Map<string, Promise<boolean>>();
  readonly #restoring = new Set<string>();
  readonly #renaming = new Map<string, { title: string; run: Promise<void> }>();
  readonly #seeing = new Set<string>();
  #started = false;

  constructor(client: CoreClient, host: ChatListHost) {
    this.#client = client;
    this.#host = host;
  }

  /** Reads the first page once, so the list shows at once when the person opens it. */
  load(): Promise<void> {
    if (this.#started) return Promise.resolve();
    this.#started = true;
    return this.#readAll(true);
  }

  /**
   * Reads the chats again in place of what was read, as after the window reconnects, as many as were read, and the
   * search's too. The rows show as they were until the core answered, and deleted rows keep their Undo.
   */
  async reload(): Promise<void> {
    if (!this.#started) return;
    const all = this.#all.pages.chats;
    this.#all = new PagedChats("", all);
    const found = this.#found;
    const searched = found?.pages.chats ?? [];
    if (found) this.#found = new PagedChats(found.search, searched);
    this.#publish();
    await Promise.all([
      this.#readAll(true, all.length),
      this.#found ? this.#readFound(this.#found, true, searched.length) : undefined,
    ]);
  }

  /** Reads the next page of the chats on screen, as the person scrolls near the end. */
  loadMore(): Promise<void> {
    const found = this.#found;
    return found ? this.#readFound(found, false) : this.#readAll(false);
  }

  /** Reads the first page again after it failed, as the person asks. */
  retry(): Promise<void> {
    const found = this.#found;
    const paged = found ?? this.#all;
    paged.allowRetry();
    const first = !paged.pages.loaded;
    return found ? this.#readFound(found, first) : this.#readAll(first);
  }

  /**
   * Sets the search field's text. The matches among the chats read so far show at once; the core searches all of them
   * once the person pauses, and an answer to an earlier text never shows.
   */
  setSearch(text: string): void {
    if (text === this.state.get().search) return;
    this.#cancelSearch?.();
    this.#cancelSearch = null;
    const search = text.trim();
    if (search === "") {
      this.#found = null;
      this.state.patch({ search: text, found: null });
      return;
    }
    if (this.#found?.search === search) {
      this.state.patch({ search: text });
      return;
    }
    const provisional = this.#all.pages.chats.filter((chat) => chatMatches(chat, search));
    const found = new PagedChats(search, provisional);
    this.#found = found;
    this.state.patch({ search: text });
    this.#publish();
    this.#cancelSearch = this.#host.setTimer(SEARCH_DELAY_MS, () => {
      this.#cancelSearch = null;
      void this.#readFound(found, true);
    });
  }

  /** Applies `chat.listed`: a chat started, came back or changed how the list shows it. */
  listed(chat: ChatSummary): void {
    if (this.state.get().deleted[chat.id] && !this.#deleting.has(chat.id)) this.#endUndo(chat.id);
    const renamed = this.#renaming.get(chat.id);
    const shown = renamed ? { ...chat, title: renamed.title } : chat;
    this.#apply({ type: "listed", chat: shown });
  }

  /** Applies `chat.model`: the rows that name the model by its key take its new name and path, where they are. */
  modelMoved(model: ChatModel): void {
    this.#apply({ type: "model", model });
  }

  /** Applies `chat.removed`. A chat another window deleted leaves for good. */
  removed(chatId: string): void {
    const ours = this.#keep(chatId) || this.#deleting.has(chatId);
    this.#apply({ type: "removed", chatId });
    if (!ours) this.#host.gone(chatId, true);
  }

  /** The chat as the list last heard of it, or null when the window read nothing of it. */
  summary(chatId: string): ChatSummary | null {
    const { all, found } = this.state.get();
    return all.chats.find((chat) => chat.id === chatId) ?? found?.chats.find((chat) => chat.id === chatId) ?? null;
  }

  /** What the chats other than `except` need from the person, the strongest first: an answer, then a look. */
  attention(except: string | null): ChatAttention | null {
    const { all, deleted } = this.state.get();
    let result: ChatAttention | null = null;
    for (const chat of all.chats) {
      if (chat.id === except || deleted[chat.id]) continue;
      const attention = attentionOf(chat);
      if (attention === "waiting") return attention;
      result ??= attention;
    }
    return result;
  }

  /**
   * How the chats whose latest model is the tab's stand: one waits for the person, or one works. A model is known by its
   * key once it has one, else by its path.
   */
  statusOf(model: { key: string | null; path: string }): Exclude<ChatStatus, "idle"> | null {
    const { all, deleted } = this.state.get();
    let result: Exclude<ChatStatus, "idle"> | null = null;
    for (const chat of all.chats) {
      const latest = chat.models[0];
      if (deleted[chat.id] || latest === undefined) continue;
      if (model.key === null ? latest.path !== model.path : latest.asset !== model.key) continue;
      if (chat.status === "waiting") return "waiting";
      if (chat.status === "working") result = "working";
    }
    return result;
  }

  /**
   * Deletes a chat. Its row says so with Undo for a few seconds, then goes; a running turn stops at once. Acts once
   * however often it is asked.
   */
  delete(chatId: string): void {
    if (this.state.get().deleted[chatId] || this.#deleting.has(chatId) || this.#restoring.has(chatId)) return;
    const summary = this.summary(chatId);
    this.#setDeleted(chatId, true);
    this.#undoTimers.set(
      chatId,
      this.#host.setTimer(UNDO_MS, () => this.#forget(chatId)),
    );
    const deleting = this.#client.execute("chat.delete", { chatId }).then(
      () => true,
      (error: unknown) => {
        this.#endUndo(chatId);
        if (summary && !this.summary(chatId)) this.#apply({ type: "listed", chat: summary });
        this.#host.alert(`Couldn't delete the chat. ${messageOf(error)}`);
        return false;
      },
    );
    this.#deleting.set(chatId, deleting);
    void deleting.finally(() => this.#deleting.delete(chatId));
  }

  /** Brings a deleted chat back while its row offers Undo. Acts once however often it is asked. */
  async undo(chatId: string): Promise<void> {
    if (!this.state.get().deleted[chatId] || this.#restoring.has(chatId)) return;
    this.#restoring.add(chatId);
    this.#endUndo(chatId);
    try {
      const deleted = await (this.#deleting.get(chatId) ?? Promise.resolve(true));
      if (!deleted) return;
      await this.#client.execute("chat.restore", { chatId });
    } catch (error) {
      this.#drop(chatId);
      this.#host.alert(`Couldn't bring the chat back. ${messageOf(error)}`);
      this.#host.gone(chatId, false);
    } finally {
      this.#restoring.delete(chatId);
    }
  }

  /** Names a chat. The name shows at once and goes back if the core refuses it. An empty or unchanged name does nothing. */
  rename(chatId: string, name: string): Promise<void> {
    const title = name.trim().slice(0, 80);
    const before = this.summary(chatId);
    const running = this.#renaming.get(chatId);
    if (running?.title === title) return running.run;
    if (title === "" || (running === undefined && before !== null && chatName(before) === title)) {
      return Promise.resolve();
    }
    const mine = { title, run: Promise.resolve() };
    const latest = () => this.#renaming.get(chatId) === mine;
    mine.run = (async () => {
      try {
        await running?.run;
        await this.#client.execute("chat.rename", { chatId, title });
      } catch (error) {
        if (!latest()) return;
        this.#renaming.delete(chatId);
        const restored = before?.title ?? null;
        this.#update(chatId, (chat) => ({ ...chat, title: restored }));
        this.#setRenamed(chatId, null);
        this.#host.alert(`Couldn't rename the chat. ${messageOf(error)}`);
        return;
      }
      if (!latest()) return;
      this.#renaming.delete(chatId);
      this.#setRenamed(chatId, null);
    })();
    this.#renaming.set(chatId, mine);
    this.#update(chatId, (chat) => ({ ...chat, title }));
    this.#setRenamed(chatId, title);
    return mine.run;
  }

  /** Tells the core the person sees the chat, so it is no longer marked unread. Asks once at a time. */
  seen(chatId: string): void {
    if (this.#seeing.has(chatId)) return;
    this.#seeing.add(chatId);
    this.#update(chatId, (chat) => (chat.unread ? { ...chat, unread: false } : chat));
    void this.#client
      .execute("chat.seen", { chatId })
      .catch(() => undefined)
      .finally(() => this.#seeing.delete(chatId));
  }

  dispose(): void {
    this.#cancelSearch?.();
    for (const cancel of this.#undoTimers.values()) cancel();
    this.#undoTimers.clear();
  }

  #readAll(first: boolean, rows = 0): Promise<void> {
    const all = this.#all;
    return all.read(this.#client, first, this.#keep, () => this.#all === all && this.#publish(), Date.now(), rows);
  }

  #readFound(found: PagedChats, first: boolean, rows = 0): Promise<void> {
    const changed = () => this.#found === found && this.#publish();
    return found.read(this.#client, first, this.#keep, changed, Date.now(), rows);
  }

  /** Whether a removed chat keeps its row: it offers Undo, or its Undo is on its way. */
  readonly #keep = (chatId: string): boolean =>
    this.state.get().deleted[chatId] === true || this.#restoring.has(chatId);

  #apply(change: Change): void {
    const all = this.#all.apply(change, this.#keep);
    const found = this.#found?.apply(change, this.#keep) ?? false;
    if (all || found) this.#publish();
  }

  #update(chatId: string, map: (chat: ChatSummary) => ChatSummary): void {
    const each = (chat: ChatSummary) => (chat.id === chatId ? map(chat) : chat);
    const all = this.#all.update(each);
    const found = this.#found?.update(each) ?? false;
    if (all || found) this.#publish();
  }

  #publish(): void {
    const found = this.#found;
    this.state.patch({
      all: this.#all.pages,
      found: found ? { ...found.pages, search: found.search } : null,
    });
  }

  #setDeleted(chatId: string, deleted: boolean): void {
    const { [chatId]: _was, ...rest } = this.state.get().deleted;
    this.state.patch({ deleted: deleted ? { ...rest, [chatId]: true } : rest });
  }

  #setRenamed(chatId: string, title: string | null): void {
    const { [chatId]: _was, ...rest } = this.state.get().renamed;
    this.state.patch({ renamed: title === null ? rest : { ...rest, [chatId]: title } });
  }

  /** Ends the Undo of a deleted chat's row, which shows the chat again. */
  #endUndo(chatId: string): void {
    this.#undoTimers.get(chatId)?.();
    this.#undoTimers.delete(chatId);
    if (this.state.get().deleted[chatId]) this.#setDeleted(chatId, false);
  }

  /** The Undo of a deleted chat ended: its row goes, and the window forgets the chat. */
  #forget(chatId: string): void {
    this.#undoTimers.delete(chatId);
    if (!this.state.get().deleted[chatId]) return;
    this.#setDeleted(chatId, false);
    this.#drop(chatId);
    this.#host.gone(chatId, false);
  }

  #drop(chatId: string): void {
    const all = this.#all.remove(chatId);
    const found = this.#found?.remove(chatId) ?? false;
    if (all || found) this.#publish();
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
