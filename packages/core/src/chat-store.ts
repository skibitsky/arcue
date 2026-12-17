import { type ChatModel, type ChatStatus, type ChatSummary, chatSummarySchema } from "@arcue/protocol";
import type { ArcueDatabase } from "./database";
import { basename } from "./paths";
import type { Database, SqlRow, SqlValue } from "./platform";

/** How many chats a page of the list holds. */
export const LIST_PAGE = 30;
/** How many of a chat's models the list names, the latest first, each path once. */
const LISTED_MODELS = 20;
/** How long the start of a chat's first message is in the list. */
export const PREVIEW_CHARS = 200;

/** A chat's row, without its blocks. */
export interface ChatRecord {
  id: string;
  title: string | null;
  preview: string;
  provider: string;
  /** The agent's id for the chat's conversation. */
  thread: string | null;
  status: ChatStatus;
  /** The core that drives the chat's agent while a turn runs, and when it last said it still does. */
  driver: string | null;
  drivenAt: number | null;
  updatedAt: number;
  deletedAt: number | null;
  /** Counts the writes of the chat's conversation, so a core can tell that another wrote it since it read it. */
  revision: number;
  /** The queue and the turn after the last block, as JSON. */
  head: string;
}

/** A finished turn as the database keeps it, with its items as JSON. */
export interface StoredBlock {
  seq: number;
  items: string;
}

/** One write of a chat by the core that drives it, which takes place only while the chat's revision is `revision`. */
export interface ChatWrite {
  /** The revision the core last read or wrote; ignored for a new chat. */
  revision: number;
  head: string;
  thread: string | null;
  status: ChatStatus;
  now: number;
  updatedAt: number;
  /** When the chat came to need the person, since the last write; null when it didn't. */
  needed: number | null;
  /** When the person saw the chat, since the last write; null when they didn't. */
  read: number | null;
  blocks: readonly { seq: number; at: number; items: string }[];
  /** The models messages were sent on since the last write, by permanent id, and when. */
  models: readonly { asset: string; at: number }[];
  /** What the agent was told of models since the last write, by permanent id, as `briefed` gives it back; null forgets it. */
  briefed: readonly { asset: string; at: number; value: string | null }[];
  /** Makes the chat's row: for its first write. */
  create: { provider: string; preview: string } | null;
  /** Whether how the list shows the chat changed, so other cores tell their windows. */
  listed: boolean;
}

/** A chat that changed as the list shows it, by the core that changed it. */
export interface ListChange {
  id: string;
  changed: number;
  by: string | null;
  deleted: boolean;
}

/** A chat's row as far as a core that holds the chat checks it for another core's writes. */
export interface ChatCheck {
  revision: number;
  title: string | null;
  deleted: boolean;
  status: ChatStatus;
  driver: string | null;
  drivenAt: number | null;
}

/**
 * The chats of Arcue's database. Every core reads them; a chat's conversation is written only by the core that read its
 * latest revision, and how the list shows it by any core.
 */
export class ChatStore {
  readonly #db: ArcueDatabase;
  /** This core's id, which marks the chats it drives and the changes it made. */
  readonly core: string;

  /** Why the database keeps no chats, as when a failed update left it on a schema without them; null when it does. */
  readonly missing: string | null;

  /** Whether the database names the keys that keys were handed over to, which a read-only older one may not. */
  readonly #aliased: boolean;

  constructor(db: ArcueDatabase, core: string) {
    this.#db = db;
    this.core = core;
    const found = db.get("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'chat_model'");
    this.missing = found ? null : (db.readOnly ?? "Arcue's data keeps no chats.");
    this.#aliased =
      db.get("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'asset_alias'") !== undefined;
  }

  /** Why the database takes no writes, or null when it does. */
  get readOnly(): string | null {
    return this.#db.readOnly;
  }

  get project(): string | null {
    return this.#db.mainProject;
  }

  record(id: string): ChatRecord | null {
    const row = this.#db.get(
      `SELECT id, title, preview, provider, agent_thread, status, driver, driven_at, updated_at, deleted_at, revision, head
       FROM chat WHERE id = ?`,
      [id],
    );
    if (!row) return null;
    return {
      id: text(row.id),
      title: maybeText(row.title),
      preview: text(row.preview),
      provider: text(row.provider),
      thread: maybeText(row.agent_thread),
      status: status(row.status),
      driver: maybeText(row.driver),
      drivenAt: maybeNumber(row.driven_at),
      updatedAt: number(row.updated_at),
      deletedAt: maybeNumber(row.deleted_at),
      revision: number(row.revision),
      head: text(row.head),
    };
  }

  /** The chat's blocks before the block `before`, or its newest without, newest first, at most `limit`. */
  blocks(id: string, before: number | null, limit: number): StoredBlock[] {
    const rows =
      before === null
        ? this.#db.all("SELECT seq, items FROM chat_block WHERE chat_id = ? ORDER BY seq DESC LIMIT ?", [id, limit])
        : this.#db.all("SELECT seq, items FROM chat_block WHERE chat_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?", [
            id,
            before,
            limit,
          ]);
    return rows.map((row) => ({ seq: number(row.seq), items: text(row.items) }));
  }

  /** The chat's revision after the write, or null when another core wrote the chat since `revision`, or made it. */
  write(id: string, change: ChatWrite): number | null {
    const project = this.project;
    if (project === null) throw new Error("Arcue's database has no project for chats.");
    return this.#db.transaction((db) => {
      const changed = change.listed || change.create ? nextChange(db) : null;
      const driver = change.status === "idle" ? null : this.core;
      const drivenAt = driver === null ? null : change.now;
      let revision: number;
      if (change.create) {
        const made = db.run(
          `INSERT INTO chat (id, project_id, title, preview, provider, agent_thread, status, driver, driven_at, needed_at,
             created_at, updated_at, read_at, deleted_at, revision, changed, changed_by, head)
           VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, ?)
           ON CONFLICT (id) DO NOTHING`,
          [
            id,
            project,
            change.create.preview,
            change.create.provider,
            change.thread,
            change.status,
            driver,
            drivenAt,
            change.needed,
            change.now,
            change.updatedAt,
            change.read ?? change.now,
            changed,
            this.core,
            change.head,
          ],
        );
        if (made.changes === 0) return null;
        revision = 1;
      } else {
        const updated = db.run(
          `UPDATE chat SET head = ?, agent_thread = ?, status = ?, driver = ?, driven_at = ?,
             updated_at = MAX(updated_at, ?),
             needed_at = COALESCE(MAX(?, COALESCE(read_at, -1) + 1), needed_at),
             read_at = COALESCE(MAX(?, COALESCE(read_at, -1), COALESCE(needed_at, -1)), read_at),
             revision = revision + 1,
             changed = COALESCE(?, changed),
             changed_by = CASE WHEN ? IS NULL THEN changed_by ELSE ? END
           WHERE id = ? AND revision = ?`,
          [
            change.head,
            change.thread,
            change.status,
            driver,
            drivenAt,
            change.updatedAt,
            change.needed,
            change.read,
            changed,
            changed,
            this.core,
            id,
            change.revision,
          ],
        );
        if (updated.changes === 0) return null;
        revision = change.revision + 1;
      }
      for (const block of change.blocks) {
        db.run("INSERT INTO chat_block (chat_id, seq, at, items) VALUES (?, ?, ?, ?)", [
          id,
          block.seq,
          block.at,
          block.items,
        ]);
      }
      for (const model of change.models) {
        db.run(
          `INSERT INTO chat_model (chat_id, asset_id, first_at, last_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (chat_id, asset_id) DO UPDATE SET last_at = MAX(last_at, excluded.last_at)`,
          [id, model.asset, model.at, model.at],
        );
      }
      for (const model of change.briefed) {
        db.run(
          `INSERT INTO chat_model (chat_id, asset_id, first_at, last_at, briefed_version) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (chat_id, asset_id) DO UPDATE SET briefed_version = excluded.briefed_version`,
          [id, model.asset, model.at, model.at, model.value],
        );
      }
      return revision;
    });
  }

  /**
   * Changes the chat's head as `edit` says, while its revision is `revision`. Gives the revision after the write, or null
   * when another write came first or `edit` keeps the head as it is.
   */
  editHead(id: string, revision: number, edit: (head: string) => string | null): number | null {
    return this.#db.transaction((db) => {
      const row = db.get("SELECT head FROM chat WHERE id = ? AND revision = ?", [id, revision]);
      if (!row) return null;
      const head = edit(text(row.head));
      if (head === null) return null;
      db.run("UPDATE chat SET head = ?, revision = revision + 1 WHERE id = ? AND revision = ?", [head, id, revision]);
      return revision + 1;
    });
  }

  /** Names the chat as the person asks. False when there is no such chat. */
  rename(id: string, title: string): boolean {
    return this.#change("UPDATE chat SET title = ?, changed = ?, changed_by = ? WHERE id = ?", (changed) => [
      title,
      changed,
      this.core,
      id,
    ]);
  }

  /** Names the chat as the agent suggests, unless it has a name. False when it had one. */
  name(id: string, title: string): boolean {
    return this.#change(
      "UPDATE chat SET title = ?, changed = ?, changed_by = ? WHERE id = ? AND title IS NULL",
      (changed) => [title, changed, this.core, id],
    );
  }

  /** Takes the chat out of the list. False when it was out already, or there is no such chat. */
  remove(id: string, now: number): boolean {
    return this.#change(
      "UPDATE chat SET deleted_at = ?, changed = ?, changed_by = ? WHERE id = ? AND deleted_at IS NULL",
      (changed) => [now, changed, this.core, id],
    );
  }

  /** Brings the chat back into the list. False when it was in it, or there is no such chat. */
  restore(id: string): boolean {
    return this.#change(
      "UPDATE chat SET deleted_at = NULL, changed = ?, changed_by = ? WHERE id = ? AND deleted_at IS NOT NULL",
      (changed) => [changed, this.core, id],
    );
  }

  /** The person saw the chat. True when the list marked it unread until now. */
  seen(id: string, now: number): boolean {
    const unread = this.#db.get(
      "SELECT 1 AS unread FROM chat WHERE id = ? AND needed_at IS NOT NULL AND (read_at IS NULL OR needed_at > read_at)",
      [id],
    );
    if (!unread) return false;
    return this.#change(
      `UPDATE chat SET read_at = MAX(?, needed_at), changed = ?, changed_by = ?
       WHERE id = ? AND needed_at IS NOT NULL AND (read_at IS NULL OR needed_at > read_at)`,
      (changed) => [now, changed, this.core, id],
    );
  }

  /** Says that this core still drives the chats it drives. */
  beat(now: number): void {
    this.#db.transaction((db) => db.run("UPDATE chat SET driven_at = ? WHERE driver = ?", [now, this.core]));
  }

  /**
   * Ends the turns of chats whose core stopped saying it drives them before `staleBefore`, as when it crashed: they show
   * idle, and need the person. The next core that opens one finds its turn cut off. Returns their ids.
   */
  settle(staleBefore: number): string[] {
    const stale = this.#db.all(
      "SELECT id, driver, driven_at FROM chat WHERE driver IS NOT NULL AND driven_at < ? AND driver != ?",
      [staleBefore, this.core],
    );
    if (stale.length === 0) return [];
    return this.#db.transaction((db) =>
      stale.flatMap((row) => {
        const done = db.run(
          `UPDATE chat SET status = 'idle', driver = NULL, driven_at = NULL, revision = revision + 1,
             needed_at = MAX(driven_at, COALESCE(read_at, -1) + 1), changed = ?, changed_by = ?
           WHERE id = ? AND driver = ? AND driven_at = ?`,
          [nextChange(db), this.core, row.id ?? null, row.driver ?? null, row.driven_at ?? null],
        );
        return done.changes > 0 ? [text(row.id)] : [];
      }),
    );
  }

  /** The latest change of how the list shows a chat, which `changesSince` counts from. */
  latestChange(): number {
    return number(this.#db.get("SELECT COALESCE(MAX(changed), 0) AS changed FROM chat")?.changed ?? 0);
  }

  changesSince(after: number): ListChange[] {
    return this.#db
      .all("SELECT id, changed, changed_by, deleted_at FROM chat WHERE changed > ? ORDER BY changed LIMIT 500", [after])
      .map((row) => ({
        id: text(row.id),
        changed: number(row.changed),
        by: maybeText(row.changed_by),
        deleted: row.deleted_at !== null,
      }));
  }

  /** Changes each time another connection commits a write, so a core can tell cheaply whether to look. */
  dataVersion(): number {
    return number(this.#db.get("PRAGMA data_version")?.data_version ?? 0);
  }

  checks(ids: readonly string[]): Map<string, ChatCheck> {
    const found = new Map<string, ChatCheck>();
    for (let start = 0; start < ids.length; start += 200) {
      const part = ids.slice(start, start + 200);
      const rows = this.#db.all(
        `SELECT id, revision, title, deleted_at, status, driver, driven_at FROM chat WHERE id IN (${marks(part.length)})`,
        part,
      );
      for (const row of rows) {
        found.set(text(row.id), {
          revision: number(row.revision),
          title: maybeText(row.title),
          deleted: row.deleted_at !== null,
          status: status(row.status),
          driver: maybeText(row.driver),
          drivenAt: maybeNumber(row.driven_at),
        });
      }
    }
    return found;
  }

  /**
   * A page of the chats, the one that changed last first. A chat whose core stopped saying it drives it before
   * `staleBefore` shows idle.
   */
  list(
    options: { before?: string; search?: string },
    staleBefore: number,
  ): { chats: ChatSummary[]; next: string | null } {
    const project = this.project;
    if (project === null) return { chats: [], next: null };
    const where = ["project_id = ?", "deleted_at IS NULL"];
    const params: SqlValue[] = [project];
    if (options.before !== undefined) {
      const cursor = /^(\d{1,16}):(chat_[0-9a-z]{26})$/.exec(options.before);
      if (!cursor) return { chats: [], next: null };
      where.push("(updated_at, id) < (?, ?)");
      params.push(Number(cursor[1]), cursor[2] ?? "");
    }
    const search = options.search?.trim() ?? "";
    if (search !== "") {
      const pattern = `%${search.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
      where.push(
        `(title LIKE ? ESCAPE '\\' OR preview LIKE ? ESCAPE '\\' OR EXISTS (
           SELECT 1 FROM chat_model JOIN asset ON asset.id = chat_model.asset_id
           WHERE chat_model.chat_id = chat.id
             AND substr(asset.path, length(rtrim(asset.path, replace(asset.path, '/', ''))) + 1) LIKE ? ESCAPE '\\'))`,
      );
      params.push(pattern, pattern, pattern);
    }
    const rows = this.#db.all(
      `SELECT ${SUMMARY_COLUMNS} FROM chat WHERE ${where.join(" AND ")}
       ORDER BY updated_at DESC, id DESC LIMIT ?`,
      [...params, LIST_PAGE + 1],
    );
    const page = rows.slice(0, LIST_PAGE);
    const last = page.at(-1);
    return {
      chats: this.#summaries(page, staleBefore),
      next: rows.length > LIST_PAGE && last ? `${number(last.updated_at)}:${text(last.id)}` : null,
    };
  }

  /** The chat as the list shows it; null when it is out of the list or there is no such chat. */
  summary(id: string, staleBefore: number): ChatSummary | null {
    const row = this.#db.get(`SELECT ${SUMMARY_COLUMNS} FROM chat WHERE id = ? AND deleted_at IS NULL`, [id]);
    return row ? (this.#summaries([row], staleBefore)[0] ?? null) : null;
  }

  /** Where Arcue last saw a model, by its permanent id, and the root of its repository there. */
  asset(id: string): { path: string; root: string | null } | null {
    const row = this.#db.get("SELECT path, root FROM asset WHERE id = ?", [id]);
    return row ? { path: text(row.path), root: maybeText(row.root) } : null;
  }

  /** Where Arcue last saw each model with a permanent id, and the root of its repository there. */
  assets(): { path: string; root: string | null }[] {
    return this.#db.all("SELECT path, root FROM asset", []).map((row) => ({
      path: text(row.path),
      root: maybeText(row.root),
    }));
  }

  /** The keys that models' keys among `ids` were handed over to, by the key handed over. */
  aliases(ids: readonly string[]): Map<string, string> {
    const found = new Map<string, string>();
    if (!this.#aliased || ids.length === 0) return found;
    const rows = this.#db.all(`SELECT id, to_id FROM asset_alias WHERE id IN (${marks(ids.length)})`, ids);
    for (const row of rows) found.set(text(row.id), text(row.to_id));
    return found;
  }

  /** What the chat last told its agent of the model, as a write gave it; null when nothing. */
  briefed(id: string, asset: string): string | null {
    const row = this.#db.get("SELECT briefed_version FROM chat_model WHERE chat_id = ? AND asset_id = ?", [id, asset]);
    return maybeText(row?.briefed_version);
  }

  /** Finished blocks are indexed on insert. Only the live heads of chats on this model need to be inspected. */
  needsVersion(asset: string, version: string): boolean {
    if (this.#db.readOnly !== null) return true;
    return (
      this.#db.get(
        `WITH keys(id) AS (SELECT ? UNION ALL SELECT id FROM asset_alias WHERE to_id = ?),
              paths(value) AS (VALUES ('$.queue'), ('$.items'))
         SELECT 1 FROM chat_baseline WHERE asset_id IN keys AND version = ?
         UNION ALL
         SELECT 1 FROM chat, paths, json_each(CASE WHEN json_valid(head) THEN head END, paths.value) AS item
         WHERE chat.id IN (SELECT chat_id FROM chat_model WHERE asset_id IN keys)
           AND instr(head, ?) AND item.type = 'object'
           AND item.value ->> '$.asset' IN keys
           AND item.value ->> '$.comparison.version' = ?
         LIMIT 1`,
        [asset, asset, version, version, version],
      ) !== undefined
    );
  }

  /**
   * The chats besides `except` whose turn another core runs on the model now, by its permanent id, as their head says.
   * A chat whose core stopped saying it drives it before `staleBefore` runs no turn.
   */
  workingOn(asset: string, except: string, staleBefore: number): string[] {
    return this.#db
      .all(
        `SELECT id FROM chat
         WHERE driver IS NOT NULL AND driver != ? AND status != 'idle' AND driven_at >= ? AND id != ?
           AND deleted_at IS NULL
           AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(head) THEN head ELSE '{}' END, '$.working')
                       WHERE json_each.value = ?${
                         this.#aliased ? " OR json_each.value IN (SELECT id FROM asset_alias WHERE to_id = ?)" : ""
                       })`,
        [this.core, staleBefore, except, asset, ...(this.#aliased ? [asset] : [])],
      )
      .map((row) => text(row.id));
  }

  #summaries(rows: readonly SqlRow[], staleBefore: number): ChatSummary[] {
    const ids = rows.map((row) => text(row.id));
    const models = new Map<string, ChatModel[]>();
    if (ids.length > 0) {
      const found = this.#db.all(
        `SELECT chat_model.chat_id, chat_model.asset_id, asset.path
         FROM chat_model JOIN asset ON asset.id = chat_model.asset_id
         WHERE chat_model.chat_id IN (${marks(ids.length)})
         ORDER BY chat_model.chat_id, chat_model.last_at DESC, chat_model.first_at DESC`,
        ids,
      );
      for (const row of found) {
        const list = models.get(text(row.chat_id)) ?? [];
        models.set(text(row.chat_id), list);
        const path = text(row.path);
        if (list.length < LISTED_MODELS && !list.some((model) => model.path === path)) {
          list.push({ asset: text(row.asset_id), name: basename(path), path });
        }
      }
    }
    return rows.flatMap((row): ChatSummary[] => {
      const id = text(row.id);
      const provider = chatSummarySchema.shape.provider.safeParse(row.provider);
      if (!provider.success) return [];
      const drivenAt = maybeNumber(row.driven_at);
      const shown = status(row.status);
      const neededAt = maybeNumber(row.needed_at);
      const readAt = maybeNumber(row.read_at);
      return [
        {
          id,
          title: maybeText(row.title),
          preview: text(row.preview),
          provider: provider.data,
          status: shown !== "idle" && (drivenAt === null || drivenAt < staleBefore) ? "idle" : shown,
          unread: neededAt !== null && (readAt === null || neededAt > readAt),
          models: models.get(id) ?? [],
          updatedAt: number(row.updated_at),
        },
      ];
    });
  }

  /** Runs one update that changes how the list shows a chat, as the next change. True when it changed a row. */
  #change(sql: string, params: (changed: number) => SqlValue[]): boolean {
    return this.#db.transaction((db) => db.run(sql, params(nextChange(db))).changes > 0);
  }
}

const SUMMARY_COLUMNS = "id, title, preview, provider, status, driven_at, needed_at, read_at, updated_at";

/**
 * Marks the chats that worked on a model, by its permanent id, as changed in how the list shows them, in the caller's
 * transaction, so other cores show them again with the model where it is now. Gives their ids.
 */
export function touchChatsOf(db: Database, asset: string, by: string | null): string[] {
  const ids = db.all("SELECT chat_id FROM chat_model WHERE asset_id = ?", [asset]).map((row) => text(row.chat_id));
  if (ids.length === 0) return ids;
  db.run(
    "UPDATE chat SET changed = ?, changed_by = ? WHERE id IN (SELECT chat_id FROM chat_model WHERE asset_id = ?)",
    [nextChange(db), by, asset],
  );
  return ids;
}

function nextChange(db: Database): number {
  return number(db.get("SELECT COALESCE(MAX(changed), 0) + 1 AS next FROM chat")?.next ?? 1);
}

function marks(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function text(value: SqlValue | undefined): string {
  if (typeof value !== "string") throw new Error(`Arcue's database holds ${String(value)} where it keeps text.`);
  return value;
}

function maybeText(value: SqlValue | undefined): string | null {
  return value === null || value === undefined ? null : text(value);
}

function number(value: SqlValue | undefined): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  throw new Error(`Arcue's database holds ${String(value)} where it keeps a number.`);
}

function maybeNumber(value: SqlValue | undefined): number | null {
  return value === null || value === undefined ? null : number(value);
}

function status(value: SqlValue | undefined): ChatStatus {
  const parsed = chatSummarySchema.shape.status.safeParse(value);
  return parsed.success ? parsed.data : "idle";
}
