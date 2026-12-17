import { ipcMain } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { channels } from "../shared/ipc";
import { WindowManager } from "./windows";

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    ipcMain: Object.assign(new EventEmitter(), { handle: vi.fn() }),
    BrowserWindow: class extends EventEmitter {
      webContents = Object.assign(new EventEmitter(), { id: 1, send: vi.fn(), isDestroyed: () => false });
      loadURL = async () => {};
      isDestroyed = () => false;
      reload = vi.fn();
      getNormalBounds = () => ({ x: 0, y: 0, width: 900, height: 600 });
      isMaximized = () => false;
    },
  };
});

afterEach(() => {
  ipcMain.removeAllListeners();
  vi.useRealTimers();
});

function tearOff() {
  const rendererUrl = "arcue://app/index.html";
  const log = { info: vi.fn(), error: vi.fn() };
  const manager = new WindowManager({
    core: { requestPort: vi.fn() },
    log,
    preload: "preload.cjs",
    icon: "app.png",
    rendererUrl,
    devServer: null,
    onSessionChange: vi.fn(),
    updateState: () => ({ status: "none" }),
    onUpdateAction: vi.fn(),
  });
  const entry = manager.create({ adopt: "a1" });
  if (!entry) throw new Error("Missing window");
  const event = { sender: entry.contents, senderFrame: { url: rendererUrl, parent: null } };
  const send = (channel: string, value?: unknown) => ipcMain.emit(channel, event, value);
  return { manager, entry, send, log };
}

describe("closing a window", () => {
  it("keeps a torn-off tab when quitting before the new window reports ready", async () => {
    const { manager, entry, send } = tearOff();
    send(channels.connectCore);
    manager.notify({ message: "Later", kind: "info" });
    expect(entry.contents.send).not.toHaveBeenCalled();
    const quitting = manager.prepareQuit();
    expect(entry.contents.send).toHaveBeenCalledWith(channels.closeRequest);
    send(channels.windowReady);
    expect(entry.contents.send).toHaveBeenCalledTimes(1);
    const tabs = { tabs: [{ path: "/game/beetle.fbx", view: null }], active: 0 };
    send(channels.closeReady, tabs);
    await quitting;
    expect(manager.session().windows[0]?.tabs).toEqual(tabs);
  });

  it("keeps listening after a core restart", async () => {
    const { manager, entry, send } = tearOff();
    send(channels.connectCore);
    send(channels.windowReady);
    manager.coreLost();
    send(channels.connectCore);
    manager.notify({ message: "Restarted", kind: "info" });
    expect(entry.contents.send).toHaveBeenCalledWith(
      channels.notice,
      expect.objectContaining({ message: "Restarted" }),
    );
    const quitting = manager.prepareQuit();
    expect(entry.contents.send).toHaveBeenCalledWith(channels.closeRequest);
    send(channels.closeReady, { tabs: [], active: null });
    await quitting;
  });

  it.each(["starting", "reloading", "crashed", "destroyed"])(
    "skips a %s page without a close listener",
    async (state) => {
      const { manager, entry, send } = tearOff();
      if (state !== "starting") send(channels.connectCore);
      if (state === "reloading") entry.contents.emit("did-start-loading");
      if (state === "crashed") {
        entry.contents.emit("render-process-gone", {}, { reason: "crashed" });
        expect(entry.window.reload).toHaveBeenCalledOnce();
      }
      if (state === "destroyed") vi.spyOn(entry.contents, "isDestroyed").mockReturnValue(true);
      await manager.prepareQuit();
      expect(entry.contents.send).not.toHaveBeenCalledWith(channels.closeRequest);
    },
  );

  it("gives a connecting renderer the same bounded wait as a ready window", async () => {
    vi.useFakeTimers();
    const { manager, send, log } = tearOff();
    send(channels.connectCore);
    const quitting = manager.prepareQuit();
    vi.advanceTimersByTime(4999);
    expect(log.error).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await quitting;
    expect(log.error).toHaveBeenCalledWith("A window did not close its assets in time");
  });
});

describe("blenderDialog", () => {
  it("looks for Blender's app on macOS, its program on Windows and any file on Linux", async () => {
    const { blenderDialog } = await import("./windows");
    expect(blenderDialog("darwin")).toMatchObject({ defaultPath: "/Applications", filters: [{ extensions: ["app"] }] });
    expect(blenderDialog("win32")).toMatchObject({ filters: [{ extensions: ["exe"] }] });
    expect(blenderDialog("linux").filters).toBeUndefined();
  });
});
