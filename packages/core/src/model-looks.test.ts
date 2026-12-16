import { type AgentProvider, CodexProvider } from "@arcue/agents";
import { type CodexHome, FakeCodex, type TurnScript } from "@arcue/agents/testing";
import type { CameraAnchor, SceneDescription } from "@arcue/scene";
import { describe, expect, it, onTestFinished } from "vitest";
import { ArcueDatabase } from "./database";
import { ManualClock } from "./manual-clock";
import { MemoryPlatform } from "./memory-platform";
import {
  CLAIM_MS,
  LOOK_CHARS,
  LOOK_MS,
  LOOK_SIZE,
  LOOKS_FOLDER,
  type LookTarget,
  lookCameras,
  lookText,
  ModelLooks,
  meshFingerprint,
  RETRY_MS,
} from "./model-looks";
import type { Database } from "./platform";
import { openTestDatabase, testDatabaseFile } from "./test-database";
import { type FakeAssetSpec, fakeScene, heroSpec } from "./test-support";

const KEY = "asset_01m4gp93004tff59tdwh9edd1r";
const LOOK =
  "A stone golem in a chunky, hand-painted style. It has a stone body, a crystal in the chest and two horns.";

interface Core {
  looks: ModelLooks;
  logs: string[];
  database: ArcueDatabase;
}

/** The images of a look's request, and whether each was on disk with the screenshot's bytes as the agent got it. */
interface Asked {
  input: unknown[];
  images: { path: string; bytes: number[] | null }[];
}

function setup(options: { models?: unknown[] } = {}) {
  const clock = new ManualClock(Date.UTC(2026, 11, 15, 9));
  const platform = new MemoryPlatform({ clock });
  const file = testDatabaseFile();
  onTestFinished(() => file.remove());
  const home: CodexHome = { threads: new Map(), ids: 0 };
  const fakes: FakeCodex[] = [];
  const asked: Asked[] = [];
  /** How each look request answers, in turn; the default answers `LOOK` at once. */
  const answers: ((turn: TurnScript) => void | Promise<void>)[] = [];
  const provider = new CodexProvider({
    clock,
    log: () => undefined,
    clientVersion: "0.2.0",
    start: async () => {
      const fake = new FakeCodex(home);
      fake.signedIn = true;
      if (options.models) {
        const data = options.models;
        fake.handle("model/list", () => ({ data }));
      }
      fake.onEphemeralTurn = async (turn) => {
        const images = turn.input.flatMap((part) =>
          (part as { type?: string }).type === "localImage" ? [String((part as { path: string }).path)] : [],
        );
        asked.push({
          input: turn.input,
          images: await Promise.all(
            images.map(async (path) => ({
              path,
              bytes: (await platform.exists(path)) ? [...(await platform.readFile(path))] : null,
            })),
          ),
        });
        const answer = answers.shift();
        if (answer) return answer(turn);
        turn.item({ type: "agentMessage", id: `${turn.turnId}-look`, text: LOOK });
        turn.complete();
      };
      fakes.push(fake);
      return { channel: fake.channel };
    },
  });
  onTestFinished(() => provider.dispose());
  const cores: Core[] = [];
  let agent: AgentProvider | null = provider;
  const start = (open: (path: string) => Database = openTestDatabase): Core => {
    const logs: string[] = [];
    const database = ArcueDatabase.open(open(file.path), { log: () => undefined, now: () => clock.now() });
    onTestFinished(() => database.close());
    const looks = new ModelLooks({
      platform,
      database: () => database,
      agent: () => agent,
      log: (line) => logs.push(line),
    });
    onTestFinished(() => looks.dispose());
    const core = { looks, logs, database };
    cores.push(core);
    return core;
  };
  const first = start();
  first.database.transaction((db) =>
    db.run("INSERT INTO asset (id, path, root, seen_at) VALUES (?, ?, ?, ?)", [KEY, "/work/Hero.fbx", null, 1]),
  );
  const shots: CameraAnchor[] = [];
  /** A model as a window shows it, whose screenshots are numbered PNGs a test can hold back. */
  const target = (scene: SceneDescription = fakeScene(heroSpec), hold?: Promise<void>): LookTarget => ({
    key: KEY,
    name: "Hero.fbx",
    scene,
    screenshot: async (camera) => {
      shots.push(camera);
      if (hold) await hold;
      return Uint8Array.of(0x89, 0x50, 0x4e, 0x47, shots.length);
    },
  });
  /** Drain the promise reactions of MemoryPlatform and FakeCodex without advancing the manual clock. */
  const settle = () => new Promise<void>((done) => process.nextTick(done));
  const row = () => {
    const found = first.database.get("SELECT look, look_version FROM asset WHERE id = ?", [KEY]);
    return found ? { look: found.look, version: found.look_version } : null;
  };
  return {
    clock,
    platform,
    provider,
    fakes,
    asked,
    answers,
    shots,
    first,
    start,
    target,
    settle,
    row,
    setAgent: (next: AgentProvider | null) => {
      agent = next;
    },
  };
}

/** The texture "stone.png", with `bytes` bytes. */
function stoneTexture(bytes = 1): SceneDescription["textures"][number] {
  return {
    name: "stone.png",
    mimeType: "image/png",
    bytes: new Uint8Array(bytes),
    storedPath: "stone.png",
    foundPath: "/work/stone.png",
  };
}

describe("a model's look", () => {
  it("is written once from three neutral screenshots of the rest pose, by the quickest model, in a conversation the agent doesn't keep", async () => {
    const test = setup();
    await test.provider.check();
    const scene = fakeScene(heroSpec);
    test.first.looks.want(test.target(scene));
    await test.settle();

    expect(test.asked).toHaveLength(1);
    const [asked] = test.asked;
    expect(asked?.images.map(({ path }) => path.split("/").slice(1, 3).join("/"))).toEqual([
      `app-data/${LOOKS_FOLDER}`,
      `app-data/${LOOKS_FOLDER}`,
      `app-data/${LOOKS_FOLDER}`,
    ]);
    expect(asked?.images.map(({ path }) => path.split("/").at(-1))).toEqual([
      "front.png",
      "three-quarter.png",
      "side.png",
    ]);
    expect(asked?.images.map(({ bytes }) => bytes?.at(-1))).toEqual([1, 2, 3]);
    expect(test.shots).toEqual(lookCameras(scene));
    const fake = test.fakes[0];
    expect(fake?.calls("thread/start").map((call) => call.params)).toEqual([
      expect.objectContaining({ ephemeral: true, sandbox: "read-only", approvalPolicy: "never" }),
    ]);
    expect(fake?.calls("thread/start")[0]?.params).not.toHaveProperty("config");
    expect(fake?.calls("turn/start")[0]?.params).toMatchObject({ model: "gpt-5.5-mini", effort: "low" });
    expect(fake?.keptCalls("turn/start")).toEqual([]);
    const prompt = JSON.stringify(asked?.input[0]);
    expect(prompt).toContain('\\"Hero.fbx\\"');
    expect(prompt).toContain('\\"Body\\"');

    expect(test.first.looks.look(KEY, scene)).toBe(LOOK);
    expect(test.row()).toEqual({ look: LOOK, version: meshFingerprint(scene) });
    expect(await test.platform.list(`/app-data/${LOOKS_FOLDER}`)).toEqual([]);
    expect(test.first.logs.some((line) => line.startsWith("Wrote the look of Hero.fbx in"))).toBe(true);

    test.first.looks.want(test.target(scene));
    await test.settle();
    expect(test.asked).toHaveLength(1);
  });

  it("waits for the agent to list its models before it asks, and never starts the agent for that", async () => {
    const test = setup();
    test.first.looks.want(test.target());
    test.first.looks.want(test.target());
    await test.settle();
    expect(test.fakes).toEqual([]);
    expect(test.shots).toEqual([]);
    await test.provider.check();
    await test.settle();
    expect(test.asked).toHaveLength(1);
    expect(test.fakes[0]?.calls("turn/start")[0]?.params).toMatchObject({ model: "gpt-5.5-mini", effort: "low" });
    expect(test.first.looks.look(KEY, fakeScene(heroSpec))).toBe(LOOK);
  });

  it("is asked for once at a time for a model's meshes, however often a core wants it", async () => {
    const test = setup();
    await test.provider.check();
    const hold = Promise.withResolvers<void>();
    for (let index = 0; index < 5; index++) test.first.looks.want(test.target(fakeScene(heroSpec), hold.promise));
    await test.settle();
    expect(test.shots).toHaveLength(1);
    test.clock.advance(250);
    test.clock.jump(-3_600_000);
    hold.resolve();
    await test.settle();
    expect(test.shots).toHaveLength(3);
    expect(test.asked).toHaveLength(1);
    expect(test.first.logs.at(-1)).toBe("Wrote the look of Hero.fbx in 250 ms.");
  });

  it("is kept across restarts, and read by a core that never asked for it", async () => {
    const test = setup();
    await test.provider.check();
    const second = test.start();
    expect(second.looks.look(KEY, fakeScene(heroSpec))).toBeNull();
    test.first.looks.want(test.target());
    await test.settle();
    expect(second.looks.look(KEY, fakeScene(heroSpec))).toBe(LOOK);

    test.first.looks.dispose();
    const restarted = test.start();
    expect(restarted.looks.look(KEY, fakeScene(heroSpec))).toBe(LOOK);
    restarted.looks.want(test.target());
    await test.settle();
    expect(test.asked).toHaveLength(1);
  });

  it("is written again when the meshes change, but not when clips or animation files do", async () => {
    const test = setup();
    await test.provider.check();
    test.first.looks.want(test.target());
    await test.settle();
    const other = fakeScene({ ...heroSpec, clips: [{ name: "Armature|Wave", frames: 12 }] });
    expect(meshFingerprint(other)).toBe(meshFingerprint(fakeScene(heroSpec)));
    expect(test.first.looks.look(KEY, other)).toBe(LOOK);
    test.first.looks.want(test.target(other));
    await test.settle();
    expect(test.asked).toHaveLength(1);

    const reshaped = fakeScene({ ...heroSpec, meshes: [{ name: "Body", grid: 3, flip: true }] });
    expect(test.first.looks.look(KEY, reshaped)).toBeNull();
    test.answers.push((turn) => {
      turn.item({ type: "agentMessage", id: `${turn.turnId}-look`, text: "A flatter stone golem." });
      turn.complete();
    });
    test.first.looks.want(test.target(reshaped));
    await test.settle();
    expect(test.asked).toHaveLength(2);
    expect(test.first.looks.look(KEY, reshaped)).toBe("A flatter stone golem.");
    expect(test.row()).toEqual({ look: "A flatter stone golem.", version: meshFingerprint(reshaped) });
    expect(test.first.looks.look(KEY, fakeScene(heroSpec))).toBeNull();
  });

  it("waits for the look being written before it writes the look of newer meshes", async () => {
    const test = setup();
    await test.provider.check();
    const hold = Promise.withResolvers<void>();
    test.first.looks.want(test.target(fakeScene(heroSpec), hold.promise));
    const reshaped = fakeScene({ ...heroSpec, meshes: [{ name: "Body", grid: 4 }] });
    test.first.looks.want(test.target(reshaped));
    await test.settle();
    expect(test.shots).toHaveLength(1);
    hold.resolve();
    await test.settle();
    expect(test.asked).toHaveLength(2);
    expect(test.first.looks.look(KEY, reshaped)).toBe(LOOK);
    expect(test.row()?.version).toBe(meshFingerprint(reshaped));
  });

  it("is asked for by one core at a time, until a core that stopped asking gave up its claim or it ran out", async () => {
    const test = setup();
    await test.provider.check();
    const second = test.start();
    const turns: TurnScript[] = [];
    test.answers.push((turn) => {
      turns.push(turn);
    });
    test.first.looks.want(test.target());
    second.looks.want(test.target());
    await test.settle();
    expect(test.asked).toHaveLength(1);
    turns[0]?.item({ type: "agentMessage", id: "first", text: "The first core's look." });
    turns[0]?.complete();
    await test.settle();
    expect(second.looks.look(KEY, fakeScene(heroSpec))).toBe("The first core's look.");
    expect(test.first.database.get("SELECT look_claim FROM asset WHERE id = ?", [KEY])).toEqual({ look_claim: null });

    const reshaped = fakeScene({ ...heroSpec, meshes: [{ name: "Body", grid: 4 }] });
    const claim = (until: number) =>
      test.first.database.transaction((db) =>
        db.run("UPDATE asset SET look_claim = 'looks_stopped', look_claim_until = ?", [until]),
      );
    claim(test.clock.now() + CLAIM_MS);
    second.looks.want(test.target(reshaped));
    await test.settle();
    expect(test.asked).toHaveLength(1);
    test.clock.advance(CLAIM_MS);
    second.looks.want(test.target(reshaped));
    await test.settle();
    expect(test.asked).toHaveLength(2);
    expect(second.looks.look(KEY, reshaped)).toBe(LOOK);
  });

  it("takes the look of the core that wrote first when two cores write one for the same meshes", async () => {
    const test = setup();
    await test.provider.check();
    const second = test.start();
    const turns: TurnScript[] = [];
    const held = (turn: TurnScript) => {
      turns.push(turn);
    };
    test.answers.push(held, held);
    test.first.looks.want(test.target());
    await test.settle();
    test.first.database.transaction((db) => db.run("UPDATE asset SET look_claim_until = 0"));
    second.looks.want(test.target());
    await test.settle();
    expect(turns).toHaveLength(2);
    const [firstTurn, secondTurn] = turns;
    if (!firstTurn || !secondTurn) throw new Error("No turns.");
    secondTurn.item({ type: "agentMessage", id: `${secondTurn.turnId}-look`, text: "The second core's look." });
    secondTurn.complete();
    await test.settle();
    firstTurn.item({ type: "agentMessage", id: `${firstTurn.turnId}-look`, text: "The first core's look." });
    firstTurn.complete();
    await test.settle();
    expect(test.row()?.look).toBe("The second core's look.");
    expect(test.first.looks.look(KEY, fakeScene(heroSpec))).toBe("The second core's look.");
    expect(second.looks.look(KEY, fakeScene(heroSpec))).toBe("The second core's look.");
  });

  it("keeps its own look when another core wrote one for other meshes meanwhile", async () => {
    const test = setup();
    await test.provider.check();
    const second = test.start();
    const turns: TurnScript[] = [];
    test.answers.push((turn) => {
      turns.push(turn);
    });
    test.first.looks.want(test.target());
    await test.settle();
    test.first.database.transaction((db) => db.run("UPDATE asset SET look_claim_until = 0"));
    const reshaped = fakeScene({ ...heroSpec, meshes: [{ name: "Body", grid: 4 }] });
    second.looks.want(test.target(reshaped));
    await test.settle();
    turns[0]?.item({ type: "agentMessage", id: "late", text: "The hero as the first core has it." });
    turns[0]?.complete();
    await test.settle();
    expect(test.row()).toEqual({ look: LOOK, version: meshFingerprint(reshaped) });
    expect(test.first.looks.look(KEY, fakeScene(heroSpec))).toBe("The hero as the first core has it.");
    expect(second.looks.look(KEY, reshaped)).toBe(LOOK);
  });

  it("is not written without a writable database, an agent, an agent model that looks at images at low effort, or meshes", async () => {
    const test = setup();
    const none = new ModelLooks({
      platform: test.platform,
      database: () => null,
      agent: () => test.provider,
      log: () => undefined,
    });
    none.want(test.target());
    expect(none.look(KEY, fakeScene(heroSpec))).toBeNull();

    test.setAgent(null);
    test.first.looks.want(test.target());

    const textOnly = setup({
      models: [{ model: "gpt-5.5", isDefault: true, supportedReasoningEfforts: [], inputModalities: ["text"] }],
    });
    await textOnly.provider.check();
    await textOnly.settle();
    expect(textOnly.provider.status.models.map((model) => model.images)).toEqual([false]);
    textOnly.first.looks.want(textOnly.target());
    await textOnly.settle();
    expect(textOnly.shots).toEqual([]);

    const noLowEffort = setup({
      models: [
        {
          model: "gpt-5.5",
          isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "xhigh" }],
          inputModalities: ["text", "image"],
        },
      ],
    });
    await noLowEffort.provider.check();
    noLowEffort.first.looks.want(noLowEffort.target());
    await noLowEffort.settle();
    expect(noLowEffort.provider.status.models.map((model) => model.id)).toEqual(["gpt-5.5"]);
    expect(noLowEffort.shots).toEqual([]);

    const readOnly = test.start((path) => {
      const db = openTestDatabase(path);
      db.exec("PRAGMA user_version = 99");
      return db;
    });
    test.setAgent(test.provider);
    readOnly.looks.want(test.target());
    test.first.looks.want(test.target(fakeScene({ meshes: [] })));
    await test.settle();
    expect(test.shots).toEqual([]);
    expect(test.asked).toEqual([]);
  });

  it("tries a look that failed again only once a moment passed, and waits longer after each failure", async () => {
    const test = setup();
    await test.provider.check();
    const fail = (turn: TurnScript) => turn.complete("failed", { message: "Something broke.", codexErrorInfo: null });
    test.answers.push(fail, fail);
    test.first.looks.want(test.target());
    await test.settle();
    expect(test.asked).toHaveLength(1);
    expect(test.first.logs.at(-1)).toBe("Couldn't write the look of Hero.fbx: Something broke.");
    expect(test.row()).toEqual({ look: null, version: null });

    test.clock.jump(-3_600_000);
    test.first.looks.want(test.target());
    test.clock.advance(RETRY_MS - 1);
    test.first.looks.want(test.target());
    await test.settle();
    expect(test.asked).toHaveLength(1);
    test.clock.advance(1);
    test.first.looks.want(test.target());
    await test.settle();
    expect(test.asked).toHaveLength(2);

    test.clock.jump(7_200_000);
    test.clock.advance(RETRY_MS);
    test.first.looks.want(test.target());
    await test.settle();
    expect(test.asked).toHaveLength(2);
    test.clock.advance(RETRY_MS);
    test.first.looks.want(test.target());
    await test.settle();
    expect(test.asked).toHaveLength(3);
    expect(test.first.looks.look(KEY, fakeScene(heroSpec))).toBe(LOOK);
  });

  it("fails without asking when a screenshot fails, and removes the screenshots it took", async () => {
    const test = setup();
    await test.provider.check();
    let taken = 0;
    test.first.looks.want({
      ...test.target(),
      screenshot: async () => {
        taken++;
        if (taken === 2) throw new Error("No window shows Hero.fbx.");
        return Uint8Array.of(1);
      },
    });
    await test.settle();
    expect(test.asked).toEqual([]);
    expect(test.first.logs).toEqual(["Couldn't write the look of Hero.fbx: No window shows Hero.fbx."]);
    expect(await test.platform.list(`/app-data/${LOOKS_FOLDER}`)).toEqual([]);
  });

  it("stops a look that takes too long, and one whose core stops", async () => {
    const test = setup();
    await test.provider.check();
    const never = () => undefined;
    test.answers.push(never, never);
    test.first.looks.want(test.target());
    await test.settle();
    expect(test.asked).toHaveLength(1);
    test.clock.advance(LOOK_MS);
    await test.settle();
    expect(test.first.logs.at(-1)).toMatch(/^Couldn't write the look of Hero.fbx: /);
    expect(test.fakes[0]?.calls("turn/interrupt")).toHaveLength(1);
    expect(await test.platform.list(`/app-data/${LOOKS_FOLDER}`)).toEqual([]);

    const second = test.start();
    second.looks.want(test.target());
    await test.settle();
    expect(test.asked).toHaveLength(2);
    second.looks.dispose();
    await test.settle();
    expect(test.fakes[0]?.calls("turn/interrupt")).toHaveLength(2);
    expect(await test.platform.list(`/app-data/${LOOKS_FOLDER}`)).toEqual([]);
    expect(test.row()).toEqual({ look: null, version: null });
  });

  it("saves a look again when the database was busy, and keeps it meanwhile", async () => {
    const test = setup();
    await test.provider.check();
    let busy = 2;
    const core = test.start((path) => {
      const db = openTestDatabase(path);
      return {
        ...db,
        run: (sql, params) => {
          if (sql.startsWith("UPDATE asset SET look = ") && busy-- > 0) throw new Error("database is locked");
          return db.run(sql, params);
        },
      };
    });
    core.looks.want(test.target());
    await test.settle();
    expect(core.looks.look(KEY, fakeScene(heroSpec))).toBe(LOOK);
    expect(test.row()).toEqual({ look: null, version: null });
    test.clock.advance(2_000);
    expect(test.row()).toEqual({ look: null, version: null });
    test.clock.advance(4_000);
    expect(test.row()).toEqual({ look: LOOK, version: meshFingerprint(fakeScene(heroSpec)) });
  });

  it("removes screenshot folders a stopped core left once they are an hour old", async () => {
    const test = setup();
    await test.provider.check();
    await test.platform.writeFile(`/app-data/${LOOKS_FOLDER}/look_old/front.png`, Uint8Array.of(1));
    test.clock.advance(30 * 60_000);
    await test.platform.writeFile(`/app-data/${LOOKS_FOLDER}/look_recent/front.png`, Uint8Array.of(1));
    test.clock.advance(31 * 60_000);
    test.first.looks.want(test.target());
    await test.settle();
    expect((await test.platform.list(`/app-data/${LOOKS_FOLDER}`)).map((entry) => entry.name)).toEqual(["look_recent"]);
  });
});

describe("meshFingerprint", () => {
  const spec: FakeAssetSpec = {
    meshes: [
      { name: "Body", grid: 3 },
      { name: "Horns", grid: 2, offset: [0, 1, 0] },
    ],
  };

  it("follows the meshes a default view draws, by path, topology and place, in any order", () => {
    const base = meshFingerprint(fakeScene(spec));
    expect(base).toMatch(/^[0-9a-f]{16}$/);
    expect(meshFingerprint(fakeScene({ meshes: [...spec.meshes].reverse() }))).toBe(base);
    expect(meshFingerprint(fakeScene({ ...spec, clips: [{ name: "Idle", frames: 3 }] }))).toBe(base);
    const horns = (horn: Partial<FakeAssetSpec["meshes"][number]>) =>
      meshFingerprint(
        fakeScene({
          meshes: [
            { name: "Body", grid: 3 },
            { name: "Horns", grid: 2, ...horn },
          ],
        }),
      );
    expect(horns({ offset: [0, 1 + 1e-6, 0] })).toBe(base);
    expect(horns({ offset: [0, 2, 0] })).not.toBe(base);
    expect(horns({ offset: [0, 1, 0], flip: true })).not.toBe(base);
    expect(
      meshFingerprint(
        fakeScene({
          meshes: [
            { name: "Body", grid: 3 },
            { name: "Spikes", grid: 2, offset: [0, 1, 0] },
          ],
        }),
      ),
    ).not.toBe(base);
    expect(meshFingerprint(fakeScene({ meshes: [{ name: "Body", grid: 3 }] }))).not.toBe(base);
    expect(meshFingerprint(fakeScene({ meshes: [...spec.meshes, { name: "Cape", grid: 2, hidden: true }] }))).toBe(
      base,
    );
    expect(meshFingerprint(fakeScene({ meshes: [...spec.meshes, { name: "UCX_Body", grid: 2 }] }))).toBe(base);
    expect(meshFingerprint(fakeScene({ meshes: [] }))).toBeNull();
  });

  it("changes when a mesh is reshaped without changing its topology, as when shorter horns move its vertices", () => {
    const base = meshFingerprint(fakeScene(heroSpec));
    const shorter = fakeScene(heroSpec);
    const mesh = shorter.meshes[0];
    if (!mesh) throw new Error("No mesh.");
    mesh.restPositions = mesh.restPositions.map((value, index) => (index % 3 === 1 ? value * 0.3 : value));
    expect(meshFingerprint(shorter)).not.toBe(base);
    const nudged = fakeScene(heroSpec);
    const top = nudged.meshes[0];
    if (!top) throw new Error("No mesh.");
    top.restPositions = top.restPositions.map((value) => value + 1e-7);
    expect(meshFingerprint(nudged)).toBe(base);
  });

  it("changes when a node turns, moves or scales in the rest pose", () => {
    const base = meshFingerprint(fakeScene(heroSpec));
    const changed = (change: (node: SceneDescription["nodes"][number]) => void) => {
      const scene = fakeScene(heroSpec);
      const [root] = scene.nodes;
      if (!root) throw new Error("No node.");
      change(root);
      return meshFingerprint(scene);
    };
    expect(changed((node) => (node.rotation = [0, 0, 0, -1]))).toBe(base);
    expect(changed((node) => (node.rotation = [0, Math.SQRT1_2, 0, Math.SQRT1_2]))).not.toBe(base);
    expect(changed((node) => (node.translation = [0, 0, 5]))).not.toBe(base);
    expect(changed((node) => (node.scale = [2, 2, 2]))).not.toBe(base);
  });

  it("changes with the meshes' materials and the scene's textures", () => {
    const stone = fakeScene({ meshes: [{ name: "Body", grid: 3, material: 0 }], materials: ["Stone"] });
    const base = meshFingerprint(stone);
    const changed = (change: (scene: SceneDescription) => void) => {
      const scene = fakeScene({ meshes: [{ name: "Body", grid: 3, material: 0 }], materials: ["Stone"] });
      change(scene);
      return meshFingerprint(scene);
    };
    expect(changed(() => undefined)).toBe(base);
    expect(changed((scene) => scene.materials.push({ ...(scene.materials[0] ?? fail()), name: "Unused" }))).toBe(base);
    expect(changed((scene) => ((scene.materials[0] ?? fail()).name = "Crystal"))).not.toBe(base);
    expect(changed((scene) => ((scene.materials[0] ?? fail()).baseColor = [0, 0, 1, 1]))).not.toBe(base);
    expect(changed((scene) => scene.textures.push(stoneTexture()))).not.toBe(base);
    const textured = changed((scene) => scene.textures.push(stoneTexture()));
    expect(changed((scene) => scene.textures.push(stoneTexture(2)))).not.toBe(textured);
  });
});

function fail(): never {
  throw new Error("Missing.");
}

describe("lookCameras", () => {
  it("frames the whole model from the front, three quarters and the side, each as close as it fits", () => {
    const scene = {
      ...fakeScene(heroSpec),
      bounds: { min: [-2, 0, -0.5], max: [2, 3, 0.5] },
    } satisfies SceneDescription;
    const center = [0, 1.5, 0];
    const cameras = lookCameras(scene);
    const tan = Math.tan((15 * Math.PI) / 180);
    const corners = [-2, 2].flatMap((x) => [0, 3].flatMap((y) => [-0.5, 0.5].map((z) => [x, y, z])));
    const fits = cameras.map((camera) => {
      expect(camera.target).toEqual(center);
      expect(camera.fov).toBe(30);
      expect(camera.up).toEqual([0, 1, 0]);
      const back = unit(camera.position.map((value, axis) => value - (center[axis] ?? 0)));
      const right = unit(cross([0, 1, 0], back));
      const up = cross(back, right);
      return Math.max(
        ...corners.map((corner) => {
          const offset = corner.map((value, axis) => value - (camera.position[axis] ?? 0));
          const depth = -dot(offset, back);
          expect(depth).toBeGreaterThan(0);
          return Math.max(Math.abs(dot(offset, right)), Math.abs(dot(offset, up))) / depth / tan;
        }),
      );
    });
    for (const fit of fits) {
      expect(fit).toBeLessThan(1);
      expect(fit).toBeGreaterThan(0.9);
    }
    const [front, threeQuarter, side] = cameras.map((camera) => camera.position);
    expect(front?.[2]).toBeGreaterThan(Math.abs(front?.[0] ?? 0));
    expect(side?.[0]).toBeGreaterThan(Math.abs(side?.[2] ?? 0));
    expect(threeQuarter?.[0]).toBeLessThan(0);
    expect(threeQuarter?.[2]).toBeGreaterThan(0);
    expect(cameras.every((camera) => (camera.position[1] ?? 0) > 1.5)).toBe(true);
    expect(LOOK_SIZE).toBe(512);
  });
});

function dot(a: readonly number[], b: readonly number[]): number {
  return a.reduce((sum, value, axis) => sum + value * (b[axis] ?? 0), 0);
}

function cross(a: readonly number[], b: readonly number[]): number[] {
  const [ax = 0, ay = 0, az = 0] = a;
  const [bx = 0, by = 0, bz = 0] = b;
  return [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
}

function unit(vector: readonly number[]): number[] {
  const length = Math.hypot(...vector);
  return vector.map((value) => value / length);
}

describe("lookText", () => {
  it("keeps the answer on one line, without bold marks", () => {
    expect(lookText("  A **stone** golem.\n\nIt has two horns.  ", [])).toBe("A stone golem. It has two horns.");
    expect(lookText(" \n ", [])).toBeNull();
  });

  it("quotes the model's part names the answer quotes, as the agent reads names from the file", () => {
    expect(
      lookText('A crystal (“Crystal_Core”) in the chest, two horns ("Horn_L", `Horn_R`), a "glowing" core.', [
        "Crystal_Core",
        "Horn_L",
        "Horn_R",
        "Horn",
      ]),
    ).toBe('A crystal ("Crystal_Core") in the chest, two horns ("Horn_L", "Horn_R"), a "glowing" core.');
    expect(lookText('Its arm ("Arm "Left"") is long.', ['Arm "Left"'])).toBe('Its arm ("Arm \\"Left\\"") is long.');
    expect(lookText('Its arm ("Arm \\"Left\\"") is long.', ['Arm "Left"'])).toBe('Its arm ("Arm \\"Left\\"") is long.');
    expect(lookText("A body \u{F0000}.", ["Body"])).toBe("A body .");
  });

  it("ends after the last sentence that fits, or at a word with an ellipsis", () => {
    const sentence = "A stone golem with a crystal in its chest and two long curved horns on its head.";
    const long = Array.from({ length: 8 }, () => sentence).join(" ");
    const kept = lookText(long, []);
    expect(kept?.length).toBeLessThanOrEqual(LOOK_CHARS);
    expect(kept?.endsWith("head.")).toBe(true);
    expect(kept?.length).toBeGreaterThan(LOOK_CHARS - sentence.length - 2);
    const words = lookText(Array.from({ length: 100 }, () => "stone").join(" "), []);
    expect(words?.endsWith("stone…")).toBe(true);
    expect(words?.length).toBeLessThanOrEqual(LOOK_CHARS);
  });
});
