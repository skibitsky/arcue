import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { CameraAnchor } from "@arcue/scene";
import { _electron, type ElectronApplication, type Page } from "playwright";
import { expect, it } from "vitest";
import { z } from "zod";
import { desktopEnv } from "./environment.ts";
import { rendererSwitches } from "./rendering.ts";
import { type Gesture, viewportProbe } from "./viewport-probe.ts";

const desktop = resolve(import.meta.dirname, "..");
const repo = resolve(desktop, "../..");
const electron = createRequire(import.meta.url)("electron") as string;
const cli = join(repo, "apps/cli/dist/arcue.js");
const output = join(desktop, "test-results", "viewport");
const reference = process.env.ARCUE_VIEWPORT_BASELINE;
const baseline = reference ? await readFile(reference, "utf8") : null;
const walk = "Armature|Walk";
const camera: CameraAnchor = { position: [0.6, 0.52, 0.8], target: [0, 0.16, 0], up: [0, 1, 0], fov: 35 };
const stone: CameraAnchor = { ...camera, position: [1.8, 1.5, 3.8], target: [0, 1, 0] };
const point = { kind: "surface", mesh: "Legs", vertices: [37, 38, 11], weights: [0.572881, 0.396177, 0.030942] };
const region = {
  kind: "region",
  mesh: "Legs",
  triangles: [
    [20, 20],
    [26, 26],
    [29, 29],
    [32, 33],
  ],
  vertices: [
    [11, 11],
    [32, 32],
    [37, 41],
  ],
};

type Reading = Awaited<ReturnType<ReturnType<typeof viewportProbe>["finish"]>>;
type Sample = Omit<Reading, "screenshot" | "pixels"> & { name: string };

async function reset(page: Page, camera: CameraAnchor) {
  await page.evaluate(async (camera) => {
    const session = window.arcueWindow.store.activeSession();
    if (!session) throw new Error("Missing session");
    session.closeBox();
    for (const id of session.state.get().review?.queue ?? []) await session.deleteDraft(id);
    session.setCamera(camera, false);
    session.setFrame(12);
    session.setTool("comment");
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  }, camera);
}

async function stream(page: Page) {
  await page.getByLabel("Message to ChatGPT", { exact: true }).fill("Check this walk");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("list", { name: "Conversation" }).getByText("Pass 1", { exact: true }).waitFor();
}

it("keeps the correct pose, camera and source targets through viewport input, streaming, captures and reload", async () => {
  const work = await realpath(await mkdtemp(join(tmpdir(), "arcue-viewport-")));
  const file = join(work, "game", "subject.fbx");
  const env = desktopEnv(join(work, "data"), { HOME: work, USERPROFILE: work, FAKE_CODEX_SCENARIOS: "long" });
  let app: ElectronApplication | undefined;
  let page: Page | undefined;
  try {
    await rm(output, { recursive: true, force: true });
    await mkdir(output, { recursive: true });
    await mkdir(join(work, "game", ".git"), { recursive: true });
    await copyFile(join(repo, "samples", "beetle.fbx"), file);
    app = await _electron.launch({ executablePath: electron, args: [...rendererSwitches, desktop], env });
    page = await app.firstWindow();
    await (await app.browserWindow(page)).evaluate((window) => window.setContentSize(1280, 820));
    await page.waitForFunction(() => window.arcueWindow?.client.connectionState === "connected");
    const opening = performance.now();
    await promisify(execFile)(process.execPath, [cli, "open", file, "--clip", walk, "--frame", "12"], {
      env,
      cwd: work,
      timeout: 25_000,
    });
    await page.waitForFunction(() => {
      const session = window.arcueWindow.store.activeSession();
      return session?.showsCurrentScene() && session.currentFrame() === 12;
    });
    await page.getByLabel("Message to ChatGPT", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    await reset(page, camera);
    await runScenario(page, file, opening);
  } catch (error) {
    await page?.screenshot({ path: join(output, "failure.png"), scale: "css" }).catch(() => undefined);
    throw error;
  } finally {
    await app?.close().catch(() => undefined);
    await rm(work, { recursive: true, force: true });
  }
}, 180_000);

async function runScenario(page: Page, file: string, opening: number) {
  const probe = await page.evaluateHandle(viewportProbe);
  const environment = {
    os: process.platform,
    architecture: process.arch,
    cpu: cpus()[0]?.model,
    cores: cpus().length,
    ...(await probe.evaluate((p) => p.environment)),
  };
  const initial = await probe.evaluate((p) => p.frame());
  const samples: Sample[] = [];
  const setup = performance.now() - opening;
  let phase = "cold";
  const arm = (action: Gesture) =>
    probe.evaluate((p, args) => p.arm(args.action, args.capture), {
      action,
      capture: phase === "stream" || action === "reload",
    });
  async function finish() {
    const { screenshot, pixels, ...sample } = await probe.evaluate((p) => p.finish());
    const { gesture, before, drawn } = sample;
    const name = gesture === "reload" ? "reload" : `${phase}-${gesture}`;
    samples.push({ name, ...sample });
    await writeFile(join(output, "trace.json"), JSON.stringify({ environment, setup, samples }, null, 2));
    if (pixels) await writeFile(join(output, `${name}-first.png`), Buffer.from(pixels, "base64"));
    if (phase === "cold" || phase === "stream" || phase === "reloaded") {
      await page.screenshot({ path: join(output, `${name}.png`), scale: "css" });
    }
    if ((phase === "stream" && gesture === "scrub") || gesture === "save") {
      if (!screenshot) throw new Error(`Missing ${name} capture`);
      const bytes = Buffer.from(screenshot, "base64");
      expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      if (!phase.startsWith("warm")) await writeFile(join(output, `${name}-capture.png`), bytes);
    }
    expect(before.current).toBe(true);
    expect(drawn.current).toBe(true);
    if (gesture === "reload" || (phase === "stream" && ["paint", "scrub", "orbit"].includes(gesture))) {
      expect(sample.colors?.subject).toBeGreaterThan(0.02);
      expect(sample.colors?.subject).toBeLessThan(0.9);
      if (gesture === "paint") expect(sample.colors?.feedback).toBeGreaterThan(0.002);
      else if (gesture !== "reload") expect(sample.colors?.feedback).toBeLessThan(0.001);
    }
    if (gesture === "reload") {
      expect(drawn.version).not.toBe(initial.version);
      expect(drawn.pose).not.toBe(initial.pose);
      expect(drawn.clip).toBeNull();
      expect(drawn.camera).toEqual(camera);
    } else {
      expect(drawn.version).toBe(before.version);
      expect(drawn.clip).toBe(before.clip);
      if (gesture === "scrub") {
        expect(drawn.frame).toBe(20);
        expect(drawn.pose).not.toBe(before.pose);
      } else {
        expect(drawn.frame).toBe(before.frame);
        expect(drawn.pose).toBe(before.pose);
      }
      if (gesture === "orbit") {
        expect(drawn.camera.position[0]).toBeLessThan(before.camera.position[0] - 0.01);
        expect(drawn.camera.target).toEqual(before.camera.target);
        expect(Math.hypot(drawn.camera.position[0], drawn.camera.position[2])).toBeCloseTo(1, 5);
      } else expect(drawn.camera).toEqual(before.camera);
    }
    if (sample.target) expect(sample.anchorVersion).toBe(drawn.version);
    return sample;
  }
  const rect = await page.locator(".arcue-vp-surface").boundingBox();
  if (!rect) throw new Error("No 3D view");
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  const field = page.getByRole("textbox", { name: "Comment text" });
  const pin = async (left = x, top = y) => {
    await arm("pin");
    await page.mouse.click(left, top);
    await field.waitFor();
    const sample = await finish();
    expect(sample.target?.kind).toBe("surface");
    return sample;
  };
  let scrubbed: number | undefined;
  for (phase of ["cold", "warm-1", "warm-2", "warm-3", "stream"]) {
    if (phase !== "cold") await reset(page, camera);
    if (phase === "stream") await stream(page);
    const first = await pin();
    expect(first.drawn).toMatchObject({ version: initial.version, clip: walk, frame: 12, pose: initial.pose });
    expect(first.drawn.camera).toEqual(camera);
    expect(first.target).toEqual(point);
    await field.fill("Lift the body here.");
    await arm("save");
    await field.press("Enter");
    await field.waitFor({ state: "hidden" });
    const saved = await finish();
    expect(saved.target).toEqual(point);
    expect(saved.capturedPose).toBe(first.drawn.pose);
    await reset(page, camera);
    await page.mouse.move(x - 24, y);
    await page.mouse.down();
    await arm("paint");
    await page.mouse.move(x + 24, y);
    await page.mouse.up();
    await field.waitFor();
    const paint = await finish();
    expect(paint.target).toEqual(region);
    await page.keyboard.press("Escape");
    await field.waitFor({ state: "hidden" });
    const ruler = await page.locator(".tl-ruler").boundingBox();
    if (!ruler) throw new Error("Missing timeline");
    await page.mouse.move(ruler.x + (ruler.width * 12) / 30, ruler.y + 10);
    await page.mouse.down();
    await arm("scrub");
    await page.mouse.move(ruler.x + (ruler.width * 20) / 30, ruler.y + 10);
    await page.mouse.up();
    const scrub = await finish();
    scrubbed ??= scrub.drawn.pose;
    expect(scrub.drawn.pose).toBe(scrubbed);
    await page.mouse.move(x, y);
    await page.mouse.down({ button: "right" });
    await arm("orbit");
    await page.mouse.move(x + 60, y);
    await page.mouse.up({ button: "right" });
    const orbit = await finish();
    expect(orbit.drawn.pose).toBe(scrubbed);
    if (phase === "stream") {
      expect(first.before.agentChars).toBeGreaterThan(0);
      expect(orbit.drawn.agentChars).toBeGreaterThan(first.before.agentChars);
      await page.evaluate(async () => {
        window.arcueWindow.store.activeSession()?.setFrame(5);
        await new Promise(requestAnimationFrame);
      });
      const reference = await probe.evaluate((p) => p.frame());
      expect(reference.frame).toBe(5);
      expect(scrub.capturedPose).toBe(reference.pose);
      expect(scrub.drawn.pose).not.toBe(reference.pose);
    }
  }
  phase = "hovered";
  await page.mouse.move(1, 1);
  await reset(page, camera);
  await page.mouse.move(x, y);
  await page.waitForFunction(
    () => document.querySelector<HTMLElement>(".arcue-vp-surface")?.style.cursor === "crosshair",
  );
  expect((await pin()).target).toEqual(point);
  phase = "reloaded";
  await reset(page, camera);
  await arm("reload");
  await copyFile(join(repo, "samples", "stone-striker.fbx"), file);
  const reload = await finish();
  await page.waitForFunction(() => window.arcueWindow.store.activeSession()?.showsCurrentScene());
  await page.evaluate(() => window.arcueWindow.store.activeSession()?.setClip("StoneResonatorRig|Walk", 12));
  await reset(page, stone);
  // The center lands on a shared edge of the belt. This spot is inside the same triangle on both renderers.
  const stoneX = x + 5;
  const stoneY = y - 1;
  const next = await pin(stoneX, stoneY);
  expect(next.drawn).toMatchObject({ version: reload.drawn.version, clip: "StoneResonatorRig|Walk", frame: 12 });
  expect(next.target).toMatchObject({ mesh: "Body_LOD0", vertices: [1418, 1425, 1424] });
  if (next.target?.kind !== "surface") throw new Error("Missing Stone Striker pin");
  expect(Math.min(...next.target.weights)).toBeGreaterThan(0.1);
  await checkReloadPick(page, file, stoneX, stoneY);
  await report(environment, setup, samples);
}

/** Hold the next texture upload at the boundary between the new session and the old displayed mesh. */
async function checkReloadPick(page: Page, file: string, x: number, y: number) {
  await reset(page, stone);
  const gate = await page.evaluateHandle(() => {
    const session = window.arcueWindow.store.activeSession();
    const view = session?.viewport;
    if (!session || !view) throw new Error("No 3D view");
    const displayed = session.state.get().version;
    let picked: string | null = null;
    const detach = view.on("pinPlaced", ({ anchor }) => {
      picked = anchor.mesh;
    });
    const loading = Promise.withResolvers<void>();
    const setScene = view.setScene.bind(view);
    view.setScene = async (scene) => {
      await loading.promise;
      return setScene(scene);
    };
    return () => {
      detach();
      const { version, box } = session.state.get();
      loading.resolve();
      return { displayed, version, picked, accepted: box?.anchorVersion ?? null };
    };
  });
  await copyFile(join(repo, "samples", "beetle.fbx"), file);
  await page.waitForFunction(() => window.arcueWindow.store.activeSession()?.showsCurrentScene() === false);
  await page.mouse.click(x, y);
  const result = await gate.evaluate((release) => release());
  await writeFile(join(output, "reload-pick.json"), JSON.stringify(result, null, 2));
  await page.waitForFunction(() => window.arcueWindow.store.activeSession()?.showsCurrentScene());
  expect(result.displayed).not.toBe(result.version);
  expect(result.picked).toBe("Body_LOD0");
  expect.soft(result.accepted, "A stale pick must never carry the new model version").toBeNull();
}

async function report(environment: object, setup: number, samples: Sample[]) {
  const rows = samples.map(({ name, gesture, submitted, gpuReady, nextFrame, stages }) => ({
    name,
    gesture,
    submittedMs: Math.round(submitted),
    readyMs: Math.round(Math.max(gpuReady, nextFrame)),
    syncReads: stages.filter((s) => s.name === "readRenderTargetPixels").length,
    asyncReads: stages.filter((s) => s.name === "readRenderTargetPixelsAsync").length,
    resizeCount: stages.filter((s) => s.name === "setSize" || s.name === "setDrawingBufferSize").length,
    captureMs: stages.find((s) => s.name === "screenshot")?.ms,
  }));
  const warm = ["pin", "save", "paint", "scrub", "orbit"].map((gesture) => {
    const times = rows
      .filter((s) => s.name.startsWith("warm-") && s.gesture === gesture)
      .map((s) => s.readyMs)
      .sort((a, b) => a - b);
    return { gesture, minMs: times[0], medianMs: times[1], maxMs: times[2] };
  });
  await writeFile(join(output, "result.json"), JSON.stringify({ environment, setup, warm, rows }, null, 2));
  console.table(warm);
  if (baseline !== null) {
    const profile = z
      .object({
        environment: z.record(z.string(), z.unknown()),
        warm: z.array(z.object({ gesture: z.string(), minMs: z.number(), maxMs: z.number() })),
      })
      .parse(JSON.parse(baseline));
    expect(environment, "Compare runs on the same renderer, hardware and viewport").toEqual(profile.environment);
    for (const current of warm) {
      const prior = profile.warm.find((s) => s.gesture === current.gesture);
      if (!prior) throw new Error(`No reference timing for ${current.gesture}`);
      const margin = Math.max(1000 / 60, prior.maxMs - prior.minMs);
      expect
        .soft(current.minMs, `All warm ${current.gesture} gestures regressed`)
        .toBeLessThanOrEqual(prior.maxMs + margin);
    }
  }
  for (const row of rows) {
    if (row.gesture === "paint") expect(row.syncReads, row.name).toBeLessThanOrEqual(1);
    if (row.gesture === "save") {
      expect(row.captureMs, row.name).toBeDefined();
      expect(row.syncReads, row.name).toBe(0);
      expect(row.resizeCount, row.name).toBeLessThanOrEqual(2);
    }
    if (row.gesture === "pin") expect(row.syncReads, row.name).toBeLessThanOrEqual(1);
    if (row.name === "hovered-pin") expect(row.syncReads + row.asyncReads, row.name).toBe(0);
  }
}
