import { type AgentInstaller, AgentStartError, CodexProvider, type ToolServer } from "@arcue/agents";
import { type CodexHome, FakeCodex } from "@arcue/agents/testing";
import type { ChatChange, ChatItem, ChatState, ChatSummary, EventPayload } from "@arcue/protocol";
import { onTestFinished } from "vitest";
import { Ulids } from "./comment-ids";
import type { ArcueCore } from "./core";
import type { AgentHost, BlenderHost, Database } from "./platform";
import { openTestDatabase } from "./test-database";
import {
  type FakeWindow,
  HERO,
  heroFiles,
  openAsset,
  type SecondCore,
  startSecondCore,
  startTestCore,
  type TestCore,
} from "./test-support";

const chatIds = new Ulids("chat_");

/** A new chat id, as a window picks one for a new chat. */
export function newChatId(): string {
  return chatIds.next(Date.UTC(2026, 9, 8));
}

export interface ChatSetup {
  /** Whether the sign-in Codex's other apps share is signed in; true unless a test says otherwise. */
  signedIn?: boolean;
  /** Whether Arcue's own sign-in for Codex is signed in. */
  ownSignedIn?: boolean;
  missing?: boolean;
  /** Downloads Codex for the provider, which offers the download only with it. */
  install?: AgentInstaller;
  readOnlyFolders?: string[];
  prepare?: (fake: FakeCodex) => void;
  /** Whether the person set Codex up in Arcue before; true unless a test says otherwise. */
  connected?: boolean;
  /** Whether that setup chose Arcue's own sign-in. */
  ownSignIn?: boolean;
  tools?: ToolServer;
  /** Where the host finds Blender, when it looks. */
  blender?: BlenderHost;
  log?: (line: string) => void;
  /** Whether the cores keep a database, or how they open it; true unless a test says otherwise. */
  database?: boolean | ((path: string) => Database);
  /** More files besides the hero model and the settings. */
  files?: Record<string, string>;
}

type Send = (
  text: string,
  more?: { chatId?: string; assetId?: string | null; when?: "now" | "queue"; itemId?: string },
) => Promise<{ delivered: "turn" | "steer" | "queue" }>;

/** A core's window as a chat test drives it. */
export interface ChatWindow {
  window: FakeWindow;
  state(chatId?: string): Promise<ChatState>;
  send: Send;
  untilIdle(chatId?: string): Promise<ChatState>;
}

export interface ChatTest extends TestCore, ChatWindow {
  /** The hero model, open in the first core. */
  assetId: string;
  /** The chat the test talks in, unless it names another. */
  chatId: string;
  agents: AgentHost;
  fakes: FakeCodex[];
  /** Whether each start of Codex used Arcue's own sign-in. */
  starts: boolean[];
  fake(): FakeCodex;
  /** The changes of the test's chat, as the first core's window got them. */
  changes: ChatChange[];
  /** The list changes the first core's window got. */
  listed: ChatSummary[];
  removed: string[];
  /** Every core of the test, which `settle` waits for. */
  cores: ArcueCore[];
  settle(): Promise<void>;
  /** A connection of the test's own to the cores' database. */
  sql(): Database;
}

export async function setupChat(options: ChatSetup = {}): Promise<ChatTest> {
  const fakes: FakeCodex[] = [];
  const starts: boolean[] = [];
  const home: CodexHome = { threads: new Map(), ids: 0 };
  const agents: AgentHost = {
    createProviders: ({ clock, log }) => [
      new CodexProvider({
        clock,
        log,
        clientVersion: "0.2.0",
        ...(options.readOnlyFolders ? { readOnlyFolders: options.readOnlyFolders } : {}),
        ...(options.install ? { install: options.install } : {}),
        start: async ({ ownSignIn }) => {
          if (options.missing) throw new AgentStartError("missing", "Codex is not installed.");
          starts.push(ownSignIn);
          const fake = new FakeCodex(home);
          fake.signedIn = ownSignIn ? (options.ownSignedIn ?? false) : (options.signedIn ?? true);
          options.prepare?.(fake);
          fakes.push(fake);
          return { channel: fake.channel };
        },
      }),
    ],
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.blender ? { blender: options.blender } : {}),
  };
  const connected = options.connected ?? true;
  const settings: Record<string, string> = connected
    ? {
        "/app-data/settings.json": JSON.stringify({
          agents: { codex: { connected, ...(options.ownSignIn ? { ownSignIn: true } : {}) } },
        }),
      }
    : {};
  const test = await startTestCore(
    { ...heroFiles(), ...settings, ...options.files },
    {
      agents,
      database: options.database ?? true,
      ...(options.log ? { core: { log: options.log } } : {}),
    },
  );
  const assetId = await openAsset(test);
  const chatId = newChatId();
  const changes: ChatChange[] = [];
  const listed: ChatSummary[] = [];
  const removed: string[] = [];
  test.window.client.subscribe("chat.changed", (event: EventPayload<"chat.changed">) => {
    if (event.chatId === chatId) changes.push(...event.changes);
  });
  test.window.client.subscribe("chat.listed", ({ chat }) => listed.push(chat));
  test.window.client.subscribe("chat.removed", ({ chatId: id }) => removed.push(id));
  const cores = [test.core];
  const settle = async () => {
    for (let index = 0; index < 30; index++) await Promise.resolve();
    for (const core of cores) await core.idle();
    for (let index = 0; index < 30; index++) await Promise.resolve();
  };
  const sql = () => {
    if (test.databasePath === null) throw new Error("The test's cores keep no database.");
    const db = openTestDatabase(test.databasePath);
    onTestFinished(() => db.close());
    return db;
  };
  return {
    ...test,
    ...chatWindow(test.window, { chatId, assetId, settle, advance: (ms) => test.clock.advance(ms) }),
    assetId,
    chatId,
    agents,
    fakes,
    starts,
    fake: () => {
      const last = fakes.at(-1);
      if (!last) throw new Error("Codex has not started.");
      return last;
    },
    changes,
    listed,
    removed,
    cores,
    settle,
    sql,
  };
}

/** A second core on the test's files, database and agents, with the hero model open in its window. */
export async function secondChatCore(
  test: ChatTest,
  options: Parameters<typeof startSecondCore>[1] = {},
): Promise<SecondCore & ChatWindow & { assetId: string }> {
  const second = await startSecondCore(test, options);
  test.cores.push(second.core);
  const { assetId } = await second.window.client.execute("asset.open", { path: HERO });
  await test.settle();
  return {
    ...second,
    ...chatWindow(second.window, {
      chatId: test.chatId,
      assetId,
      settle: test.settle,
      advance: (ms) => test.clock.advance(ms),
    }),
    assetId,
  };
}

/**
 * Stops a core, the test's first unless it names another, as when Arcue quits, or with `crash` as when its process
 * dies and writes nothing more, and starts another in its place.
 */
export async function restartChat(
  test: ChatTest,
  from: { core: ArcueCore } = test,
  options: { crash?: boolean } = {},
): Promise<SecondCore & ChatWindow & { assetId: string }> {
  test.cores.splice(test.cores.indexOf(from.core), 1);
  if (options.crash) {
    test.platform.failSql = () => true;
    from.core.dispose();
    test.platform.failSql = null;
  } else {
    await from.core.shutdown();
  }
  return secondChatCore(test);
}

function chatWindow(
  window: FakeWindow,
  defaults: { chatId: string; assetId: string; settle(): Promise<void>; advance(ms: number): void },
): ChatWindow {
  const state = (chatId = defaults.chatId) => window.client.query("chat.get", { chatId });
  return {
    window,
    state,
    send: (text, more = {}) =>
      window.client.execute("chat.send", {
        chatId: more.chatId ?? defaults.chatId,
        assetId: more.assetId === undefined ? defaults.assetId : more.assetId,
        text,
        ...(more.when ? { when: more.when } : {}),
        ...(more.itemId ? { itemId: more.itemId } : {}),
      }),
    untilIdle: async (chatId = defaults.chatId) => {
      for (let attempt = 0; attempt < 20; attempt++) {
        await defaults.settle();
        defaults.advance(100);
        const shown = await state(chatId);
        if (shown.status === "idle" && !shown.loading) return shown;
      }
      throw new Error(`The chat did not go idle: ${JSON.stringify(await state(chatId))}`);
    },
  };
}

/** Lets microtasks and timers run without waiting for the cores to go idle. */
export async function pump(test: TestCore, ms = 100, rounds = 20): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    for (let index = 0; index < 50; index++) await Promise.resolve();
    test.clock.advance(ms);
  }
  for (let index = 0; index < 50; index++) await Promise.resolve();
}

/** The model line a message on the model shows with. */
export function modelLine(itemId: string, asset: string, name = "Hero.fbx"): ChatItem {
  return { kind: "model", id: `${itemId}:model`, asset, name };
}

/** What the person wrote, in order. */
export function userTexts(items: readonly ChatItem[]): string[] {
  return items.flatMap((item) => (item.kind === "user" ? [item.text] : []));
}

/** The chat's row and blocks as the database has them. */
export function storedChat(
  db: Database,
  chatId: string,
): {
  row: Record<string, unknown>;
  head: { queue: { text: string; itemId?: string; failed?: string }[]; items: ChatItem[]; running?: boolean } & Record<
    string,
    unknown
  >;
  blocks: ChatItem[][];
} | null {
  const row = db.get("SELECT * FROM chat WHERE id = ?", [chatId]);
  if (!row) return null;
  const blocks = db
    .all("SELECT items FROM chat_block WHERE chat_id = ? ORDER BY seq", [chatId])
    .map((block) => JSON.parse(String(block.items)) as ChatItem[]);
  return { row: { ...row }, head: JSON.parse(String(row.head)), blocks };
}

/** Every item the chat's blocks keep, in order. */
export function blockItems(db: Database, chatId: string): ChatItem[] {
  return storedChat(db, chatId)?.blocks.flat() ?? [];
}
