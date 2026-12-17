import type { AgentStatus, BlenderSetup, Settings } from "@arcue/protocol";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { flush, NOW, setup, TestViewport } from "../test-helpers";
import { agentStageOf, goLabel } from "./Welcome";
import { Workspace } from "./Workspace";

const CHATGPT: AgentStatus = {
  provider: "codex",
  name: "ChatGPT",
  state: "ready",
  version: "0.177.4",
  account: { label: "maya@example.com", plan: "plus" },
  usage: null,
  problem: null,
  installable: true,
  progress: null,
  bundled: true,
  ownSignIn: false,
  windowsSandbox: null,
  models: [{ id: "gpt-5.5", name: "GPT-5.5", isDefault: true, efforts: [], defaultEffort: null }],
};

const NOT_ADDED: AgentStatus = { ...CHATGPT, state: "missing", version: null, account: null, models: [] };

const OFFER = { version: "5.2.6", bytes: 386_000_000 };

const MISSING: BlenderSetup = { state: "missing", installs: [], download: OFFER, received: null, problem: null };

const FOUND: BlenderSetup = {
  state: "found",
  installs: [{ path: "/Applications/Blender.app", version: "5.2.6", source: "found" }],
  download: OFFER,
  received: null,
  problem: null,
};

const FIRST_RUN: Settings = { coordinates: "y-up" };
const CONNECTED: Settings = { coordinates: "y-up", agents: { codex: { connected: true } } };

async function renderWelcome(
  options: { agent?: AgentStatus; blender?: BlenderSetup | null; settings?: Settings; host?: boolean } = {},
) {
  const context = setup({
    agents: [options.agent ?? NOT_ADDED],
    settings: options.settings ?? FIRST_RUN,
    ...(options.blender === null ? {} : { blender: options.blender ?? MISSING }),
  });
  const located: string[] = [];
  render(
    <Workspace
      store={context.store}
      createViewport={(viewportOptions) => new TestViewport(viewportOptions)}
      samples={[]}
      now={() => NOW}
      {...(options.host === false
        ? {}
        : {
            welcome: {
              logo: "logo.png",
              locateBlender: async () => {
                located.push("asked");
                return "/Volumes/Studio/Blender 4.5.app";
              },
            },
          })}
    />,
  );
  await act(async () => {
    await flush(10);
  });
  return { ...context, located };
}

/** The wide button under the steps, which says what is left and starts once both are ready. */
function continueButton(): HTMLButtonElement {
  const button = document.querySelector<HTMLButtonElement>(".welcome-go");
  if (!button) throw new Error("The page has no Continue button.");
  return button;
}

function calls(client: { calls: readonly { name: string; input: unknown }[] }, name: string) {
  return client.calls.filter((call) => call.name === name).map((call) => call.input);
}

describe("Welcome", () => {
  it("shows on first run in place of the workspace, and downloads nothing before the person asks", async () => {
    const { client } = await renderWelcome();

    expect(screen.getByRole("heading", { name: "Welcome to Arcue" })).toBeTruthy();
    expect(document.querySelector(".window-row")?.hasAttribute("hidden")).toBe(true);
    expect(screen.getByText("From blender.org · 386 MB")).toBeTruthy();
    expect(continueButton().textContent).toContain("Two steps, then the fun begins");
    expect(continueButton().getAttribute("aria-disabled")).toBe("true");
    expect(calls(client, "blender.download")).toEqual([]);
    expect(calls(client, "agent.connect")).toEqual([]);

    await userEvent.click(screen.getByRole("button", { name: "Get Blender" }));

    expect(calls(client, "blender.download")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(continueButton().textContent).toContain("Connect an agent while Blender downloads");
  });

  it("stops the agent's setup before its sign-in, which opens only from its own button", async () => {
    const { client } = await renderWelcome({ agent: { ...CHATGPT, state: "signed-out", account: null } });

    await userEvent.click(screen.getByRole("button", { name: "Connect" }));

    expect(calls(client, "agent.connect")).toEqual([{ provider: "codex", signIn: false }]);
    const signIn = await screen.findByRole("button", { name: /Sign in with ChatGPT/ });
    expect(continueButton().textContent).toContain("Sign in to ChatGPT");

    await userEvent.click(signIn);

    expect(calls(client, "agent.connect")).toEqual([
      { provider: "codex", signIn: false },
      { provider: "codex", signIn: true },
    ]);
  });

  it("keeps the Blender the person shows it, with its path and version", async () => {
    const { client, located } = await renderWelcome();

    await userEvent.click(screen.getByRole("button", { name: "I already have it…" }));

    expect(located).toEqual(["asked"]);
    expect(calls(client, "blender.locate")).toEqual([{ path: "/Volumes/Studio/Blender 4.5.app" }]);
    expect(await screen.findByText("/Volumes/Studio/Blender 4.5.app")).toBeTruthy();
    expect(screen.getByText("4.5 LTS")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Change…" })).toBeTruthy();
  });

  it("takes one click when Blender and the agent are ready already, and doesn't show again", async () => {
    const { client, store } = await renderWelcome({ agent: CHATGPT, blender: FOUND, settings: CONNECTED });

    expect(screen.getByText("Found on this computer")).toBeTruthy();
    expect(screen.getByText("maya@example.com · Plus")).toBeTruthy();
    const start = screen.getByRole("button", { name: /Start creating/ });
    expect(start.getAttribute("aria-disabled")).toBe("false");

    await userEvent.click(start);

    expect(calls(client, "settings.set")).toEqual([{ setupDone: true }]);
    expect(store.state.get().settings?.setupDone).toBe(true);
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Welcome to Arcue" })).toBeNull());
    expect(document.querySelector(".window-row")?.hasAttribute("hidden")).toBe(false);
  });

  it("doesn't start before both are ready", async () => {
    const { client } = await renderWelcome({ agent: CHATGPT, blender: MISSING, settings: CONNECTED });

    await userEvent.click(continueButton());

    expect(continueButton().textContent).toContain("Get Blender to continue");
    expect(calls(client, "settings.set")).toEqual([]);
    expect(screen.getByRole("heading", { name: "Welcome to Arcue" })).toBeTruthy();
  });

  it("stays away once set up, where the core runs no Blender, and in hosts without it", async () => {
    await renderWelcome({ settings: { ...FIRST_RUN, setupDone: true } });
    expect(screen.queryByRole("heading", { name: "Welcome to Arcue" })).toBeNull();
    document.body.innerHTML = "";

    await renderWelcome({ blender: null });
    expect(screen.queryByRole("heading", { name: "Welcome to Arcue" })).toBeNull();
    document.body.innerHTML = "";

    await renderWelcome({ host: false });
    expect(screen.queryByRole("heading", { name: "Welcome to Arcue" })).toBeNull();
  });
});

describe("agentStageOf", () => {
  const signedOut: AgentStatus = { ...CHATGPT, state: "signed-out", account: null };
  const stopped: AgentStatus = { ...CHATGPT, state: "stopped" };

  it("keeps the sign-in step while ChatGPT starts again on its way to a sign-in", () => {
    expect(agentStageOf(signedOut, false, true, null)).toBe("signin");
    expect(agentStageOf(stopped, false, true, null, true)).toBe("signin");
    expect(agentStageOf(stopped, false, true, null, false)).toBe("getting");
  });

  it("offers the sign-in again when one fails while signed out", () => {
    expect(agentStageOf(signedOut, false, true, "The sign-in stopped.")).toBe("signin");
    expect(agentStageOf(NOT_ADDED, false, true, "Arcue couldn't download ChatGPT.")).toBe("failed");
  });

  it("waits for an agent set up earlier to start before it counts as ready", () => {
    expect(agentStageOf(stopped, true, false, null)).toBe("starting");
    expect(agentStageOf(CHATGPT, true, false, null)).toBe("done");
  });
});

describe("goLabel", () => {
  const downloading: BlenderSetup = { ...MISSING, state: "downloading", received: OFFER.bytes / 2 };

  it("says what is left", () => {
    expect(goLabel(MISSING, NOT_ADDED, "choose")).toEqual({ text: "Two steps, then the fun begins", sparkle: true });
    expect(goLabel(downloading, NOT_ADDED, "getting").text).toBe("Waiting for Blender and ChatGPT");
    expect(goLabel(FOUND, NOT_ADDED, "choose").text).toBe("Connect an agent to continue");
    expect(goLabel(FOUND, NOT_ADDED, "failed").text).toBe("Try adding ChatGPT again to continue");
    expect(goLabel(FOUND, CHATGPT, "windows").text).toBe("Allow ChatGPT in Windows to continue");
    expect(goLabel(FOUND, CHATGPT, "starting").text).toBe("Waiting for ChatGPT");
    expect(goLabel(FOUND, CHATGPT, "done").text).toBe("Start creating");
  });

  it("fills with Blender's download once the agent is ready, while its step still shows it signed in", () => {
    expect(goLabel(downloading, CHATGPT, "signed-in")).toEqual({
      text: "Waiting for Blender · 50%",
      fill: 0.5,
      spin: true,
    });
    expect(goLabel(FOUND, CHATGPT, "signed-in").text).toBe("Waiting for ChatGPT");
  });
});
