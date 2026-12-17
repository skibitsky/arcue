import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { FakeCore, FakeCoreOptions } from "@arcue/platform-node/test";
import { startFakeCore } from "@arcue/platform-node/test";
import type { Comment, ReviewFile } from "@arcue/protocol";
import {
  ARCUE_TOOL_TITLES,
  ArcueError,
  BRIDGE_INFO_FILE,
  MCP_VIEW_META_KEY,
  MCP_VIEW_URI,
  SERVE_INFO_FILE,
  WINDOW_CHANNEL_META_KEY,
  WINDOW_CHANNEL_TOOL,
} from "@arcue/protocol";
import { Client } from "@modelcontextprotocol/client";
import type { CallToolResult, ClientCapabilities } from "@modelcontextprotocol/server";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CARD_META_KEY, CARD_URI, ROUND_META_KEY } from "./card-data";
import type { ArcueMcpOptions } from "./mcp";
import { createArcueMcpServer } from "./mcp";

const SERVE_URL = "http://localhost:4530";
const VIEW = "review";
const PAGE = `${SERVE_URL}/?view=${VIEW}`;
const FIRST = "c01k9qv3m4x7r2t8w5y6z0abcde";
const SECOND = "c01k9qv3m4x7r2t8w5y6z0abcdf";
const THIRD = "c01k9qv3m4x7r2t8w5y6z0abcdg";
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const CARD_HTML = "<!doctype html><title>card</title>";
const VIEW_HTML = "<!doctype html><title>view</title>";

let temp: string;
let userData: string;
let model: string;
let fakes: FakeCore[];
let clients: Client[];
let starts: number;

beforeEach(() => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), "arcue-mcp-")));
  userData = join(temp, "data");
  model = join(temp, "Hero.fbx");
  writeFileSync(model, "");
  fakes = [];
  clients = [];
  starts = 0;
});

afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  await Promise.all(fakes.map((fake) => fake.close()));
  rmSync(temp, { recursive: true, force: true });
});

/** The capabilities of a client that renders MCP Apps. */
const SHOWS_VIEWS = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } };

async function connect(
  overrides: Partial<ArcueMcpOptions> = {},
  capabilities: ClientCapabilities = {},
): Promise<Client> {
  const server = createArcueMcpServer({
    userData,
    view: VIEW,
    cwd: temp,
    importWorkerEntry: join(temp, "import-worker.js"),
    startServe: async () => {
      starts++;
      throw new Error("Arcue in the browser did not start.");
    },
    version: "test",
    cardHtml: async () => CARD_HTML,
    viewHtml: async () => VIEW_HTML,
    loadTimeoutMs: 2000,
    ...overrides,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "1" }, { capabilities });
  await client.connect(clientSide);
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function texts(result: CallToolResult): string[] {
  return result.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
}

function images(result: CallToolResult): string[] {
  return result.content.flatMap((block) => (block.type === "image" ? [block.data] : []));
}

const heroAsset = () => ({
  assetId: "a1",
  path: model,
  name: "Hero.fbx",
  status: "ready",
  version: "v1",
  error: null,
});

async function serve(answers: FakeCoreOptions["answers"] = {}): Promise<FakeCore> {
  const core = await startFakeCore(userData, {
    file: SERVE_INFO_FILE,
    kind: "serve",
    locks: 1,
    url: SERVE_URL,
    answers: { "asset.list": () => ({ assets: [heroAsset()] }), ...answers },
  });
  fakes.push(core);
  return core;
}

function comment(id: string, overrides: Partial<Comment> = {}): Comment {
  return {
    id,
    text: "The thumb tip bends outward.",
    status: "sent",
    createdAt: "2026-11-01T10:00:00.000Z",
    updatedAt: "2026-11-01T10:00:00.000Z",
    madeOnVersion: "v1",
    time: { kind: "frame", clip: "Armature|Charge", clipDisplayName: "Charge", frame: 34 },
    target: { kind: "surface", mesh: "Hero/Body", vertices: [812, 813, 830], weights: [0.2, 0.3, 0.5] },
    anchorVersion: "v1",
    anchorRestPositions: [
      [0, 0, 0],
      [0, 1, 0],
      [1, 0, 0],
    ],
    camera: { position: [0.6, 1, 0.4], target: [0.4, 1.05, 0.07], up: [0, 1, 0], fov: 35 },
    context: {
      vertexCount: 3,
      bones: [{ name: "Right_ThumbDistal", share: 0.64 }],
      centroid: { rest: [0.4, 1, 0], posed: [0.4, 1.1, 0.1] },
      joints: [],
      viewLabel: "palm side",
      screenshot: `rounds/round-1/${id}.png`,
    },
    anchorState: "exact",
    followUps: [],
    rounds: [1],
    reopenedFrom: null,
    ...overrides,
  };
}

const walk = { name: "Armature|Walk", displayName: "Walk", frameCount: 31 };
const charge = { name: "Armature|Charge", displayName: "Charge", frameCount: 61 };
const scene = () => ({ version: "v1", scene: { clips: [walk, charge] } });

const viewState = (clip: string | null) => ({
  camera: comment(FIRST).camera,
  clip,
  frame: 3,
  range: null,
  display: { mode: "lit", skeleton: false },
  parts: { hidden: [], shown: [], isolated: null, lod: 0 },
  outlineOpen: false,
});

const requestsNamed = (core: FakeCore, name: string) =>
  core.requests.filter((request) => request.name === name).map((request) => request.input);

function review(comments: Comment[], rounds: ReviewFile["rounds"] = []): ReviewFile {
  return {
    schemaVersion: 1,
    asset: { path: "Hero.fbx" },
    versions: [],
    comments,
    queue: comments.filter((entry) => entry.status === "draft").map((entry) => entry.id),
    rounds,
    revision: 1,
  };
}

describe("arcue mcp", () => {
  it("lists its tools, and the view's channel only to an app that shows the view", async () => {
    const client = await connect();
    const showing = await connect({}, SHOWS_VIEWS);

    const { tools } = await showing.listTools();

    const names = [
      "get_comments",
      "inspect_model",
      "list_models",
      "open_model",
      "reopen_comment",
      "resolve_comment",
      "screenshot",
      "send_round",
    ];
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(names);
    expect(tools.map((tool) => tool.name).sort()).toEqual([...names, WINDOW_CHANNEL_TOOL]);
    expect(tools.find((tool) => tool.name === "list_models")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((tool) => tool.name === "get_comments")?.annotations?.readOnlyHint).toBe(false);
    const ui = (name: string) => tools.find((tool) => tool.name === name)?._meta?.ui;
    const carded = tools.filter((tool) => isRecord(tool._meta?.ui) && tool._meta.ui.resourceUri === CARD_URI);
    expect(carded.map((tool) => tool.name).sort()).toEqual(["get_comments", "inspect_model"]);
    expect(ui("open_model")).toEqual({ resourceUri: MCP_VIEW_URI });
    expect(ui(WINDOW_CHANNEL_TOOL)).toEqual({ visibility: ["app"] });
    expect(Object.keys(ARCUE_TOOL_TITLES).sort()).toEqual([...names, "remember_blender"].sort());
  });

  it("lets an agent chat's agent tell the Arcue it is kept to where Blender is, and says when it isn't Blender", async () => {
    const program = join(temp, "blender-4.2.3-linux-x64", "blender");
    const desktop = await startFakeCore(userData, {
      file: BRIDGE_INFO_FILE,
      kind: "desktop",
      locks: 1,
      answers: {
        "blender.remember": (input) => {
          const { path } = input as { path: string };
          if (path !== program) throw new ArcueError("invalid-input", `Arcue can't tell that ${path} is Blender.`);
          return { path, version: "4.2.3" };
        },
      },
    });
    fakes.push(desktop);
    const kept = await connect({ core: "desktop" });

    const remembered = await call(kept, "remember_blender", { program: ` ${program} ` });
    const refused = await call(kept, "remember_blender", { program: "/bin/ls" });

    expect(texts(remembered)).toEqual([`Arcue keeps Blender 4.2.3 at ${program} and tells later chats of it.`]);
    expect(refused.isError).toBe(true);
    expect(texts(refused)).toEqual(["Arcue can't tell that /bin/ls is Blender."]);
    expect(requestsNamed(desktop, "blender.remember")).toEqual([{ path: program }, { path: "/bin/ls" }]);
    expect((await kept.listTools()).tools.map((tool) => tool.name)).toContain("remember_blender");
    expect((await (await connect()).listTools()).tools.map((tool) => tool.name)).not.toContain("remember_blender");
  });

  it("serves the card and the view for the tools that show them", async () => {
    const client = await connect();

    const { resources } = await client.listResources();
    const { contents } = await client.readResource({ uri: CARD_URI });
    const view = await client.readResource({ uri: MCP_VIEW_URI });

    expect(resources.map(({ uri, description }) => ({ uri, description }))).toEqual([
      {
        uri: MCP_VIEW_URI,
        description: "The page that apps showing MCP Apps render for open_model. It holds no data.",
      },
      {
        uri: CARD_URI,
        description: "The page that apps showing MCP Apps render for get_comments and inspect_model. It holds no data.",
      },
    ]);
    expect(view.contents).toEqual([
      {
        uri: MCP_VIEW_URI,
        mimeType: "text/html;profile=mcp-app",
        text: VIEW_HTML,
        _meta: { ui: { prefersBorder: false, csp: { resourceDomains: ["https://assets.claude.ai"] } } },
      },
    ]);
    expect(contents).toEqual([
      {
        uri: CARD_URI,
        mimeType: "text/html;profile=mcp-app",
        text: CARD_HTML,
        _meta: { ui: { prefersBorder: false, csp: { resourceDomains: ["https://assets.claude.ai"] } } },
      },
    ]);
  });

  it("says why when it cannot read the card's page", async () => {
    const client = await connect({
      cardHtml: async () => {
        throw new Error("Arcue's card page is missing.");
      },
    });

    await expect(client.readResource({ uri: CARD_URI })).rejects.toThrow("Arcue's card page is missing.");
  });

  describe("open_model", () => {
    const start = {
      chatId: "chat_00000000000000000000000001",
      message: "arcue:user:raise",
      asset: "asset_00000000000000000000000002",
      version: "v1",
      clip: "Armature|Walk",
      frame: 12,
      camera: { position: [1, 2, 3], target: [0, 0, 0], up: [0, 1, 0], fov: 35 },
    };
    const pair = { from: "v1", to: "v3", clip: start.clip, frame: start.frame, camera: start.camera };
    const request = () => ({ path: model, compare: true, turn: start.message });
    const chat = () => connect({ core: "serve", chatId: start.chatId });
    const exported = () => ({
      ...heroAsset(),
      key: start.asset,
      version: "v3",
      earlierVersions: ["v2"],
      baseline: "v2",
    });
    const diff = (pose?: unknown) => ({
      from: "v1",
      to: "v3",
      threshold: 0.00001,
      meshes: [
        {
          mesh: "Body",
          change: pose ? "moved" : "same",
          vertices: 9,
          moved: pose ? 2 : 0,
          maxDistance: pose ? 0.02 : 0,
        },
      ],
      ...(pose ? { pose } : {}),
    });
    const later = Uint8Array.of(...png, 1);
    const turns = (overrides: FakeCoreOptions["answers"] = {}) =>
      serve({
        "asset.list": () => ({ assets: [exported()] }),
        "asset.openInView": () => ({ assetId: "a1", shown: "window" }),
        "asset.reload": () => ({ version: "v3" }),
        "chat.comparison": () => start,
        "view.compareFrames": () => ({ ...pair, before: png, after: later }),
        "scene.diff": (input) => diff(isRecord(input) ? input.pose : undefined),
        ...overrides,
      });

    it("uses the originating turn even when the asset baseline belongs to another chat", async () => {
      const core = await turns();
      const result = await call(await chat(), "open_model", { ...request(), expectedVersion: "v3" });
      expect(result.isError).toBeFalsy();
      expect(requestsNamed(core, "chat.comparison")[0]).toEqual({
        assetId: "a1",
        chatId: start.chatId,
        message: start.message,
      });
      expect(requestsNamed(core, "view.compareFrames")).toEqual([{ assetId: "a1", ...pair }]);
      expect(result.structuredContent).toEqual({
        comparison: { start, ...pair, rest: diff(), posed: diff({ clip: start.clip, frame: 12 }) },
      });
      expect(images(result)).toEqual([png, later].map((image) => Buffer.from(image).toString("base64")));
      expect(texts(result)[0]).toContain("Nothing moved at rest.");
      expect(texts(result)[0]).toContain('Changed at clip "Armature|Walk", frame 12');
      expect(texts(result)[0]).toContain("2 of 9 vertices moved, up to 2 cm");
    });

    it("can resolve the current turn automatically and use a requested frame instead", async () => {
      const core = await turns({ "view.compareFrames": () => ({ ...pair, frame: 8, before: png, after: later }) });
      const result = await call(await chat(), "open_model", { path: model, compare: true, frame: 8 });
      expect(result.isError).toBeFalsy();
      expect(requestsNamed(core, "chat.comparison")[0]).toEqual({ assetId: "a1", chatId: start.chatId });
      expect(requestsNamed(core, "view.compareFrames")).toEqual([{ assetId: "a1", ...pair, frame: 8 }]);
    });

    it.each([
      "wrong turn",
      "wrong asset",
      "unchanged",
      "expected export",
      "stale diff",
      "wrong pose",
      "wrong image",
      "changed while drawing",
      "failed reload",
      "no turn",
    ])("gives no successful comparison or images for %s", async (failure) => {
      let reloads = 0;
      const core = await turns({
        "chat.comparison": () => {
          if (failure === "no turn") throw new ArcueError("not-found", "Unknown turn");
          if (failure === "wrong turn") return { ...start, message: "arcue:user:other" };
          if (failure === "wrong asset") return { ...start, asset: "other" };
          if (failure === "unchanged") return { ...start, version: "v3" };
          return start;
        },
        "asset.reload": () => ({ version: ++reloads > 1 && failure === "changed while drawing" ? "v4" : "v3" }),
        "asset.list": () => ({ assets: [{ ...exported(), status: failure === "failed reload" ? "failed" : "ready" }] }),
        "scene.diff": (input) => {
          const pose = isRecord(input) ? input.pose : undefined;
          if (failure === "stale diff") return { ...diff(pose), to: "v2" };
          if (failure === "wrong pose" && pose) return diff();
          return diff(pose);
        },
        "view.compareFrames": () => ({ ...pair, before: png, after: later, frame: failure === "wrong image" ? 7 : 12 }),
      });
      const result = await call(await chat(), "open_model", {
        ...request(),
        expectedVersion: failure === "expected export" ? "v4" : "v3",
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(images(result)).toEqual([]);
      expect(requestsNamed(core, "view.compare")).toEqual([]);
      if (failure === "changed while drawing") expect(reloads).toBe(2);
    });

    it("shows a model in the session's view at a clip it names by its display name, and names the page", async () => {
      const core = await serve({
        "scene.get": scene,
        "asset.openInView": () => ({ assetId: "a1", shown: "held" }),
      });
      const client = await connect();

      const result = await call(client, "open_model", { path: "Hero.fbx", clip: "Walk", frame: 12 });

      expect(result.isError).toBeFalsy();
      expect(texts(result)).toEqual([
        `Arcue holds Hero.fbx at clip "Armature|Walk", frame 12 as a1 until this session's page opens: ${PAGE}`,
      ]);
      expect(requestsNamed(core, "asset.openInView")).toEqual([
        { path: model, view: VIEW, move: false, clip: "Armature|Walk", frame: 12 },
      ]);
      expect(result.structuredContent).toBeUndefined();
    });

    it("shows the model in Arcue in the browser for a client that shows views, and names it for the view", async () => {
      fakes.push(
        await startFakeCore(userData, {
          file: BRIDGE_INFO_FILE,
          kind: "desktop",
          locks: 1,
          answers: { "asset.openInView": () => ({ assetId: "a2", shown: "window" }) },
        }),
      );
      const client = await connect(
        {
          startServe: async () => {
            starts++;
            await serve({ "asset.openInView": () => ({ assetId: "a1", shown: "held" }) });
          },
        },
        SHOWS_VIEWS,
      );

      const first = await call(client, "open_model", { path: model });
      const second = await call(client, "open_model", { path: model, frame: 3 });

      expect(starts).toBe(1);
      expect(texts(first)).toEqual(["Arcue shows Hero.fbx as a1 in its view in this conversation."]);
      expect(texts(second)).toEqual(["Arcue shows Hero.fbx at frame 3 as a1 in its view in this conversation."]);
      const shown = (result: CallToolResult) => result._meta?.[MCP_VIEW_META_KEY];
      const shownAt = (result: CallToolResult) => {
        const value = shown(result);
        return isRecord(value) ? Number(value.shownAt) : Number.NaN;
      };
      expect(shown(first)).toEqual({ path: model, assetId: "a1", shownAt: expect.any(Number) });
      expect(shown(second)).toEqual({ path: model, assetId: "a1", shownAt: expect.any(Number), frame: 3 });
      expect(shownAt(second)).toBeGreaterThan(shownAt(first));
      expect(first.structuredContent).toEqual({ [MCP_VIEW_META_KEY]: shown(first) });
    });

    it("reads the file again and shows the version before it beside it, saying what changed", async () => {
      const diff = {
        from: "v1",
        to: "v2",
        threshold: 0.0001,
        meshes: [{ mesh: "Body", change: "moved", vertices: 400, moved: 12, maxDistance: 0.004 }],
      };
      const answers = {
        "asset.list": () => ({ assets: [{ ...heroAsset(), version: "v2", earlierVersions: ["v1"] }] }),
        "asset.reload": () => ({ version: "v2" }),
        "asset.openInView": () => ({ assetId: "a1", shown: "view" }),
        "view.compare": () => undefined,
        "scene.diff": () => diff,
      };
      const core = await serve(answers);
      const client = await connect();
      const changed = [
        "Beside it, the earlier version v1. Changed at rest:",
        "  Body: 12 of 400 vertices moved, up to 4 mm",
      ];

      const result = await call(client, "open_model", { path: model, compare: true });

      expect(texts(result)).toEqual([["Arcue shows Hero.fbx in this session's page as a1.", ...changed].join("\n")]);
      expect(requestsNamed(core, "asset.reload")).toEqual([{ assetId: "a1" }]);
      expect(requestsNamed(core, "view.compare")).toEqual([{ assetId: "a1", version: "v1" }]);

      const showing = await connect({}, SHOWS_VIEWS);
      const shown = await call(showing, "open_model", { path: model, compare: true });
      expect(texts(shown)).toEqual([
        ["Arcue shows Hero.fbx as a1 in its view in this conversation.", ...changed].join("\n"),
      ]);
      expect(shown.structuredContent).toEqual({
        [MCP_VIEW_META_KEY]: { path: model, assetId: "a1", shownAt: expect.any(Number), compare: "v1" },
      });
      expect(requestsNamed(core, "view.compare")).toHaveLength(1);
    });

    it("shows the model and says when Arcue holds no earlier version to compare with", async () => {
      await serve({
        "asset.list": () => ({ assets: [] }),
        "asset.openInView": () => ({ assetId: "a1", shown: "view" }),
      });
      const client = await connect();

      const result = await call(client, "open_model", { path: model, compare: true });

      expect(result.isError).toBeFalsy();
      const [shown, why] = texts(result)[0]?.split("\n") ?? [];
      expect(shown).toBe("Arcue shows Hero.fbx in this session's page as a1.");
      expect(why).toMatch(/^Arcue holds no earlier version of Hero\.fbx\. .* open the model before changing it/);
    });

    it("refuses a clip or frame the model does not have, naming its clips", async () => {
      const core = await serve({ "scene.get": scene });
      const client = await connect();

      const clip = await call(client, "open_model", { path: model, clip: "Run" });
      const frame = await call(client, "open_model", { path: model, clip: "Armature|Walk", frame: 31 });

      expect(clip.isError).toBe(true);
      expect(texts(clip)).toEqual(['Hero.fbx has no clip "Run". Its clips: "Armature|Walk", "Armature|Charge".']);
      expect(texts(frame)).toEqual(['"Armature|Walk" has frames 0 to 30.']);
      expect(requestsNamed(core, "asset.openInView")).toEqual([]);
    });

    it("shows a model in the desktop app when Arcue runs only there", async () => {
      const core = await startFakeCore(userData, {
        file: BRIDGE_INFO_FILE,
        kind: "desktop",
        locks: 1,
        answers: {
          "asset.list": () => ({ assets: [] }),
          "asset.openInView": () => ({ assetId: "a2", shown: "window" }),
        },
      });
      fakes.push(core);
      const client = await connect();

      const result = await call(client, "open_model", { path: model });

      expect(texts(result)).toEqual(["Arcue shows Hero.fbx in the Arcue app as a2."]);
    });

    it("keeps to the core it is kept to, though another runs, and starts none", async () => {
      const browser = await serve();
      const desktop = await startFakeCore(userData, {
        file: BRIDGE_INFO_FILE,
        kind: "desktop",
        locks: 1,
        answers: {
          "asset.list": () => ({ assets: [] }),
          "asset.openInView": () => ({ assetId: "a2", shown: "window" }),
        },
      });
      fakes.push(desktop);
      const client = await connect({ core: "desktop" });

      const shown = await call(client, "open_model", { path: model });
      const listed = await call(client, "list_models", {});

      expect(texts(shown)).toEqual(["Arcue shows Hero.fbx in the Arcue app as a2."]);
      expect(requestsNamed(browser, "asset.openInView")).toEqual([]);
      expect(requestsNamed(browser, "asset.list")).toEqual([]);
      expect(texts(listed).join("\n")).not.toContain("Hero.fbx");
      await desktop.close();
      const refused = await call(client, "open_model", { path: model });
      expect(texts(refused)).toEqual(["The Arcue app is not running."]);
      expect(starts).toBe(0);
    });

    it("takes only absolute paths when kept to a core, since an agent chat's folder changes between messages", async () => {
      const desktop = await startFakeCore(userData, {
        file: BRIDGE_INFO_FILE,
        kind: "desktop",
        locks: 1,
        answers: {
          "asset.list": () => ({ assets: [] }),
          "asset.openInView": () => ({ assetId: "a2", shown: "window" }),
        },
      });
      fakes.push(desktop);
      const client = await connect({ core: "desktop" });

      const refused = await call(client, "open_model", { path: "Hero.fbx" });
      const shown = await call(client, "open_model", { path: model });

      expect(refused.isError).toBe(true);
      expect(texts(refused)).toEqual([
        "Hero.fbx is not an absolute path. Give the model's absolute path, as list_models gives it.",
      ]);
      expect(texts(shown)).toEqual(["Arcue shows Hero.fbx in the Arcue app as a2."]);
      expect(requestsNamed(desktop, "asset.openInView")).toHaveLength(1);
      expect(client.getInstructions()).toContain("absolute paths");
      expect(client.getInstructions()).not.toContain(temp);
      for (const tool of (await client.listTools()).tools) {
        const path = (tool.inputSchema.properties as Record<string, { description?: string }> | undefined)?.path;
        if (path) expect(path.description).toMatch(/^The model file's absolute path/);
      }
    });

    it("shows a model in the app it is kept to for a client that shows views, and offers that client no view", async () => {
      const browser = await serve();
      const desktop = await startFakeCore(userData, {
        file: BRIDGE_INFO_FILE,
        kind: "desktop",
        locks: 1,
        answers: {
          "asset.list": () => ({ assets: [] }),
          "asset.openInView": () => ({ assetId: "a2", shown: "window" }),
        },
      });
      fakes.push(desktop);
      const client = await connect({ core: "desktop" }, SHOWS_VIEWS);

      const shown = await call(client, "open_model", { path: model });

      expect(texts(shown)).toEqual(["Arcue shows Hero.fbx in the Arcue app as a2."]);
      expect(shown.structuredContent).toBeUndefined();
      expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain(WINDOW_CHANNEL_TOOL);
      expect(requestsNamed(browser, "asset.openInView")).toEqual([]);
      expect(starts).toBe(0);
    });

    it("says when another page shows the model because the session's page is not open", async () => {
      await serve({ "asset.openInView": () => ({ assetId: "a1", shown: "window" }) });
      const client = await connect();

      const result = await call(client, "open_model", { path: model });

      expect(texts(result)).toEqual([
        `Arcue shows Hero.fbx as a1 in another of its pages, since this session's page is not open: ${PAGE}`,
      ]);
    });

    it("starts Arcue in the browser when no Arcue runs, then opens the model there", async () => {
      const client = await connect({
        startServe: async () => {
          starts++;
          await serve({
            "asset.list": () => ({ assets: [] }),
            "asset.openInView": () => ({ assetId: "a1", shown: "view" }),
          });
        },
      });

      const result = await call(client, "open_model", { path: model });

      expect(starts).toBe(1);
      expect(texts(result)).toEqual([
        `Started Arcue in the browser. This session's page: ${PAGE}\nArcue shows Hero.fbx in this session's page as a1.`,
      ]);
    });

    it("starts Arcue in the browser once for calls that need it at the same time", async () => {
      const client = await connect({
        startServe: async () => {
          starts++;
          await sleep(50);
          await serve({
            "asset.list": () => ({ assets: [] }),
            "asset.openInView": () => ({ assetId: "a1", shown: "view" }),
          });
        },
      });

      const results = await Promise.all([
        call(client, "open_model", { path: model }),
        call(client, "open_model", { path: model }),
      ]);

      expect(starts).toBe(1);
      expect(results.map((result) => result.isError ?? false)).toEqual([false, false]);
    });

    it("says why when Arcue in the browser does not start", async () => {
      const client = await connect();

      const result = await call(client, "open_model", { path: model });

      expect(starts).toBe(1);
      expect(result.isError).toBe(true);
      expect(texts(result)).toEqual(["Arcue in the browser did not start."]);
    });

    it("starts nothing when a running Arcue does not answer", async () => {
      fakes.push(
        await startFakeCore(userData, { file: SERVE_INFO_FILE, kind: "serve", locks: 1, url: SERVE_URL, refuse: true }),
      );
      const client = await connect();

      const result = await call(client, "open_model", { path: model });

      expect(result.isError).toBe(true);
      expect(texts(result)[0]).toContain("does not answer");
      expect(starts).toBe(0);
    });

    it("suggests move when another view shows the model, and passes the conflict on with move", async () => {
      await serve({
        "asset.openInView": () => {
          throw new ArcueError("conflict", "Another session's view shows Hero.fbx.");
        },
      });
      const client = await connect();

      const without = await call(client, "open_model", { path: model });
      const moved = await call(client, "open_model", { path: model, move: true });

      expect(without.isError).toBe(true);
      expect(texts(without)).toEqual([
        "Another session's view shows Hero.fbx. Pass move to show it in this session's view instead.",
      ]);
      expect(texts(moved)).toEqual(["Another session's view shows Hero.fbx."]);
    });

    it("says to restart an Arcue too old for views", async () => {
      await serve({
        "asset.openInView": () => {
          throw new ArcueError("unknown-command", 'There is no command named "asset.openInView".');
        },
      });
      const client = await connect();

      const result = await call(client, "open_model", { path: model });

      expect(texts(result)).toEqual([
        "The Arcue that runs is older than this arcue command and cannot show models in a session's view. Restart it.",
      ]);
    });
  });

  describe("get_comments", () => {
    it("lists the open comments with their screenshots, oldest first", async () => {
      const draft = comment(THIRD, {
        status: "draft",
        createdAt: "2026-11-03T10:00:00.000Z",
        time: { kind: "none" },
        target: null,
        anchorRestPositions: [],
        rounds: [],
        context: { vertexCount: 0, bones: [], centroid: null, joints: [], viewLabel: "", screenshot: null },
      });
      const sent = comment(SECOND, {
        createdAt: "2026-11-02T10:00:00.000Z",
        followUps: [{ text: "Still bent.", createdAt: "2026-11-02T11:00:00.000Z", afterRound: 1 }],
        ghosts: { before: [28, 31], after: [37] },
      });
      const resolved = comment(FIRST, { status: "resolved" });
      const core = await serve({
        "review.get": () => review([draft, sent, resolved]),
        "comment.screenshot": () => png,
      });
      const client = await connect();

      const result = await call(client, "get_comments", { path: model });

      const [summary, json, label] = texts(result);
      expect(summary).toBe("Hero.fbx has 3 comments: 1 draft, 1 sent, 1 resolved. 2 listed.");
      expect(JSON.parse(json ?? "[]")).toEqual([
        {
          id: SECOND,
          status: "sent",
          rounds: [1],
          text: "Still bent.",
          earlierMessages: ["The thumb tip bends outward."],
          time: { clip: "Armature|Charge", frame: 34 },
          target: { kind: "point", mesh: "Hero/Body", vertices: [812, 813, 830], weights: [0.2, 0.3, 0.5] },
          anchorState: "exact",
          anchorVersion: "v1",
          bones: [{ name: "Right_ThumbDistal", share: 0.64 }],
          view: "palm side",
          camera: { position: [0.6, 1, 0.4], target: [0.4, 1.05, 0.07], up: [0, 1, 0], fov: 35 },
          screenshot: true,
          ghosts: { before: [28, 31], after: [37] },
        },
        {
          id: THIRD,
          status: "draft",
          rounds: [],
          text: "The thumb tip bends outward.",
          time: null,
          target: null,
          bones: [],
          view: "",
          camera: { position: [0.6, 1, 0.4], target: [0.4, 1.05, 0.07], up: [0, 1, 0], fov: 35 },
          screenshot: false,
        },
      ]);
      expect(label).toBe(`Screenshot of ${SECOND}:`);
      expect(images(result)).toEqual([Buffer.from(png).toString("base64")]);
      expect(requestsNamed(core, "comment.screenshot")).toEqual([{ assetId: "a1", commentId: SECOND }]);
      expect(result._meta?.[CARD_META_KEY]).toEqual({
        card: "comments",
        path: model,
        name: "Hero.fbx",
        counts: { draft: 1, sent: 1, resolved: 1 },
        queued: 1,
        comments: [
          { id: SECOND, status: "sent", text: "Still bent.", moment: "Charge, frame 34", hasScreenshot: true },
          { id: THIRD, status: "draft", text: "The thumb tip bends outward.", moment: null, hasScreenshot: false },
        ],
        screenshots: [SECOND],
      });
    });

    it("names a range comment's frames on the card, and leaves its screenshots out when asked", async () => {
      const ranged = comment(FIRST, {
        time: { kind: "range", clip: "Armature|Walk", clipDisplayName: "Walk", start: 4, end: 9 },
      });
      const core = await serve({ "review.get": () => review([ranged]), "comment.screenshot": () => png });
      const client = await connect();

      const result = await call(client, "get_comments", { path: model, screenshots: false });

      expect(images(result)).toEqual([]);
      expect(requestsNamed(core, "comment.screenshot")).toEqual([]);
      expect(result._meta?.[CARD_META_KEY]).toMatchObject({
        comments: [{ id: FIRST, moment: "Walk, frames 4 to 9", hasScreenshot: true }],
        screenshots: [],
      });
    });

    it("lists a region comment with its vertex ranges and a range of frames", async () => {
      const region = comment(FIRST, {
        time: { kind: "range", clip: "Armature|Walk", clipDisplayName: "Walk", start: 4, end: 20 },
        target: {
          kind: "region",
          mesh: "Hero/Body",
          triangles: [[0, 9]],
          vertices: [
            [3, 7],
            [12, 12],
          ],
        },
        context: { ...comment(FIRST).context, vertexCount: 6, screenshot: null },
      });
      await serve({ "review.get": () => review([region]) });
      const client = await connect();

      const result = await call(client, "get_comments", { path: model });

      expect(JSON.parse(texts(result)[1] ?? "[]")).toMatchObject([
        {
          time: { clip: "Armature|Walk", frames: [4, 20] },
          target: {
            kind: "region",
            mesh: "Hero/Body",
            vertices: [
              [3, 7],
              [12, 12],
            ],
            vertexCount: 6,
          },
        },
      ]);
    });

    it("lists the comments asked for whatever their status, and refuses an id the model has not", async () => {
      await serve({ "review.get": () => review([comment(FIRST, { status: "resolved" }), comment(SECOND)]) });
      const client = await connect();

      const asked = await call(client, "get_comments", { path: model, comments: [FIRST], screenshots: false });
      const unknown = await call(client, "get_comments", { path: model, comments: [THIRD] });

      expect(JSON.parse(texts(asked)[1] ?? "[]")).toMatchObject([{ id: FIRST, status: "resolved" }]);
      expect(texts(unknown)).toEqual([`Hero.fbx has no comment ${THIRD}.`]);
    });

    it("lists comments made at the same moment by id", async () => {
      await serve({ "review.get": () => review([comment(SECOND), comment(FIRST)]) });
      const client = await connect();

      const result = await call(client, "get_comments", { path: model, screenshots: false });

      expect(JSON.parse(texts(result)[1] ?? "[]").map((entry: { id: string }) => entry.id)).toEqual([FIRST, SECOND]);
    });

    it("leaves out the screenshots past the limit and says so", async () => {
      const ids = Array.from({ length: 9 }, (_, index) => `c01k9qv3m4x7r2t8w5y6z0abc${String(index).padStart(2, "0")}`);
      await serve({ "review.get": () => review(ids.map((id) => comment(id))), "comment.screenshot": () => png });
      const client = await connect();

      const result = await call(client, "get_comments", { path: model });

      expect(images(result)).toHaveLength(8);
      expect(texts(result).at(-1)).toBe(
        "Left out the screenshot of 1 more comment. Pass their ids as comments to get them.",
      );
      expect(result._meta?.[CARD_META_KEY]).toMatchObject({ screenshots: ids.slice(0, 8) });
    });

    it("names on the card only the comments whose screenshots it carries", async () => {
      await serve({
        "review.get": () => review([comment(FIRST), comment(SECOND)]),
        "comment.screenshot": (input) => ((input as { commentId: string }).commentId === FIRST ? null : png),
      });
      const client = await connect();

      const result = await call(client, "get_comments", { path: model });

      expect(images(result)).toHaveLength(1);
      expect(result._meta?.[CARD_META_KEY]).toMatchObject({ screenshots: [SECOND] });
    });

    it("leaves out the screenshots past the size budget", async () => {
      await serve({
        "review.get": () => review([comment(FIRST), comment(SECOND), comment(THIRD)]),
        "comment.screenshot": () => new Uint8Array(3 * 1024 * 1024),
      });
      const client = await connect();

      const result = await call(client, "get_comments", { path: model });

      expect(images(result)).toHaveLength(1);
      expect(texts(result).at(-1)).toBe(
        "Left out the screenshots of 2 more comments. Pass their ids as comments to get them.",
      );
      expect(result._meta?.[CARD_META_KEY]).toMatchObject({ screenshots: [FIRST] });
    });

    it("opens a model that no window has to read its comments, and closes it again", async () => {
      const core = await serve({
        "asset.list": () => ({ assets: [] }),
        "asset.openInView": () => ({ assetId: "a3", shown: "held" }),
        "review.get": () => review([]),
        "asset.close": () => null,
      });
      const client = await connect();

      const result = await call(client, "get_comments", { path: model, status: ["resolved"] });

      expect(texts(result)).toEqual(["Hero.fbx has no comments."]);
      expect(requestsNamed(core, "review.get")).toEqual([{ assetId: "a3" }]);
      expect(requestsNamed(core, "asset.close")).toEqual([{ assetId: "a3" }]);
    });

    it("keeps a model it opened when the session's page shows it", async () => {
      const core = await serve({
        "asset.list": () => ({ assets: [] }),
        "asset.openInView": () => ({ assetId: "a3", shown: "view" }),
        "review.get": () => review([]),
      });
      const client = await connect();

      await call(client, "get_comments", { path: model });

      expect(requestsNamed(core, "asset.close")).toEqual([]);
    });

    it.runIf(process.platform !== "win32")("finds a model that Arcue opened through a link to it", async () => {
      const link = join(temp, "Link.fbx");
      symlinkSync(model, link);
      const core = await serve({
        "asset.list": () => ({ assets: [{ ...heroAsset(), path: link }] }),
        "review.get": () => review([]),
      });
      const client = await connect();

      await call(client, "get_comments", { path: model });

      expect(requestsNamed(core, "asset.openInView")).toEqual([]);
      expect(requestsNamed(core, "review.get")).toEqual([{ assetId: "a1" }]);
    });

    it("keeps a model it opened open until the last call on it ends", async () => {
      let open = false;
      const core = await serve({
        "asset.list": () => ({ assets: open ? [{ ...heroAsset(), assetId: "a3" }] : [] }),
        "asset.openInView": async () => {
          await sleep(100);
          open = true;
          return { assetId: "a3", shown: "held" };
        },
        "review.get": () => review([comment(FIRST, { status: "draft", rounds: [] })]),
        "round.copy": async () => {
          await sleep(300);
          return { round: 1, prompt: "3D review · round 1 · 1 comment", copiedToClipboard: false };
        },
        "comment.screenshot": () => png,
        "asset.close": () => {
          open = false;
          return null;
        },
      });
      const client = await connect();

      const [listed, sent] = await Promise.all([
        call(client, "get_comments", { path: model }),
        call(client, "send_round", { path: model }),
      ]);
      const after = await call(client, "get_comments", { path: model, screenshots: false });

      expect(listed.isError, texts(listed).join("\n")).toBeFalsy();
      expect(sent.isError, texts(sent).join("\n")).toBeFalsy();
      expect(after.isError, texts(after).join("\n")).toBeFalsy();
      const names = core.requests.map((request) => request.name);
      expect(names.filter((name) => name === "asset.close")).toHaveLength(2);
      expect(names.indexOf("asset.close")).toBeGreaterThan(names.indexOf("round.copy"));
      expect(names.at(-1)).toBe("asset.close");
    });

    it("opens the model again for a call that comes while the last call closes it", async () => {
      let open = false;
      const later: { call?: Promise<CallToolResult> } = {};
      let client: Client | null = null;
      const core = await serve({
        "asset.list": () => ({ assets: open ? [{ ...heroAsset(), assetId: "a3" }] : [] }),
        "asset.openInView": () => {
          open = true;
          return { assetId: "a3", shown: "held" };
        },
        "review.get": () => review([]),
        "asset.close": async () => {
          if (client && !later.call) later.call = call(client, "get_comments", { path: model });
          await sleep(200);
          open = false;
          return null;
        },
      });
      client = await connect();

      await call(client, "get_comments", { path: model });
      const result = await later.call;

      expect(result?.isError).toBeFalsy();
      expect(requestsNamed(core, "asset.openInView")).toHaveLength(2);
      expect(requestsNamed(core, "asset.close")).toHaveLength(2);
    });

    it("keeps a model open that a call showed while another call had it open", async () => {
      let open = false;
      const core = await serve({
        "asset.list": () => ({ assets: open ? [{ ...heroAsset(), assetId: "a3" }] : [] }),
        "asset.openInView": () => {
          open = true;
          return { assetId: "a3", shown: "held" };
        },
        "review.get": async () => {
          await sleep(200);
          return review([]);
        },
        "asset.close": () => null,
      });
      const client = await connect();

      await Promise.all([call(client, "get_comments", { path: model }), call(client, "open_model", { path: model })]);

      expect(requestsNamed(core, "asset.close")).toEqual([]);
    });

    it("says when Arcue in the browser stops during a call", async () => {
      await serve({
        "review.get": () => {
          throw new ArcueError("disconnected", "The connection closed.");
        },
      });
      const client = await connect();

      const result = await call(client, "get_comments", { path: model });

      expect(texts(result)).toEqual(["Arcue in the browser stopped during the call. Try again."]);
    });
  });

  describe("send_round", () => {
    function roundCore(answers: FakeCoreOptions["answers"] = {}) {
      let copied = false;
      const draft = comment(FIRST, { status: "draft", rounds: [] });
      const loose = comment(SECOND, {
        status: "draft",
        rounds: [],
        createdAt: "2026-11-01T11:00:00.000Z",
        context: { ...comment(SECOND).context, screenshot: null },
      });
      return serve({
        "review.get": () =>
          copied
            ? review(
                [
                  { ...draft, status: "sent", rounds: [1] },
                  { ...loose, status: "sent", rounds: [1] },
                ],
                [{ number: 1, createdAt: "2026-11-04T10:00:00.000Z", version: "v1", comments: [FIRST, SECOND] }],
              )
            : review([draft, loose]),
        "round.copy": () => {
          copied = true;
          return { round: 1, prompt: "3D review · round 1 · 2 comments", copiedToClipboard: false };
        },
        "comment.screenshot": () => png,
        ...answers,
      });
    }

    it("sends the queued comments as a round without the clipboard, with their screenshots and ids", async () => {
      const core = await roundCore();
      const client = await connect();

      const result = await call(client, "send_round", { path: model });

      expect(texts(result)).toEqual([
        "3D review · round 1 · 2 comments",
        "Screenshot of comment 1:",
        `The round's comments by number: 1 ${FIRST}, 2 ${SECOND}.`,
      ]);
      expect(images(result)).toHaveLength(1);
      expect(requestsNamed(core, "round.copy")).toEqual([{ assetId: "a1", clipboard: false }]);
      expect(result._meta?.[ROUND_META_KEY]).toEqual({ round: 1, comments: [FIRST, SECOND] });
    });

    it("says when an older Arcue copied the prompt to the clipboard anyway", async () => {
      await roundCore({
        "round.copy": () => ({ round: 1, prompt: "3D review · round 1", copiedToClipboard: true }),
      });
      const client = await connect();

      const result = await call(client, "send_round", { path: model });

      expect(texts(result).at(-1)).toContain("Arcue also copied the prompt to the clipboard.");
    });

    it("sends nothing when the queue is empty", async () => {
      const core = await serve({ "review.get": () => review([comment(FIRST)]) });
      const client = await connect();

      const result = await call(client, "send_round", { path: model });

      expect(texts(result)).toEqual(["Hero.fbx has no comments in its queue."]);
      expect(result._meta?.[ROUND_META_KEY]).toBeUndefined();
      expect(core.requests.map((request) => request.name)).not.toContain("round.copy");
    });

    it("says the queue is empty when someone sent it first", async () => {
      let reads = 0;
      await serve({
        "review.get": () => review([comment(FIRST, { status: ++reads > 1 ? "sent" : "draft" })]),
        "round.copy": () => {
          throw new ArcueError("conflict", "The queue has no comments to copy.");
        },
      });
      const client = await connect();

      const result = await call(client, "send_round", { path: model });

      expect(result.isError).toBeFalsy();
      expect(texts(result)).toEqual(["Hero.fbx has no comments in its queue."]);
    });

    it("waits for the model to load before it sends a round", async () => {
      let lists = 0;
      await roundCore({
        "asset.list": () => ({
          assets: [++lists > 2 ? heroAsset() : { ...heroAsset(), status: "loading", version: null }],
        }),
      });
      const client = await connect();

      const result = await call(client, "send_round", { path: model });

      expect(result.isError).toBeFalsy();
      expect(lists).toBeGreaterThan(2);
    });

    it("waits for a reload of the changed file before it sends a round", async () => {
      let lists = 0;
      const core = await roundCore({
        "asset.list": () => ({
          assets: [++lists > 3 ? heroAsset() : { ...heroAsset(), status: "loading", version: "v0" }],
        }),
      });
      const client = await connect();

      const result = await call(client, "send_round", { path: model });

      expect(result.isError).toBeFalsy();
      const names = core.requests.map((request) => request.name);
      expect(names.lastIndexOf("asset.list")).toBeLessThan(names.indexOf("round.copy"));
      expect(lists).toBe(4);
    });

    it("sends on the version loaded before when the changed file failed to load, and says so", async () => {
      await roundCore({
        "asset.list": () => ({ assets: [{ ...heroAsset(), status: "failed", error: "Bad file." }] }),
      });
      const client = await connect();

      const result = await call(client, "send_round", { path: model });

      expect(result.isError).toBeFalsy();
      expect(texts(result).at(-1)).toContain(
        "Arcue could not load the latest Hero.fbx and uses the version it loaded before: Bad file.",
      );
    });

    it("says when the model failed to load or is still loading", async () => {
      let status = "failed";
      await roundCore({
        "asset.list": () => ({ assets: [{ ...heroAsset(), status, version: null, error: "Bad file." }] }),
      });
      const client = await connect({ loadTimeoutMs: 300 });

      const failed = await call(client, "send_round", { path: model });
      status = "loading";
      const loading = await call(client, "send_round", { path: model });

      expect(texts(failed)).toEqual(["Arcue could not load Hero.fbx: Bad file."]);
      expect(texts(loading)).toEqual(["Hero.fbx is still loading. Try again once it has loaded."]);
    });

    it("sends no round when the call is cancelled while the model loads", async () => {
      let cancelled = false;
      const core = await roundCore({
        "asset.list": () => ({
          assets: [{ ...heroAsset(), status: cancelled ? "ready" : "loading", version: cancelled ? "v1" : null }],
        }),
      });
      const client = await connect();
      const cancel = new AbortController();

      const sent = client.callTool({ name: "send_round", arguments: { path: model } }, { signal: cancel.signal });
      await sleep(300);
      cancel.abort();
      cancelled = true;

      await expect(sent).rejects.toThrow();
      await sleep(500);
      expect(core.requests.map((request) => request.name)).not.toContain("round.copy");
    });
  });

  describe("resolve_comment and reopen_comment", () => {
    it("resolves and reopens comments", async () => {
      const core = await serve({
        "review.get": () => review([comment(FIRST), comment(SECOND)]),
        "comment.resolve": () => null,
        "comment.reopen": () => null,
      });
      const client = await connect();

      const resolved = await call(client, "resolve_comment", { path: model, comment: FIRST });
      const reopened = await call(client, "reopen_comment", { path: model, comment: SECOND, text: "Still bent." });

      expect(texts(resolved)).toEqual([`Resolved ${FIRST} on Hero.fbx.`]);
      expect(texts(reopened)).toEqual([`Reopened ${SECOND} on Hero.fbx. It waits in the queue with the follow-up.`]);
      expect(core.requests.filter((request) => request.name.startsWith("comment.")).map((r) => r.input)).toEqual([
        { assetId: "a1", commentId: FIRST },
        { assetId: "a1", commentId: SECOND, text: "Still bent." },
      ]);
    });

    it("leaves a resolved comment resolved, and refuses a comment the model has not", async () => {
      const core = await serve({ "review.get": () => review([comment(FIRST, { status: "resolved" })]) });
      const client = await connect();

      const again = await call(client, "resolve_comment", { path: model, comment: FIRST });
      const unknown = await call(client, "resolve_comment", { path: model, comment: SECOND });

      expect(again.isError).toBeFalsy();
      expect(texts(again)).toEqual([`${FIRST} on Hero.fbx is already resolved.`]);
      expect(texts(unknown)).toEqual([`Hero.fbx has no comment ${SECOND}.`]);
      expect(requestsNamed(core, "comment.resolve")).toEqual([]);
    });

    it("refuses an id that is no comment id", async () => {
      const core = await serve();
      const client = await connect();

      const result = await call(client, "resolve_comment", { path: model, comment: "3" });

      expect(result.isError).toBe(true);
      expect(core.requests).toEqual([]);
    });
  });

  describe("screenshot", () => {
    it("renders a screenshot at a comment's time and camera", async () => {
      const core = await serve({
        "review.get": () => review([comment(FIRST)]),
        "view.screenshot": () => ({ png }),
      });
      const client = await connect();

      const result = await call(client, "screenshot", { path: model, comment: FIRST, width: 640, height: 360 });

      expect(texts(result)).toEqual(['Hero.fbx at clip "Armature|Charge", frame 34:']);
      expect(images(result)).toEqual([Buffer.from(png).toString("base64")]);
      expect(requestsNamed(core, "view.screenshot")).toEqual([
        {
          assetId: "a1",
          width: 640,
          height: 360,
          time: { kind: "frame", clip: "Armature|Charge", frame: 34 },
          camera: comment(FIRST).camera,
        },
      ]);
    });

    it("renders a range comment at its first frame, and a comment's frame on another clip", async () => {
      const range = comment(SECOND, {
        time: { kind: "range", clip: "Armature|Walk", clipDisplayName: "Walk", start: 4, end: 20 },
      });
      const early = comment(FIRST, {
        time: { kind: "frame", clip: "Armature|Charge", clipDisplayName: "Charge", frame: 12 },
      });
      const core = await serve({
        "review.get": () => review([early, range]),
        "scene.get": scene,
        "view.screenshot": () => ({ png }),
      });
      const client = await connect();

      const first = await call(client, "screenshot", { path: model, comment: SECOND });
      await call(client, "screenshot", { path: model, comment: FIRST, clip: "Walk" });

      expect(texts(first)).toEqual(['Hero.fbx at clip "Armature|Walk", frame 4:']);
      expect(requestsNamed(core, "view.screenshot").map((input) => (input as { time: unknown }).time)).toEqual([
        { kind: "range", clip: "Armature|Walk", start: 4, end: 20 },
        { kind: "frame", clip: "Armature|Walk", frame: 12 },
      ]);
    });

    it("renders a frame of the clip on screen, and needs a clip for a frame", async () => {
      let clip: string | null = "Armature|Walk";
      const core = await serve({
        "viewState.get": () => viewState(clip),
        "scene.get": scene,
        "view.screenshot": () => ({ png }),
      });
      const client = await connect();

      await call(client, "screenshot", { path: model, frame: 20 });
      clip = null;
      const without = await call(client, "screenshot", { path: model, frame: 20 });

      expect(requestsNamed(core, "view.screenshot")).toMatchObject([
        { time: { kind: "frame", clip: "Armature|Walk", frame: 20 } },
      ]);
      expect(texts(without)).toEqual(["A frame needs a clip."]);
    });

    it("draws ghosts as asked and names their frames", async () => {
      let drawn: { before: number[]; after: number[] } | undefined = { before: [16, 19], after: [25] };
      const core = await serve({ "view.screenshot": () => ({ png, ...(drawn ? { ghosts: drawn } : {}) }) });
      const client = await connect();

      const result = await call(client, "screenshot", { path: model, ghosts: "around" });
      drawn = undefined;
      const none = await call(client, "screenshot", { path: model, ghosts: "across" });
      await call(client, "screenshot", { path: model, ghosts: "none" });
      await call(client, "screenshot", { path: model });

      expect(texts(result)).toEqual([
        "Ghosts, the clip's poses at other frames: teal frames 16, 19 before, lilac frame 25 after.\nHero.fbx as on screen:",
      ]);
      expect(texts(none)).toEqual(["No ghosts: no other frames of a clip to draw.\nHero.fbx as on screen:"]);
      expect(requestsNamed(core, "view.screenshot").map((input) => (input as { ghosts?: unknown }).ghosts)).toEqual([
        { mode: "around" },
        { mode: "across" },
        null,
        undefined,
      ]);
    });

    it("says when it renders the version loaded before because the changed file failed to load", async () => {
      await serve({
        "asset.list": () => ({ assets: [{ ...heroAsset(), status: "failed", error: "Bad file." }] }),
        "view.screenshot": () => ({ png }),
      });
      const client = await connect();

      const result = await call(client, "screenshot", { path: model });

      expect(texts(result)).toEqual([
        "Arcue could not load the latest Hero.fbx and uses the version it loaded before: Bad file.\nHero.fbx as on screen:",
      ]);
    });

    it("waits while the window's 3D view gets ready", async () => {
      let shots = 0;
      await serve({
        "view.screenshot": () => {
          if (++shots < 3) throw new ArcueError("unavailable", "The 3D view of asset a1 is not ready.");
          return { png };
        },
      });
      const client = await connect();

      const result = await call(client, "screenshot", { path: model });

      expect(result.isError).toBeFalsy();
      expect(texts(result)).toEqual(["Hero.fbx as on screen:"]);
      expect(shots).toBe(3);
    });

    it("names the session's page when no page shows the model", async () => {
      await serve({
        "view.screenshot": () => {
          throw new ArcueError("unavailable", "No window shows Hero.fbx.");
        },
      });
      const client = await connect();

      const result = await call(client, "screenshot", { path: model });

      expect(result.isError).toBe(true);
      expect(texts(result)).toEqual([
        `No page shows Hero.fbx. Open this session's page, ${PAGE}, and keep it open, then try again.`,
      ]);
    });

    it("says to show the model when no window of the desktop app shows it", async () => {
      fakes.push(
        await startFakeCore(userData, {
          file: BRIDGE_INFO_FILE,
          kind: "desktop",
          locks: 1,
          answers: {
            "asset.list": () => ({ assets: [heroAsset()] }),
            "view.screenshot": () => {
              throw new ArcueError("unavailable", "No window shows Hero.fbx.");
            },
          },
        }),
      );
      const client = await connect();

      const result = await call(client, "screenshot", { path: model });

      expect(texts(result)).toEqual(["No window shows Hero.fbx. Show it with open_model, then try again."]);
    });
  });

  describe("list_models", () => {
    it("lists the models open in Arcue with their comments", async () => {
      const other = join(temp, "Other.fbx");
      await serve({
        "asset.list": () => ({
          assets: [
            heroAsset(),
            { ...heroAsset(), assetId: "a2", path: other, name: "Other.fbx", status: "loading", version: null },
          ],
        }),
        "review.get": () => review([comment(FIRST, { status: "draft" }), comment(SECOND)]),
      });
      const client = await connect();

      const result = await call(client, "list_models", {});

      expect(texts(result)[0]).toBe("2 models are open in Arcue.");
      expect(JSON.parse(texts(result)[1] ?? "[]")).toEqual([
        { path: model, status: "ready", comments: { draft: 1, sent: 1, resolved: 0 } },
        { path: other, status: "loading", comments: null },
      ]);
    });

    it("starts nothing when no Arcue runs", async () => {
      const client = await connect();

      const result = await call(client, "list_models", {});

      expect(texts(result)).toEqual(["No models are open in Arcue."]);
      expect(starts).toBe(0);
    });
  });

  describe("window_channel", () => {
    interface Opened {
      url: string;
      token: string;
      view: string;
      sent: string[];
      deliver(text: string): void;
      closed: boolean;
    }

    function windows(): { opened: Opened[]; openWindow: ArcueMcpOptions["openWindow"] } {
      const opened: Opened[] = [];
      return {
        opened,
        openWindow: async (url, token, view) => {
          let deliver: (bytes: Uint8Array) => void = () => undefined;
          const window: Opened = {
            url,
            token,
            view,
            sent: [],
            deliver: (text) => deliver(Buffer.from(text)),
            closed: false,
          };
          opened.push(window);
          const closeListeners: (() => void)[] = [];
          return {
            send: (bytes) => window.sent.push(Buffer.from(bytes).toString()),
            onMessage: (listener) => {
              deliver = listener;
            },
            onClose: (listener) => {
              if (window.closed) listener();
              else closeListeners.push(listener);
            },
            close: () => {
              if (window.closed) return;
              window.closed = true;
              for (const listener of closeListeners) listener();
            },
          };
        },
      };
    }

    const channelOf = (result: CallToolResult) => {
      const output = result._meta?.[WINDOW_CHANNEL_META_KEY];
      return isRecord(output) ? output : {};
    };
    const base64 = (text: string) => Buffer.from(text).toString("base64");

    it("connects the view's window to Arcue in the browser with its token, starting it, and carries its messages", async () => {
      const { opened, openWindow } = windows();
      const client = await connect(
        {
          openWindow,
          startServe: async () => {
            starts++;
            await serve();
          },
        },
        SHOWS_VIEWS,
      );

      const open = await call(client, WINDOW_CHANNEL_TOOL, { op: "open" });
      const channel = channelOf(open).channel;
      const sent = await call(client, WINDOW_CHANNEL_TOOL, {
        op: "send",
        channel,
        seq: 0,
        pieces: [{ data: base64("hello") }],
      });
      opened[0]?.deliver("welcome");
      const received = await call(client, WINDOW_CHANNEL_TOOL, { op: "receive", channel, from: 0 });
      await call(client, WINDOW_CHANNEL_TOOL, { op: "close", channel });
      const gone = await call(client, WINDOW_CHANNEL_TOOL, { op: "receive", channel, from: 1 });

      expect(starts).toBe(1);
      expect(open.content).toEqual([]);
      expect(channelOf(open)).toEqual({ channel: expect.stringMatching(/^[\w-]{22}$/), latest: true, fresh: true });
      expect(opened.map(({ url, token, view }) => ({ url, token, view }))).toEqual([
        { url: SERVE_URL, token: expect.any(String), view: VIEW },
      ]);
      expect(opened[0]?.token).toBe(fakes[0]?.info.token);
      expect(channelOf(sent)).toEqual({ next: 1 });
      expect(opened[0]?.sent).toEqual(["hello"]);
      expect(channelOf(received)).toEqual({ from: 0, pieces: [{ data: base64("welcome") }], closed: false });
      expect(opened[0]?.closed).toBe(true);
      expect(gone.isError).toBe(true);
      expect(texts(gone)).toEqual(["This window's channel is closed."]);
    });

    it("tells a view whether a later open_model showed its model since", async () => {
      await serve({ "asset.openInView": () => ({ assetId: "a1", shown: "held" }) });
      const client = await connect({ openWindow: windows().openWindow, sweepMs: 20 }, SHOWS_VIEWS);
      const shownAt = async () => {
        const shown = (await call(client, "open_model", { path: model }))._meta?.[MCP_VIEW_META_KEY];
        return isRecord(shown) ? shown.shownAt : null;
      };
      const earlier = await shownAt();
      const later = await shownAt();
      const latest = async (at: unknown) =>
        channelOf(await call(client, WINDOW_CHANNEL_TOOL, { op: "open", path: model, shownAt: at })).latest;

      expect(await latest(earlier)).toBe(false);
      expect(await latest(later)).toBe(true);
      expect(await latest(later)).toBe(true);
    });

    it("closes the channels of views that are gone before it connects a window, so it can take their models", async () => {
      await serve();
      const { opened, openWindow } = windows();
      const client = await connect({ openWindow, sweepMs: 20 }, SHOWS_VIEWS);

      await call(client, WINDOW_CHANNEL_TOOL, { op: "open", path: model, shownAt: 1 });
      expect(opened.map((window) => window.closed)).toEqual([false]);
      await call(client, WINDOW_CHANNEL_TOOL, { op: "open", path: model, shownAt: 1 });

      expect(opened.map((window) => window.closed)).toEqual([true, false]);
    });

    it("leaves the other windows open when a view connects for a model that a later view shows", async () => {
      await serve({ "asset.openInView": () => ({ assetId: "a1", shown: "held" }) });
      const { opened, openWindow } = windows();
      const client = await connect({ openWindow, sweepMs: 20 }, SHOWS_VIEWS);
      const shownAt = async () => {
        const shown = (await call(client, "open_model", { path: model }))._meta?.[MCP_VIEW_META_KEY];
        return isRecord(shown) ? shown.shownAt : null;
      };
      const earlier = await shownAt();
      const later = await shownAt();

      await call(client, WINDOW_CHANNEL_TOOL, { op: "open", path: model, shownAt: later });
      await call(client, WINDOW_CHANNEL_TOOL, { op: "open", path: model, shownAt: earlier });

      expect(opened.map((window) => window.closed)).toEqual([false, false]);
    });

    it("refuses a call without its channel, or with pieces that are not base64", async () => {
      const client = await connect({ openWindow: windows().openWindow }, SHOWS_VIEWS);

      const missing = await call(client, WINDOW_CHANNEL_TOOL, { op: "send", seq: 0, pieces: [] });
      const garbled = await call(client, WINDOW_CHANNEL_TOOL, {
        op: "send",
        channel: "a".repeat(22),
        pieces: [{ data: "not base64!" }],
      });

      expect(texts(missing)).toEqual(["send needs the channel."]);
      expect(garbled.isError).toBe(true);
      expect(texts(garbled).join("")).toContain("Expected base64.");
    });
  });

  describe("files", () => {
    it("says when a file is missing or is no model", async () => {
      writeFileSync(join(temp, "README.md"), "");
      const client = await connect();

      const missing = await call(client, "get_comments", { path: "Missing.fbx" });
      const readme = await call(client, "get_comments", { path: "README.md" });

      expect(missing.isError).toBe(true);
      expect(texts(missing)).toEqual([`${join(temp, "Missing.fbx")} is not a file.`]);
      expect(texts(readme)).toEqual([`${join(temp, "README.md")} is not a model. Arcue opens .fbx and .blend files.`]);
      expect(starts).toBe(0);
    });
  });
});
