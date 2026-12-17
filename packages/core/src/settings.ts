import type {
  AgentProviderId,
  AgentSettings,
  ListenerErrorHandler,
  Settings,
  VersionHistorySettings,
} from "@arcue/protocol";
import {
  agentProviderIdSchema,
  agentSettingsSchema,
  DEFAULT_VERSIONS_KEPT,
  DEFAULT_VERSIONS_LIMIT_MB,
  settingsSchema,
  versionHistorySettingsSchema,
} from "@arcue/protocol";
import { z } from "zod";
import type { JsoncEntry } from "./jsonc";
import { formatJsonc, parseJsonc } from "./jsonc";
import { joinPath } from "./paths";
import type { Platform } from "./platform";
import { SETTINGS_LOCK } from "./review-store";
import { Serial } from "./serial";

const storedAgentSettingsSchema = z
  .object({
    connected: agentSettingsSchema.shape.connected.catch(undefined),
    model: agentSettingsSchema.shape.model.catch(undefined),
    effort: agentSettingsSchema.shape.effort.catch(undefined),
    ownSignIn: agentSettingsSchema.shape.ownSignIn.catch(undefined),
  })
  .catch({})
  .transform((entry): AgentSettings => definedOnly(entry));

const storedAgentsSchema = z
  .record(z.string(), z.unknown())
  .transform((entries) => {
    const known: Partial<Record<AgentProviderId, AgentSettings>> = {};
    for (const id of agentProviderIdSchema.options) {
      const entry = storedAgentSettingsSchema.parse(entries[id]);
      if (Object.keys(entry).length > 0) known[id] = entry;
    }
    return Object.keys(known).length > 0 ? known : undefined;
  })
  .optional()
  .catch(undefined);

const storedVersionHistorySchema = z
  .object({
    maxVersionsPerModel: versionHistorySettingsSchema.shape.maxVersionsPerModel.catch(undefined),
    maxMegabytesPerModel: versionHistorySettingsSchema.shape.maxMegabytesPerModel.catch(undefined),
  })
  .transform((limits): VersionHistorySettings | undefined => {
    const kept = definedOnly(limits);
    return Object.keys(kept).length > 0 ? kept : undefined;
  })
  .optional()
  .catch(undefined);

/** Reads each setting on its own, so that a value this build can't use gives that setting's default alone. */
const storedSettingsSchema = z
  .object({
    coordinates: settingsSchema.shape.coordinates.catch("y-up"),
    authorName: settingsSchema.shape.authorName.catch(undefined),
    versionHistory: storedVersionHistorySchema,
    agents: storedAgentsSchema,
    setupDone: settingsSchema.shape.setupDone.catch(undefined),
  } satisfies { [Key in keyof Settings]-?: z.ZodType })
  .transform((settings): Settings => definedOnly(settings));

export const defaultSettings: Settings = { coordinates: "y-up" };

/** The settings' file in the app data folder. */
export const SETTINGS_FILE = "settings.json";

/** Where a `settings.json` that is not a JSON object goes, so the next write starts afresh without losing it. */
export const BROKEN_SETTINGS_FILE = "settings.broken.json";

/**
 * App settings in `settings.json` in the app data folder, which every Arcue that uses the folder shares. The file is
 * JSON with comments: Arcue writes every setting it knows under a short comment for the person or agent who edits it,
 * and reads comments and trailing commas anywhere. A missing file gives the defaults, and a value this build cannot use
 * gives that setting's default.
 */
export class SettingsStore {
  readonly #platform: Platform;
  readonly #changed: ((settings: Settings) => void) | undefined;
  readonly #serial = new Serial();
  #settings: Settings = defaultSettings;
  #stopWatching: (() => void) | null = null;
  #disposed = false;

  constructor(platform: Platform, changed?: (settings: Settings) => void) {
    this.#platform = platform;
    this.#changed = changed;
  }

  get path(): string {
    return joinPath(this.#platform.appDataDir, SETTINGS_FILE);
  }

  get current(): Settings {
    return this.#settings;
  }

  /**
   * Reads the file: a missing one gives the defaults, a broken one keeps the settings in effect. Calls `changed` when
   * they differ. Never rejects.
   */
  async load(): Promise<Settings> {
    this.#set(await this.#read());
    return this.#settings;
  }

  /** `load`, in turn with updates. */
  reload(): Promise<Settings> {
    return this.#serial.run(() => this.load());
  }

  idle(): Promise<void> {
    return this.#serial.run(async () => undefined);
  }

  /** Watches the file, then reads it, so a change made while it starts is not missed. */
  async start(onError: ListenerErrorHandler): Promise<void> {
    this.watch(onError);
    await this.reload();
  }

  /** Reloads whenever settings.json changes on disk. */
  watch(onError: ListenerErrorHandler): void {
    this.#stopWatching?.();
    this.#stopWatching = this.#platform.watch(this.path, () => {
      this.reload().catch(onError);
    });
  }

  /**
   * Holds the settings lock, reads the file again, and writes it with `change` applied, every setting under its comment.
   * Keys it does not know keep their values, and the settings it knows are written as the values in effect, null when
   * unset. `change` can be a function of the settings in the file. An agent's settings and the version history limits
   * change only the fields they name, and a field set to undefined is unset. A file that is not a JSON object is first
   * renamed to settings.broken.json. Calls `changed` when the settings differ. A read that fails for another reason
   * rejects and writes nothing.
   */
  update(change: Partial<Settings> | ((current: Settings) => Partial<Settings>)): Promise<Settings> {
    return this.#serial.run(async () => {
      const unlock = await this.#platform.lock(this.#platform.appDataDir, SETTINGS_LOCK);
      try {
        const file = await this.#readRaw();
        const patch = typeof change === "function" ? change(storedSettingsSchema.parse(file)) : change;
        const merged = withPatch(file, patch);
        const known = storedSettingsSchema.parse(merged);
        await this.#platform.writeFileAtomic(this.path, settingsFileText(known, merged));
        this.#set(known);
        return this.#settings;
      } finally {
        await unlock();
      }
    });
  }

  /** Stops watching the file. A read or write in flight still sets the settings, but tells nobody. */
  dispose(): void {
    this.#disposed = true;
    this.#stopWatching?.();
    this.#stopWatching = null;
  }

  #set(settings: Settings): void {
    if (sortedJson(settings) === sortedJson(this.#settings)) return;
    this.#settings = settings;
    if (!this.#disposed) this.#changed?.(settings);
  }

  async #read(): Promise<Settings> {
    try {
      const stat = await this.#platform.stat(this.path);
      if (stat === null) return defaultSettings;
      if (stat.kind !== "file") return this.#settings;
      const parsed = storedSettingsSchema.safeParse(parseJsonc(await this.#platform.readText(this.path)));
      return parsed.success ? parsed.data : this.#settings;
    } catch {
      return this.#settings;
    }
  }

  /** The object the file holds as written, `{}` without a file. One that is not a JSON object moves aside first. */
  async #readRaw(): Promise<Record<string, unknown>> {
    if ((await this.#platform.stat(this.path)) === null) return {};
    const raw = parseObject(await this.#platform.readText(this.path));
    if (raw !== null) return raw;
    const broken = joinPath(this.#platform.appDataDir, BROKEN_SETTINGS_FILE);
    await this.#platform.remove(broken);
    await this.#platform.rename(this.path, broken);
    return {};
  }
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = parseJsonc(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : null;
  } catch {
    return null;
  }
}

function sortedJson(settings: Settings): string {
  return JSON.stringify(Object.fromEntries(Object.entries(settings).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
}

function objectOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function definedOnly<Entry extends object>(entry: Entry): Entry {
  return Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined)) as Entry;
}

/** The file's settings with `patch` on them: an agent's settings and the version history limits field by field. */
function withPatch(file: Record<string, unknown>, patch: Partial<Settings>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...file, ...patch };
  if (patch.agents !== undefined) {
    const agents = { ...objectOf(file.agents) };
    for (const [id, entry] of Object.entries(patch.agents)) agents[id] = { ...objectOf(agents[id]), ...entry };
    merged.agents = agents;
  }
  if (patch.versionHistory !== undefined) {
    merged.versionHistory = { ...objectOf(file.versionHistory), ...patch.versionHistory };
  }
  return merged;
}

type Notes<Shape> = { readonly [Key in keyof Shape]-?: string };

const FILE_NOTE =
  "Arcue's settings, applied as soon as this file is saved. A setting that is missing, null or not one of its values " +
  "takes its default. Arcue writes the file again, with these notes, when a setting changes in the app.";

const SETTING_NOTES: Notes<Settings> = {
  coordinates:
    'How positions are written in the prompts Arcue copies and in round.json: "y-up" (meters, right-handed, Y up) ' +
    'or "z-up-blender" (meters, Z up, as in Blender). Default "y-up". Rounds already written keep theirs.',
  authorName:
    "Your name, recorded as the author of the comments and rounds you make, up to 100 characters. null records no " +
    "name. Earlier comments keep the name they have.",
  versionHistory:
    "Copies of each model's earlier versions, which let you compare its changes. The oldest copies go first; the " +
    "original version is always kept, outside these limits.",
  agents:
    "The agents that chat beside the model, by name. Arcue sets connected and ownSignIn as you sign in and out: " +
    "leave those two as they are.",
  setupDone:
    "true once you finished setting up Blender and an agent when Arcue first started. Set it to null to see that " +
    "setup again.",
};

const VERSION_HISTORY_NOTES: Notes<VersionHistorySettings> = {
  maxVersionsPerModel: `How many earlier versions to keep for each model, 1 to 10000. null keeps ${DEFAULT_VERSIONS_KEPT}. Lowering it deletes the oldest.`,
  maxMegabytesPerModel: `The most disk space those copies take for each model, in megabytes, 1 to 1000000. null allows ${DEFAULT_VERSIONS_LIMIT_MB} (${DEFAULT_VERSIONS_LIMIT_MB / 1024} GB). Lowering it deletes the oldest.`,
};

const AGENT_NOTES: Record<AgentProviderId, string> = {
  codex: "ChatGPT, which Arcue runs through OpenAI's Codex.",
};

const AGENT_SETTING_NOTES: Notes<AgentSettings> = {
  model:
    "The model the agent uses, by its id. null, or an id the agent doesn't offer, uses the agent's default. " +
    "Applies from the next message.",
  effort:
    'How hard the model thinks, by one of its effort ids, such as "low", "medium" or "high". null, or an id the ' +
    "model doesn't offer, uses the model's default. Applies from the next message.",
  connected:
    "true once the agent is set up in Arcue, false after you signed out in Arcue. null until then, when Arcue uses " +
    "the sign-in the agent's other apps on this computer share. Arcue sets it.",
  ownSignIn:
    "true when the agent keeps a sign-in for Arcue alone, in Arcue's data folder; null when it shares the sign-in " +
    "of its other apps on this computer. Arcue sets it.",
};

/** The file's text: each setting in effect under its note, null when unset, then the keys this build doesn't know. */
function settingsFileText(settings: Settings, file: Record<string, unknown>): string {
  const agents = objectOf(file.agents);
  const entries: JsoncEntry[] = [
    { key: "coordinates", note: SETTING_NOTES.coordinates, value: settings.coordinates },
    { key: "authorName", note: SETTING_NOTES.authorName, value: settings.authorName },
    {
      key: "versionHistory",
      note: SETTING_NOTES.versionHistory,
      value: null,
      entries: noted(VERSION_HISTORY_NOTES, settings.versionHistory, objectOf(file.versionHistory)),
    },
    {
      key: "agents",
      note: SETTING_NOTES.agents,
      value: null,
      entries: [
        ...agentProviderIdSchema.options.map((id) => ({
          key: id,
          note: AGENT_NOTES[id],
          value: null,
          entries: noted(AGENT_SETTING_NOTES, settings.agents?.[id], objectOf(agents[id])),
        })),
        ...unknownEntries(agents, agentProviderIdSchema.options),
      ],
    },
    { key: "setupDone", note: SETTING_NOTES.setupDone, value: settings.setupDone },
  ];
  return formatJsonc(FILE_NOTE, [...entries, ...unknownEntries(file, Object.keys(SETTING_NOTES))]);
}

/** The fields the notes name, as in `values` or null, then the file's other fields as they are. */
function noted<Shape extends object>(
  notes: Notes<Shape>,
  values: Shape | undefined,
  file: Record<string, unknown>,
): JsoncEntry[] {
  const keys = Object.keys(notes) as (keyof Shape & string)[];
  return [
    ...keys.map((key) => ({ key, note: notes[key], value: values?.[key] ?? null })),
    ...unknownEntries(file, keys),
  ];
}

function unknownEntries(file: Record<string, unknown>, known: readonly string[]): JsoncEntry[] {
  return Object.entries(file)
    .filter(([key, value]) => !known.includes(key) && value !== undefined)
    .map(([key, value]) => ({ key, note: "", value }));
}
