import type { AgentStatus, ChatChange, ChatItem, Settings } from "@arcue/protocol";
import type { CameraAnchor, Clip, Material, SceneDescription } from "@arcue/scene";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeChatSeed } from "../../dev/fake-core";
import { fakeScene, STONE_RESONATOR, STONE_RESONATOR_PATH } from "../../dev/sample-data";
import { SEARCH_DELAY_MS, UNDO_MS } from "../store/chat-list";
import type { FileHost } from "../store/view-files";
import { flush, holdCommand, NOW, POINT, setup, TestViewport, withPoseClips } from "../test-helpers";
import type { TabFileActions } from "./TitleBar";
import { sideShortcuts } from "./ViewGizmo";
import { Workspace } from "./Workspace";

/** Ends a CSS animation. jsdom has no AnimationEvent, so React listens for the prefixed event there. */
function endAnimation(element: Element, animationName: string): void {
  act(() => {
    element.dispatchEvent(Object.assign(new Event("webkitAnimationEnd", { bubbles: true }), { animationName }));
  });
}

function dropModel(view: HTMLElement, name: string) {
  const drop = new MouseEvent("drop", { bubbles: true, cancelable: true, clientX: 120, clientY: 75 });
  fireEvent(view, Object.assign(drop, { dataTransfer: { files: [new File(["x"], name)], types: ["Files"] } }));
}

const CODEX: AgentStatus = {
  provider: "codex",
  name: "Codex",
  state: "ready",
  version: "0.177.4",
  account: { label: null, plan: "plus" },
  usage: null,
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

const CONNECTED: Settings = { coordinates: "y-up", agents: { codex: { connected: true } } };

const RESTORED_CHAT = "chat_01kc0000000000000000000042";

const WORKING: Omit<Extract<ChatChange, { type: "state" }>, "type"> = {
  status: "working",
  startedAt: NOW.getTime(),
  queue: [],
  paused: false,
  loading: false,
  retrying: null,
};

async function renderStone(options: Parameters<typeof setup>[0] = {}, fileActions?: TabFileActions) {
  const context = setup(options);
  const viewports: TestViewport[] = [];
  const view = render(
    <Workspace
      {...(fileActions ? { fileActions } : {})}
      store={context.store}
      createViewport={(viewportOptions) => {
        const viewport = new TestViewport(viewportOptions);
        viewports.push(viewport);
        return viewport;
      }}
      samples={[{ name: "StoneResonator.fbx", path: STONE_RESONATOR_PATH }]}
      now={() => NOW}
    />,
  );
  await act(async () => {
    await context.client.execute("asset.open", { path: STONE_RESONATOR_PATH, clip: "Armature|Charge", frame: 34 });
    await flush(10);
  });
  const session = context.store.activeSession();
  if (!session) throw new Error("No active session.");
  return { ...context, view, session, viewport: () => viewports.at(-1), viewports };
}

describe("Workspace", () => {
  it("shows the queue, history, counts and the frame counter", async () => {
    await renderStone();
    const drafts = screen.getByRole("list", { name: "Drafts" });
    expect(within(drafts).getAllByRole("listitem")).toHaveLength(3);
    expect(screen.queryByText("3 drafts")).toBeNull();
    expect(screen.getByRole("button", { name: /Copy prompt/ }).textContent).toContain("3");
    expect(screen.getByText("Round 3")).toBeTruthy();
    expect(screen.getByText("Yesterday 18:40")).toBeTruthy();
    expect(screen.getByText("2 resolved")).toBeTruthy();
    expect(screen.getByRole("img", { name: "Frame 34 of 45" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Clip: Charge" }).textContent).toContain("45 f");
    expect(screen.getByText("10,720 tris")).toBeTruthy();
    expect(screen.getByRole("tab", { name: /StoneResonator\.fbx/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("opens the comment box when a queue item is selected, and saves an edit with Enter", async () => {
    const { client } = await renderStone();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Comment 2: The torso bobs/ }));
    const box = screen.getByRole("form", { name: "Comment 2" });
    const text = within(box).getByRole("textbox", { name: "Comment text" });
    expect((text as HTMLTextAreaElement).value).toBe("The torso bobs too much. Halve the vertical motion.");
    expect(within(box).getByText("Run · f12–24")).toBeTruthy();
    await user.clear(text);
    await user.type(text, "Bob less.{Enter}");
    await act(() => flush());
    expect(client.calls.find((call) => call.name === "comment.update")?.input).toMatchObject({ text: "Bob less." });
    expect(screen.queryByRole("form", { name: "Comment 2" })).toBeNull();
  });

  it("adds a comment from the panel field", async () => {
    const { client } = await renderStone();
    const user = userEvent.setup();
    const field = screen.getByRole("textbox", { name: "Comment without a pin" });
    expect((field as HTMLTextAreaElement).placeholder).toBe("Comment on Charge · f34");
    await user.type(field, "The charge reads too slow.{Enter}");
    await act(() => flush());
    expect(client.calls.find((call) => call.name === "comment.create")?.input).toMatchObject({
      text: "The charge reads too slow.",
      target: null,
    });
    expect(within(screen.getByRole("list", { name: "Drafts" })).getAllByRole("listitem")).toHaveLength(4);
  });

  it("takes no typing in the comment box while it sends, then closes it", async () => {
    const { client, viewport } = await renderStone();
    const held = holdCommand(client, "comment.create");
    const user = userEvent.setup();
    act(() => viewport()?.emit("pinPlaced", { anchor: POINT }));
    const text = within(screen.getByRole("form", { name: /^Comment/ })).getByRole("textbox", { name: "Comment text" });
    await user.type(text, "Raise the left arm{Enter}");
    await act(() => flush());
    expect((text as HTMLTextAreaElement).readOnly).toBe(true);
    await user.type(text, " higher");
    expect((text as HTMLTextAreaElement).value).toBe("Raise the left arm");
    await act(async () => {
      held[0]?.release();
      await flush();
    });
    expect(client.calls.find((call) => call.name === "comment.create")?.input).toMatchObject({
      text: "Raise the left arm",
    });
    expect(screen.queryByRole("form", { name: /^Comment/ })).toBeNull();
  });

  it("takes no typing in the panel field while it adds, and keeps text it did not send", async () => {
    const { client, session } = await renderStone();
    const held = holdCommand(client, "comment.create");
    const user = userEvent.setup();
    const field = screen.getByRole("textbox", { name: "Comment without a pin" }) as HTMLTextAreaElement;
    await user.type(field, "The charge reads too slow.{Enter}");
    await act(() => flush());
    expect(field.readOnly).toBe(true);
    await user.type(field, " Much");
    expect(field.value).toBe("The charge reads too slow.");
    await act(async () => {
      held[0]?.release();
      await flush();
    });
    expect(field.readOnly).toBe(false);
    expect(field.value).toBe("");

    await user.type(field, "Slower still.{Enter}");
    await act(() => flush());
    act(() => session.setNoteText("Typed elsewhere."));
    await act(async () => {
      held[1]?.release();
      await flush();
    });
    expect(field.value).toBe("Typed elsewhere.");
  });

  it("opens room for a draft added to the queue on screen, but not for the drafts it opened with", async () => {
    await renderStone();
    const user = userEvent.setup();
    const items = () => within(screen.getByRole("list", { name: "Drafts" })).getAllByRole("listitem");
    expect(items().filter((item) => item.classList.contains("is-entering"))).toEqual([]);
    await user.type(screen.getByRole("textbox", { name: "Comment without a pin" }), "Slower charge.{Enter}");
    await act(() => flush());
    const added = items().at(-1);
    if (!added) throw new Error("No new draft.");
    expect(added.classList.contains("is-entering")).toBe(true);
    endAnimation(added, "added");
    expect(added.classList.contains("is-entering")).toBe(true);
    endAnimation(added, "qi-in");
    expect(added.classList.contains("is-entering")).toBe(false);
  });

  it("runs the spec's shortcuts on the visible tab", async () => {
    const { session, viewport } = await renderStone();
    const user = userEvent.setup();
    await user.keyboard("c");
    expect(screen.getByRole("button", { name: "Comment" }).getAttribute("aria-pressed")).toBe("true");
    expect(viewport()?.tool).toBe("comment");
    await user.keyboard("]");
    expect(session.state.get().brushSize).toBe(26);
    await user.keyboard("{ArrowRight}");
    expect(session.currentFrame()).toBe(35);
    await user.keyboard("{Shift>}{ArrowLeft}{/Shift}");
    expect(session.currentFrame()).toBe(25);
    await user.keyboard(" ");
    expect(viewport()?.playing).toBe(true);
    await user.keyboard(" ");
    expect(viewport()?.playing).toBe(false);
    await user.keyboard("f");
    expect(viewport()?.framed).toHaveLength(1);
    await user.keyboard("v");
    expect(session.state.get().tool).toBe("view");
    await user.keyboard("c");
    expect(session.state.get().tool).toBe("comment");
    fireEvent.keyDown(window, { key: "c", code: "KeyC", repeat: true });
    expect(session.state.get().tool).toBe("comment");
    await user.keyboard("c");
    expect(session.state.get().tool).toBe("view");
  });

  it("looks from the sides with Blender's numpad keys, on the numpad or the digit row, and leaves Ctrl and a digit to the browser", async () => {
    const { viewport } = await renderStone();
    const direction = () => {
      const camera = viewport()?.camera;
      if (!camera) return null;
      const offset = camera.position.map((value, axis) => value - (camera.target[axis] ?? 0));
      const length = Math.hypot(...offset);
      return offset.map((value) => Math.round(value / length) + 0);
    };
    fireEvent.keyDown(window, { key: "3", code: "Numpad3" });
    expect(direction()).toEqual([1, 0, 0]);
    expect(viewport()?.camera.projection).toBeUndefined();
    expect(fireEvent.keyDown(window, { key: "7", code: "Digit7", ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(window, { key: "1", code: "Numpad1", ctrlKey: true })).toBe(true);
    expect(direction()).toEqual([1, 0, 0]);
    fireEvent.keyDown(window, { key: "7", code: "Digit7" });
    expect(direction()).toEqual([0, 1, 0]);
    fireEvent.keyDown(window, { key: "9", code: "Numpad9" });
    expect(direction()).toEqual([0, -1, 0]);
    fireEvent.keyDown(window, { key: "5", code: "Numpad5" });
    expect(viewport()?.camera.projection).toBe("orthographic");
    fireEvent.keyDown(window, { key: "1", code: "Digit1" });
    expect(direction()).toEqual([0, 0, 1]);
    expect(viewport()?.camera.projection).toBe("orthographic");
    fireEvent.keyDown(window, { key: "#", code: "Digit3", shiftKey: true });
    fireEvent.keyDown(window, { key: "3", code: "Digit3", repeat: true });
    fireEvent.keyDown(window, { key: "5", code: "Digit5", ctrlKey: true });
    fireEvent.keyDown(window, { key: "5", code: "Digit5", repeat: true });
    expect(direction()).toEqual([0, 0, 1]);
    expect(viewport()?.camera.projection).toBe("orthographic");
  });

  it("leaves digits typed with AltGr, as brackets on some layouts, to the brush size", async () => {
    const { session, viewport } = await renderStone();
    const before = viewport()?.camera;
    const altGr = new KeyboardEvent("keydown", { key: "]", code: "Digit9", bubbles: true, cancelable: true });
    Object.defineProperty(altGr, "getModifierState", { value: (key: string) => key === "AltGraph" });
    act(() => {
      window.dispatchEvent(altGr);
    });
    expect(viewport()?.camera).toEqual(before);
    expect(session.state.get().brushSize).toBe(26);
  });

  it("ignores the view keys while typing", async () => {
    const { viewport } = await renderStone();
    const before = viewport()?.camera;
    const field = screen.getByRole("textbox", { name: "Comment without a pin" });
    fireEvent.keyDown(field, { key: "1", code: "Digit1" });
    expect(viewport()?.camera).toEqual(before);
  });

  it("looks from Unreal's sides with Alt, and goes back to the free view with Alt+G", async () => {
    const { viewport } = await renderStone();
    const direction = () => {
      const camera = viewport()?.camera;
      if (!camera) return null;
      const offset = camera.position.map((value, axis) => value - (camera.target[axis] ?? 0));
      const length = Math.hypot(...offset);
      return offset.map((value) => Math.round((value / length) * 100) / 100 + 0);
    };
    const free: CameraAnchor = {
      position: [3, 2, 4],
      target: [0, 1, 0],
      up: [0, 1, 0],
      fov: 30,
      projection: "orthographic",
    };
    act(() => viewport()?.setCamera(free));
    fireEvent.keyDown(window, { key: "j", code: "KeyJ", altKey: true });
    expect(direction()).toEqual([0, 1, 0]);
    expect(viewport()?.camera.projection).toBe("orthographic");
    fireEvent.keyDown(window, { key: "K", code: "KeyK", altKey: true, shiftKey: true });
    expect(direction()).toEqual([1, 0, 0]);
    fireEvent.keyDown(window, { key: "˙", code: "KeyH", altKey: true });
    expect(direction()).toEqual([0, 0, 1]);
    fireEvent.keyDown(window, { key: "©", code: "KeyG", altKey: true });
    expect(direction()).toEqual([0.59, 0.2, 0.78]);
    expect(viewport()?.camera.projection).toBeUndefined();
    fireEvent.keyDown(window, { key: "g", code: "KeyG", altKey: true });
    expect(direction()).toEqual([-0.42, 0.3, 0.86]);

    fireEvent.keyDown(window, { key: "j", code: "KeyJ", altKey: true });
    const ignored = [
      { key: "h", code: "KeyH", altKey: true, ctrlKey: true },
      { key: "h", code: "KeyH", altKey: true, repeat: true },
      { key: "G", code: "KeyG", altKey: true, shiftKey: true },
    ];
    for (const press of ignored) fireEvent.keyDown(window, press);
    const altGr = new KeyboardEvent("keydown", {
      key: "h",
      code: "KeyH",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(altGr, "getModifierState", { value: (key: string) => key === "AltGraph" });
    act(() => {
      window.dispatchEvent(altGr);
    });
    expect(direction()).toEqual([0, 1, 0]);
    expect(altGr.defaultPrevented).toBe(false);
    const other = new KeyboardEvent("keydown", {
      key: "x",
      code: "KeyX",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(other);
    expect(other.defaultPrevented).toBe(false);
  });

  it("leaves Alt and a letter to Firefox on Windows and Linux, which opens its menus with them", async () => {
    expect(sideShortcuts("back")).toEqual(["Alt+Shift+H"]);
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0",
    );
    try {
      const { viewport } = await renderStone();
      const before = viewport()?.camera;
      for (const press of [
        { key: "h", code: "KeyH", altKey: true },
        { key: "H", code: "KeyH", altKey: true, shiftKey: true },
        { key: "g", code: "KeyG", altKey: true },
      ]) {
        expect(fireEvent.keyDown(window, press)).toBe(true);
      }
      expect(viewport()?.camera).toEqual(before);
      expect(sideShortcuts("front")).toEqual(["1"]);
      expect(sideShortcuts("back")).toEqual([]);
      vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
      expect(sideShortcuts("back")).toEqual(["⌥⇧H"]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("looks from a side, keeping the projection, switches it and goes back to the free view from the axis gizmo", async () => {
    const { viewport } = await renderStone();
    const user = userEvent.setup();
    const show = () => {
      const shown = viewport();
      if (shown) act(() => shown.emit("cameraChange", { camera: shown.camera, pane: shown.getLayout().focused }));
    };
    const gizmo = () => within(screen.getByRole("group", { name: "View orientation" }));
    expect(gizmo().queryByRole("button", { name: "Front" })).toBeNull();
    expect(screen.getByText("Front")).toBeTruthy();

    await user.click(gizmo().getByRole("button", { name: "Top" }));
    show();
    const top = viewport()?.camera;
    expect(top?.projection).toBeUndefined();
    expect(top && top.position[1] - top.target[1]).toBeGreaterThan(0);
    expect(gizmo().queryByRole("button", { name: "Top" })).toBeNull();
    expect(gizmo().getByRole("button", { name: "Front" })).toBeTruthy();
    expect(screen.getByText("Top")).toBeTruthy();

    const center = gizmo().getByRole("button", { name: "Orthographic" });
    expect(center.getAttribute("aria-pressed")).toBe("false");
    await user.click(center);
    show();
    expect(viewport()?.camera.projection).toBe("orthographic");
    expect(gizmo().getByRole("button", { name: "Orthographic" }).getAttribute("aria-pressed")).toBe("true");

    await user.keyboard("{Shift>}");
    await user.click(gizmo().getByRole("button", { name: "Orthographic" }));
    await user.keyboard("{/Shift}");
    show();
    expect(viewport()?.camera.projection).toBeUndefined();
    expect(screen.getByText("Perspective")).toBeTruthy();
  });

  it("lists the views with Blender's and Unreal's keys in the axis gizmo's context menu", async () => {
    const { viewport } = await renderStone();
    const user = userEvent.setup();
    const gizmo = within(screen.getByRole("group", { name: "View orientation" }));
    fireEvent.contextMenu(gizmo.getByRole("button", { name: "Right" }));
    const menu = within(screen.getByRole("menu", { name: "View" }));
    expect(menu.getByRole("menuitemradio", { name: /^Front/ }).getAttribute("aria-checked")).toBe("true");
    expect(menu.getByRole("menuitemradio", { name: /^Right/ }).textContent).toMatch(/3.*(Alt\+Shift\+K|⌥⇧K)/);
    expect(menu.getByRole("menuitemradio", { name: /^Back/ }).textContent).toMatch(/^Back(Alt\+Shift\+H|⌥⇧H)$/);
    expect(menu.getByRole("menuitemradio", { name: /^Free/ }).textContent).toMatch(/Alt\+G|⌥G/);
    await user.click(menu.getByRole("menuitemradio", { name: /^Bottom/ }));
    const bottom = viewport()?.camera;
    expect(bottom && bottom.position[1] - bottom.target[1]).toBeLessThan(0);
    expect(bottom?.projection).toBeUndefined();
    expect(screen.queryByRole("menu")).toBeNull();

    const center = gizmo.getByRole("button", { name: "Orthographic" });
    center.focus();
    fireEvent.keyDown(center, { key: "F10", shiftKey: true });
    const reopened = within(screen.getByRole("menu", { name: "View" }));
    fireEvent.contextMenu(reopened.getByRole("menuitemcheckbox", { name: /Orthographic/ }));
    expect(reopened.getByRole("menuitem", { name: /^Split right/ })).toBeTruthy();
    expect(reopened.queryByRole("menuitem", { name: /^Close view/ })).toBeNull();
    await user.keyboard("{End}{ArrowUp}{ArrowUp}{Enter}");
    expect(viewport()?.camera.projection).toBe("orthographic");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(center);
  });

  it("moves the focus to the gizmo's center when an axis pressed from the keyboard turns the view along it, without tooltips", async () => {
    const { viewport } = await renderStone();
    const user = userEvent.setup();
    const gizmo = within(screen.getByRole("group", { name: "View orientation" }));
    act(() => gizmo.getByRole("button", { name: "Top" }).focus());
    expect(screen.queryByRole("tooltip")).toBeNull();
    await user.keyboard("{Enter}");
    const top = viewport()?.camera;
    expect(top && top.position[1] - top.target[1]).toBeGreaterThan(0);
    expect(document.activeElement).toBe(gizmo.getByRole("button", { name: "Orthographic" }));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("splits the view from the split view menu, and toggles four views with Ctrl+Alt+Q", async () => {
    const { session, viewport } = await renderStone();
    const user = userEvent.setup();
    const free = viewport()?.camera;
    await user.click(screen.getByRole("button", { name: "Split view" }));
    await user.click(within(screen.getByRole("menu")).getByRole("menuitemradio", { name: /^Side by side/ }));
    expect(session.state.get().layout).toBe("columns");
    expect(viewport()?.getLayout().cameras[0]).toEqual(free);
    expect(session.viewState()?.split).toMatchObject({ panes: { split: "columns" }, focused: 0 });

    fireEvent.keyDown(window, { key: "q", code: "KeyQ", ctrlKey: true, altKey: true });
    expect(session.state.get().layout).toBe("quad");
    expect(viewport()?.panes.focused).toBe(1);
    fireEvent.keyDown(window, { key: "q", code: "KeyQ", ctrlKey: true, altKey: true, repeat: true });
    expect(session.state.get().layout).toBe("quad");
    await user.click(screen.getByRole("button", { name: "Split view" }));
    const menu = within(screen.getByRole("menu"));
    expect(menu.getByRole("menuitemradio", { name: /^Four views/ }).getAttribute("aria-checked")).toBe("true");
    expect(menu.getByRole("menuitemradio", { name: /^Four views/ }).textContent).toMatch(/Ctrl\+Alt\+Q|⌃⌥Q/);
    await user.keyboard("{Escape}");

    const altGr = new KeyboardEvent("keydown", { key: "@", code: "KeyQ", ctrlKey: true, altKey: true, bubbles: true });
    Object.defineProperty(altGr, "getModifierState", { value: (key: string) => key === "AltGraph" });
    act(() => {
      window.dispatchEvent(altGr);
    });
    expect(session.state.get().layout).toBe("quad");
    fireEvent.keyDown(window, { key: "q", code: "KeyQ", ctrlKey: true, altKey: true });
    expect(session.state.get().layout).toBe("single");
    expect(session.viewState()?.split).toBeUndefined();
  });

  it("compares with the previous version from the toolbar, which shows once there is one, and picks older ones", async () => {
    const { client, session, viewport } = await renderStone();
    const user = userEvent.setup();
    const compareButton = () => screen.queryByRole("button", { name: "Compare with previous version" });
    expect(compareButton()).toBeNull();
    const original = session.state.get().version;
    await act(async () => {
      await client.simulateExport(session.assetId, { scene: fakeScene(STONE_RESONATOR) });
      await flush(10);
    });
    const toolbarButtons = () => document.querySelectorAll(".toolbar button").length;
    const buttonsBefore = toolbarButtons();
    await user.click(compareButton() as HTMLElement);
    await act(() => flush(10));
    expect(session.state.get().compare?.version).toBe(original);
    expect(compareButton()?.getAttribute("aria-pressed")).toBe("true");
    expect(viewport()?.compared).not.toBeNull();
    expect(screen.getByText("Before").parentElement?.textContent).toBe("BeforeOriginal");
    expect(screen.getByText("After").parentElement?.textContent).toBe("AfterEdited outside Arcue");
    expect(screen.getAllByRole("group", { name: /View orientation/ })).toHaveLength(1);
    expect(viewport()?.heatmap).not.toBeNull();
    expect(toolbarButtons()).toBe(buttonsBefore);

    const bar = within(screen.getByRole("toolbar", { name: "Comparison" }));
    const changes = bar.getByRole("button", { name: "Show changes" });
    expect(changes.getAttribute("aria-pressed")).toBe("true");
    await user.click(changes);
    expect(viewport()?.heatmap).toBeNull();
    expect(changes.getAttribute("aria-pressed")).toBe("false");
    fireEvent.keyDown(window, { key: "m", code: "KeyM" });
    await act(() => flush(10));
    expect(viewport()?.heatmap).not.toBeNull();

    await act(async () => {
      await client.simulateExport(session.assetId);
      await flush(10);
    });
    await user.click(bar.getByRole("button", { name: "Compared with Original" }));
    const menu = within(screen.getByRole("menu"));
    expect(menu.getAllByRole("menuitemradio").map((item) => item.querySelector(".mi-label")?.textContent)).toEqual([
      "Edited outside Arcue",
      "Original",
    ]);
    await user.click(menu.getAllByRole("menuitemradio")[0] as HTMLElement);
    await act(() => flush(10));
    expect(screen.getByText("Before").parentElement?.textContent).toBe("BeforeEdited outside Arcue");

    await user.click(compareButton() as HTMLElement);
    await act(() => flush(10));
    expect(viewport()?.compared).toBeNull();
    await user.click(compareButton() as HTMLElement);
    await act(() => flush(10));
    await user.click(screen.getAllByRole("button", { name: "Stop comparing" })[0] as HTMLElement);
    expect(viewport()?.compared).toBeNull();
    expect(screen.queryByText("Before")).toBeNull();
    expect(screen.queryByRole("toolbar", { name: "Comparison" })).toBeNull();
    expect(toolbarButtons()).toBe(buttonsBefore);
    expect(session.state.get().layout).toBe("single");
  });

  it("splits, moves between, evens out and closes views with Ghostty's letters", async () => {
    const { session, viewport } = await renderStone();
    const user = userEvent.setup();
    const panes = () => viewport()?.getLayout();
    fireEvent.keyDown(window, { key: "d", code: "KeyD" });
    expect(session.state.get().layout).toBe("columns");
    expect(panes()?.focused).toBe(1);
    fireEvent.keyDown(window, { key: "D", code: "KeyD", shiftKey: true });
    expect(session.state.get()).toMatchObject({ layout: null, paneCount: 3 });
    expect(panes()?.focused).toBe(2);
    fireEvent.keyDown(window, { key: "D", code: "KeyD", shiftKey: true, repeat: true });
    expect(session.state.get().paneCount).toBe(3);
    expect(screen.getAllByRole("group", { name: /^View orientation, view [123]$/ })).toHaveLength(3);

    fireEvent.keyDown(window, { key: "}", code: "BracketRight", shiftKey: true });
    expect(panes()?.focused).toBe(0);
    fireEvent.keyDown(window, { key: "{", code: "BracketRight", shiftKey: true });
    expect(panes()?.focused).toBe(2);
    fireEvent.keyDown(window, { key: "Ü", code: "BracketLeft", shiftKey: true });
    expect(panes()?.focused).toBe(1);
    fireEvent.keyDown(window, { key: "}", code: "Backslash", shiftKey: true });
    expect(panes()?.focused).toBe(2);
    expect(session.state.get().brushSize).toBe(22);

    const split = panes()?.panes;
    if (!split || !("split" in split)) throw new Error("No split.");
    split.share = 0.3;
    viewport()?.setPanes(split, { focused: 2 });
    fireEvent.keyDown(window, { key: "=", code: "Equal" });
    expect(panes()?.panes).toMatchObject({ share: 0.5 });

    fireEvent.keyDown(window, { key: "w", code: "KeyW" });
    expect(session.state.get().paneCount).toBe(3);
    fireEvent.keyDown(window, { key: "W", code: "KeyW", shiftKey: true });
    expect(session.state.get()).toMatchObject({ layout: "columns", paneCount: 2 });
    expect(panes()?.focused).toBe(1);

    await user.click(screen.getByRole("button", { name: "Split view" }));
    const menu = within(screen.getByRole("menu"));
    expect(menu.getByRole("menuitem", { name: /^Split right/ }).textContent).toContain("D");
    expect(menu.getByRole("menuitem", { name: /^Split down/ }).textContent).toMatch(/Shift\+D|⇧D/);
    await user.click(menu.getByRole("menuitem", { name: /^Close view/ }));
    expect(session.state.get()).toMatchObject({ layout: "single", paneCount: 1 });
    await user.click(screen.getByRole("button", { name: "Split view" }));
    expect(within(screen.getByRole("menu")).queryByRole("menuitem", { name: /^Close view/ })).toBeNull();
    await user.keyboard("{Escape}");
  });

  it("turns the focused pane with the numpad keys, and each pane's gizmo turns its own pane", async () => {
    const { session, viewport } = await renderStone();
    const user = userEvent.setup();
    act(() => session.setLayout("quad"));
    const shown = viewport();
    if (!shown) throw new Error("No view.");
    act(() => shown.focusPane(0));
    const before = shown.getLayout().cameras;
    fireEvent.keyDown(window, { key: "7", code: "Numpad7" });
    const after = shown.getLayout().cameras;
    expect(session.viewState()?.split?.focused).toBe(0);
    expect(session.viewSide()).toBe("top");
    expect(after[0]?.projection).toBeUndefined();
    expect(after.slice(1)).toEqual(before.slice(1));
    act(() => shown.emit("cameraChange", { camera: shown.camera, pane: 0 }));

    expect(screen.getAllByRole("group", { name: /^View orientation, / })).toHaveLength(4);
    const name = (place: string) =>
      screen.getByRole("group", { name: `View orientation, ${place}` }).querySelector(".gizmo-name");
    expect(name("view 1")?.textContent).toBe("Top");
    expect(name("view 4")?.textContent).toBe("Perspective");
    expect(document.querySelectorAll(".gizmo-name.is-focused")).toHaveLength(1);
    expect(name("view 1")?.classList.contains("is-focused")).toBe(true);
    const center = (place: string) =>
      within(screen.getByRole("group", { name: `View orientation, ${place}` })).getByRole("button", {
        name: "Orthographic",
      });
    const places = ["view 1", "view 2", "view 3", "view 4"];
    expect(places.map((place) => center(place).getAttribute("aria-pressed"))).toEqual([
      "false",
      "false",
      "false",
      "false",
    ]);
    const third = within(screen.getByRole("group", { name: "View orientation, view 3" }));
    fireEvent.contextMenu(third.getByRole("button", { name: "Orthographic" }));
    expect(shown.getLayout().focused).toBe(2);
    const menu = within(screen.getByRole("menu"));
    expect(menu.getByRole("menuitemradio", { name: /^Free/ }).getAttribute("aria-checked")).toBe("true");
    await user.click(menu.getByRole("menuitemradio", { name: /^Left/ }));
    expect(session.viewSide(2)).toBe("left");
    expect(session.viewSide(0)).toBe("top");

    await user.click(
      within(screen.getByRole("group", { name: "View orientation, view 1" })).getByRole("button", {
        name: "Orthographic",
      }),
    );
    expect(shown.getLayout().focused).toBe(0);
    expect(session.orthographic(0)).toBe(true);
    expect(session.orthographic(2)).toBe(false);

    act(() => center("view 4").focus());
    expect(shown.getLayout().focused).toBe(0);
  });

  it("leaves the undo and redo keys to the host's menu when the host turns history keys off", async () => {
    const { client, store } = setup();
    render(<Workspace store={store} createViewport={() => new TestViewport()} now={() => NOW} historyKeys={false} />);
    await act(async () => {
      await client.execute("asset.open", { path: STONE_RESONATOR_PATH });
      await flush(10);
    });
    const presses = [
      { key: "z", ctrlKey: true },
      { key: "z", ctrlKey: true, shiftKey: true },
      { key: "y", ctrlKey: true },
    ];
    for (const press of presses) {
      const event = new KeyboardEvent("keydown", { ...press, bubbles: true, cancelable: true });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    await act(() => flush());
    expect(client.calls.some((call) => call.name === "review.undo" || call.name === "review.redo")).toBe(false);
  });

  it("undoes from the keyboard while the brush slider has focus, since it is no text field", async () => {
    const { client } = await renderStone();
    const user = userEvent.setup();
    await user.keyboard("c");
    await user.click(screen.getByRole("slider", { name: "Brush size" }));
    await user.keyboard("{Control>}z{/Control}");
    await act(() => flush());
    expect(client.calls.some((call) => call.name === "review.undo")).toBe(true);
  });

  it("ignores shortcuts while typing, except Copy prompt with Ctrl+Enter, which leaves the text unsaved", async () => {
    const { session, client } = await renderStone();
    const user = userEvent.setup();
    const field = screen.getByRole("textbox", { name: "Comment without a pin" });
    await user.click(field);
    await user.keyboard("c");
    expect(session.state.get().tool).toBe("view");
    await user.keyboard("{Control>}{Shift>}C{/Shift}{/Control}");
    await act(() => flush());
    expect(client.calls.some((call) => call.name === "round.copy")).toBe(false);
    await user.keyboard("{Control>}{Enter}{/Control}");
    await act(() => flush());
    expect(client.calls.filter((call) => call.name === "round.copy")).toHaveLength(1);
    expect(client.calls.some((call) => call.name === "comment.create")).toBe(false);
    expect(field).toHaveProperty("value", "c");
  });

  it("copies the prompt with Cmd+Enter on a button that opens a menu with Enter, and leaves it to a focused link", async () => {
    const { client } = await renderStone();
    const user = userEvent.setup();
    const copies = () => client.calls.filter((call) => call.name === "round.copy").length;
    screen.getByRole("button", { name: "Playback speed: 1×" }).focus();
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    await act(() => flush());
    expect(copies()).toBe(1);
    expect(screen.queryByRole("menu")).toBeNull();
    const link = document.createElement("a");
    link.href = "https://example.com/";
    link.textContent = "Docs";
    screen.getByRole("region", { name: "Timeline" }).append(link);
    link.focus();
    expect(fireEvent.keyDown(link, { key: "Enter", code: "Enter", ctrlKey: true })).toBe(true);
    await act(() => flush());
    expect(copies()).toBe(1);
    link.remove();
  });

  it("keeps a clip or range of one or two frames still: steps between frames, with play, loop and speed off", async () => {
    const { session } = await renderStone({ scene: withPoseClips });
    const timeline = screen.getByRole("region", { name: "Timeline" });
    const enabled = (name: string) => !within(timeline).getByRole("button", { name }).hasAttribute("disabled");
    const controls = () =>
      ["Previous frame", "Play", "Next frame", "Loop", "Playback speed: 1×"].map((name) => [name, enabled(name)]);
    expect(controls().every(([, on]) => on)).toBe(true);
    act(() => session.setClip("Armature|Pose"));
    expect(controls()).toEqual([
      ["Previous frame", true],
      ["Play", false],
      ["Next frame", true],
      ["Loop", false],
      ["Playback speed: 1×", false],
    ]);
    await userEvent.setup().keyboard(" ");
    expect(session.time.get().playing).toBe(false);
    act(() => session.setClip("Armature|Still"));
    expect(controls().every(([, on]) => !on)).toBe(true);
    act(() => session.setClip("Armature|Charge"));
    act(() => session.setRange({ start: 10, end: 11 }));
    expect(controls().map(([, on]) => on)).toEqual([true, false, true, false, false]);
    act(() => session.setRange({ start: 10, end: 12 }));
    expect(controls().every(([, on]) => on)).toBe(true);
  });

  it("plays on after a click on the ruler loses the pointer, and ends a press when the ruler goes", async () => {
    const { session } = await renderStone();
    const ruler = () => document.querySelector(".tl-ruler") as HTMLElement;
    act(() => session.setPlaying(true));
    fireEvent.pointerDown(ruler(), { button: 0, pointerId: 1 });
    expect(session.time.get().playing).toBe(false);
    fireEvent(ruler(), new Event("lostpointercapture"));
    expect(session.time.get().playing).toBe(true);

    const pressed = ruler();
    fireEvent.pointerDown(pressed, { button: 0, pointerId: 1 });
    act(() => session.setClip(null));
    expect(document.querySelector(".tl-ruler")).toBeNull();
    act(() => session.setClip("Armature|Charge"));
    fireEvent.pointerUp(pressed, { pointerId: 1 });
    expect(session.time.get().playing).toBe(false);
  });

  it("selects a comment from its timeline marker", async () => {
    const { session } = await renderStone();
    const user = userEvent.setup();
    const timeline = screen.getByRole("region", { name: "Timeline" });
    await user.click(within(timeline).getByRole("button", { name: /^Comment 1: The thumb tip/ }));
    expect(session.state.get().selection).toBe("c7");
  });

  it("marks a sent comment resolved from History", async () => {
    const { session, client } = await renderStone();
    await act(async () => {
      await session.copyPrompt();
      await flush();
    });
    expect(screen.queryByRole("list", { name: "Drafts" })).toBeNull();
    expect(screen.getByRole("button", { name: /Copy prompt/ }).textContent).toBe("Copy prompt");
    const user = userEvent.setup();
    const resolve = screen.getAllByRole("button", { name: "Mark resolved" });
    expect(resolve).toHaveLength(3);
    await user.click(resolve[0] as HTMLElement);
    await act(() => flush());
    expect(client.calls.find((call) => call.name === "comment.resolve")?.input).toMatchObject({ commentId: "c7" });
    expect(screen.getByText("Copied 3 comments as round 4")).toBeTruthy();
  });

  it("follows up on a sent comment from History without marking it resolved", async () => {
    const { session, client } = await renderStone();
    await act(async () => {
      await session.copyPrompt();
      await flush();
    });
    const user = userEvent.setup();
    const panel = screen.getByRole("complementary", { name: "Comments" });
    const row = within(panel)
      .getByRole("button", { name: /^Round 4: The thumb tip/ })
      .closest("li");
    if (!row) throw new Error("The sent comment has no History row.");
    const actions = within(row).getAllByRole("button").slice(1);
    expect(actions.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Mark resolved",
      "Reopen with a follow-up",
    ]);

    await user.click(within(row).getByRole("button", { name: "Reopen with a follow-up" }));
    const text = () =>
      within(screen.getByRole("form", { name: /^Comment/ })).getByRole("textbox", { name: "Comment text" });
    await user.type(text(), "{Escape}");
    expect(screen.queryByRole("form", { name: /^Comment/ })).toBeNull();
    expect(within(row).getByRole("img", { name: "Sent" })).toBeTruthy();
    expect(screen.getByText("3 sent")).toBeTruthy();

    await user.click(within(row).getByRole("button", { name: "Reopen with a follow-up" }));
    await user.type(text(), "Fold it further.{Enter}");
    await act(() => flush());
    expect(client.calls.find((call) => call.name === "comment.reopen")?.input).toMatchObject({
      commentId: "c7",
      text: "Fold it further.",
    });
    expect(client.calls.some((call) => call.name === "comment.resolve")).toBe(false);
    expect(screen.getByText("2 sent · 1 reopened")).toBeTruthy();
  });

  it("moves keyboard focus to the follow-up button once Mark resolved is pressed with the keyboard", async () => {
    const { session } = await renderStone();
    await act(async () => {
      await session.copyPrompt();
      await flush();
    });
    const user = userEvent.setup();
    const panel = screen.getByRole("complementary", { name: "Comments" });
    const rowOf = (text: RegExp) => {
      const row = within(panel).getByRole("button", { name: text }).closest("li");
      if (!row) throw new Error(`No History row for ${text}.`);
      return row;
    };

    const clicked = rowOf(/^Round 4: The thumb tip/);
    await user.click(within(clicked).getByRole("button", { name: "Mark resolved" }));
    await act(() => flush());
    expect(within(clicked).getByRole("img", { name: "Resolved" })).toBeTruthy();
    expect(document.activeElement).not.toBe(within(clicked).getByRole("button", { name: "Reopen with a follow-up" }));

    const pressed = rowOf(/^Round 4: The torso bobs/);
    act(() => within(pressed).getByRole("button", { name: "Mark resolved" }).focus());
    await user.keyboard("{Enter}");
    await act(() => flush());
    expect(within(pressed).getByRole("img", { name: "Resolved" })).toBeTruthy();
    expect(document.activeElement).toBe(within(pressed).getByRole("button", { name: "Reopen with a follow-up" }));
  });

  it("shows the agent chat beside the window where agents run, and hides it with its button or N", async () => {
    const { client, store } = await renderStone({ agents: [CODEX], settings: CONNECTED });
    const user = userEvent.setup();
    const chat = await screen.findByRole("complementary", { name: "Agent chat" });
    const toggle = within(chat).getByRole("button", { name: "Agent chat" });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(within(screen.getByRole("banner")).queryByRole("button", { name: "Agent chat" })).toBeNull();

    await user.click(toggle);
    expect(screen.queryByRole("complementary", { name: "Agent chat" })).toBeNull();
    const shown = within(screen.getByRole("banner")).getByRole("button", { name: "Agent chat" });
    expect(shown.getAttribute("aria-pressed")).toBe("false");

    act(() => client.simulateChat(store.state.get().chat.id, [{ type: "state", ...WORKING }]));
    await act(() => flush());
    expect(within(screen.getByRole("banner")).getByRole("button", { name: "Agent chat, working" })).toBeTruthy();
    act(() => client.simulateChat(store.state.get().chat.id, [{ type: "state", ...WORKING, status: "waiting" }]));
    await act(() => flush());
    expect(
      within(screen.getByRole("banner")).getByRole("button", { name: "Agent chat, waiting for you" }),
    ).toBeTruthy();

    act(() =>
      client.simulateChat(store.state.get().chat.id, [{ type: "state", ...WORKING, status: "idle", startedAt: null }]),
    );
    await user.keyboard("n");
    expect(await screen.findByRole("complementary", { name: "Agent chat" })).toBeTruthy();
    await user.keyboard("{Control>}n{/Control}");
    expect(screen.getByRole("complementary", { name: "Agent chat" })).toBeTruthy();
    await user.click(screen.getByRole("textbox", { name: "Message to Codex" }));
    await user.keyboard("n");
    expect(screen.getByRole("complementary", { name: "Agent chat" })).toBeTruthy();
    expect(store.draft(store.state.get().chat.id)).toBe("n");
    await user.keyboard("{Escape}N");
    expect(screen.queryByRole("complementary", { name: "Agent chat" })).toBeNull();
  });

  it("shows what each comment in a sent message says, and its text beside the pin when it is chosen", async () => {
    const { client, session, store } = await renderStone({ agents: [CODEX], settings: CONNECTED });
    await act(async () => {
      await session.copyPrompt();
      await flush();
    });
    const chat = await screen.findByRole("complementary", { name: "Agent chat" });
    act(() =>
      client.simulateChat(store.state.get().chat.id, [
        {
          type: "item",
          item: { kind: "user", id: "u1", text: "Fix these", comments: ["c7"], round: 4, delivery: "turn" },
        },
      ]),
    );
    await act(() => flush());
    const chip = within(chat).getByRole("button", { name: /^Comment 1: The thumb tip/ });
    expect(chip.textContent).toMatch(/The thumb tip/);
    const user = userEvent.setup();
    await user.click(chip);
    expect(session.state.get().selection).toBe("c7");
    expect(screen.getByRole("note", { name: /^Sent comment: The thumb tip/ })).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("note", { name: /comment:/ })).toBeNull();
  });

  it("keeps no comments panel where the agent chat runs, and shows sent rounds in the chat's comment history", async () => {
    const { client, session } = await renderStone({ agents: [CODEX], settings: CONNECTED });
    await act(async () => {
      await session.copyPrompt();
      await flush();
    });
    const user = userEvent.setup();
    const chat = await screen.findByRole("complementary", { name: "Agent chat" });
    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
    await user.click(within(chat).getByRole("button", { name: "Comment history" }));
    expect(chat.querySelector(".chat-title")?.textContent).toBe("Comment history");
    expect(within(chat).queryByRole("button", { name: /Copy prompt/ })).toBeNull();
    await user.click(within(chat).getAllByRole("button", { name: "Mark resolved" })[0] as HTMLElement);
    await act(() => flush());
    expect(client.calls.find((call) => call.name === "comment.resolve")?.input).toMatchObject({ commentId: "c7" });
    await user.click(within(chat).getByRole("button", { name: "Agent chat" }));
    expect(screen.queryByRole("complementary", { name: "Agent chat" })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
  });

  it("lists the model's changes in the chat's comment history, with the comments a message carried, and compares with one", async () => {
    const { client, session } = await renderStone({ agents: [CODEX], settings: CONNECTED });
    const original = session.state.get().version;
    await act(async () => {
      await session.copyPrompt();
      await flush();
    });
    const round = session.state.get().review?.rounds.at(-1)?.number;
    await act(async () => {
      await client.simulateExport(session.assetId, {
        cause: {
          kind: "chat",
          chat: "chat_01jfz2hq7m8vxk3r5t9wbcdefg",
          message: "m1",
          text: "Make the thumb longer\nand thinner",
          comments: ["c7"],
          ...(round === undefined ? {} : { round }),
          provider: "codex",
        },
      });
      await flush(10);
    });
    const user = userEvent.setup();
    const chat = await screen.findByRole("complementary", { name: "Agent chat" });
    await user.click(within(chat).getByRole("button", { name: "Comment history" }));
    const list = within(within(chat).getByRole("list", { name: "Changes" }));
    const rows = list.getAllByRole("listitem").filter((row) => row.classList.contains("ch"));
    expect(rows.map((row) => row.querySelector(".ch-title")?.textContent)).toEqual([
      "Make the thumb longer",
      "Original",
      "Sent 2 comments",
      "Sent 1 comment",
    ]);
    expect(rows[0]?.querySelector(".ch-now")?.textContent).toBe("Now");
    expect(rows[0]?.querySelector(".ch-meta")?.textContent).toMatch(/^Codex · /);
    expect(within(rows[0] as HTMLElement).getAllByRole("button", { name: "Mark resolved" })).toHaveLength(1);

    const compare = list.getByRole("button", { name: "Compare with Original" });
    expect(compare.getAttribute("aria-pressed")).toBe("false");
    await user.click(compare);
    await act(() => flush(10));
    expect(session.state.get().compare?.version).toBe(original);
    expect(compare.getAttribute("aria-pressed")).toBe("true");
    expect(compare.textContent).toBe("Comparing");
    await user.click(compare);
    await act(() => flush(10));
    expect(session.state.get().compare).toBeNull();
  });

  it("puts a comment without a pin that a tab kept from the comments panel in the chat's box", async () => {
    const { client, store, session } = await renderStone({ agents: [CODEX], settings: CONNECTED });
    const chatId = store.state.get().chat.id;
    await act(async () => {
      store.setDraft(chatId, "Make it taller");
      const released = store.releaseAsset(session.assetId);
      if (!released) throw new Error("The tab had no view state.");
      const state = { ...released, note: "The whole walk feels slow" };
      await client.execute("view.reportState", { assetId: session.assetId, state });
      store.showAsset({ assetId: session.assetId });
      await flush(10);
    });
    const chat = await screen.findByRole("complementary", { name: "Agent chat" });
    const box = within(chat).getByRole("textbox", { name: "Message to Codex" }) as HTMLTextAreaElement;
    expect(box.value).toBe("Make it taller\n\nThe whole walk feels slow");
    expect(store.savedChat().drafts).toEqual({ [chatId]: "Make it taller\n\nThe whole walk feels slow" });
    expect(store.activeSession()?.viewState()).not.toHaveProperty("note");
  });

  it("moves keyboard focus with the chat's button when it is pressed with the keyboard", async () => {
    await renderStone({ agents: [CODEX] });
    const user = userEvent.setup();
    const chat = await screen.findByRole("complementary", { name: "Agent chat" });
    within(chat).getByRole("button", { name: "Agent chat" }).focus();
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(within(screen.getByRole("banner")).getByRole("button", { name: "Agent chat" }));
    await user.keyboard("{Enter}");
    const reopened = await screen.findByRole("complementary", { name: "Agent chat" });
    expect(document.activeElement).toBe(within(reopened).getByRole("button", { name: "Agent chat" }));
  });

  it("offers to connect an agent until one is set up, and copies prompts meanwhile", async () => {
    const { client } = await renderStone({ agents: [{ ...CODEX, account: null, state: "signed-out" }] });
    const user = userEvent.setup();
    const chat = await screen.findByRole("complementary", { name: "Agent chat" });
    expect(within(chat).getByText("Chat with an agent about this model")).toBeTruthy();
    expect(within(chat).getByText("Coming soon")).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
    expect(within(chat).getByRole("button", { name: "Copy prompt" })).toBeTruthy();
    expect(within(chat).queryByRole("button", { name: /^Codex/ })).toBeNull();

    await user.click(within(chat).getByRole("button", { name: "Continue with ChatGPT" }));
    await act(() => flush());
    expect(client.calls.filter((call) => call.name === "agent.connect")).toHaveLength(1);
    act(() => client.simulateAgent({ ...CODEX, account: { label: "artist@example.com", plan: "plus" } }));
    await act(() => flush());
    expect(within(chat).queryByText("Chat with an agent about this model")).toBeNull();
    expect(within(chat).getByRole("textbox", { name: "Message to Codex" })).toBeTruthy();
    expect(within(chat).getByRole("button", { name: "Codex, GPT-5.5, Medium effort" })).toBeTruthy();
    expect(within(chat).queryByRole("button", { name: "Pin on the model" })).toBeNull();
  });

  it("waits while Arcue takes the account Codex is signed in to, and offers a sign-in once the person signed out", async () => {
    const { client } = await renderStone({
      agents: [{ ...CODEX, account: { label: "alex@example.com", plan: "plus" } }],
    });
    const chat = await screen.findByRole("complementary", { name: "Agent chat" });
    expect(within(chat).queryByText("alex@example.com")).toBeNull();
    const button = () => within(chat).getByRole("button", { name: "Continue with ChatGPT" }) as HTMLButtonElement;
    expect(button().disabled).toBe(true);

    await act(() => client.execute("agent.signOut", { provider: "codex" }));
    act(() => client.simulateAgent({ ...CODEX, state: "signed-out", account: null, ownSignIn: true }));
    await act(() => flush());
    expect(button().disabled).toBe(false);
  });

  it("puts the agent's limit above the box to write in once it refused a message, keeping the draft", async () => {
    const resetsAt = Date.now() + 2 * 3_600_000;
    const { client, store } = await renderStone({
      agents: [{ ...CODEX, usage: { windows: [{ minutes: 300, usedPercent: 100, resetsAt }] } }],
      settings: CONNECTED,
    });
    const user = userEvent.setup();
    const chat = await screen.findByRole("complementary", { name: "Agent chat" });
    expect(within(chat).queryByText("You've reached your Codex limit")).toBeNull();
    expect(within(chat).getByText(/100% of your 5-hour limit used/)).toBeTruthy();
    act(() =>
      client.simulateChat(store.state.get().chat.id, [
        {
          type: "item",
          item: {
            kind: "notice",
            id: "n1",
            tone: "error",
            text: "You've hit your usage limit.",
            problem: { code: "limit", message: "You've hit your usage limit.", resetsAt },
          },
        },
      ]),
    );
    await act(() => flush());
    expect(within(chat).getByText("You've reached your Codex limit")).toBeTruthy();
    expect(within(chat).queryByText("You've hit your usage limit.")).toBeNull();
    await user.type(within(chat).getByRole("textbox", { name: "Message to Codex" }), "Next");
    expect(store.draft(store.state.get().chat.id)).toBe("Next");
    expect((within(chat).getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(chat).getByRole("button", { name: "Copy prompt instead" })).toBeTruthy();
  });

  it("shows a message that failed to send with why, and sends it again once however fast Retry is clicked", async () => {
    const { client, store } = await renderStone({ agents: [CODEX], settings: CONNECTED });
    const user = userEvent.setup();
    const chat = await screen.findByRole("complementary", { name: "Agent chat" });
    act(() =>
      client.simulateChat(store.state.get().chat.id, [
        {
          type: "item",
          item: {
            kind: "user",
            id: "arcue:user:taller",
            text: "Widen the shoulder plates",
            comments: [],
            delivery: "turn",
            failed: "Lost the connection to OpenAI.",
          },
        },
      ]),
    );
    await act(() => flush());
    const line = within(chat).getByRole("alert");
    expect(line.textContent).toBe("Error sending the messageRetryLost the connection to OpenAI.");
    expect(within(line).getByText("Lost the connection to OpenAI.")).toBeTruthy();
    expect(
      within(chat)
        .getByText("Widen the shoulder plates", { selector: ".cm-user p" })
        .closest(".cm-user")
        ?.classList.contains("is-failed"),
    ).toBe(true);

    const resumes = holdCommand(client, "chat.resume");
    await user.dblClick(within(line).getByRole("button", { name: "Retry" }));
    expect(resumes).toHaveLength(1);
    expect(within(chat).queryByRole("alert")).toBeNull();
    expect(
      within(chat)
        .getByText("Widen the shoulder plates", { selector: ".cm-user p" })
        .closest(".cm-user")
        ?.classList.contains("is-failed"),
    ).toBe(false);
    expect(within(chat).getByText("Working")).toBeTruthy();

    await act(async () => {
      resumes[0]?.refuse(new Error("Lost the connection to OpenAI."));
      await flush();
    });
    expect(
      within(chat)
        .getByText("Widen the shoulder plates", { selector: ".cm-user p" })
        .closest(".cm-user")
        ?.classList.contains("is-failed"),
    ).toBe(true);
    expect(within(chat).queryByText("Working")).toBeNull();
  });

  it("names the chat by its first message until the agent names it, and reveals that name", async () => {
    const { client, store } = await renderStone({ agents: [CODEX], settings: CONNECTED });
    const chat = await screen.findByRole("complementary", { name: "Agent chat" });
    const title = () => chat.querySelector(".chat-title");
    act(() =>
      client.simulateChat(store.state.get().chat.id, [
        {
          type: "item",
          item: {
            kind: "user",
            id: "arcue:user:u",
            text: "Make the shoulder plates wider",
            comments: [],
            delivery: "turn",
          },
        },
      ]),
    );
    await act(() => flush());
    expect(title()?.textContent).toBe("Make the shoulder plates wider");
    expect(title()?.classList.contains("is-named")).toBe(false);
    act(() => client.simulateChat(store.state.get().chat.id, [{ type: "title", title: "Wider shoulder plates" }]));
    await act(() => flush());
    expect(title()?.textContent).toBe("Wider shoulder plates");
    expect(title()?.classList.contains("is-named")).toBe(true);
  });

  it("starts a new chat once the conversation got too long, with the last message back in the box", async () => {
    const { client, store } = await renderStone({ agents: [CODEX], settings: CONNECTED });
    const chat = await screen.findByRole("complementary", { name: "Agent chat" });
    const tooLong = "This conversation is too long for ChatGPT.";
    act(() =>
      client.simulateChat(store.state.get().chat.id, [
        {
          type: "item",
          item: { kind: "user", id: "arcue:user:u", text: "Now the tail", comments: [], delivery: "turn" },
        },
        {
          type: "item",
          item: {
            kind: "notice",
            id: "failed:t1",
            tone: "error",
            text: tooLong,
            problem: { code: "too-long", message: tooLong, resetsAt: null },
          },
        },
      ]),
    );
    await act(() => flush());
    const line = within(chat).getByText(tooLong).closest(".chat-line");
    if (!(line instanceof HTMLElement)) throw new Error("No notice line");
    fireEvent.click(within(line).getByRole("button", { name: "New chat" }));
    await act(() => flush());
    expect(within(chat).queryByText(tooLong)).toBeNull();
    expect(within(chat).getByRole("textbox", { name: "Message to Codex" })).toHaveProperty("value", "Now the tail");
  });

  it("stops a turn on a click of Stop, but not on the rest of a double click on Send, which turns into Stop", async () => {
    const { client, session, store } = await renderStone({ agents: [CODEX], settings: CONNECTED });
    const chat = await screen.findByRole("complementary", { name: "Agent chat" });
    await act(async () => {
      for (const commentId of session.state.get().review?.queue ?? []) {
        await client.execute("comment.delete", { assetId: session.assetId, commentId });
      }
      client.simulateChat(store.state.get().chat.id, [{ type: "state", ...WORKING }]);
      await flush();
    });
    const stops = holdCommand(client, "chat.stop");
    const stop = within(chat).getByRole("button", { name: "Stop" });
    fireEvent.click(stop, { detail: 2 });
    fireEvent.click(stop, { detail: 3 });
    expect(stops).toHaveLength(0);
    fireEvent.click(stop, { detail: 1 });
    expect(stops).toHaveLength(1);
  });

  it("sends the queue through the chat with Ctrl+Enter outside its box, and never copies it where the chat runs", async () => {
    const { client, session, store } = await renderStone({ agents: [CODEX], settings: CONNECTED });
    await screen.findByRole("complementary", { name: "Agent chat" });
    const queued = session.state.get().review?.queue.length ?? 0;
    expect(queued).toBeGreaterThan(0);
    const sends = holdCommand(client, "chat.send");
    const user = userEvent.setup();
    screen.getByRole("button", { name: "Playback speed: 1×" }).focus();
    await user.keyboard("{Control>}{Enter}{/Control}");
    await act(() => flush());
    expect(sends).toHaveLength(1);

    act(() => store.toggleChat());
    screen.getByRole("button", { name: "Playback speed: 1×" }).focus();
    await user.keyboard("{Control>}{Enter}{/Control}");
    await act(() => flush());
    expect(sends).toHaveLength(1);
    expect(client.calls.filter((call) => call.name === "round.copy")).toHaveLength(0);
    expect(session.state.get().review?.queue.length).toBe(queued);
  });

  it("marks the tab and the chat's button for a chat the window never showed, as after a reload", async () => {
    const context = setup({
      agents: [CODEX],
      settings: CONNECTED,
      chats: [
        {
          id: RESTORED_CHAT,
          title: "Longer arms",
          preview: "Make the arms longer",
          models: [
            { asset: "asset_01kc0000000000000000000001", name: "StoneResonator.fbx", path: STONE_RESONATOR_PATH },
          ],
          updatedAt: NOW.getTime(),
          status: "working",
        },
      ],
    });
    act(() => {
      context.store.restoreChat({ chat: RESTORED_CHAT });
      context.store.toggleChat();
    });
    render(
      <Workspace
        store={context.store}
        createViewport={(options) => new TestViewport(options)}
        samples={[]}
        now={() => NOW}
      />,
    );
    await act(async () => {
      await context.client.execute("asset.open", { path: STONE_RESONATOR_PATH });
      await flush(10);
    });
    expect(within(screen.getByRole("banner")).getByRole("button", { name: "Agent chat, working" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Agent working" })).toBeTruthy();
    expect(context.client.calls.filter((call) => call.name === "chat.get")).toHaveLength(0);
  });

  it("marks the tab of a model a chat works on, and opens the agent settings from the picker", async () => {
    const { client, store } = await renderStone({
      agents: [{ ...CODEX, usage: { windows: [{ minutes: 300, usedPercent: 38, resetsAt: null }] } }],
      settings: CONNECTED,
    });
    const user = userEvent.setup();
    const chat = await screen.findByRole("complementary", { name: "Agent chat" });
    await user.type(within(chat).getByRole("textbox", { name: "Message to Codex" }), "Make the arms longer{Enter}");
    await act(() => flush());
    const tab = screen.getByRole("tab", { name: /StoneResonator/ });
    expect(within(tab).getByRole("img", { name: "Agent working" })).toBeTruthy();
    act(() => client.simulateChat(store.state.get().chat.id, [{ type: "state", ...WORKING, status: "waiting" }]));
    await act(() => flush());
    expect(within(tab).getByRole("img", { name: "Agent waiting for you" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Codex, GPT-5.5, Medium effort" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByText("ChatGPT Plus")).toBeTruthy();
    expect(within(menu).getByText("38%")).toBeTruthy();
    await user.click(within(menu).getByRole("menuitem", { name: "Agent settings…" }));
    expect(store.state.get().settingsPage).toBe("agents");
    const dialog = await screen.findByRole("dialog", { name: "Agents" });
    expect(within(dialog).getByText("Codex 0.177.4, comes with Arcue")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Model: GPT-5.5" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Effort: Medium" })).toBeTruthy();
  });

  it("sets how many versions to keep and the space they take in General settings, one at a time", async () => {
    const { client, store } = await renderStone({ agents: [CODEX], settings: CONNECTED });
    const user = userEvent.setup();
    act(() => store.openSettings("general"));
    const dialog = await screen.findByRole("dialog", { name: "General" });
    await user.click(within(dialog).getByRole("button", { name: "Versions to keep: 50" }));
    await user.click(within(await screen.findByRole("menu")).getByRole("menuitemradio", { name: "100" }));
    await act(() => flush());
    expect(client.calls.filter((call) => call.name === "settings.set").at(-1)?.input).toEqual({
      versionHistory: { maxVersionsPerModel: 100 },
    });
    await user.click(within(dialog).getByRole("button", { name: "Space for versions: 2 GB" }));
    await user.click(within(await screen.findByRole("menu")).getByRole("menuitemradio", { name: "500 MB" }));
    await act(() => flush());
    expect(client.calls.filter((call) => call.name === "settings.set").at(-1)?.input).toEqual({
      versionHistory: { maxMegabytesPerModel: 500 },
    });
    expect(store.state.get().settings?.versionHistory).toEqual({ maxVersionsPerModel: 100, maxMegabytesPerModel: 500 });
    expect(within(dialog).getByText(/the original is always kept/)).toBeTruthy();
  });

  it("chooses the effort in the picker's menu, which shows the model and the effort but not the agent", async () => {
    const { client } = await renderStone({ agents: [CODEX], settings: CONNECTED });
    const user = userEvent.setup();
    await screen.findByRole("complementary", { name: "Agent chat" });
    const choose = async (picker: HTMLElement, name: RegExp) => {
      await user.click(picker);
      act(() =>
        within(screen.getByRole("menu"))
          .getByRole("menuitem", { name: /^Effort/ })
          .focus(),
      );
      await user.keyboard("{ArrowRight}");
      const efforts = await screen.findByRole("menu", { name: /^Effort/ });
      const effort = within(efforts).getByRole("menuitemradio", { name });
      act(() => effort.focus());
      await user.keyboard("{Enter}");
      await act(() => flush());
      return efforts;
    };

    const efforts = await choose(screen.getByRole("button", { name: "Codex, GPT-5.5, Medium effort" }), /^Extra high/);
    const medium = within(efforts).getByRole("menuitemradio", { name: /^Medium/ });
    expect(medium.textContent).toBe("Medium");
    expect((await client.query("settings.get", {})).agents?.codex).toEqual({ connected: true, effort: "xhigh" });
    const picker = screen.getByRole("button", { name: "Codex, GPT-5.5, Extra high effort" });
    expect(picker.textContent).toBe("GPT-5.5Extra high");

    await choose(picker, /^Medium/);
    expect((await client.query("settings.get", {})).agents?.codex).toEqual({ connected: true });
    expect(screen.getByRole("button", { name: "Codex, GPT-5.5, Medium effort" }).textContent).toBe("GPT-5.5Medium");
  });

  it("shows no chat where agents don't run", async () => {
    await renderStone();
    await act(() => flush());
    expect(screen.queryByRole("complementary", { name: "Agent chat" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Agent chat" })).toBeNull();
    const user = userEvent.setup();
    await user.keyboard("n");
    expect(screen.queryByRole("complementary", { name: "Agent chat" })).toBeNull();
  });

  it("shows the empty state with samples on a new tab", async () => {
    const { store, client } = await renderStone();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "New tab" }));
    expect(store.state.get().tabs).toHaveLength(2);
    expect(screen.getByText("Drop an FBX or Blender file")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "StoneResonator.fbx" }));
    await act(() => flush());
    expect(client.calls.filter((call) => call.name === "asset.open")).toHaveLength(2);
  });

  it("shows the host's headline in the empty state", () => {
    render(
      <Workspace
        store={setup().store}
        createViewport={() => new TestViewport()}
        emptyTitle="Ask your agent to show you a model"
        dropHint="Or run arcue open <file> in a terminal."
      />,
    );

    expect(screen.getByText("Ask your agent to show you a model")).toBeTruthy();
    expect(screen.getByText("Or run arcue open <file> in a terminal.")).toBeTruthy();
    expect(screen.queryByText("Drop an FBX or Blender file")).toBeNull();
  });

  it("shows the host's tip while it reconnects", async () => {
    const { client, store } = setup();
    const tip = "Arcue in the browser isn't answering. This page reconnects by itself; your comments are saved.";
    render(<Workspace store={store} createViewport={() => new TestViewport()} now={() => NOW} reconnectingTip={tip} />);
    await act(async () => {
      await client.execute("asset.open", { path: STONE_RESONATOR_PATH });
      await flush(10);
    });
    act(() => client.setConnectionState("reconnecting"));
    const user = userEvent.setup();
    await user.hover(screen.getByText("Reconnecting"));
    expect((await screen.findByRole("tooltip", {}, { timeout: 2000 })).textContent).toBe(tip);
    expect(screen.queryByText("The core restarted. Your comments are saved.")).toBeNull();
  });

  it("says why when the host can't open dropped files, without inviting the drop", () => {
    render(
      <Workspace
        store={setup().store}
        createViewport={() => new TestViewport()}
        dropRefusal="Run arcue open <file>."
      />,
    );
    const zone = screen.getByRole("region", { name: "Open an asset" });
    const file = new File(["fbx"], "Hero.fbx");
    fireEvent.dragOver(zone, { dataTransfer: { files: [file], types: ["Files"] } });
    expect(zone.classList.contains("is-over")).toBe(false);
    fireEvent.drop(zone, { dataTransfer: { files: [file], types: ["Files"] } });
    expect(document.querySelector(".toast")?.textContent).toBe("Run arcue open <file>.");
  });

  it("keeps a toast's words while it fades out, hidden from screen readers, until the next toast replaces them", () => {
    const { store } = setup();
    render(<Workspace store={store} createViewport={() => new TestViewport()} />);
    const toast = screen.getByRole("status");
    act(() => store.notify({ message: "Copied 3 comments", kind: "copied" }));
    expect(toast.classList.contains("is-on")).toBe(true);
    act(() => store.state.patch({ toast: null }));
    expect(toast.classList.contains("is-on")).toBe(false);
    expect(toast.textContent).toBe("Copied 3 comments");
    expect(toast.querySelector(".toast-body")?.getAttribute("aria-hidden")).toBe("true");
    act(() => store.notify({ message: "Added Sword.fbx", kind: "info" }));
    expect(toast.textContent).toBe("Added Sword.fbx");
    expect(toast.getAttribute("data-kind")).toBe("info");
    expect(toast.querySelector(".toast-body")?.hasAttribute("aria-hidden")).toBe(false);
  });

  it("reports dropped files to the host", async () => {
    const context = setup();
    const dropped: string[] = [];
    render(
      <Workspace
        store={context.store}
        createViewport={() => new TestViewport()}
        onDropFiles={(files) => dropped.push(...files.map((file) => file.name))}
      />,
    );
    const zone = screen.getByRole("region", { name: "Open an asset" });
    const file = new File(["fbx"], "Hero.fbx");
    fireEvent.drop(zone, { dataTransfer: { files: [file], types: ["Files"] } });
    expect(dropped).toEqual(["Hero.fbx"]);
  });

  it("labels every icon button", async () => {
    await renderStone();
    for (const button of screen.getAllByRole("button")) {
      const name = button.getAttribute("aria-label") ?? button.textContent ?? "";
      expect(name.trim(), button.outerHTML).not.toBe("");
    }
  });

  it("dims the skeleton toggle for a model without bones and says why", async () => {
    const { client, session, viewport } = await renderStone();
    const user = userEvent.setup();
    const button = screen.getByRole("button", { name: "Skeleton" });
    await user.click(button);
    expect(viewport()?.skeleton).toBe(true);
    await user.click(button);

    const stone = fakeScene(STONE_RESONATOR);
    const boneless: SceneDescription = {
      ...stone,
      nodes: stone.nodes.map((node) => (node.kind === "bone" ? { ...node, kind: "empty" } : node)),
      meshes: stone.meshes.map((mesh) => ({ ...mesh, skeleton: null, bindMatrix: null, joints: null, weights: null })),
      skeletons: [],
    };
    await act(async () => {
      await client.simulateExport(session.assetId, { scene: boneless });
      await flush(10);
    });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    await user.click(button);
    expect(session.state.get().skeleton).toBe(false);
    expect(viewport()?.skeleton).toBe(false);
    await user.unhover(button);
    await user.hover(button);
    expect((await screen.findByRole("tooltip", {}, { timeout: 2000 })).textContent).toBe("This model has no skeleton");
  });

  it("shows ghosts from the timeline or with G, changes them in their settings, and offers them only on a clip", async () => {
    const { session, viewport } = await renderStone();
    const user = userEvent.setup();
    const timeline = within(screen.getByRole("region", { name: "Timeline" }));
    const buttons = () => document.querySelectorAll(".tl-bar button").length;
    const before = buttons();
    const ghosts = timeline.getByRole("button", { name: "Ghosts" });
    await user.click(ghosts);
    expect(viewport()?.ghosts.shown).toBe(true);
    expect(ghosts.getAttribute("aria-pressed")).toBe("true");
    expect(buttons()).toBe(before);
    fireEvent.keyDown(window, { key: "g", code: "KeyG" });
    expect(viewport()?.ghosts.shown).toBe(false);
    fireEvent.keyDown(window, { key: "g", code: "KeyG", ctrlKey: true });
    fireEvent.keyDown(window, { key: "g", code: "KeyG", repeat: true });
    expect(viewport()?.ghosts.shown).toBe(false);

    await user.click(timeline.getByRole("button", { name: "Ghost settings" }));
    const settings = within(screen.getByRole("dialog"));
    await user.click(settings.getByRole("button", { name: "More ghosts before" }));
    expect(viewport()?.ghosts).toMatchObject({ shown: true, mode: "around", before: 3 });
    await user.click(settings.getByRole("button", { name: "Across clip" }));
    await user.click(settings.getByRole("button", { name: "Fewer poses" }));
    expect(viewport()?.ghosts).toMatchObject({ shown: true, mode: "across", poses: 4 });
    expect(document.querySelectorAll(".tk-ghost")).toHaveLength(4);
    await user.keyboard("{Escape}");

    act(() => session.setClip(null));
    expect(ghosts.getAttribute("aria-disabled")).toBe("true");
    fireEvent.keyDown(window, { key: "g", code: "KeyG" });
    expect(session.state.get().ghosts.shown).toBe(true);
    expect(buttons()).toBe(before);
  });

  it("lets Space press a focused button instead of starting playback", async () => {
    const { session, viewport } = await renderStone();
    const user = userEvent.setup();
    const loop = screen.getByRole("button", { name: "Loop" });
    loop.focus();
    await user.keyboard(" ");
    expect(viewport()?.playing).toBe(false);
    expect(session.state.get().loop).toBe(false);
  });

  it("moves between tabs with the arrow keys and links each tab to its panel", async () => {
    const { store, client } = await renderStone();
    await act(async () => {
      store.openNewTab();
      await flush();
    });
    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    for (const tab of tabs) {
      expect(tab.querySelector("button")).toBeNull();
      const panel = document.getElementById(tab.getAttribute("aria-controls") ?? "");
      if (tab.getAttribute("aria-selected") === "true") expect(panel?.getAttribute("role")).toBe("tabpanel");
    }
    const user = userEvent.setup();
    tabs[1]?.focus();
    await user.keyboard("{ArrowLeft}");
    expect(store.state.get().active).toBe(store.state.get().tabs[0]?.id);
    expect(document.activeElement).toBe(screen.getAllByRole("tab")[0]);
    await user.keyboard("{End}");
    expect(store.state.get().active).toBe(store.state.get().tabs[1]?.id);
    expect(client.calls.some((call) => call.name === "asset.close")).toBe(false);
  });

  it("shows a reopen box's time and target without remove buttons", async () => {
    const { session } = await renderStone();
    act(() => session.reopen("c5"));
    const box = screen.getByRole("form", { name: /^Comment/ });
    expect(within(box).queryByRole("button", { name: "Remove time" })).toBeNull();
    expect(within(box).queryByRole("button", { name: "Remove target" })).toBeNull();
    expect(within(box).getByRole("button", { name: "Remove follow-up" })).toBeTruthy();
  });

  it("keeps the 3D view when the host passes a new viewport factory", async () => {
    const { store, view, viewports } = await renderStone();
    const count = viewports.length;
    view.rerender(<Workspace store={store} createViewport={() => new TestViewport()} now={() => NOW} />);
    expect(viewports).toHaveLength(count);
    expect(store.activeSession()?.viewport).toBe(viewports.at(-1));
  });

  it("groups the clip menu by file and removes an added file from its group", async () => {
    const withFiles = (scene: SceneDescription): SceneDescription => {
      const [first] = scene.clips;
      if (!first) return scene;
      const from = (name: string, file: string): Clip => ({
        ...first,
        name: `Armature|${name}`,
        displayName: name,
        file,
      });
      return {
        ...scene,
        clips: [...scene.clips, from("TurnLeft", "Turns.fbx"), from("Idle", "StoneResonator@Idle.fbx")],
      };
    };
    const { client } = await renderStone({ scene: withFiles });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Clip: Charge" }));
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("group", { name: "Turns.fbx" })).toBeTruthy();
    expect(within(menu).getByRole("menuitemradio", { name: /TurnLeft/ })).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: "Remove StoneResonator@Idle.fbx from the view" })).toBeNull();
    await user.click(within(menu).getByRole("menuitem", { name: "Remove Turns.fbx from the view" }));
    await act(() => flush());
    expect(client.calls.find((call) => call.name === "composition.removeFile")?.input).toMatchObject({
      file: STONE_RESONATOR_PATH.replace("StoneResonator.fbx", "Turns.fbx"),
    });
  });

  it("keeps a menu's tooltip closed when the menu focuses its button again, but shows it on keyboard focus", async () => {
    await renderStone();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Clip: Charge" }));
    await user.click(within(screen.getByRole("menu")).getByRole("menuitemradio", { name: /^Walk/ }));
    await act(() => flush());
    const clip = screen.getByRole("button", { name: "Clip: Walk" });
    expect(document.activeElement).toBe(clip);
    expect(screen.queryByRole("tooltip")).toBeNull();

    await user.tab();
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(clip);
    expect(screen.getByRole("tooltip").textContent).toBe("Clip");

    await user.click(screen.getByRole("button", { name: "Playback speed: 1×" }));
    await user.click(within(screen.getByRole("menu")).getByRole("menuitemradio", { name: "2×" }));
    await act(() => flush());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Playback speed: 2×" }));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("shows a menu's tooltip on a later focus after the menu closed from a click outside", async () => {
    await renderStone();
    const user = userEvent.setup();
    const clip = screen.getByRole("button", { name: "Clip: Charge" });
    await user.click(clip);
    await user.click(screen.getByRole("complementary", { name: "Comments" }));
    await act(() => flush());
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).not.toBe(clip);
    act(() => clip.focus());
    expect(screen.getByRole("tooltip").textContent).toBe("Clip");
  });

  it("reaches a group's trash button with the arrow keys, even for the only file that brings clips", async () => {
    const onlyAdded = (scene: SceneDescription): SceneDescription => ({
      ...scene,
      clips: scene.clips.slice(0, 1).map((clip) => ({ ...clip, file: "Anims.fbx" })),
    });
    const { client } = await renderStone({ scene: onlyAdded });
    const user = userEvent.setup();
    act(() => screen.getByRole("button", { name: /^Clip: / }).focus());
    await user.keyboard("{Enter}");
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("group", { name: "Anims.fbx" })).toBeTruthy();
    expect(document.activeElement?.textContent).toMatch(/^Rest pose/);
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Remove Anims.fbx from the view");
    await user.keyboard("{Enter}");
    await act(() => flush());
    expect(client.calls.find((call) => call.name === "composition.removeFile")?.input).toMatchObject({
      file: STONE_RESONATOR_PATH.replace("StoneResonator.fbx", "Anims.fbx"),
    });
  });

  it("lists texture slots in asset info, picks an image for one and restores an overridden one", async () => {
    const base: Material = {
      name: "Stone",
      baseColor: [1, 1, 1, 1],
      baseColorTexture: null,
      metallic: 0,
      roughness: 0.5,
      metallicRoughnessTexture: null,
      roughnessTexture: null,
      metalnessTexture: null,
      normalTexture: null,
      normalScale: 1,
      occlusionTexture: null,
      emissive: [0, 0, 0],
      emissiveTexture: null,
      alphaMode: "opaque",
      alphaCutoff: 0.5,
      doubleSided: false,
    };
    const picked = STONE_RESONATOR_PATH.replace("StoneResonator.fbx", "Stone.png");
    const files: FileHost = {
      pick: async () => ({ paths: [picked], files: [] }),
      place: async () => [],
      open: () => {},
    };
    const { client } = await renderStone({
      files,
      scene: (scene) => ({
        ...scene,
        materials: [
          {
            ...base,
            missingTextures: { baseColor: "C:/art/Stone_BaseColor.png" },
            textureOverrides: { normal: { path: "Stone_N.png", found: false } },
          },
        ],
      }),
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Asset info" }));
    const stone = screen.getByRole("region", { name: "Material Stone" });
    expect(within(stone).getByText("C:/art/Stone_BaseColor.png")).toBeTruthy();
    await user.click(within(stone).getByRole("button", { name: "Base color: Stone_BaseColor.png, not found" }));
    await act(() => flush());
    expect(client.calls.find((call) => call.name === "material.setTexture")?.input).toMatchObject({
      material: "Stone",
      slot: "baseColor",
      file: picked,
    });
    await user.click(within(stone).getByRole("button", { name: "Use the file's normal texture" }));
    await act(() => flush());
    expect(client.calls.filter((call) => call.name === "material.setTexture").at(-1)?.input).toMatchObject({
      slot: "normal",
      file: null,
    });
  });

  it("asks where a model dropped on the 3D view goes, and discards the placed copy when Escape dismisses it", async () => {
    const discarded: string[][] = [];
    const files: FileHost = {
      pick: async () => ({ paths: [], files: [] }),
      place: async (dropped) => dropped.map((entry) => `/work/${entry.name}`),
      open: () => {},
      discard: (dropped) => {
        discarded.push(dropped.map((entry) => entry.name));
      },
    };
    const { store } = await renderStone({ files });
    const view = screen.getByRole("region", { name: "3D view" });
    vi.spyOn(view, "getBoundingClientRect").mockReturnValue(new DOMRect(30, 20, 600, 400));
    const drop = () =>
      act(async () => {
        dropModel(view, "Crate.fbx");
        await flush();
      });
    await drop();
    expect(store.state.get().dropPrompt?.at).toEqual({ x: 90, y: 55 });
    expect(store.state.get().dropPrompt?.models).toEqual([{ path: "/work/Crate.fbx", role: null, roles: [] }]);
    const user = userEvent.setup();
    await user.click(screen.getByRole("menuitem", { name: "Add to view" }));
    await act(() => flush());
    expect(store.state.get().dropPrompt).toBeNull();
    expect(discarded).toEqual([]);

    await drop();
    await user.keyboard("{Escape}");
    await act(() => flush());
    expect(store.state.get().dropPrompt).toBeNull();
    expect(discarded).toEqual([["Crate.fbx"]]);
  });
});

describe("choosing how a model joins the view", () => {
  const discarded: string[][] = [];
  const files: FileHost = {
    pick: async () => ({ paths: ["/work/Jacket.blend"], files: [new File(["x"], "Jacket.blend")] }),
    place: async (dropped) => dropped.map((entry) => `/work/${entry.name}`),
    open: () => {},
    discard: (dropped) => {
      discarded.push(dropped.map((entry) => entry.name));
    },
  };
  beforeEach(() => {
    discarded.length = 0;
  });
  const roles = (path: string) =>
    path.endsWith("Jacket.blend")
      ? { role: "set" as const, roles: ["set" as const, "animation" as const] }
      : { role: "set" as const, roles: ["set" as const] };
  const added = (client: { calls: readonly { name: string; input: unknown }[] }) =>
    client.calls.filter((call) => call.name === "composition.addFile").map((call) => call.input);

  it("offers a dropped model whose clips key the model's bones as an animation file", async () => {
    const { client } = await renderStone({ files, roles });
    const view = screen.getByRole("region", { name: "3D view" });
    const drop = (name: string) =>
      act(async () => {
        dropModel(view, name);
        await flush();
      });
    await drop("Crate.fbx");
    const menu = screen.getByRole("menu", { name: "Dropped file" });
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["New tab", "Add to view"]);
    const user = userEvent.setup();
    await user.keyboard("{Escape}");
    await act(() => flush());

    await drop("Jacket.blend");
    const offer = screen.getByRole("menu", { name: "Dropped file" });
    expect(
      within(offer)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["New tab", "Add to view", "Add as animation"]);
    await user.click(within(offer).getByRole("menuitem", { name: "Add as animation" }));
    await act(() => flush());
    expect(added(client)).toEqual([expect.objectContaining({ file: "/work/Jacket.blend", role: "animation" })]);
  });

  it("asks at the view's center how a picked model joins when it can join as an animation file", async () => {
    const { client } = await renderStone({ files, roles });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Asset info" }));
    await user.click(screen.getByRole("button", { name: "Add file" }));
    await act(() => flush());
    const menu = screen.getByRole("menu", { name: "Picked file" });
    const anchor = document.querySelector<HTMLElement>(".drop-anchor");
    expect([anchor?.style.left, anchor?.style.top]).toEqual(["50%", "50%"]);
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Add to view", "Add as animation"]);
    expect(added(client)).toEqual([]);
    await user.click(within(menu).getByRole("menuitem", { name: "Add to view" }));
    await act(() => flush());
    expect(added(client)).toEqual([expect.objectContaining({ file: "/work/Jacket.blend", role: "set" })]);
    expect(discarded).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Asset info" }));
    await user.click(screen.getByRole("button", { name: "Add file" }));
    await act(() => flush());
    expect(screen.getByRole("menu", { name: "Picked file" })).toBeTruthy();
    await user.keyboard("{Escape}");
    await act(() => flush());
    expect(screen.queryByRole("menu", { name: "Picked file" })).toBeNull();
    expect(discarded).toEqual([["Jacket.blend"]]);
  });
});

describe("an earlier review of a renamed file", () => {
  const candidate = {
    path: STONE_RESONATOR_PATH.replace("StoneResonator.fbx", "StoneStriker.fbx"),
    comments: 3,
    lastLoadedAt: "2026-10-08T14:00:00.000Z",
    match: "structure" as const,
  };

  it("offers it at the bottom of the 3D view with Continue and a close button, until one is used", async () => {
    const { client, session } = await renderStone();
    await act(async () => {
      client.simulateOffer(session.assetId, candidate);
      await flush();
    });
    const offer = screen.getByText("Looks like StoneStriker.fbx, renamed.").closest(".offer") as HTMLElement;
    expect(offer.closest(".viewport-area")).not.toBeNull();
    expect(within(offer).getByRole("button", { name: "Continue" })).toBeTruthy();
    const user = userEvent.setup();
    await user.click(within(offer).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Looks like StoneStriker.fbx, renamed.")).toBeNull();
    expect(client.calls.some((call) => call.name === "review.relink")).toBe(false);
  });

  it("continues the review from the offer", async () => {
    const { client, session } = await renderStone();
    await act(async () => {
      client.simulateOffer(session.assetId, candidate);
      await flush();
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await act(() => flush());
    expect(client.calls.find((call) => call.name === "review.relink")?.input).toEqual({
      assetId: session.assetId,
      from: candidate.path,
    });
    expect(screen.queryByText("Looks like StoneStriker.fbx, renamed.")).toBeNull();
  });

  it("retitles the tab and shows a toast when the file was renamed while open", async () => {
    const { client, session } = await renderStone();
    await act(async () => {
      client.simulateRename(session.assetId, STONE_RESONATOR_PATH.replace("StoneResonator.fbx", "Resonator.fbx"));
      await flush();
    });
    expect(screen.getByRole("tab", { name: "Resonator.fbx" })).toBeTruthy();
    expect(document.querySelector(".toast")?.textContent).toBe("Continued the review of StoneResonator.fbx");
  });
});

describe("the tab menu", () => {
  const tab = (name: RegExp) => screen.getByRole("tab", { name });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function startRename(fileActions: TabFileActions = { rename: true }) {
    const context = await renderStone({}, fileActions);
    fireEvent.contextMenu(tab(/StoneResonator\.fbx/));
    await userEvent.setup().click(screen.getByRole("menuitem", { name: "Rename" }));
    return { ...context, field: screen.getByRole("textbox", { name: "File name" }) as HTMLInputElement };
  }

  it("renames the model in the tab, keeping its extension, and focuses the tab again", async () => {
    const { client, session, field } = await startRename();
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("StoneResonator");
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, "StoneResonator".length]);
    expect(screen.getByText(".fbx")).toBeTruthy();

    await userEvent.setup().keyboard("Resonator  {Enter}");
    await act(() => flush());
    expect(client.calls.find((call) => call.name === "asset.rename")?.input).toEqual({
      assetId: session.assetId,
      name: "Resonator.fbx",
    });
    expect(screen.queryByRole("textbox", { name: "File name" })).toBeNull();
    expect(document.activeElement).toBe(tab(/^Resonator\.fbx/));
  });

  it("keeps the typed name with the tab's view and opens the field with it again", async () => {
    const { client, store, session } = await startRename();
    await userEvent.setup().keyboard("Resonator v2");
    expect(session.viewState()).toMatchObject({ rename: "Resonator v2" });

    await act(async () => {
      const released = store.releaseAsset(session.assetId);
      if (!released) throw new Error("The tab had no view state.");
      await client.execute("view.reportState", { assetId: session.assetId, state: released });
      store.showAsset({ assetId: session.assetId });
      await flush(10);
    });
    const field = screen.getByRole("textbox", { name: "File name" }) as HTMLInputElement;
    expect(field.value).toBe("Resonator v2");
    expect(document.activeElement).toBe(field);
    await userEvent.setup().keyboard("{Enter}");
    await act(() => flush());
    expect(client.calls.find((call) => call.name === "asset.rename")?.input).toMatchObject({
      name: "Resonator v2.fbx",
    });
    expect(store.activeSession()?.viewState()).not.toHaveProperty("rename");
  });

  it("keeps the name on Escape, an empty name or the same name", async () => {
    const { client, field } = await startRename();
    const user = userEvent.setup();
    await user.keyboard("Other{Escape}");
    expect(screen.queryByRole("textbox", { name: "File name" })).toBeNull();
    for (const typed of ["   ", "StoneResonator"]) {
      fireEvent.contextMenu(tab(/StoneResonator\.fbx/));
      await user.click(screen.getByRole("menuitem", { name: "Rename" }));
      await user.keyboard(`${typed}{Enter}`);
    }
    await act(() => flush());
    expect(client.calls.filter((call) => call.name === "asset.rename")).toEqual([]);
    expect(field.isConnected).toBe(false);
  });

  it("renames when the field loses focus to the page, but not to another app", async () => {
    const { client, field } = await startRename();
    await userEvent.setup().keyboard("Resonator");
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    act(() => field.blur());
    expect(screen.getByRole("textbox", { name: "File name" })).toBe(field);
    hasFocus.mockReturnValue(true);
    act(() => field.focus());
    act(() => field.blur());
    hasFocus.mockRestore();
    await act(() => flush());
    expect(client.calls.find((call) => call.name === "asset.rename")?.input).toMatchObject({ name: "Resonator.fbx" });
  });

  it("renames once a click elsewhere lands, and keeps that click", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { client, store } = await startRename();
    const user = userEvent.setup();
    await user.keyboard("Resonator");
    expect(screen.queryByRole("menu")).toBeNull();
    const field = screen.getByRole("textbox", { name: "File name" });
    fireEvent.contextMenu(field);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.pointerDown(screen.getByRole("button", { name: "New tab" }));
    act(() => field.blur());
    await act(() => flush());
    expect(field.isConnected).toBe(true);
    fireEvent.pointerUp(screen.getByRole("button", { name: "New tab" }));
    await user.click(screen.getByRole("button", { name: "New tab" }));
    await act(() => flush());
    expect(client.calls.find((call) => call.name === "asset.rename")?.input).toMatchObject({ name: "Resonator.fbx" });
    expect(store.state.get().tabs.map((entry) => entry.kind)).toEqual(["asset", "empty"]);
    expect(document.activeElement).not.toBe(tab(/^Resonator\.fbx/));
  });

  it("drops the rename when its tab closes", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { client, store } = await startRename();
    const held = holdCommand(client, "asset.close");
    const user = userEvent.setup();
    await user.keyboard("Resonator");
    await user.click(screen.getByRole("button", { name: "Close tab" }));
    await act(() => flush());
    expect(store.state.get().tabs).toHaveLength(1);
    expect(client.calls.filter((call) => call.name === "asset.rename")).toEqual([]);
    await act(async () => {
      held[0]?.release();
      await flush();
    });
    expect(store.state.get().tabs).toEqual([]);
  });

  it("shows the model's file with the host's reveal", async () => {
    const run = vi.fn();
    await renderStone({}, { reveal: { label: "Reveal in Finder", run } });
    fireEvent.contextMenu(tab(/StoneResonator\.fbx/));
    expect(screen.queryByRole("menuitem", { name: "Rename" })).toBeNull();
    await userEvent.setup().click(screen.getByRole("menuitem", { name: "Reveal in Finder" }));
    expect(run).toHaveBeenCalledWith(STONE_RESONATOR_PATH);
  });

  it("has no menu where the host offers nothing for files", async () => {
    await renderStone();
    fireEvent.contextMenu(tab(/StoneResonator\.fbx/));
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("the chat list", () => {
  const GONE_PATH = "/work/gone/Beetle.fbx";
  const STONE = { asset: "asset_01kc0000000000000000000001", name: "StoneResonator.fbx", path: STONE_RESONATOR_PATH };
  const GONE = { asset: "asset_01kc0000000000000000000002", name: "Beetle.fbx", path: GONE_PATH };

  function seed(n: number, overrides: Partial<FakeChatSeed> = {}): FakeChatSeed {
    return {
      id: `chat_01kc${String(n).padStart(22, "0")}`,
      title: `Chat ${n}`,
      preview: `First message ${n}`,
      models: [STONE],
      updatedAt: NOW.getTime() - n * 10 * 60_000,
      items: [{ kind: "user", id: `u${n}`, text: `First message ${n}`, comments: [], delivery: "turn" }],
      ...overrides,
    };
  }

  async function renderChats(chats: FakeChatSeed[]) {
    const missing = (path: string) => path === GONE_PATH;
    const context = await renderStone({ agents: [CODEX], settings: CONNECTED, chats, missing });
    const panel = await screen.findByRole("complementary", { name: "Agent chat" });
    await act(() => flush());
    return { ...context, panel, user: userEvent.setup() };
  }

  const rows = (panel: HTMLElement) =>
    within(within(panel).getByRole("list", { name: "Chats" }))
      .getAllByRole("listitem")
      .map((row) => row.textContent);
  const row = (panel: HTMLElement, name: string) => {
    const found = within(within(panel).getByRole("list", { name: "Chats" }))
      .getAllByRole("listitem")
      .find((item) => item.textContent?.includes(name));
    if (!found) throw new Error(`No row for ${name}.`);
    return found;
  };
  const calls = (client: { calls: readonly { name: string; input: unknown }[] }, name: string) =>
    client.calls.filter((call) => call.name === name).map((call) => call.input);

  it("starts on a new chat with no way back until a chat exists", async () => {
    const { panel, user, store } = await renderChats([]);
    expect(within(panel).getByText("New chat")).toBeTruthy();
    expect(
      within(panel).getByText("Codex sees the model you have open and the comments you send with a message."),
    ).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: /^Chats/ })).toBeNull();

    await user.type(within(panel).getByRole("textbox", { name: "Message to Codex" }), "Make the arms longer{Enter}");
    await act(() => flush());
    await user.click(within(panel).getByRole("button", { name: "Chats" }));
    expect(within(panel).getByText("Chats")).toBeTruthy();
    expect(rows(panel)).toEqual([expect.stringContaining("Make the arms longer")]);
    expect(row(panel, "Make the arms longer").querySelector(".chat-row-main")?.getAttribute("aria-current")).toBe(
      "true",
    );
    expect(store.state.get().chat.list).toBe(true);
  });

  it("marks the way back when another chat waits or finished, and lists chats newest first with their models", async () => {
    const { panel, user } = await renderChats([
      seed(3, { models: [GONE, STONE] }),
      seed(1, { status: "waiting" }),
      seed(2, { unread: true }),
    ]);
    await user.click(within(panel).getByRole("button", { name: "Chats, one waiting for you" }));
    expect(rows(panel).map((text) => text?.slice(0, 6))).toEqual(["Chat 1", "Chat 2", "Chat 3"]);
    expect(within(row(panel, "Chat 1")).getByRole("img", { name: "Waiting for you" })).toBeTruthy();
    expect(within(row(panel, "Chat 2")).getByRole("img", { name: "Unread" })).toBeTruthy();
    expect(row(panel, "Chat 2").classList.contains("is-unread")).toBe(true);
    expect(within(row(panel, "Chat 3")).getByText("Beetle.fbx, StoneResonator.fbx")).toBeTruthy();
    expect(within(row(panel, "Chat 3")).getByText("14:30")).toBeTruthy();
  });

  it("opens a chat from the list, marks it seen, and shows the chat at once on a second visit", async () => {
    const { panel, user, client } = await renderChats([seed(1, { unread: true }), seed(2)]);
    await user.click(within(panel).getByRole("button", { name: "Chats, one finished" }));
    await user.click(within(row(panel, "Chat 1")).getByRole("button", { name: /Chat 1/ }));
    await act(() => flush());
    expect(within(panel).getByRole("button", { name: "Rename Chat 1" })).toBeTruthy();
    expect(within(panel).getByText("First message 1")).toBeTruthy();
    expect(calls(client, "chat.seen")).toEqual([{ chatId: seed(1).id }]);
    expect(within(panel).getByRole("button", { name: "Chats" })).toBeTruthy();

    await user.click(within(panel).getByRole("button", { name: "Chats" }));
    expect(row(panel, "Chat 1").classList.contains("is-unread")).toBe(false);
    await user.click(within(row(panel, "Chat 2")).getByRole("button", { name: /Chat 2/ }));
    await user.click(within(panel).getByRole("button", { name: "Chats" }));
    const reads = calls(client, "chat.get").length;
    await user.click(within(row(panel, "Chat 1")).getByRole("button", { name: /Chat 1/ }));
    expect(within(panel).getByText("First message 1")).toBeTruthy();
    await act(() => flush());
    expect(calls(client, "chat.get").length).toBe(reads);
  });

  it("opens a chat whose model is gone quietly, without a tab for the model", async () => {
    const { panel, user, client, store } = await renderChats([seed(1, { models: [GONE] })]);
    await user.click(within(panel).getByRole("button", { name: "Chats" }));
    await user.click(within(row(panel, "Chat 1")).getByRole("button", { name: /Chat 1/ }));
    await act(() => flush(10));
    expect(calls(client, "asset.open")).toContainEqual({ path: GONE_PATH });
    expect(within(panel).getByRole("button", { name: "Rename Chat 1" })).toBeTruthy();
    expect(store.state.get().toast).toBeNull();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      expect.stringContaining("StoneResonator"),
    ]);
  });

  it("searches chats by name and model once the list is long, marks what it found, and clears with the cross", async () => {
    const chats = Array.from({ length: 34 }, (_, index) => seed(index + 1));
    chats[4] = seed(5, { title: "Beetle walk cycle" });
    chats[20] = seed(21, { models: [GONE] });
    const { panel, user, timers, client } = await renderChats(chats);
    await user.click(within(panel).getByRole("button", { name: "Chats" }));
    await user.type(within(panel).getByRole("textbox", { name: "Search chats" }), "beetle");
    expect(rows(panel).map((text) => text?.slice(0, 7))).toEqual(["Beetle ", "Chat 21"]);
    expect(calls(client, "chat.list").filter((input) => JSON.stringify(input).includes("beetle"))).toEqual([]);
    act(() => timers.advance(SEARCH_DELAY_MS));
    await act(() => flush());
    expect(calls(client, "chat.list")).toContainEqual({ search: "beetle" });
    expect(rows(panel).map((text) => text?.slice(0, 7))).toEqual(["Beetle ", "Chat 21"]);
    expect(
      within(panel)
        .getAllByText(/beetle/i, { selector: ".chat-match" })
        .map((match) => match.textContent),
    ).toEqual(["Beetle", "Beetle"]);

    await user.click(within(panel).getByRole("button", { name: "Clear search" }));
    expect(rows(panel)).toHaveLength(30);
    expect(document.activeElement).toBe(within(panel).getByRole("textbox", { name: "Search chats" }));
  });

  it("deletes a chat with Undo for a few seconds, from its trash button or its menu", async () => {
    const { panel, user, client, timers } = await renderChats([seed(1), seed(2)]);
    await user.click(within(panel).getByRole("button", { name: "Chats" }));
    await user.click(within(row(panel, "Chat 1")).getByRole("button", { name: "Delete chat" }));
    expect(within(panel).getByText("Chat deleted")).toBeTruthy();
    await user.click(within(panel).getByRole("button", { name: "Undo" }));
    await act(() => flush());
    expect(rows(panel).map((text) => text?.slice(0, 6))).toEqual(["Chat 1", "Chat 2"]);
    expect(calls(client, "chat.delete")).toEqual([{ chatId: seed(1).id }]);
    expect(calls(client, "chat.restore")).toEqual([{ chatId: seed(1).id }]);

    fireEvent.contextMenu(row(panel, "Chat 2"));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    expect(rows(panel)).toEqual([expect.stringContaining("Chat 1"), expect.stringContaining("Chat deleted")]);
    act(() => timers.advance(UNDO_MS));
    await act(() => flush());
    expect(rows(panel)).toEqual([expect.stringContaining("Chat 1")]);
    expect(calls(client, "chat.restore")).toHaveLength(1);
  });

  it("starts a new chat when the open chat is deleted, and stays on the list", async () => {
    const { panel, user, store, timers } = await renderChats([seed(1), seed(2)]);
    await user.click(within(panel).getByRole("button", { name: "Chats" }));
    await user.click(within(row(panel, "Chat 1")).getByRole("button", { name: /Chat 1/ }));
    await user.click(within(panel).getByRole("button", { name: "Chats" }));
    await user.click(within(row(panel, "Chat 1")).getByRole("button", { name: "Delete chat" }));
    act(() => timers.advance(UNDO_MS));
    await act(() => flush());
    expect(store.state.get().chat).toMatchObject({ list: true });
    expect(store.state.get().chat.id).not.toBe(seed(1).id);
    await user.click(within(panel).getByRole("button", { name: /Chat 2/ }));
    await user.click(within(panel).getByRole("button", { name: "Chats" }));
    expect(rows(panel)).toEqual([expect.stringContaining("Chat 2")]);
  });

  it("renames a chat from its menu and from its title, and keeps a name on Escape", async () => {
    const { panel, user, client } = await renderChats([seed(1)]);
    await user.click(within(panel).getByRole("button", { name: "Chats" }));
    fireEvent.contextMenu(row(panel, "Chat 1"));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const field = within(panel).getByRole("textbox", { name: "Chat name" }) as HTMLInputElement;
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("Chat 1");
    await user.keyboard("Arms pass{Enter}");
    await act(() => flush());
    expect(calls(client, "chat.rename")).toEqual([{ chatId: seed(1).id, title: "Arms pass" }]);
    expect(rows(panel)).toEqual([expect.stringContaining("Arms pass")]);

    await user.click(within(panel).getByRole("button", { name: /Arms pass/ }));
    await user.click(within(panel).getByRole("button", { name: "Rename Arms pass" }));
    await user.keyboard("Ignored{Escape}");
    await user.click(within(panel).getByRole("button", { name: "Rename Arms pass" }));
    await user.keyboard("Longer arms{Enter}");
    await act(() => flush());
    expect(within(panel).getByRole("button", { name: "Rename Longer arms" })).toBeTruthy();
    expect(calls(client, "chat.rename")).toHaveLength(2);
  });

  it("opens the rename field with the name typed before the window restarted", async () => {
    const { panel, user, client, store } = await renderChats([seed(1)]);
    act(() => store.restoreChat({ chat: seed(1).id, renaming: { chatId: seed(1).id, name: "Half a na" } }));
    await act(() => flush());
    const field = within(panel).getByRole("textbox", { name: "Chat name" }) as HTMLInputElement;
    expect(field.value).toBe("Half a na");
    expect(document.activeElement).toBe(field);
    await user.keyboard("{End}me{Enter}");
    await act(() => flush());
    expect(calls(client, "chat.rename")).toEqual([{ chatId: seed(1).id, title: "Half a name" }]);
  });

  it("starts a new chat from the list, and stays on it while it is empty", async () => {
    const { panel, user, store } = await renderChats([seed(1)]);
    await user.click(within(panel).getByRole("button", { name: "Chats" }));
    await user.click(within(panel).getByRole("button", { name: "New chat" }));
    const id = store.state.get().chat.id;
    expect(store.state.get().chat.list).toBe(false);
    expect(within(panel).getByText("New chat", { selector: ".chat-title" })).toBeTruthy();
    await user.click(within(panel).getByRole("button", { name: "New chat" }));
    expect(store.state.get().chat.id).toBe(id);
  });
});

describe("a chat across models", () => {
  const STONE_KEY = "asset_01kc0000000000000000000001";
  const BEETLE_PATH = "/work/samples/Beetle.fbx";
  const STONE = { asset: STONE_KEY, name: "StoneResonator.fbx", path: STONE_RESONATOR_PATH };
  const BEETLE = { asset: "asset_01kc0000000000000000000002", name: "Beetle.fbx", path: BEETLE_PATH };
  const CHAT_ID = "chat_01kc0000000000000000000007";

  /** A chat on the Stone Resonator: a model line, a message that carried two of its comments, and a reply. */
  function stoneChat(overrides: Partial<FakeChatSeed> = {}): FakeChatSeed {
    return {
      id: CHAT_ID,
      title: "Stone pass",
      preview: "Fix these",
      models: [STONE],
      updatedAt: NOW.getTime() - 60_000,
      items: [
        { kind: "model", id: "m1", asset: STONE_KEY, name: "StoneResonator.fbx" },
        {
          kind: "user",
          id: "u1",
          text: "Fix these",
          comments: ["c4", "c5"],
          round: 3,
          delivery: "turn",
          asset: STONE_KEY,
        },
        { kind: "agent", id: "a1", text: "Fixed both." },
      ],
      ...overrides,
    };
  }

  async function renderChat(chats: FakeChatSeed[] = [stoneChat()]) {
    const context = await renderStone({ agents: [CODEX], settings: CONNECTED, chats });
    const panel = await screen.findByRole("complementary", { name: "Agent chat" });
    await act(async () => {
      context.store.openChat(CHAT_ID);
      await flush();
    });
    return { ...context, panel, user: userEvent.setup() };
  }

  const lines = (panel: HTMLElement) => [...panel.querySelectorAll(".cm-model")].map((line) => line.textContent ?? "");

  /** How many queued comments the box to write in shows, to go with the next message. */
  function draftsIn(panel: HTMLElement): number {
    const list = within(panel).queryByRole("list", { name: "Comments to send" });
    return list ? within(list).queryAllByRole("button", { name: /^Comment \d/ }).length : 0;
  }

  async function openBeetle(context: Awaited<ReturnType<typeof renderChat>>) {
    await act(async () => {
      await context.client.execute("asset.open", { path: BEETLE_PATH });
      await flush();
    });
  }

  /** Every list of model lines the conversation showed, as the DOM changed, from now on. */
  function watchLines(panel: HTMLElement): string[][] {
    const seen: string[][] = [];
    const observer = new MutationObserver(() => seen.push(lines(panel)));
    observer.observe(panel, { childList: true, subtree: true, attributes: true });
    return seen;
  }

  it("marks where the chat moved on to a model, and the model on screen as soon as it is another", async () => {
    const context = await renderChat();
    const { panel, user, store } = context;
    expect(lines(panel)).toEqual(["StoneResonator.fbx"]);
    await openBeetle(context);
    expect(lines(panel)).toEqual(["StoneResonator.fbx", "Beetle.fbx"]);
    const conversation = within(panel).getByRole("list", { name: "Conversation" });
    expect(conversation.lastElementChild?.textContent).toBe("Beetle.fbx");
    await user.click(screen.getByRole("tab", { name: /StoneResonator/ }));
    expect(lines(panel)).toEqual(["StoneResonator.fbx"]);
    await user.click(screen.getByRole("tab", { name: /Beetle/ }));
    expect(lines(panel)).toEqual(["StoneResonator.fbx", "Beetle.fbx"]);
    act(() => store.openNewTab());
    expect(lines(panel)).toEqual(["StoneResonator.fbx"]);
  });

  it("keeps one line for the model through a send, as the message goes and once the core shows it", async () => {
    const context = await renderChat();
    const { panel, user, client } = context;
    await openBeetle(context);
    const sends = holdCommand(client, "chat.send");
    const seen = watchLines(panel);
    await user.type(within(panel).getByRole("textbox", { name: "Message to Codex" }), "Same stone here{Enter}");
    expect(lines(panel)).toEqual(["StoneResonator.fbx", "Beetle.fbx"]);
    const conversation = within(panel).getByRole("list", { name: "Conversation" });
    expect([...conversation.children].slice(-2).map((item) => item.textContent)).toEqual([
      "Beetle.fbx",
      "Same stone here",
    ]);
    await act(async () => {
      sends[0]?.release();
      await flush();
    });
    expect(lines(panel)).toEqual(["StoneResonator.fbx", "Beetle.fbx"]);
    expect(seen.length).toBeGreaterThan(0);
    for (const shown of seen) expect(shown).toEqual(["StoneResonator.fbx", "Beetle.fbx"]);
    const items = context.store.currentChat().state.get().chat?.items ?? [];
    expect(items.filter((item) => item.kind === "model").map((item) => item.id)).toEqual(["m1", expect.any(String)]);

    await user.click(screen.getByRole("tab", { name: /StoneResonator/ }));
    expect(lines(panel)).toEqual(["StoneResonator.fbx", "Beetle.fbx", "StoneResonator.fbx"]);
  });

  it("keeps one line when the core shows the model line before the message", async () => {
    const context = await renderChat([stoneChat({ models: [STONE, BEETLE] })]);
    const { panel, user, client, store } = context;
    await openBeetle(context);
    const sends = holdCommand(client, "chat.send");
    await user.type(within(panel).getByRole("textbox", { name: "Message to Codex" }), "Same stone here{Enter}");
    const outgoing = store.currentChat().state.get().outgoing?.item;
    if (!outgoing) throw new Error("The message isn't on its way.");
    const seen = watchLines(panel);
    await act(async () => {
      client.simulateChat(CHAT_ID, [
        { type: "item", item: { kind: "model", id: "m2", asset: BEETLE.asset, name: BEETLE.name } },
      ]);
      await flush();
    });
    expect(lines(panel)).toEqual(["StoneResonator.fbx", "Beetle.fbx"]);
    await act(async () => {
      client.simulateChat(CHAT_ID, [{ type: "item", item: outgoing }]);
      await flush();
    });
    expect(lines(panel)).toEqual(["StoneResonator.fbx", "Beetle.fbx"]);
    await act(async () => {
      sends[0]?.release();
      await flush();
    });
    expect(seen.length).toBeGreaterThan(0);
    for (const shown of seen) expect(shown).toEqual(["StoneResonator.fbx", "Beetle.fbx"]);
  });

  it("keeps the working line through a send, as the core shows the message a moment before its turn starts", async () => {
    const context = await renderChat();
    const { panel, user } = context;
    await openBeetle(context);
    const working: boolean[] = [];
    const observer = new MutationObserver(() => working.push(panel.querySelector(".chat-working") !== null));
    observer.observe(panel, { childList: true, subtree: true, attributes: true });
    await user.type(within(panel).getByRole("textbox", { name: "Message to Codex" }), "Same stone here{Enter}");
    await act(() => flush(12));
    observer.disconnect();
    const since = working.indexOf(true);
    expect(since).toBeGreaterThanOrEqual(0);
    expect(working.slice(since).every(Boolean)).toBe(true);
    expect(within(panel).getByText("Same stone here")).toBeTruthy();
  });

  /** The model lines and the person's messages, in the order the conversation shows them. */
  const story = (panel: HTMLElement) =>
    [...panel.querySelectorAll(".cm-model, .cm-user > p")].map((item) => item.textContent ?? "");

  /** A chat after the person's message on the Beetle failed to send, with the Stone Resonator on screen again. */
  async function afterFailure() {
    const context = await renderChat();
    const { panel, user, client } = context;
    await openBeetle(context);
    client.refuseNextTurn("Usage limit reached.");
    await user.type(within(panel).getByRole("textbox", { name: "Message to Codex" }), "Two{Enter}");
    await act(() => flush());
    expect(within(panel).getByText("Two").closest(".cm-user")?.classList.contains("is-failed")).toBe(true);
    expect(lines(panel)).toEqual(["StoneResonator.fbx", "Beetle.fbx"]);
    await user.click(screen.getByRole("tab", { name: /StoneResonator/ }));
    return context;
  }

  it("shows a message on the model before one that failed under a line of its own model, from the moment it can go", async () => {
    const context = await afterFailure();
    const { panel, user, store } = context;
    expect(story(panel)).toEqual(["StoneResonator.fbx", "Fix these", "Beetle.fbx", "Two", "StoneResonator.fbx"]);
    const seen = watchLines(panel);
    await user.type(within(panel).getByRole("textbox", { name: "Message to Codex" }), "Three{Enter}");
    await act(() => flush());
    expect(seen.length).toBeGreaterThan(0);
    for (const shown of seen) expect(shown).toEqual(["StoneResonator.fbx", "Beetle.fbx", "StoneResonator.fbx"]);
    expect(story(panel)).toEqual([
      "StoneResonator.fbx",
      "Fix these",
      "Beetle.fbx",
      "Two",
      "StoneResonator.fbx",
      "Three",
    ]);
    const items = store.currentChat().state.get().chat?.items ?? [];
    expect(items.filter((item) => item.kind === "model").map((item) => item.name)).toEqual([
      "StoneResonator.fbx",
      "Beetle.fbx",
      "StoneResonator.fbx",
    ]);
  });

  it("shows one line for the model again once the failed message between two of its lines is removed", async () => {
    const context = await afterFailure();
    const { panel, user, client, store } = context;
    await user.type(within(panel).getByRole("textbox", { name: "Message to Codex" }), "Three{Enter}");
    await act(() => flush());
    const failed = store
      .currentChat()
      .state.get()
      .chat?.items.find((item) => item.kind === "user" && item.text === "Two");
    if (!failed) throw new Error("The failed message isn't in the chat.");
    await act(async () => {
      await client.execute("chat.unqueue", { chatId: CHAT_ID, id: failed.id });
      await flush();
    });
    expect(story(panel)).toEqual(["StoneResonator.fbx", "Fix these", "Three"]);
    expect(
      store
        .currentChat()
        .state.get()
        .chat?.items.filter((item) => item.kind === "model"),
    ).toHaveLength(2);
  });

  it("moves a failed message sent again last with its line, and shows one line for the model before it", async () => {
    const context = await afterFailure();
    const { panel, user, client } = context;
    await user.type(within(panel).getByRole("textbox", { name: "Message to Codex" }), "Three{Enter}");
    await act(() => flush());
    await act(async () => {
      client.simulateChat(CHAT_ID, [{ type: "state", ...WORKING, status: "idle", startedAt: null }]);
      await flush();
    });
    await user.click(within(panel).getByRole("button", { name: "Retry" }));
    await act(() => flush(12));
    expect(story(panel)).toEqual([
      "StoneResonator.fbx",
      "Fix these",
      "Three",
      "Beetle.fbx",
      "Two",
      "StoneResonator.fbx",
    ]);
    expect(within(panel).getByText("Two").closest(".cm-user")?.classList.contains("is-failed")).toBe(false);
    await user.click(screen.getByRole("tab", { name: /Beetle/ }));
    expect(story(panel)).toEqual(["StoneResonator.fbx", "Fix these", "Three", "Beetle.fbx", "Two"]);
  });

  it("shows no line under a failed message's line on the same model, nor for a message that gets one there", async () => {
    const context = await renderChat();
    const { panel, user, client, store } = context;
    const field = () => within(panel).getByRole("textbox", { name: "Message to Codex" });
    await openBeetle(context);
    client.refuseNextTurn("Usage limit reached.");
    await user.type(field(), "Two{Enter}");
    await act(() => flush());
    expect(lines(panel)).toEqual(["StoneResonator.fbx", "Beetle.fbx"]);

    const seen = watchLines(panel);
    await user.type(field(), "Three{Enter}");
    await act(() => flush());
    expect(seen.length).toBeGreaterThan(0);
    for (const shown of seen) expect(shown).toEqual(["StoneResonator.fbx", "Beetle.fbx"]);
    expect(story(panel)).toEqual(["StoneResonator.fbx", "Fix these", "Beetle.fbx", "Two", "Three"]);
    const items = store.currentChat().state.get().chat?.items ?? [];
    expect(items.filter((item) => item.kind === "model")).toHaveLength(3);

    const failed = items.find((item) => item.kind === "user" && item.text === "Two");
    await act(async () => {
      await client.execute("chat.unqueue", { chatId: CHAT_ID, id: failed?.id ?? "" });
      await flush();
    });
    expect(story(panel)).toEqual(["StoneResonator.fbx", "Fix these", "Beetle.fbx", "Three"]);
    await user.click(screen.getByRole("tab", { name: /StoneResonator/ }));
    expect(lines(panel)).toEqual(["StoneResonator.fbx", "Beetle.fbx", "StoneResonator.fbx"]);
  });

  it("shows no line on the model of the line before it in a chat that has one, also after a folded turn", async () => {
    const [m1, u1, a1] = stoneChat().items ?? [];
    if (!m1 || !u1 || !a1) throw new Error("The chat has no conversation.");
    const items: ChatItem[] = [
      m1,
      u1,
      { kind: "step", id: "s1", tool: "edit", title: "Edited Hero.py", state: "done" },
      a1,
      { kind: "turn", id: "t1", outcome: "completed", durationMs: 4_000 },
      { kind: "model", id: "u2:model", asset: STONE_KEY, name: "StoneResonator.fbx" },
      { kind: "user", id: "u2", text: "And the other foot", comments: [], delivery: "turn", asset: STONE_KEY },
    ];
    const { panel } = await renderChat([stoneChat({ items })]);
    expect(within(panel).getByRole("button", { name: "1 step" })).toBeTruthy();
    expect(within(panel).getByText("Worked for 4s")).toBeTruthy();
    expect(story(panel)).toEqual(["StoneResonator.fbx", "Fix these", "And the other foot"]);
  });

  it("shows no line for a renamed model the chat is on, and names it anew in the list", async () => {
    const { panel, user, client, session } = await renderChat();
    const seen = watchLines(panel);
    const renamed = STONE_RESONATOR_PATH.replace("StoneResonator.fbx", "Resonator.fbx");
    await act(async () => {
      client.simulateRename(session.assetId, renamed);
      await flush();
    });
    expect(lines(panel)).toEqual(["StoneResonator.fbx"]);
    for (const shown of seen) expect(shown).toEqual(["StoneResonator.fbx"]);
    await user.click(within(panel).getByRole("button", { name: "Chats" }));
    expect(within(panel).getByRole("list", { name: "Chats" }).textContent).toContain("Resonator.fbx");
    expect(within(panel).getByRole("list", { name: "Chats" }).textContent).not.toContain("StoneResonator.fbx");
  });

  it("shows a message's comments from the model it was about, which a click brings forward, or their count", async () => {
    const context = await renderChat();
    const { panel, user, store, client, session } = context;
    await openBeetle(context);
    const message = within(panel).getByText("Fix these").closest(".cm-user") as HTMLElement;
    const chip = within(message).getByRole("button", { name: "Comment 1: Left foot slides during Walk, frames 20–28" });
    await user.click(chip);
    expect(store.state.get().active).toBe(session.assetId);
    expect(session.state.get().selection).toBe("c4");

    await act(async () => {
      await store.closeTab(session.assetId);
      await flush();
    });
    const count = within(panel).getByRole("button", { name: "2 comments" });
    expect(count.getAttribute("title")).toBe("Open StoneResonator.fbx");
    await user.click(count);
    await act(() => flush(10));
    expect(client.calls.filter((call) => call.name === "asset.open").at(-1)?.input).toEqual({
      path: STONE_RESONATOR_PATH,
    });
    const reopened = within(panel).getByText("Fix these").closest(".cm-user") as HTMLElement;
    expect(within(reopened).getAllByRole("button", { name: /^Comment \d/ })).toHaveLength(2);
  });

  it("lets a queued message take only its own model's queued comments, and counts those on it", async () => {
    const context = await renderChat([stoneChat({ status: "working" })]);
    const { panel, user, store } = context;
    const drafts = () => draftsIn(panel);
    const queued = () =>
      within(panel)
        .getAllByRole("listitem")
        .filter((item) => item.classList.contains("chat-queued"))
        .map((item) => item.textContent);
    const field = () => within(panel).getByRole("textbox", { name: "Message to Codex" });
    expect(drafts()).toBe(3);
    await openBeetle(context);
    await user.type(field(), "Then the beetle{Shift>}{Control>}{Enter}{/Control}{/Shift}");
    await act(() => flush());
    expect(store.currentChat().state.get().chat?.queue).toHaveLength(1);
    await user.click(screen.getByRole("tab", { name: /StoneResonator/ }));
    expect(drafts()).toBe(3);
    expect(queued()).toEqual(["Then the beetle"]);

    await user.type(field(), "And the stone{Shift>}{Control>}{Enter}{/Control}{/Shift}");
    await act(() => flush());
    expect(drafts()).toBe(0);
    expect(queued()).toEqual(["Then the beetle", "And the stone · 3 comments"]);
    await user.click(screen.getByRole("tab", { name: /Beetle/ }));
    expect(queued()).toEqual(["Then the beetle", "And the stone · 3 comments"]);
  });

  it("keeps the queued comments in the box while the only queued message names no model", async () => {
    const { panel, client } = await renderChat([stoneChat({ status: "working" })]);
    await act(async () => {
      client.simulateChat(CHAT_ID, [{ type: "state", ...WORKING, queue: [{ id: "q1", text: "Later" }] }]);
      await flush();
    });
    expect(draftsIn(panel)).toBe(3);
    expect(within(panel).getByRole("list", { name: "Queued messages" }).textContent).toBe("Later");
  });

  it("takes the model a relink handed the chat's key over to as the chat's own, whatever its older lines say", async () => {
    const before = "asset_01kc0000000000000000000099";
    const handedOver = stoneChat({
      items: (stoneChat().items ?? []).map((item) =>
        item.kind === "model" || item.kind === "user" ? { ...item, asset: before } : item,
      ),
    });
    const elsewhere: FakeChatSeed = {
      id: "chat_01kc0000000000000000000010",
      title: "Triangle budget",
      preview: "How many triangles?",
      models: [],
      updatedAt: NOW.getTime() - 120_000,
      items: [{ kind: "user", id: "u9", text: "How many triangles?", comments: [], delivery: "turn" }],
    };
    const { panel, store, session } = await renderChat([handedOver, elsewhere]);
    expect(lines(panel)).toEqual(["StoneResonator.fbx"]);
    const message = within(panel).getByText("Fix these").closest(".cm-user") as HTMLElement;
    expect(within(message).getAllByRole("button", { name: /^Comment \d/ })).toHaveLength(2);
    act(() => store.openNewTab());
    expect(lines(panel)).toEqual(["StoneResonator.fbx"]);
    await act(async () => {
      store.openChat(elsewhere.id);
      await flush();
    });
    await act(async () => {
      store.openChat(CHAT_ID);
      await flush();
    });
    expect(store.state.get().active).toBe(session.assetId);
    expect(lines(panel)).toEqual(["StoneResonator.fbx"]);
  });

  it("gives the count of comments a message carried on a model the chat can't find, in plain words", async () => {
    const lost = { ...stoneChat(), models: [] };
    const items = (lost.items ?? []).map((item) => (item.kind === "user" ? { ...item, asset: "asset_lost" } : item));
    const { panel } = await renderChat([{ ...lost, items }]);
    const message = within(panel).getByText("Fix these").closest(".cm-user") as HTMLElement;
    expect(within(message).getByText("2 comments").tagName).toBe("SPAN");
    expect(within(message).queryByRole("button")).toBeNull();
  });

  it("chats on a tab without a model: no comments go, no line marks a model, and the message names none", async () => {
    const { panel, user, client, store } = await renderChat();
    act(() => store.openNewTab());
    expect(lines(panel)).toEqual(["StoneResonator.fbx"]);
    expect(within(panel).queryByText("Open a model to chat about it.")).toBeNull();
    expect(within(panel).queryByRole("list", { name: "Comments to send" })).toBeNull();
    const field = within(panel).getByRole("textbox", { name: "Message to Codex" });
    expect(field.getAttribute("placeholder")).toBe("Ask Codex to make changes");
    await user.type(field, "Which models did we change?{Enter}");
    await act(() => flush());
    const send = client.calls.filter((call) => call.name === "chat.send").at(-1)?.input;
    expect(send).toMatchObject({ chatId: CHAT_ID, assetId: null, text: "Which models did we change?" });
    expect(lines(panel)).toEqual(["StoneResonator.fbx"]);
    expect(within(panel).getByText("Which models did we change?")).toBeTruthy();
    await user.click(within(panel).getByRole("button", { name: "Comment history" }));
    expect(within(panel).getByText("Changes to the model show here.")).toBeTruthy();
  });

  /** A chat on the Beetle, which is not open. */
  function beetleChat(): FakeChatSeed {
    return stoneChat({
      models: [BEETLE],
      items: [
        { kind: "model", id: "m1", asset: BEETLE.asset, name: "Beetle.fbx" },
        { kind: "user", id: "u1", text: "Shorter legs", comments: [], delivery: "turn", asset: BEETLE.asset },
      ],
    });
  }

  it("shows no line for the model on screen and holds Send while the chat's own model opens in a tab", async () => {
    const { store, client } = await renderStone({ agents: [CODEX], settings: CONNECTED, chats: [beetleChat()] });
    const panel = await screen.findByRole("complementary", { name: "Agent chat" });
    await act(() => flush());
    const opens = holdCommand(client, "asset.open");
    const seen = watchLines(panel);
    act(() => store.openChat(CHAT_ID));
    await act(() => flush());
    expect(store.bringing.get().chatId).toBe(CHAT_ID);
    expect(lines(panel)).toEqual(["Beetle.fbx"]);
    const user = userEvent.setup();
    await user.type(within(panel).getByRole("textbox", { name: "Message to Codex" }), "Shorter{Enter}");
    expect(within(panel).getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);
    expect(client.calls.filter((call) => call.name === "chat.send")).toEqual([]);
    await act(async () => {
      opens[0]?.release();
      await flush();
    });
    expect(store.activeSession()?.state.get().summary.path).toBe(BEETLE_PATH);
    expect(lines(panel)).toEqual(["Beetle.fbx"]);
    expect(within(panel).getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(false);
    expect(seen.length).toBeGreaterThan(0);
    for (const shown of seen) expect(shown).not.toContain("StoneResonator.fbx");
  });

  it("leaves the tab of the chat the person went on to as another chat's model opens behind it", async () => {
    const onStone = { ...stoneChat(), id: "chat_01kc0000000000000000000009" };
    const { store, client, session } = await renderStone({
      agents: [CODEX],
      settings: CONNECTED,
      chats: [beetleChat(), onStone],
    });
    const panel = await screen.findByRole("complementary", { name: "Agent chat" });
    await act(() => flush());
    const opens = holdCommand(client, "asset.open");
    act(() => store.openChat(CHAT_ID));
    await act(() => flush());
    act(() => store.openChat(onStone.id));
    await act(() => flush());
    const user = userEvent.setup();
    await user.type(within(panel).getByRole("textbox", { name: "Message to Codex" }), "Rounder");
    await act(async () => {
      opens[0]?.release();
      await flush(10);
    });
    expect(store.state.get().chat.id).toBe(onStone.id);
    expect(store.state.get().active).toBe(session.assetId);
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      expect.stringContaining("StoneResonator"),
      expect.stringContaining("Beetle"),
    ]);
    expect(lines(panel)).toEqual(["StoneResonator.fbx"]);
    await user.click(within(panel).getByRole("button", { name: "Send" }));
    await act(() => flush());
    expect(client.calls.filter((call) => call.name === "chat.send").at(-1)?.input).toMatchObject({
      chatId: onStone.id,
      assetId: session.assetId,
      text: "Rounder",
    });
  });

  it("opens a chat's model in place of a tab without one", async () => {
    const { store } = await renderStone({ agents: [CODEX], settings: CONNECTED, chats: [beetleChat()] });
    const panel = await screen.findByRole("complementary", { name: "Agent chat" });
    await act(() => flush());
    act(() => store.openNewTab());
    await act(async () => {
      store.openChat(CHAT_ID);
      await flush();
    });
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      expect.stringContaining("StoneResonator"),
      expect.stringContaining("Beetle"),
    ]);
    expect(store.activeSession()?.state.get().summary.path).toBe(BEETLE_PATH);
    expect(lines(panel)).toEqual(["Beetle.fbx"]);
  });

  it("names the model on screen in a new chat, which its first message will be about", async () => {
    const { store } = await renderStone({ agents: [CODEX], settings: CONNECTED });
    const panel = await screen.findByRole("complementary", { name: "Agent chat" });
    await act(() => flush());
    expect(lines(panel)).toEqual(["StoneResonator.fbx"]);
    expect(
      within(panel).getByText("Codex sees the model you have open and the comments you send with a message."),
    ).toBeTruthy();
    act(() => store.openNewTab());
    expect(lines(panel)).toEqual([]);
    expect(within(panel).getByText("Ask Codex anything, or open a model to send it comments.")).toBeTruthy();
  });
});
