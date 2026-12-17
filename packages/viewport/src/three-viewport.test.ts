// @vitest-environment jsdom
import type { PaneTree } from "@arcue/protocol";
import { DEFAULT_GHOSTS } from "@arcue/protocol";
import type {
  CameraAnchor,
  RegionAnchor,
  SceneDescription,
  Material as SceneMaterial,
  SurfaceAnchor,
} from "@arcue/scene";
import { defaultPartView, diffScenes } from "@arcue/scene";
import { stripScene } from "@arcue/scene/testing";
import { type Material, Mesh, type Object3D, Points } from "three";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { regionAnchor } from "./math/regions";
import { cameraSide } from "./math/view-side";
import { layoutOf, layoutTree, paneSplits } from "./pane-tree";
import { Model } from "./render/model";
import { ThreeViewport } from "./three-viewport";
import type { CommentOverlay, ViewportEvents } from "./viewport";

const fake = vi.hoisted(() => {
  interface Sample {
    mesh: number;
    triangle: number;
    depth: number;
  }
  const pixels = (sample: Sample) => ({ at: () => sample });
  const state = {
    /** What the ID pass shows under every pixel. A read describes it as it was when the read began. */
    sample: { mesh: 0, triangle: 0, depth: 1 } as Sample,
    deferReads: false,
    pendingReads: [] as (() => void)[],
    failNextRender: false,
    renderer: {
      domElement: { height: 300 },
      capabilities: { getMaxAnisotropy: () => 1 },
      ratio: 1,
      width: 1,
      height: 1,
      getPixelRatio: () => state.renderer.ratio,
      setPixelRatio: (ratio: number) => {
        state.renderer.ratio = ratio;
      },
      getSize: <Out extends { set(x: number, y: number): Out }>(out: Out) =>
        out.set(state.renderer.width, state.renderer.height),
      setSize: (width: number, height: number) => {
        state.renderer.width = width;
        state.renderer.height = height;
      },
      setDrawingBufferSize: (width: number, height: number, ratio: number) => {
        state.renderer.width = width;
        state.renderer.height = height;
        state.renderer.ratio = ratio;
      },
      getViewport: <Out extends { set(x: number, y: number, width: number, height: number): Out }>(out: Out) =>
        out.set(0, 0, state.renderer.width, state.renderer.height),
      getRenderTarget: () => null,
      setRenderTarget: () => {},
      shadowMap: { autoUpdate: true },
      /** The viewport of each draw, while the view is split. */
      viewports: [] as [number, number, number, number][],
      setViewport: (x: number, y: number, width: number, height: number) => {
        state.renderer.viewports.push([x, y, width, height]);
      },
      setScissor: () => {},
      setScissorTest: () => {},
      render: () => {
        if (!state.failNextRender) return;
        state.failNextRender = false;
        throw new Error("The GPU went away.");
      },
      dispose: () => {},
      forceContextLoss: () => {},
    },
    IdPass: class {
      setSize(): void {}
      invalidate(): void {}
      render(): void {}
      dispose(): void {}
      read() {
        return pixels(state.sample);
      }
      readAsync() {
        const result = pixels(state.sample);
        if (!state.deferReads) return Promise.resolve(result);
        return new Promise((resolve) => state.pendingReads.push(() => resolve(result)));
      }
    },
  };
  return state;
});

vi.mock("./render/id-pass", () => ({ IdPass: fake.IdPass }));

vi.mock("./render/stage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./render/stage")>();
  const { Scene } = await import("three");
  return {
    ...actual,
    createRenderer: () => fake.renderer,
    Stage: class {
      readonly scene = new Scene();
      fit(): void {}
      rebuildEnvironment(): void {}
      dispose(): void {}
    },
  };
});

const NO_HIT = { mesh: -1, triangle: -1, depth: Number.POSITIVE_INFINITY };
const BEND = "Armature|Bend";

const frames = new Map<number, FrameRequestCallback>();
let nextFrame = 1;
let container: HTMLDivElement;
let view: ThreeViewport;
let models: Model[];
let painted: ViewportEvents["regionPainted"][];
let pins: ViewportEvents["pinPlaced"][];
let hovers: (SurfaceAnchor | null)[];
let times: ViewportEvents["time"][];

beforeEach(() => {
  frames.clear();
  fake.sample = { mesh: 0, triangle: 0, depth: 1 };
  fake.deferReads = false;
  fake.pendingReads = [];
  fake.failNextRender = false;
  fake.renderer.viewports = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      disconnect(): void {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({ addEventListener: () => {}, removeEventListener: () => {} }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  for (const name of ["setPointerCapture", "releasePointerCapture"]) {
    if (!(name in Element.prototype)) Object.defineProperty(Element.prototype, name, { value: () => {} });
  }
  models = [];
  const build = Model.build;
  vi.spyOn(Model, "build").mockImplementation(async (...args) => {
    const model = await build(...args);
    models.push(model);
    return model;
  });

  container = document.createElement("div");
  Object.defineProperty(container, "clientWidth", { value: 400 });
  Object.defineProperty(container, "clientHeight", { value: 300 });
  document.body.append(container);
  view = new ThreeViewport({ container });
  painted = [];
  pins = [];
  hovers = [];
  times = [];
  view.on("regionPainted", (event) => painted.push(event));
  view.on("pinPlaced", (event) => pins.push(event));
  view.on("hover", ({ anchor }) => hovers.push(anchor));
  view.on("time", (event) => times.push(event));
});

afterEach(() => {
  view.dispose();
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Runs the animation frames requested so far, once. */
function runFrames(now = performance.now()): void {
  const due = [...frames.values()];
  frames.clear();
  for (const callback of due) callback(now);
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function resolveReads(): Promise<void> {
  for (const resolve of fake.pendingReads.splice(0)) resolve();
  await settle();
}

function paneSurface(index = 0): HTMLElement {
  const element = container.querySelectorAll<HTMLElement>(".arcue-vp-surface")[index];
  if (!element) throw new Error(`The view has no pane ${index}.`);
  return element;
}

function pin(id: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-overlay-id="${id}"]`);
  if (!element) throw new Error(`No pin for ${id}.`);
  return element;
}

function send(type: "pointerdown" | "pointermove" | "pointerup", x: number, y: number, init: PointerEventInit = {}) {
  sendTo(0, type, x, y, init);
}

function sendTo(
  pane: number,
  type: "pointerdown" | "pointermove" | "pointerup",
  x: number,
  y: number,
  init: PointerEventInit = {},
) {
  paneSurface(pane).dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      clientX: x,
      clientY: y,
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      ...init,
    }),
  );
}

function drag(init: PointerEventInit = {}): void {
  send("pointerdown", 200, 150, init);
  send("pointermove", 210, 150, init);
  send("pointermove", 220, 150, init);
  send("pointerup", 220, 150, init);
}

function hoverAt(x: number, y: number): void {
  send("pointermove", x, y, { buttons: 0 });
  runFrames();
}

/** The alpha of a triangle's tint on the shown model's mesh. */
function tintAlpha(triangle: number): number {
  const data = models.at(-1)?.meshes[0]?.tint.uniforms.regionTint.value.image.data;
  return data?.[triangle * 4 + 3] ?? -1;
}

function region(scene: SceneDescription, triangles: number[]): RegionAnchor {
  const mesh = scene.meshes[0];
  const anchor = mesh ? regionAnchor("Strip", mesh, triangles) : null;
  if (!anchor) throw new Error("No region.");
  return anchor;
}

/** The center of the strip's first or second triangle. */
function surface(triangle: 0 | 1): SurfaceAnchor {
  const vertices: [number, number, number] = triangle === 0 ? [0, 1, 3] : [0, 3, 2];
  return { kind: "surface", mesh: "Strip", vertices, weights: [1 / 3, 1 / 3, 1 / 3] };
}

const DRAFT = Math.round(0.5 * 255);
const DRAFT_HOVERED = Math.round(0.58 * 255);
const DRAFT_SELECTED = Math.round(0.66 * 255);

describe("painting", () => {
  beforeEach(async () => {
    await view.setScene(stripScene());
    view.setTool("comment");
  });

  it("reads one rectangle for the overlapping samples of a short drag", () => {
    const read = vi.spyOn(fake.IdPass.prototype, "read");
    drag();
    expect(read).toHaveBeenCalledExactlyOnceWith(177, 127, 67, 47);
    expect(painted).toHaveLength(1);
  });

  it("keeps drawing a stroke that a listener shows as a comment", () => {
    view.on("regionPainted", ({ anchor }) => {
      if (anchor) view.setOverlays([{ id: "new", number: 1, state: "draft", anchor, selected: true, pending: true }]);
    });
    drag();
    runFrames();
    expect(painted).toHaveLength(1);
    expect(tintAlpha(0)).toBe(DRAFT_SELECTED);
  });

  it("stops drawing a stroke that no listener takes", () => {
    drag();
    runFrames();
    expect(painted).toHaveLength(1);
    expect(tintAlpha(0)).toBe(0);
  });

  it("finishes only the stroke its own gesture began", () => {
    drag();
    drag({ ctrlKey: true });
    expect(painted).toHaveLength(1);
  });

  it("cancels a stroke when a move comes without buttons, as after a lost pointerup", () => {
    send("pointerdown", 200, 150);
    send("pointermove", 210, 150);
    send("pointermove", 230, 150, { buttons: 0 });
    runFrames();
    expect(tintAlpha(0)).toBe(0);
    send("pointerdown", 230, 150);
    send("pointerup", 230, 150);
    expect(painted).toHaveLength(0);
    expect(pins).toHaveLength(1);
  });

  it("stops the camera animation when a comment gesture starts", () => {
    const start = view.getCamera();
    const [x, y, z] = start.position;
    const far: CameraAnchor = { ...start, position: [x + 4, y + 1, z + 4] };
    const begun = performance.now();
    view.setCamera(far, { animate: true });
    runFrames(begun + 100);
    send("pointerdown", 200, 150);
    const held = view.getCamera().position;
    runFrames(begun + 2000);
    const now = view.getCamera().position;
    for (const axis of [0, 1, 2]) expect(now[axis]).toBeCloseTo(held[axis] ?? Number.NaN, 6);
  });
});

describe("hover", () => {
  let scene: SceneDescription;

  beforeEach(async () => {
    scene = stripScene();
    await view.setScene(scene);
  });

  it("forgets a hovered pin that goes away, so a new comment with its id is not drawn hovered", () => {
    const overlay: CommentOverlay = {
      id: "new",
      number: null,
      state: "draft",
      anchor: region(scene, [0]),
      selected: false,
    };
    view.setOverlays([overlay]);
    pin("new").dispatchEvent(new PointerEvent("pointerenter"));
    runFrames();
    expect(tintAlpha(0)).toBe(DRAFT_HOVERED);
    view.setOverlays([]);
    view.setOverlays([overlay]);
    runFrames();
    expect(tintAlpha(0)).toBe(DRAFT);
  });

  it("forgets the hovered pin when the scene is replaced", async () => {
    view.setOverlays([{ id: "c1", number: 1, state: "draft", anchor: region(scene, [0]), selected: false }]);
    pin("c1").dispatchEvent(new PointerEvent("pointerenter"));
    await view.setScene(stripScene());
    runFrames();
    expect(tintAlpha(0)).toBe(DRAFT);
  });

  it("drops a hover read that a part view change made stale", async () => {
    fake.deferReads = true;
    hoverAt(200, 150);
    expect(fake.pendingReads).toHaveLength(1);
    view.setPartView({ ...defaultPartView(), hidden: ["Strip"] });
    fake.sample = NO_HIT;
    await resolveReads();
    runFrames();
    await resolveReads();
    expect(hovers.filter((anchor) => anchor !== null)).toEqual([]);
  });

  it("applies no hover read while a gesture is active", async () => {
    fake.deferReads = true;
    hoverAt(200, 150);
    send("pointerdown", 200, 150);
    await resolveReads();
    expect(hovers).toEqual([]);
  });

  it.each(["cursor", "camera", "queued pose", "drawn pose", "model"])(
    "discards an old hover after a change of %s and probes the current view",
    async (change) => {
      view.setClip(BEND);
      fake.deferReads = true;
      hoverAt(200, 150);
      expect(fake.pendingReads).toHaveLength(1);
      if (change === "cursor") send("pointermove", 230, 150, { buttons: 0 });
      if (change === "camera") view.setCamera({ ...view.getCamera(), fov: 40 });
      if (change === "model") await view.setScene(stripScene());
      if (change.endsWith("pose")) view.setTime(0.25);
      if (change === "drawn pose") runFrames();
      fake.sample = { mesh: 0, triangle: 1, depth: 1 };
      await resolveReads();
      expect(hovers).toEqual([]);
      runFrames();
      await resolveReads();
      expect(hovers).toMatchObject([{ vertices: surface(1).vertices }]);
    },
  );

  it("probes again when a drag ends", async () => {
    hoverAt(200, 150);
    await settle();
    expect(hovers.at(-1)).not.toBeNull();
    send("pointerdown", 200, 150);
    fake.sample = NO_HIT;
    send("pointerup", 200, 150);
    runFrames();
    await settle();
    expect(hovers.at(-1)).toBeNull();
  });

  it("probes again when the camera stops moving", async () => {
    hoverAt(200, 150);
    await settle();
    expect(hovers.at(-1)).not.toBeNull();
    fake.sample = NO_HIT;
    const camera = view.getCamera();
    const [x, y, z] = camera.position;
    view.setCamera({ ...camera, position: [x + 1, y, z] });
    runFrames();
    runFrames();
    await settle();
    expect(hovers.at(-1)).toBeNull();
  });

  it("refreshes a stationary cursor after scrubbing and replacing the model", async () => {
    hoverAt(200, 150);
    await settle();
    expect(hovers.at(-1)?.vertices).toEqual(surface(0).vertices);
    fake.sample = NO_HIT;
    view.setClip(BEND);
    view.setTime(0.25);
    runFrames();
    runFrames();
    await settle();
    expect(hovers.at(-1)).toBeNull();
    fake.sample = { mesh: 0, triangle: 1, depth: 1 };
    await view.setScene(stripScene());
    runFrames();
    await settle();
    expect(hovers.at(-1)?.vertices).toEqual(surface(1).vertices);
  });
});

describe("pin visibility", () => {
  let scene: SceneDescription;
  const pinned: CommentOverlay = { id: "c1", number: 1, state: "draft", anchor: surface(0), selected: false };

  beforeEach(async () => {
    scene = stripScene();
    await view.setScene(scene);
    fake.deferReads = true;
    fake.sample = { mesh: 0, triangle: 3, depth: 0.001 };
    view.setOverlays([pinned]);
    runFrames();
    expect(fake.pendingReads).toHaveLength(1);
  });

  it("drops a read that a display mode change made stale", async () => {
    view.setDisplayMode("clay");
    fake.sample = NO_HIT;
    await resolveReads();
    expect(pin("c1").classList.contains("is-hidden-surface")).toBe(false);
  });

  it("places and hovers a surface pin without redrawing the unchanged model", () => {
    const render = vi.spyOn(fake.renderer, "render");
    view.setOverlays([{ ...pinned, id: "c2", pending: true }]);
    pin("c2").dispatchEvent(new PointerEvent("pointerenter"));
    runFrames();
    expect(pin("c2").classList.contains("is-offscreen")).toBe(false);
    expect(pin("c2").classList.contains("is-hovered")).toBe(true);
    expect(render).not.toHaveBeenCalled();
    view.setOverlays([{ ...pinned, anchor: region(scene, [0]) }]);
    runFrames();
    expect(render).toHaveBeenCalledOnce();
    view.setOverlays([pinned]);
    runFrames();
    expect(render).toHaveBeenCalledTimes(2);
    expect(tintAlpha(0)).toBe(0);
  });

  it("drops a read that an anchor change made stale", async () => {
    view.setOverlays([{ ...pinned, anchor: surface(1) }]);
    fake.sample = NO_HIT;
    await resolveReads();
    runFrames();
    expect(pin("c1").classList.contains("is-hidden-surface")).toBe(false);
  });

  it.each(["camera", "pose"])("never fades a pin with an older %s's depth sample", async (change) => {
    if (change === "camera") view.setCamera({ ...view.getCamera(), fov: 40 });
    else view.setClip(BEND);
    runFrames();
    fake.sample = NO_HIT;
    await resolveReads();
    expect(pin("c1").classList.contains("is-hidden-surface")).toBe(false);
    expect(fake.pendingReads).toHaveLength(1);
    await resolveReads();
    expect(pin("c1").classList.contains("is-hidden-surface")).toBe(false);
  });
});

describe("playback", () => {
  it("applies a clip set while a scene loads to that scene once it is shown", async () => {
    await view.setScene({ ...stripScene(), clips: [] });
    const shown = view.setScene(stripScene());
    view.setClip(BEND);
    view.setTime(0.5);
    view.setPlaying(true);
    await shown;
    expect(times.at(-1)?.seconds).toBeCloseTo(0.5, 6);
    expect(times.at(-1)?.playing).toBe(true);
  });

  it("stops playing when the clip has no length", async () => {
    const scene = stripScene();
    const bend = scene.clips[0];
    if (!bend) throw new Error("No clip.");
    await view.setScene({ ...scene, clips: [bend, { ...bend, name: "Armature|Still", duration: 0, frameCount: 1 }] });
    view.setClip(BEND);
    view.setPlaying(true);
    expect(times.at(-1)?.playing).toBe(true);
    view.setClip("Armature|Still");
    expect(times.at(-1)?.playing).toBe(false);
    view.setClip(BEND);
    view.setPlaying(true);
    await view.setScene({ ...scene, clips: [{ ...bend, duration: 0, frameCount: 1 }] });
    expect(times.at(-1)?.playing).toBe(false);
  });
});

describe("screenshots", () => {
  it.each(["visible", "hidden"] as const)(
    "restores the live pose and keeps pin order when capturing a %s window",
    async (visibility) => {
      const scene = stripScene();
      await view.setScene(scene);
      view.setClip(BEND);
      view.setTime(0.5);
      runFrames();
      const model = models.at(-1);
      if (!model) throw new Error("Missing model");
      const original = model.worlds.slice();
      const fills: { color: string; opacity: number }[] = [];
      const context: Partial<CanvasRenderingContext2D> = {
        save() {},
        restore() {},
        fillRect() {},
        translate() {},
        scale() {},
        drawImage() {},
        createRadialGradient: () => ({ addColorStop() {} }),
        beginPath() {},
        arc() {},
        stroke() {},
        globalAlpha: 1,
        fillStyle: "",
        fill() {
          fills.push({ color: String(this.fillStyle), opacity: this.globalAlpha ?? 0 });
        },
      };
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValueOnce(context as CanvasRenderingContext2D);
      vi.spyOn(document, "visibilityState", "get").mockReturnValue(visibility);
      const encode = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob([])));
      const dataUrl = vi
        .spyOn(HTMLCanvasElement.prototype, "toDataURL")
        .mockReturnValue("data:image/png;base64,iVBORw0KGgo=");
      const read = vi.spyOn(fake.IdPass.prototype, "read");
      fake.deferReads = true;
      const shot = view.screenshot({
        width: 100,
        height: 100,
        time: { kind: "frame", clip: BEND, frame: 0 },
        overlays: [
          { id: "c1", number: 1, state: "sent", anchor: surface(0), selected: false },
          { id: "c2", number: 2, state: "draft", anchor: region(scene, [1]), selected: false },
        ],
      });
      expect(model.worlds).toEqual(original);
      expect(read).toHaveBeenCalledTimes(visibility === "hidden" ? 1 : 0);
      expect(fake.pendingReads).toHaveLength(visibility === "visible" ? 1 : 0);
      expect(encode).not.toHaveBeenCalled();
      await view.setScene(stripScene());
      await resolveReads();
      await shot;
      expect(encode).toHaveBeenCalledTimes(visibility === "visible" ? 1 : 0);
      expect(dataUrl).toHaveBeenCalledTimes(visibility === "hidden" ? 1 : 0);
      expect(fills.map((pin) => pin.opacity)).toEqual([1, 0.42]);
      expect(fills[0]?.color).not.toBe(fills[1]?.color);
    },
  );

  it("uses the existing high-DPI buffer when the screenshot fits, then restores the full viewport", async () => {
    await view.setScene(stripScene());
    runFrames();
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob([])));
    const resize = vi.spyOn(fake.renderer, "setDrawingBufferSize");
    const setSize = vi.spyOn(fake.renderer, "setSize");
    fake.renderer.setPixelRatio(2);
    await view.screenshot({ width: 601, height: 451 });
    expect(setSize).not.toHaveBeenCalled();
    expect(resize).not.toHaveBeenCalled();
    expect(fake.renderer.viewports.slice(-2)).toEqual([
      [0, 0, 300.5, 225.5],
      [0, 0, 400, 300],
    ]);
    await view.screenshot({ width: 900, height: 600 });
    expect(resize.mock.calls).toEqual([
      [900, 600, 1],
      [400, 300, 2],
    ]);
    view.setSkeletonVisible(true);
    await view.screenshot({ width: 600, height: 450 });
    expect(resize.mock.calls.slice(-2)).toEqual([
      [600, 450, 1],
      [400, 300, 2],
    ]);
  });

  it("restores the pose, tint and renderer size when rendering fails", async () => {
    const scene = stripScene();
    await view.setScene(scene);
    view.setClip(BEND);
    view.setTime(0.5);
    runFrames();
    const model = models.at(-1);
    if (!model) throw new Error("No model.");
    const applyPose = vi.spyOn(model, "applyPose");
    fake.failNextRender = true;
    const overlays: CommentOverlay[] = [
      { id: "c1", number: 1, state: "draft", anchor: region(scene, [0]), selected: false },
    ];
    await expect(
      view.screenshot({ width: 640, height: 480, time: { kind: "frame", clip: BEND, frame: 0 }, overlays }),
    ).rejects.toThrow("The GPU went away.");
    expect(applyPose).toHaveBeenLastCalledWith(expect.objectContaining({ name: BEND }), 0.5);
    expect([fake.renderer.width, fake.renderer.height]).toEqual([400, 300]);
    expect(tintAlpha(0)).toBe(0);
  });

  it("draws a neutral screenshot lit, with the default parts and no skeleton, and leaves the view as it was", async () => {
    await view.setScene(stripScene());
    view.setDisplayMode("wireframe");
    view.setSkeletonVisible(true);
    view.setPartView({ ...defaultPartView(), hidden: ["Strip"] });
    runFrames();
    const runtime = models.at(-1)?.meshes[0];
    if (!runtime) throw new Error("No mesh.");
    const drawn: { lit: boolean; visible: boolean; wire: boolean; skeleton: boolean }[] = [];
    const render = vi.spyOn(fake.renderer, "render") as unknown as {
      mockImplementation(draw: (scene: Object3D) => void): void;
    };
    render.mockImplementation((scene) => {
      drawn.push({
        lit: runtime.display.material === runtime.lit,
        visible: runtime.display.visible,
        wire: runtime.wire.visible,
        skeleton: scene.children.some(
          (child) => child.visible && child.children.some((part) => part instanceof Points),
        ),
      });
    });
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob([])));
    await view.screenshot({ width: 64, height: 64, time: { kind: "none" }, neutral: true });
    expect(drawn[0]).toEqual({ lit: true, visible: true, wire: false, skeleton: false });
    expect(drawn.at(-1)).toEqual({ lit: false, visible: false, wire: false, skeleton: true });
    drawn.length = 0;
    view.setPartView(defaultPartView());
    await view.screenshot({ width: 64, height: 64, time: { kind: "none" } });
    expect(drawn[0]).toEqual({ lit: false, visible: true, wire: true, skeleton: true });
  });

  it("encodes the PNG at once in a hidden window, which gets no idle time to encode it for a second", async () => {
    await view.setScene(stripScene());
    runFrames();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(() => undefined);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,iVBORw0KGgo=");
    expect(await view.screenshot({ width: 64, height: 48 })).toEqual(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
  });

  it("encodes the PNG while the page is idle in a window that shows, so the window keeps answering", async () => {
    await view.setScene(stripScene());
    runFrames();
    const dataUrl = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL");
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) =>
      done(new Blob([new Uint8Array([0x89, 0x50])], { type: "image/png" })),
    );
    expect(await view.screenshot({ width: 64, height: 48 })).toEqual(new Uint8Array([0x89, 0x50]));
    expect(dataUrl).not.toHaveBeenCalled();
  });

  it("says when the browser could not encode the screenshot", async () => {
    await view.setScene(stripScene());
    runFrames();
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(null));
    await expect(view.screenshot({ width: 64, height: 48 })).rejects.toMatchObject({ code: "internal" });
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:,");
    await expect(view.screenshot({ width: 64, height: 48 })).rejects.toMatchObject({ code: "internal" });
  });
});

describe("ghosts", () => {
  /** The number of ghosts each render draws. */
  function watchGhosts(): number[] {
    const drawn: number[] = [];
    const render = vi.spyOn(fake.renderer, "render") as unknown as {
      mockImplementation(draw: (scene: Object3D) => void): void;
    };
    render.mockImplementation((scene) => {
      const layer = scene.getObjectByName("ghosts");
      drawn.push(layer?.visible ? layer.children.filter((ghost) => ghost.visible).length : 0);
    });
    return drawn;
  }

  function labels(): string[] {
    return [...container.querySelectorAll<HTMLElement>(".arcue-vp-ghost-label:not([hidden])")]
      .map((label) => label.textContent ?? "")
      .sort();
  }

  it("draws poses around the frame, hidden while playing, or across the clip, with their frames", async () => {
    await view.setScene(stripScene());
    view.setClip(BEND);
    view.setTime(0.5);
    const drawn = watchGhosts();
    view.setGhosts({ ...DEFAULT_GHOSTS, shown: true });
    runFrames();
    expect(drawn.at(-1)).toBe(4);
    expect(labels()).toEqual(["f12", "f18", "f21", "f9"]);
    view.setPlaying(true);
    runFrames();
    expect(drawn.at(-1)).toBe(0);
    expect(labels()).toEqual([]);
    view.setGhosts({ ...DEFAULT_GHOSTS, shown: true, mode: "across", poses: 3 });
    runFrames();
    expect(drawn.at(-1)).toBe(2);
    view.setPlaying(false);
    view.setGhosts(DEFAULT_GHOSTS);
    runFrames();
    expect(drawn.at(-1)).toBe(0);
  });

  it("leaves out of each ghost what the model does not draw, and keeps see-through surfaces out of the stencil", async () => {
    const glass: SceneMaterial = {
      name: "Glass",
      baseColor: [1, 1, 1, 0],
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
      alphaMode: "blend",
      alphaCutoff: 0.5,
      doubleSided: false,
    };
    await view.setScene({ ...stripScene(), materials: [glass] });
    view.setClip(BEND);
    view.setGhosts({ ...DEFAULT_GHOSTS, shown: true, before: 1, after: 0 });
    const ghostMaterials: Material[] = [];
    const render = vi.spyOn(fake.renderer, "render") as unknown as {
      mockImplementation(draw: (scene: Object3D) => void): void;
    };
    render.mockImplementation((scene) => {
      scene.getObjectByName("ghosts")?.traverse((object) => {
        if (object instanceof Mesh) ghostMaterials.push(...[object.material].flat());
      });
    });
    view.setTime(0.5);
    runFrames();
    expect(ghostMaterials.length).toBeGreaterThan(0);
    expect(ghostMaterials.every((material) => !material.visible)).toBe(true);
    await view.setScene({ ...stripScene(), materials: [{ ...glass, baseColor: [1, 1, 1, 0.3] }] });
    expect(models.at(-1)?.meshes[0]?.lit.map((material) => material.stencilWrite)).toEqual([false]);
    expect(models.at(-1)?.meshes[0]?.clay.stencilWrite).toBe(true);
  });

  it("names a screenshot's ghosts, wrapping around a looping clip, and draws them only for the screenshot", async () => {
    await view.setScene(stripScene());
    view.setClip(BEND);
    runFrames();
    const time = { kind: "frame" as const, clip: BEND, frame: 0 };
    expect(view.ghostFrames({ time })).toEqual({ before: [], after: [] });
    expect(view.ghostFrames({ time, ghosts: {} })).toEqual({ before: [25, 28], after: [3, 6] });
    view.setLoop(false);
    expect(view.ghostFrames({ time, ghosts: { before: 1 } })).toEqual({ before: [], after: [3, 6] });
    view.setGhosts({ ...DEFAULT_GHOSTS, shown: true });
    expect(view.ghostFrames({ time, ghosts: null })).toEqual({ before: [], after: [] });
    expect(
      view.ghostFrames({ time: { kind: "range", clip: BEND, start: 10, end: 20 }, ghosts: { mode: "across" } }),
    ).toEqual({ before: [], after: [13, 15, 18, 20] });
    view.setGhosts(DEFAULT_GHOSTS);
    runFrames();
    const drawn = watchGhosts();
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob([])));
    await view.screenshot({ width: 64, height: 48, time, ghosts: { after: 1 } });
    expect(drawn).toEqual([1, 0]);
  });
});

describe("dispose", () => {
  it("ignores calls after dispose", async () => {
    await view.setScene(stripScene());
    const model = models.at(-1);
    if (!model) throw new Error("No model.");
    const dispose = vi.spyOn(model, "dispose");
    view.dispose();
    await view.setScene(null);
    view.setOverlays([{ id: "c1", number: 1, state: "draft", anchor: surface(0), selected: false }]);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(view.screenPosition(surface(0))).toBeNull();
    await expect(view.screenshot({ width: 8, height: 8 })).rejects.toMatchObject({ code: "unavailable" });
  });
});

describe("panes", () => {
  let focuses: number[];

  beforeEach(async () => {
    await view.setScene(stripScene());
    focuses = [];
    view.on("focusChange", ({ pane }) => focuses.push(pane));
  });

  /** A camera rounded past the float noise of the camera's own math. */
  function rounded(camera: CameraAnchor | undefined): unknown {
    return JSON.parse(
      JSON.stringify(camera ?? null, (_key, value) => (typeof value === "number" ? +value.toFixed(9) : value)),
    );
  }

  /** The side each pane looks from, or its projection between sides. */
  function views(): string[] {
    return view.getLayout().cameras.map((camera) => cameraSide(camera) ?? camera.projection ?? "perspective");
  }

  it("splits into four panes that look from the top, the free camera, the front and the right", () => {
    const free = view.getCamera();
    view.setLayout("quad");
    const layout = view.getLayout();
    expect(layoutOf(layout.panes)).toBe("quad");
    expect(layout.focused).toBe(1);
    expect(focuses).toEqual([1]);
    expect(layout.cameras[1]).toEqual(free);
    expect(view.getCamera()).toEqual(free);
    expect(layout.cameras.map((camera) => camera.projection ?? "perspective")).toEqual([
      "orthographic",
      "perspective",
      "orthographic",
      "orthographic",
    ]);
    expect(views()).toEqual(["top", "perspective", "front", "right"]);
    expect(container.querySelectorAll(".arcue-vp-pane.is-focused")).toHaveLength(1);
    expect(view.paneSize()).toEqual({ width: 200, height: 150 });
    expect(fake.renderer.viewports.slice(-5)).toEqual([
      [0, 150, 200, 150],
      [200, 150, 200, 150],
      [0, 0, 200, 150],
      [200, 0, 200, 150],
      [0, 0, 400, 300],
    ]);
    expect(fake.renderer.shadowMap.autoUpdate).toBe(true);
  });

  it("puts two panes side by side, the second from the front, or the right when the first looks from the front", () => {
    view.setLayout("columns");
    expect(views()).toEqual(["perspective", "front"]);
    view.setLayout("single");
    view.setCamera({ ...view.getCamera(), position: [0, 0.5, 6], target: [0, 0.5, 0], up: [0, 1, 0] });
    view.setLayout("columns");
    expect(views()).toEqual(["front", "right"]);
  });

  it("moves the focus to the pane the pointer goes down in, and keeps every other pane's camera", () => {
    view.setLayout("quad");
    const before = view.getLayout().cameras;
    sendTo(2, "pointerdown", 50, 50);
    sendTo(2, "pointerup", 50, 50);
    expect(focuses).toEqual([1, 2]);
    expect(view.getCamera()).toEqual(before[2]);
    const front = before[2];
    if (!front) throw new Error("No front pane.");
    const moved: CameraAnchor = { ...front, position: [0, 0.5, 9] };
    view.setCamera(moved);
    const after = view.getLayout().cameras;
    expect(rounded(after[2])).toEqual(rounded(moved));
    expect([after[0], after[1], after[3]]).toEqual([before[0], before[1], before[3]]);
    expect(container.querySelectorAll(".arcue-vp-pane")[2]?.classList.contains("is-focused")).toBe(true);
  });

  it("keeps an element over each pane that focuses it without moving a camera, and names the pane a camera moved in", () => {
    const moves: number[] = [];
    view.on("cameraChange", ({ pane }) => moves.push(pane));
    view.setLayout("quad");
    const overlays = view.paneOverlays();
    expect(overlays).toHaveLength(4);
    const before = view.getLayout().cameras;
    const control = document.createElement("button");
    overlays[3]?.append(control);
    control.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1 }));
    control.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 1 }));
    expect(view.getLayout()).toMatchObject({ focused: 3, cameras: before });

    view.focusPane(0);
    view.focusPane(7);
    expect(focuses).toEqual([1, 3, 0]);
    runFrames();
    moves.length = 0;
    const top = before[0];
    if (!top) throw new Error("No top pane.");
    view.setCamera({ ...top, position: [top.position[0], top.position[1] + 2, top.position[2]] });
    runFrames();
    expect(moves).toEqual([0]);
    view.setLayout("single");
    const single = view.paneOverlays();
    expect(single).toHaveLength(1);
    expect(single[0]).toBe(overlays[0]);
    view.setLayout("columns");
    const columns = view.paneOverlays();
    expect(columns[0]).toBe(overlays[0]);
    expect(overlays.includes(columns[1] as HTMLElement)).toBe(false);
  });

  it("places a pin from the pane it is clicked in", () => {
    view.setLayout("columns");
    view.setTool("comment");
    sendTo(1, "pointerdown", 40, 40);
    sendTo(1, "pointerup", 40, 40);
    expect(view.getLayout().focused).toBe(1);
    expect(pins).toHaveLength(1);
  });

  it("restores given cameras and focus, and goes back to one pane with the focused camera", () => {
    view.setLayout("quad");
    const saved = view.getLayout();
    view.setLayout("single");
    expect(view.getLayout()).toEqual({
      panes: saved.cameras[1],
      cameras: [saved.cameras[1]],
      focused: 0,
      compared: null,
    });
    expect(container.querySelectorAll(".arcue-vp-pane.is-focused")).toHaveLength(0);
    view.setPanes(saved.panes, { focused: 3 });
    const restored = view.getLayout();
    expect(restored.focused).toBe(3);
    expect(restored.cameras.map(rounded)).toEqual(saved.cameras.map(rounded));
    view.setLayout("single");
    expect(rounded(view.getCamera())).toEqual(rounded(saved.cameras[3]));
  });

  it("fits the side panes of a view in a hidden tab once it has a size", async () => {
    const hidden = document.createElement("div");
    let size = 0;
    Object.defineProperty(hidden, "clientWidth", { get: () => size * 4 });
    Object.defineProperty(hidden, "clientHeight", { get: () => size * 3 });
    document.body.append(hidden);
    const late = new ThreeViewport({ container: hidden });
    try {
      await late.setScene(stripScene());
      late.setLayout("quad");
      const finite = () => late.getLayout().cameras.every((camera) => camera.position.every(Number.isFinite));
      expect(finite()).toBe(true);
      const unfitted = late.getLayout().cameras[3];
      size = 100;
      late.setActive(false);
      late.setActive(true);
      expect(finite()).toBe(true);
      expect(late.getLayout().cameras[3]).not.toEqual(unfitted);
      expect(late.getLayout().cameras[3]?.projection).toBe("orthographic");
    } finally {
      late.dispose();
      hidden.remove();
    }
  });

  it("forgets a hovered pin of a pane that goes away, and focuses a pane whose pin is pressed", () => {
    view.setOverlays([{ id: "c1", number: 1, state: "draft", anchor: surface(0), selected: false }]);
    view.setLayout("columns");
    const pinIn = (pane: number) => {
      const element = container
        .querySelectorAll<HTMLElement>(".arcue-vp-pane")
        [pane]?.querySelector("[data-overlay-id]");
      if (!element) throw new Error(`No pin in pane ${pane}.`);
      return element;
    };
    const clicked: string[] = [];
    view.on("overlayClicked", ({ id }) => clicked.push(id));
    pinIn(1).dispatchEvent(new PointerEvent("pointerenter"));
    expect(pinIn(0).classList.contains("is-hovered")).toBe(true);
    (pinIn(1) as HTMLButtonElement).click();
    expect(view.getLayout().focused).toBe(1);
    expect(clicked).toEqual(["c1"]);
    view.setLayout("single");
    expect(pin("c1").classList.contains("is-hovered")).toBe(false);
  });

  it("keeps only the focused pane's pins in the tab order", () => {
    view.setOverlays([{ id: "c1", number: 1, state: "draft", anchor: surface(0), selected: false }]);
    const tabIndexes = () =>
      [...container.querySelectorAll<HTMLButtonElement>("[data-overlay-id]")].map((button) => button.tabIndex);
    expect(tabIndexes()).toEqual([0]);
    view.setLayout("quad");
    expect(tabIndexes()).toEqual([-1, 0, -1, -1]);
    view.focusPane(3);
    expect(tabIndexes()).toEqual([-1, -1, -1, 0]);
    view.setLayout("single");
    expect(tabIndexes()).toEqual([0]);
  });

  it("keeps keyboard focus in the pane a layout change keeps", () => {
    const control = document.createElement("button");
    view.paneOverlays()[0]?.append(control);
    control.focus();
    view.setLayout("quad");
    expect(document.activeElement).toBe(control);
    expect([...container.querySelectorAll(".arcue-vp-pane-host")]).toEqual(view.paneOverlays());
    view.setLayout("columns");
    expect(document.activeElement).toBe(control);
    expect(view.paneOverlays()[0]).toBe(control.parentElement);
  });

  it("takes a new press of the pointer whose release it missed", () => {
    view.setLayout("columns");
    sendTo(0, "pointerdown", 40, 40);
    const control = document.createElement("button");
    view.paneOverlays()[1]?.append(control);
    control.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1 }));
    expect(view.getLayout().focused).toBe(1);
  });

  function dividers(kind: "vertical" | "horizontal" | "corner"): HTMLElement[] {
    return [...container.querySelectorAll<HTMLElement>(`.arcue-vp-divider.is-${kind}`)];
  }

  function divider(kind: "vertical" | "horizontal" | "corner", index = 0): HTMLElement {
    const element = dividers(kind)[index];
    if (!element) throw new Error(`No ${kind} divider ${index}.`);
    return element;
  }

  function dragDivider(element: HTMLElement, from: [number, number], to: [number, number]): void {
    const init = { bubbles: true, button: 0, buttons: 1, pointerId: 2, pointerType: "mouse" };
    element.dispatchEvent(new PointerEvent("pointerdown", { ...init, clientX: from[0], clientY: from[1] }));
    element.dispatchEvent(new PointerEvent("pointermove", { ...init, clientX: to[0], clientY: to[1] }));
    element.dispatchEvent(new PointerEvent("pointerup", { ...init, buttons: 0, clientX: to[0], clientY: to[1] }));
  }

  /** Each split's share, splits before the splits inside them. */
  function shares(): number[] {
    return paneSplits(view.getLayout().panes).map((split) => +split.share.toFixed(6));
  }

  it("moves the line between two panes with a drag, keeps each pane wide enough, and evens them on a double click", () => {
    let moves = 0;
    view.on("dividersChange", () => moves++);
    expect(dividers("vertical")).toHaveLength(0);
    view.setLayout("columns");
    expect(dividers("vertical")).toHaveLength(1);
    expect(dividers("horizontal")).toHaveLength(0);
    const before = view.getLayout().cameras;
    dragDivider(divider("vertical"), [200, 100], [260, 100]);
    expect(shares()).toEqual([0.65]);
    expect(view.paneSize()).toEqual({ width: 260, height: 300 });
    expect(moves).toBe(1);
    expect(view.getLayout().focused).toBe(0);
    expect(view.getLayout().cameras.map((camera) => camera.position)).toEqual(before.map((camera) => camera.position));
    runFrames();
    expect(fake.renderer.viewports.slice(-3)).toEqual([
      [0, 0, 260, 300],
      [260, 0, 140, 300],
      [0, 0, 400, 300],
    ]);

    dragDivider(divider("vertical"), [260, 100], [390, 100]);
    expect(shares()).toEqual([0.7]);
    divider("vertical").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(shares()).toEqual([0.5]);
    divider("vertical").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    expect(shares()).toEqual([0.48]);
    expect(divider("vertical").getAttribute("aria-valuenow")).toBe("48");
    expect(moves).toBe(4);
  });

  it("stacks two panes, the second from the front, with a line between them to drag", () => {
    view.setLayout("rows");
    expect(views()).toEqual(["perspective", "front"]);
    expect(dividers("horizontal")).toHaveLength(1);
    expect(dividers("vertical")).toHaveLength(0);
    expect(dividers("corner")).toHaveLength(0);
    dragDivider(divider("horizontal"), [100, 150], [100, 180]);
    expect(shares()).toEqual([0.6]);
    expect(view.paneSize()).toEqual({ width: 400, height: 180 });
    runFrames();
    expect(fake.renderer.viewports.slice(-3)).toEqual([
      [0, 120, 400, 180],
      [0, 0, 400, 120],
      [0, 0, 400, 300],
    ]);
  });

  it("moves every line of four panes from where they cross, and one half's line on its own", () => {
    view.setLayout("quad");
    expect(dividers("corner")).toHaveLength(1);
    dragDivider(divider("corner"), [200, 150], [160, 180]);
    expect(shares()).toEqual([0.6, 0.4, 0.4]);
    dragDivider(divider("horizontal"), [100, 180], [100, 120]);
    expect(shares()).toEqual([0.4, 0.4, 0.4]);
    dragDivider(divider("vertical", 1), [160, 200], [240, 200]);
    expect(shares()).toEqual([0.4, 0.4, 0.6]);
    expect(dividers("corner")).toHaveLength(2);
    const saved = view.getLayout();
    view.setLayout("single");
    view.setPanes(saved.panes, { focused: saved.focused });
    expect(shares()).toEqual([0.4, 0.4, 0.6]);
    expect(view.paneSize()).toEqual({ width: 240, height: 120 });
    view.evenPanes();
    expect(shares()).toEqual([0.5, 0.5, 0.5]);
  });

  it("splits the focused pane right or down as Ghostty does, and the new pane takes the focus", () => {
    expect(view.splitPane("columns")).toBe(true);
    expect(views()).toEqual(["perspective", "front"]);
    expect(focuses).toEqual([1]);
    expect(view.splitPane("rows")).toBe(true);
    expect(views()).toEqual(["perspective", "front", "right"]);
    expect(view.getLayout().focused).toBe(2);
    expect(layoutOf(view.getLayout().panes)).toBeNull();
    expect(view.paneSize()).toEqual({ width: 200, height: 150 });
    expect(view.splitPane("columns")).toBe(false);
    view.focusPane(0);
    expect(view.splitPane("rows")).toBe(true);
    expect(views()).toEqual(["perspective", "top", "front", "right"]);
    expect(view.getLayout().focused).toBe(1);
    expect(layoutOf(view.getLayout().panes)).toBeNull();
    expect(dividers("vertical")).toHaveLength(1);
    expect(dividers("horizontal")).toHaveLength(2);
    expect(dividers("corner")).toHaveLength(1);
    expect([...container.querySelectorAll(".arcue-vp-pane-host")]).toEqual(view.paneOverlays());
  });

  it("closes a pane, and the pane beside it takes its room and the focus", () => {
    view.splitPane("columns");
    view.splitPane("rows");
    const [free, , right] = view.getLayout().cameras;
    expect(view.closePane(1)).toBe(true);
    expect(view.getLayout().cameras).toEqual([free, right]);
    expect(view.getLayout().focused).toBe(1);
    expect(view.paneSize()).toEqual({ width: 200, height: 300 });
    expect(view.closePane()).toBe(true);
    expect(view.getLayout()).toEqual({ panes: free, cameras: [free], compared: null, focused: 0 });
    expect(view.closePane()).toBe(false);
    expect(dividers("vertical")).toHaveLength(0);
  });

  it("keeps dragging a point where lines meet after it reaches another such point", () => {
    let moves = 0;
    view.on("dividersChange", () => moves++);
    view.setLayout("quad");
    dragDivider(divider("vertical", 1), [200, 200], [120, 200]);
    expect(dividers("corner")).toHaveLength(2);
    const corner = divider("corner", 1);
    const init = { bubbles: true, button: 0, buttons: 1, pointerId: 3, pointerType: "mouse" };
    corner.dispatchEvent(new PointerEvent("pointerdown", { ...init, clientX: 120, clientY: 150 }));
    corner.dispatchEvent(new PointerEvent("pointermove", { ...init, clientX: 200, clientY: 150 }));
    expect(corner.isConnected).toBe(true);
    corner.dispatchEvent(new PointerEvent("pointermove", { ...init, clientX: 240, clientY: 180 }));
    corner.dispatchEvent(new PointerEvent("pointerup", { ...init, buttons: 0, clientX: 240, clientY: 180 }));
    expect(shares()).toEqual([0.6, 0.5, 0.6]);
    expect(moves).toBe(2);
    expect(dividers("corner")).toHaveLength(2);
  });

  it("keeps the element of a line whose split stays when another pane splits", () => {
    const big = document.createElement("div");
    Object.defineProperty(big, "clientWidth", { get: () => 1600 });
    Object.defineProperty(big, "clientHeight", { get: () => 1200 });
    document.body.append(big);
    const wide = new ThreeViewport({ container: big });
    try {
      wide.splitPane("columns");
      wide.splitPane("rows");
      const line = big.querySelector<HTMLElement>(".arcue-vp-divider.is-horizontal");
      line?.focus();
      wide.splitPane("rows", 0);
      expect(big.querySelectorAll(".arcue-vp-divider.is-horizontal")).toHaveLength(2);
      expect(line?.isConnected).toBe(true);
      expect(document.activeElement).toBe(line);
    } finally {
      wide.dispose();
      big.remove();
    }
  });

  it("stops at eight panes", () => {
    const big = document.createElement("div");
    Object.defineProperty(big, "clientWidth", { get: () => 4000 });
    Object.defineProperty(big, "clientHeight", { get: () => 3000 });
    document.body.append(big);
    const wide = new ThreeViewport({ container: big });
    try {
      for (let count = 1; count < 8; count++) expect(wide.splitPane(count % 2 ? "columns" : "rows")).toBe(true);
      expect(wide.getLayout().cameras).toHaveLength(8);
      expect(wide.splitPane("columns")).toBe(false);
    } finally {
      wide.dispose();
      big.remove();
    }
  });

  it("keeps the focus on the pane of a gesture while the wheel turns over another", () => {
    view.setLayout("columns");
    sendTo(0, "pointerdown", 40, 40);
    paneSurface(1).dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 10 }));
    expect(view.getLayout().focused).toBe(0);
    sendTo(0, "pointerup", 40, 40);
    paneSurface(1).dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 10 }));
    expect(view.getLayout().focused).toBe(1);
  });

  it("still gives its camera after it is disposed", () => {
    view.setLayout("quad");
    const camera = view.getCamera();
    view.dispose();
    expect(view.getCamera()).toEqual(camera);
  });

  it("gives screen positions in the focused pane, from the view's top left", () => {
    const anchor = surface(0);
    const read = vi.spyOn(fake.IdPass.prototype, "read");
    const position = view.projectAnchor(anchor);
    expect(read).not.toHaveBeenCalled();
    const single = view.screenPosition(anchor);
    expect(position).toEqual({ x: single?.x, y: single?.y });
    expect(read).toHaveBeenCalledTimes(1);
    const camera = view.getCamera();
    view.setPanes(layoutTree("quad", [camera, camera, camera, camera]), { focused: 3 });
    const quad = view.screenPosition(anchor);
    expect(view.projectAnchor(anchor)).toEqual({ x: quad?.x, y: quad?.y });
    expect(single).not.toBeNull();
    expect(quad?.x).toBeGreaterThanOrEqual(200);
    expect(quad?.y).toBeGreaterThanOrEqual(150);
  });
});

describe("comparing versions", () => {
  function rounded(camera: CameraAnchor | undefined): unknown {
    return JSON.parse(
      JSON.stringify(camera ?? null, (_key, value) => (typeof value === "number" ? +value.toFixed(9) : value)),
    );
  }

  /** The strip with its top row raised by `lift` meters at rest. */
  function raised(lift: number): SceneDescription {
    const scene = stripScene();
    const mesh = scene.meshes[0];
    if (!mesh) throw new Error("No mesh.");
    const rest = mesh.restPositions.slice();
    for (const vertex of [4, 5]) rest[vertex * 3 + 1] = (rest[vertex * 3 + 1] ?? 0) + lift;
    return { ...scene, meshes: [{ ...mesh, restPositions: rest }] };
  }

  /** Which model each draw showed: "earlier", "shown" or "both". */
  function drawn(): string[] {
    const shows: string[] = [];
    vi.spyOn(fake.renderer, "render").mockImplementation(() => {
      const [shown, earlier] = [models[0]?.root.visible, models[1]?.root.visible];
      shows.push(shown && earlier ? "both" : earlier ? "earlier" : shown ? "shown" : "none");
    });
    return shows;
  }

  function heatAlpha(model: Model | undefined, triangle: number): number {
    return model?.meshes[0]?.tint.uniforms.regionTint.value.image.data?.[triangle * 4 + 3] ?? -1;
  }

  let shownScene: SceneDescription;

  beforeEach(async () => {
    shownScene = raised(0.2);
    await view.setScene(shownScene);
  });

  it("captures only the requested earlier scene, without heat, then restores the pane and heatmap", async () => {
    const earlier = stripScene();
    await view.setCompare(earlier);
    view.setHeatmap({ diff: diffScenes(earlier, shownScene), older: earlier, newer: shownScene });
    runFrames();
    expect(heatAlpha(models[1], 3)).toBeGreaterThan(0);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob([])));
    const rendered: { left: boolean | undefined; right: boolean | undefined; heat: number }[] = [];
    vi.spyOn(fake.renderer, "render").mockImplementation(() => {
      rendered.push({ left: models[1]?.root.visible, right: models[0]?.root.visible, heat: heatAlpha(models[1], 3) });
    });
    const shot = { width: 64, height: 48, neutral: true, earlier };
    await view.screenshot(shot);
    expect(rendered[0]).toEqual({ left: true, right: false, heat: 0 });
    expect(rendered.at(-1)).toMatchObject({ left: false, right: true });
    expect(heatAlpha(models[1], 3)).toBeGreaterThan(0);
    await view.setCompare(stripScene());
    await expect(view.screenshot(shot)).rejects.toMatchObject({ code: "conflict" });
  });

  it("matches the frame when the earlier clip has a different frame rate", async () => {
    const earlier = stripScene();
    const clip = earlier.clips[0];
    if (!clip) throw new Error("Missing clip");
    clip.fps = 15;
    clip.frameCount = 16;
    await view.setCompare(earlier);
    const previous = models[1];
    if (!previous) throw new Error("Missing earlier model");
    const apply = vi.spyOn(previous, "applyPose");
    view.setClip(BEND);
    view.setTime(0.5);
    runFrames();
    expect(apply).toHaveBeenLastCalledWith(clip, 1);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob([])));
    apply.mockClear();
    await view.screenshot({ width: 64, height: 48, earlier, time: { kind: "frame", clip: BEND, frame: 3 } });
    expect(apply).toHaveBeenCalledWith(clip, 3 / 15);
    expect(apply).toHaveBeenLastCalledWith(clip, 1);
  });

  it("shows the earlier version on the left with the same camera, and keeps the focus on the right", async () => {
    view.setLayout("quad");
    const camera = view.getCamera();
    const shows = drawn();
    await view.setCompare(stripScene());
    const layout = view.getLayout();
    expect(layout.compared).toBe(0);
    expect(layout.focused).toBe(1);
    expect(layout.cameras.map(rounded)).toEqual([rounded(camera), rounded(camera)]);
    expect(layoutOf(layout.panes)).toBe("columns");
    expect(shows.slice(-2)).toEqual(["earlier", "shown"]);
    expect(models[1]?.root.visible).toBe(false);

    sendTo(0, "pointerdown", 40, 40);
    sendTo(0, "pointerup", 40, 40);
    expect(view.getLayout().focused).toBe(1);
  });

  it("moves both panes' cameras together, whichever moves", async () => {
    await view.setCompare(stripScene());
    const moved: CameraAnchor = { ...view.getCamera(), position: [0, 0.5, 9] };
    view.setCamera(moved);
    runFrames();
    const [left, right] = view.getLayout().cameras;
    expect(rounded(left)).toEqual(rounded(right));
    expect(rounded(right)).toEqual(rounded(moved));
  });

  it("only looks in the earlier pane: no pins, no picking and no hover", async () => {
    await view.setCompare(stripScene());
    view.setOverlays([{ id: "c1", number: 1, state: "draft", anchor: surface(0), selected: false }]);
    runFrames();
    expect(container.querySelectorAll(".arcue-vp-pane")[0]?.querySelector('[data-overlay-id="c1"]')).toBeNull();
    expect(container.querySelectorAll(".arcue-vp-pane")[1]?.querySelector('[data-overlay-id="c1"]')).not.toBeNull();
    view.setTool("comment");
    sendTo(0, "pointerdown", 40, 40);
    sendTo(0, "pointerup", 40, 40);
    expect(pins).toEqual([]);
    sendTo(0, "pointermove", 40, 40, { buttons: 0 });
    runFrames();
    await settle();
    expect(hovers.filter((anchor) => anchor !== null)).toEqual([]);
  });

  it("goes back to the shown version alone, with the shared camera, when it ends or the layout changes", async () => {
    await view.setCompare(stripScene());
    const camera = view.getCamera();
    await view.setCompare(null);
    expect(view.getLayout()).toMatchObject({ focused: 0, compared: null });
    expect(view.getLayout().cameras.map(rounded)).toEqual([rounded(camera)]);
    expect(models[1]?.root.parent).toBeNull();

    await view.setCompare(stripScene());
    expect(view.splitPane("columns")).toBe(false);
    view.setLayout("quad");
    expect(view.getLayout()).toMatchObject({ compared: null });
    expect(view.getLayout().cameras).toHaveLength(4);

    await view.setCompare(stripScene());
    expect(view.closePane(0)).toBe(true);
    expect(view.getLayout()).toMatchObject({ compared: null, focused: 0 });
  });

  it("drops a comparison that a layout change replaced while it loaded", async () => {
    const loading = view.setCompare(stripScene());
    view.setLayout("columns");
    await loading;
    expect(view.getLayout().compared).toBeNull();
    expect(models.at(-1)?.root.parent).toBeNull();
  });

  it("tints both versions where they differ while the heatmap is on", async () => {
    const older = stripScene();
    await view.setCompare(older);
    runFrames();
    const [shown, earlier] = models;
    expect(heatAlpha(shown, 2)).toBe(0);

    const diff = diffScenes(older, shownScene);
    view.setHeatmap({ diff, older: stripScene(), newer: shownScene });
    runFrames();
    expect(heatAlpha(shown, 3)).toBe(0);

    view.setHeatmap({ diff, older, newer: shownScene });
    runFrames();
    expect(heatAlpha(shown, 2)).toBeGreaterThan(0);
    expect(heatAlpha(shown, 3)).toBeGreaterThan(0);
    expect(heatAlpha(shown, 0)).toBe(0);
    expect(heatAlpha(earlier, 3)).toBeGreaterThan(0);

    view.setHighlight(["Strip"]);
    runFrames();
    view.setHighlight(null);
    runFrames();
    expect(heatAlpha(shown, 3)).toBeGreaterThan(0);

    view.setHeatmap(null);
    runFrames();
    expect(heatAlpha(shown, 3)).toBe(0);
    expect(heatAlpha(earlier, 3)).toBe(0);
  });

  it("lets the pane last wheeled in lead when both cameras moved", async () => {
    await view.setCompare(stripScene());
    const right: CameraAnchor = { ...view.getCamera(), position: [0, 0.5, 9] };
    view.setCamera(right, { animate: true });
    paneSurface(0).dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
    runFrames();
    const [leftCamera, rightCamera] = view.getLayout().cameras;
    expect(rounded(leftCamera)).toEqual(rounded(rightCamera));
  });

  it("keeps comparing when a layout is refused", async () => {
    await view.setCompare(stripScene());
    const camera = view.getCamera();
    let tree: PaneTree<CameraAnchor> = camera;
    for (let pane = 0; pane < 8; pane++) tree = { split: "columns", share: 0.5, first: camera, second: tree };
    view.setPanes(tree);
    expect(view.getLayout().compared).toBe(0);
    expect(view.closePane(5)).toBe(false);
    expect(view.getLayout().compared).toBe(0);
  });

  it("draws each version's skeleton in its own pane, posed at the shown time", async () => {
    await view.setCompare(stripScene());
    view.setSkeletonVisible(true);
    view.setClip(BEND);
    view.setTime(1);
    const joints: number[][] = [];
    const render = vi.spyOn(fake.renderer, "render") as unknown as {
      mockImplementation(draw: (scene: Object3D) => void): void;
    };
    render.mockImplementation((scene) => {
      scene.traverseVisible((object) => {
        if (object instanceof Points) joints.push(Array.from(object.geometry.getAttribute("position").array));
      });
    });
    runFrames();
    const [earlier, shown] = joints.slice(-2);
    expect(joints.length).toBeGreaterThanOrEqual(2);
    expect(earlier?.some((value) => Math.abs(value) > 0.5)).toBe(true);
    expect(earlier).toEqual(shown);
  });

  it("poses the earlier version at the shown clip and time", async () => {
    await view.setCompare(stripScene());
    runFrames();
    const [shown, earlier] = models;
    const rest = Array.from(earlier?.worlds ?? []);
    view.setClip(BEND);
    view.setTime(1);
    runFrames();
    expect(Array.from(earlier?.worlds ?? [])).not.toEqual(rest);
    expect(Array.from(earlier?.worlds ?? [])).toEqual(Array.from(shown?.worlds ?? []));
  });
});
