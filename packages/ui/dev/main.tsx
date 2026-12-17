import "../src/fonts.css";
import "../src/tokens.css";
import "../src/base.css";
import "../src/workspace.css";
import "./dev.css";
import type { AgentStatus, BlenderSetup } from "@arcue/protocol";
import type { ViewportOptions } from "@arcue/viewport";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createWorkspaceStore, Workspace } from "../src";
import { SAMPLES, sampleCatalog } from "./catalog";
import { devChatModelGone, devChats } from "./chat-seeds";
import { FakeCoreClient } from "./fake-core";
import { FakeViewport } from "./fake-viewport";
import { STONE_RESONATOR_PATH } from "./sample-data";

const LOGO = new URL("../../../assets/branding/png/arcue-256.png", import.meta.url).href;

const params = new URLSearchParams(location.search);
const CODEX: AgentStatus = {
  provider: "codex",
  name: "ChatGPT",
  state: "ready",
  version: "0.177.4",
  account: { label: "artist@example.com", plan: "plus" },
  usage: {
    windows: [
      { minutes: 300, usedPercent: 34, resetsAt: Date.now() + 2.5 * 3_600_000 },
      { minutes: 10_080, usedPercent: 12, resetsAt: Date.now() + 4 * 86_400_000 },
    ],
  },
  problem: null,
  installable: true,
  progress: null,
  bundled: true,
  ownSignIn: false,
  windowsSandbox: null,
  models: [
    {
      id: "gpt-5.5",
      name: "GPT-5.5",
      isDefault: true,
      efforts: [
        { id: "low", name: "Low" },
        { id: "medium", name: "Medium" },
        { id: "high", name: "High" },
        { id: "xhigh", name: "Extra high" },
      ],
      defaultEffort: "medium",
    },
  ],
};
/**
 * The first-run welcome: `?welcome` with nothing set up, `?welcome=found` with Blender found, `?welcome=ready` with
 * both ready, and `?welcome=nobuild` where blender.org has no Blender for the computer.
 */
const welcome = params.get("welcome");
const BLENDER_OFFER = { version: "5.2.6", bytes: 386_000_000 };
const WELCOME_BLENDER: BlenderSetup =
  welcome === "found" || welcome === "ready"
    ? {
        state: "found",
        installs: [{ path: "/Applications/Blender.app", version: "5.2.6", source: "found" }],
        download: BLENDER_OFFER,
        received: null,
        problem: null,
      }
    : {
        state: "missing",
        installs: [],
        download: welcome === "nobuild" ? null : BLENDER_OFFER,
        received: null,
        problem: null,
      };
const WELCOME_CODEX: AgentStatus =
  welcome === "ready"
    ? CODEX
    : { ...CODEX, state: "missing", version: null, account: null, usage: null, models: [], bundled: false };
const client = new FakeCoreClient({
  catalog: sampleCatalog,
  loadDelayMs: 250,
  ...(welcome !== null
    ? {
        agents: [WELCOME_CODEX],
        settings: { coordinates: "y-up", agents: { codex: { connected: welcome === "ready" } } },
        chats: [],
        blender: WELCOME_BLENDER,
        simulateSetup: true,
        replyDelayMs: 2500,
      }
    : {}),
  ...(params.has("agents")
    ? {
        agents: [CODEX],
        settings: { coordinates: "y-up", agents: { codex: { connected: params.get("agents") === "connected" } } },
        chats: params.get("chats") === "none" ? [] : devChats(Date.now()),
        missing: devChatModelGone,
        chatListDelayMs: Number(params.get("listDelay") ?? 0),
        replyDelayMs: 2500,
      }
    : {}),
});
const store = createWorkspaceStore({ client });
client.connectWindow(store.handleRequest);

const createViewport = (options: ViewportOptions) => new FakeViewport(options);

async function pickBlender(): Promise<string | null> {
  await new Promise((resolve) => setTimeout(resolve, 400));
  return "/Applications/Blender 4.5.app";
}

function WindowLights() {
  return (
    <div className="dev-lights" aria-hidden="true">
      <i />
      <i />
      <i />
    </div>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("The harness page has no #root element.");
createRoot(root).render(
  <StrictMode>
    <div className="dev-desk">
      <div className="dev-window">
        <Workspace
          store={store}
          createViewport={createViewport}
          samples={SAMPLES}
          windowControls={<WindowLights />}
          {...(welcome !== null ? { welcome: { logo: LOGO, locateBlender: pickBlender } } : {})}
          onOpenFile={() => store.notify({ message: "The harness has no file picker. Open a sample.", kind: "info" })}
          onDropFiles={(files) =>
            store.notify({ message: `Dropped ${files.map((file) => file.name).join(", ")}`, kind: "info" })
          }
        />
      </div>
    </div>
  </StrictMode>,
);

declare global {
  interface Window {
    arcue: { store: typeof store; client: FakeCoreClient };
  }
}
window.arcue = { store, client };

async function start() {
  if (params.has("empty") || welcome !== null) return;
  await client.execute("asset.open", { path: SAMPLES[1].path });
  await client.execute("asset.open", { path: SAMPLES[2].path });
  const { assetId } = await client.execute("asset.open", {
    path: STONE_RESONATOR_PATH,
    clip: params.get("clip") ?? "Armature|Charge",
    frame: Number(params.get("frame") ?? 34),
  });
  const select = params.get("select");
  if (!select) return;
  const session = store.session(assetId);
  const wait = () => new Promise((resolve) => setTimeout(resolve, 50));
  for (let tries = 0; tries < 100 && !session?.state.get().viewportReady; tries++) await wait();
  session?.selectComment(select);
}
void start();
