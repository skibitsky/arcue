import type { Settings } from "@arcue/protocol";
import { ArcueError } from "@arcue/protocol";
import { describe, expect, it, vi } from "vitest";
import { parseJsonc } from "./jsonc";
import { ManualClock } from "./manual-clock";
import { SettingsStore } from "./settings";
import { flush, RecordingPlatform, unlockedWrites } from "./test-support";

const SETTINGS = "/app-data/settings.json";
const BROKEN = "/app-data/settings.broken.json";

function store(files: Record<string, string> = {}) {
  const platform = new RecordingPlatform({ files, clock: new ManualClock() });
  const changes: Settings[] = [];
  const settings = new SettingsStore(platform.forCore("core-1"), (next) => changes.push(next));
  return { platform, settings, changes };
}

const onDisk = async (platform: RecordingPlatform) => parseJsonc(await platform.readText(SETTINGS));

type FileValues = { [key: string]: unknown };

const UNSET: FileValues = {
  coordinates: "y-up",
  authorName: null,
  versionHistory: { maxVersionsPerModel: null, maxMegabytesPerModel: null },
  agents: { codex: { model: null, effort: null, connected: null, ownSignIn: null } },
  setupDone: null,
};

/** What the file holds once written: every setting Arcue knows, null when unset, with `values` over them. */
function written(values: FileValues, base: FileValues = UNSET): FileValues {
  const result: FileValues = { ...base };
  for (const [key, value] of Object.entries(values)) {
    const under = base[key];
    result[key] = isValues(value) && isValues(under) ? written(value, under) : value;
  }
  return result;
}

function isValues(value: unknown): value is FileValues {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("SettingsStore", () => {
  it("gives the defaults without a file and keeps the settings in effect while the file is broken", async () => {
    const { platform, settings, changes } = store();
    await expect(settings.load()).resolves.toEqual({ coordinates: "y-up" });
    expect(changes).toEqual([]);
    await platform.writeFile(SETTINGS, JSON.stringify({ coordinates: "z-up-blender" }));
    await expect(settings.reload()).resolves.toEqual({ coordinates: "z-up-blender" });
    await platform.writeFile(SETTINGS, "{ half written");
    await expect(settings.reload()).resolves.toEqual({ coordinates: "z-up-blender" });
    await platform.remove(SETTINGS);
    await expect(settings.reload()).resolves.toEqual({ coordinates: "y-up" });
    expect(changes).toEqual([{ coordinates: "z-up-blender" }, { coordinates: "y-up" }]);
  });

  it("writes the change onto the file as it is on disk, under the settings lock", async () => {
    const { platform, settings } = store({ [SETTINGS]: JSON.stringify({ coordinates: "y-up" }) });
    await settings.load();
    await platform.writeFile(SETTINGS, JSON.stringify({ coordinates: "y-up", authorName: "Ana" }));
    await expect(settings.update({ coordinates: "z-up-blender" })).resolves.toEqual({
      coordinates: "z-up-blender",
      authorName: "Ana",
    });
    await expect(onDisk(platform)).resolves.toEqual(written({ coordinates: "z-up-blender", authorName: "Ana" }));
    expect(platform.log.filter((entry) => entry.actor === "core-1").map((entry) => entry.op)).toEqual([
      "lock",
      "writeAtomic",
      "unlock",
    ]);
    expect(unlockedWrites(platform)).toEqual([]);
    expect(platform.heldLocks()).toEqual([]);
  });

  it("changes only the version limit a change names, so two windows setting one each keep both", async () => {
    const { platform, settings } = store({ [SETTINGS]: JSON.stringify({ coordinates: "y-up" }) });
    await settings.load();
    await settings.update({ versionHistory: { maxVersionsPerModel: 10 } });
    await expect(settings.update({ versionHistory: { maxMegabytesPerModel: 500 } })).resolves.toMatchObject({
      versionHistory: { maxVersionsPerModel: 10, maxMegabytesPerModel: 500 },
    });
    await expect(onDisk(platform)).resolves.toEqual(
      written({ versionHistory: { maxVersionsPerModel: 10, maxMegabytesPerModel: 500 } }),
    );
  });

  it("keeps each agent's settings apart, and the agents and fields this build does not know", async () => {
    const { platform, settings } = store({
      [SETTINGS]: JSON.stringify({
        coordinates: "y-up",
        agents: { later: { connected: true }, codex: { model: 7, effort: "high" } },
      }),
    });
    await expect(settings.load()).resolves.toEqual({ coordinates: "y-up", agents: { codex: { effort: "high" } } });
    await expect(
      settings.update((current) => ({ agents: { codex: { ...current.agents?.codex, connected: true } } })),
    ).resolves.toEqual({ coordinates: "y-up", agents: { codex: { connected: true, effort: "high" } } });
    await settings.update((current) => ({ agents: { codex: { ...current.agents?.codex, model: "gpt-5.5-mini" } } }));
    await expect(onDisk(platform)).resolves.toEqual(
      written({
        agents: {
          codex: { connected: true, model: "gpt-5.5-mini", effort: "high" },
          later: { connected: true },
        },
      }),
    );
    await platform.writeFile(
      SETTINGS,
      JSON.stringify({ coordinates: "y-up", agents: { codex: { connected: true, model: "gpt-5.5", speed: "fast" } } }),
    );
    await settings.reload();
    await settings.update({ authorName: "Ana" });
    await settings.update({ agents: { codex: { model: undefined } } });
    await expect(onDisk(platform)).resolves.toEqual(
      written({ authorName: "Ana", agents: { codex: { connected: true, speed: "fast" } } }),
    );
    await platform.writeFile(SETTINGS, JSON.stringify({ coordinates: "y-up", agents: "none" }));
    await expect(settings.reload()).resolves.toEqual({ coordinates: "y-up" });
    await settings.update({ agents: { codex: { connected: false } } });
    await expect(onDisk(platform)).resolves.toEqual(written({ agents: { codex: { connected: false } } }));
  });

  it.each([
    ["broken JSON", "{ half written"],
    ["an array", "[1, 2]"],
  ])("moves a file of %s aside and writes fresh settings with the change", async (_label, text) => {
    const { platform, settings } = store({ [SETTINGS]: text, [BROKEN]: "an older broken file" });
    await settings.load();
    await expect(settings.update({ authorName: "Ana" })).resolves.toEqual({ coordinates: "y-up", authorName: "Ana" });
    await expect(platform.readText(BROKEN)).resolves.toBe(text);
    await expect(onDisk(platform)).resolves.toEqual(written({ authorName: "Ana" }));
    expect(unlockedWrites(platform)).toEqual([]);
  });

  it("reports settings another program wrote once, and nothing once disposed", async () => {
    const { platform, settings, changes } = store();
    await settings.load();
    settings.watch((error) => {
      throw error;
    });
    await platform.writeFile(SETTINGS, JSON.stringify({ coordinates: "z-up-blender" }));
    await flush();
    expect(changes).toEqual([{ coordinates: "z-up-blender" }]);
    expect(settings.current).toEqual({ coordinates: "z-up-blender" });
    await platform.writeFile(SETTINGS, JSON.stringify({ coordinates: "z-up-blender" }, null, 2));
    await flush();
    expect(changes).toHaveLength(1);

    settings.dispose();
    await platform.writeFile(SETTINGS, JSON.stringify({ coordinates: "y-up" }));
    await flush();
    expect(changes).toHaveLength(1);
  });

  it("watches the file before it first reads it, so a change made as it starts is not missed", async () => {
    const { platform, settings, changes } = store({ [SETTINGS]: JSON.stringify({ coordinates: "y-up" }) });
    const read = platform.readText.bind(platform);
    let changed = false;
    vi.spyOn(platform, "readText").mockImplementation(async (path) => {
      const text = await read(path);
      if (path === SETTINGS && !changed) {
        changed = true;
        await platform.writeFile(SETTINGS, JSON.stringify({ coordinates: "z-up-blender" }));
      }
      return text;
    });
    await settings.start((error) => {
      throw error;
    });
    await settings.idle();
    expect(settings.current).toEqual({ coordinates: "z-up-blender" });
    expect(changes).toEqual([{ coordinates: "z-up-blender" }]);
  });

  it("tells nobody of a reload that was reading the file when it was disposed", async () => {
    const { platform, settings, changes } = store();
    await settings.start((error) => {
      throw error;
    });
    const reading = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    platform.beforeRead = async (path) => {
      if (path !== SETTINGS) return;
      reading.resolve();
      await released.promise;
    };
    await platform.writeFile(SETTINGS, JSON.stringify({ coordinates: "z-up-blender" }));
    await reading.promise;
    settings.dispose();
    released.resolve();
    await settings.idle();
    expect(changes).toEqual([]);
  });

  it("keeps the keys it does not know", async () => {
    const { platform, settings } = store({ [SETTINGS]: JSON.stringify({ future: 1, coordinates: "y-up" }) });
    await settings.load();
    await settings.update({ coordinates: "z-up-blender" });
    await expect(onDisk(platform)).resolves.toEqual(written({ coordinates: "z-up-blender", future: 1 }));
  });

  it("reports its own change once, though the watcher sees the write too", async () => {
    const { settings, changes } = store();
    await settings.load();
    settings.watch((error) => {
      throw error;
    });
    await settings.update({ authorName: "Ana" });
    await flush();
    expect(changes).toEqual([{ coordinates: "y-up", authorName: "Ana" }]);
  });

  it("writes known keys back as the values in effect", async () => {
    const { platform, settings } = store({
      [SETTINGS]: JSON.stringify({ coordinates: "x-up", authorName: " ", future: true }),
    });
    await expect(settings.load()).resolves.toEqual({ coordinates: "y-up" });
    await settings.update({ coordinates: "z-up-blender" });
    await expect(onDisk(platform)).resolves.toEqual(written({ coordinates: "z-up-blender", future: true }));
    await platform.writeFile(SETTINGS, JSON.stringify({ coordinates: "x-up" }));
    await settings.update({ authorName: "Ana" });
    await expect(onDisk(platform)).resolves.toEqual(written({ authorName: "Ana" }));
  });

  it("writes nothing when the file cannot be read", async () => {
    const text = JSON.stringify({ coordinates: "z-up-blender" });
    const { platform, settings } = store({ [SETTINGS]: text });
    await settings.load();
    platform.beforeRead = (path) => {
      if (path === SETTINGS) throw new ArcueError("forbidden", "The disk refused to read settings.json.");
    };
    await expect(settings.update({ authorName: "Ana" })).rejects.toMatchObject({ code: "forbidden" });
    platform.beforeRead = null;
    await expect(platform.readText(SETTINGS)).resolves.toBe(text);
    expect(settings.current).toEqual({ coordinates: "z-up-blender" });
    expect(platform.heldLocks()).toEqual([]);
  });

  it("lands two updates made at once, in the order they were asked for", async () => {
    const { platform, settings, changes } = store();
    await settings.load();
    await Promise.all([settings.update({ authorName: "Ana" }), settings.update({ coordinates: "z-up-blender" })]);
    await expect(onDisk(platform)).resolves.toEqual(written({ authorName: "Ana", coordinates: "z-up-blender" }));
    expect(changes).toEqual([
      { coordinates: "y-up", authorName: "Ana" },
      { coordinates: "z-up-blender", authorName: "Ana" },
    ]);
  });
});

describe("settings.json with comments", () => {
  it("writes every setting it knows under a note, null when unset", async () => {
    const { platform, settings } = store();
    await settings.update({});
    const text = await platform.readText(SETTINGS);
    expect(text).toMatchInlineSnapshot(`
      "// Arcue's settings, applied as soon as this file is saved. A setting that is missing, null or not one of its values
      // takes its default. Arcue writes the file again, with these notes, when a setting changes in the app.
      {
        // How positions are written in the prompts Arcue copies and in round.json: "y-up" (meters, right-handed, Y up) or
        // "z-up-blender" (meters, Z up, as in Blender). Default "y-up". Rounds already written keep theirs.
        "coordinates": "y-up",

        // Your name, recorded as the author of the comments and rounds you make, up to 100 characters. null records no
        // name. Earlier comments keep the name they have.
        "authorName": null,

        // Copies of each model's earlier versions, which let you compare its changes. The oldest copies go first; the
        // original version is always kept, outside these limits.
        "versionHistory": {
          // How many earlier versions to keep for each model, 1 to 10000. null keeps 50. Lowering it deletes the oldest.
          "maxVersionsPerModel": null,
          // The most disk space those copies take for each model, in megabytes, 1 to 1000000. null allows 2048 (2 GB).
          // Lowering it deletes the oldest.
          "maxMegabytesPerModel": null
        },

        // The agents that chat beside the model, by name. Arcue sets connected and ownSignIn as you sign in and out:
        // leave those two as they are.
        "agents": {
          // ChatGPT, which Arcue runs through OpenAI's Codex.
          "codex": {
            // The model the agent uses, by its id. null, or an id the agent doesn't offer, uses the agent's default.
            // Applies from the next message.
            "model": null,
            // How hard the model thinks, by one of its effort ids, such as "low", "medium" or "high". null, or an id the
            // model doesn't offer, uses the model's default. Applies from the next message.
            "effort": null,
            // true once the agent is set up in Arcue, false after you signed out in Arcue. null until then, when Arcue
            // uses the sign-in the agent's other apps on this computer share. Arcue sets it.
            "connected": null,
            // true when the agent keeps a sign-in for Arcue alone, in Arcue's data folder; null when it shares the
            // sign-in of its other apps on this computer. Arcue sets it.
            "ownSignIn": null
          }
        },

        // true once you finished setting up Blender and an agent when Arcue first started. Set it to null to see that
        // setup again.
        "setupDone": null
      }
      "
    `);
    const lines = text.split("\n");
    const keys = lines.flatMap((line, index) => (/^\s*"\w+": /.test(line) ? [index] : []));
    expect(keys).toHaveLength(12);
    for (const index of keys) expect(lines[index - 1]).toMatch(/^\s*\/\/ /);
    await expect(onDisk(platform)).resolves.toEqual(UNSET);
  });

  it("reads comments and trailing commas anywhere, as a person or an agent leaves them", async () => {
    const { settings } = store({
      [SETTINGS]: `// Edited by hand.
{
  /* For Blender. */ "coordinates": "z-up-blender", // Changed today.
  "authorName": /* mine */ "Ana",
  "versionHistory": {
    "maxVersionsPerModel": 10,
    // "maxMegabytesPerModel": 500,
  },
  "agents": { "codex": { "connected": true, "model": "gpt-5.5", }, },
}
/* The end. */`,
    });
    await expect(settings.load()).resolves.toEqual({
      coordinates: "z-up-blender",
      authorName: "Ana",
      versionHistory: { maxVersionsPerModel: 10 },
      agents: { codex: { connected: true, model: "gpt-5.5" } },
    });
  });

  it("writes the same text again when nothing changed, with the keys it does not know", async () => {
    const { platform, settings } = store({
      [SETTINGS]: JSON.stringify({
        coordinates: "z-up-blender",
        future: { list: [1, 2] },
        versionHistory: { maxMegabytesPerModel: 500, byAge: "30d" },
        agents: { codex: { speed: "fast" }, later: { model: "m" } },
      }),
    });
    await settings.update({});
    const first = await platform.readText(SETTINGS);
    await settings.update({});
    await expect(platform.readText(SETTINGS)).resolves.toBe(first);
    await expect(onDisk(platform)).resolves.toEqual(
      written({
        coordinates: "z-up-blender",
        future: { list: [1, 2] },
        versionHistory: { maxMegabytesPerModel: 500, byAge: "30d" },
        agents: { codex: { speed: "fast" }, later: { model: "m" } },
      }),
    );
  });

  it("writes a change onto an edit another program made, with its own notes in place of the edit's comments", async () => {
    const { platform, settings } = store();
    await settings.update({ authorName: "Ana" });
    const edited = (await platform.readText(SETTINGS))
      .replace('"coordinates": "y-up",', '"coordinates": "z-up-blender", // For Blender.')
      .replace('"maxVersionsPerModel": null,', '"maxVersionsPerModel": 10, /* fewer */')
      .replace('"authorName": "Ana",', '"authorName": "Ana",\n  // Something a newer Arcue reads.\n  "theme": "dark",');
    await platform.writeFile(SETTINGS, edited);
    await expect(settings.update({ versionHistory: { maxMegabytesPerModel: 500 } })).resolves.toEqual({
      coordinates: "z-up-blender",
      authorName: "Ana",
      versionHistory: { maxVersionsPerModel: 10, maxMegabytesPerModel: 500 },
    });
    const text = await platform.readText(SETTINGS);
    expect(text).not.toMatch(/For Blender|fewer|newer Arcue/);
    await expect(onDisk(platform)).resolves.toEqual(
      written({
        coordinates: "z-up-blender",
        authorName: "Ana",
        theme: "dark",
        versionHistory: { maxVersionsPerModel: 10, maxMegabytesPerModel: 500 },
      }),
    );
  });

  it("reads the file an earlier Arcue wrote, without notes, and writes it with them", async () => {
    const plain = JSON.stringify({ coordinates: "z-up-blender", authorName: "Ana" }, null, 2);
    const { platform, settings } = store({ [SETTINGS]: plain });
    await expect(settings.load()).resolves.toEqual({ coordinates: "z-up-blender", authorName: "Ana" });
    await settings.update({ versionHistory: { maxVersionsPerModel: 25 } });
    await expect(platform.readText(SETTINGS)).resolves.toMatch(/^\/\/ Arcue's settings, /);
    await expect(onDisk(platform)).resolves.toEqual(
      written({ coordinates: "z-up-blender", authorName: "Ana", versionHistory: { maxVersionsPerModel: 25 } }),
    );
  });

  it("applies an edit with comments once the watcher sees it, and keeps the settings while an edit is half done", async () => {
    const { platform, settings, changes } = store();
    await settings.update({});
    settings.watch((error) => {
      throw error;
    });
    const text = await platform.readText(SETTINGS);
    await platform.writeFile(
      SETTINGS,
      text.replace('"coordinates": "y-up",', '"coordinates": /* edited */ "z-up-blender",'),
    );
    await flush();
    expect(settings.current).toEqual({ coordinates: "z-up-blender" });
    await platform.writeFile(SETTINGS, text.replace('"authorName": null,', '"authorName": "An'));
    await flush();
    expect(settings.current).toEqual({ coordinates: "z-up-blender" });
    await platform.writeFile(SETTINGS, text.replace('"authorName": null,', '"authorName": "Ana", // Me.'));
    await flush();
    expect(changes).toEqual([{ coordinates: "z-up-blender" }, { coordinates: "y-up", authorName: "Ana" }]);
  });
});

describe("version limits in settings.json", () => {
  it("keeps the other settings when the version limits hold a value this build can't use", async () => {
    const platform = new RecordingPlatform({
      files: {
        [SETTINGS]: JSON.stringify({
          coordinates: "z-up-blender",
          authorName: "Ana",
          agents: { codex: { connected: true } },
          versionHistory: { maxVersionsPerModel: 0 },
        }),
      },
      clock: new ManualClock(),
    });
    const settings = new SettingsStore(platform.forCore("core-1"));
    const loaded = await settings.load();
    expect(loaded.coordinates).toBe("z-up-blender");
    expect(loaded.agents?.codex?.connected).toBe(true);
  });

  it("still changes another setting when the version limits hold a value this build can't use", async () => {
    const platform = new RecordingPlatform({
      files: { [SETTINGS]: JSON.stringify({ coordinates: "y-up", versionHistory: { maxVersionsPerModel: 20000 } }) },
      clock: new ManualClock(),
    });
    const settings = new SettingsStore(platform.forCore("core-1"));
    await settings.load();
    await expect(settings.update({ authorName: "Ana" })).resolves.toMatchObject({ authorName: "Ana" });
  });

  it.each([
    ["a limit out of range", { maxVersionsPerModel: 0, maxMegabytesPerModel: 500 }],
    ["a limit that is no whole number", { maxVersionsPerModel: 2.5, maxMegabytesPerModel: 500 }],
    ["a limit in words", { maxVersionsPerModel: "ten", maxMegabytesPerModel: 500 }],
  ])("gives %s its default alone, and writes the default back", async (_label, versionHistory) => {
    const { platform, settings } = store({
      [SETTINGS]: JSON.stringify({ coordinates: "z-up-blender", versionHistory }),
    });
    await expect(settings.load()).resolves.toEqual({
      coordinates: "z-up-blender",
      versionHistory: { maxMegabytesPerModel: 500 },
    });
    await settings.update({ authorName: "Ana" });
    await expect(onDisk(platform)).resolves.toEqual(
      written({ coordinates: "z-up-blender", authorName: "Ana", versionHistory: { maxMegabytesPerModel: 500 } }),
    );
  });
});
