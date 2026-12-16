import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { fromNativePath } from "@arcue/platform-node";
import { type ChatState, roundDataSchema, type ViewState } from "@arcue/protocol";
import { _electron, type ElectronApplication, type Page } from "playwright";
import { expect, it } from "vitest";
import { z } from "zod";
import { withDesktopTools } from "../scripts/desktop-tools.ts";
import { parseLog, sessionReport } from "../src/diagnostics/session-report.ts";
import { desktopEnv } from "./environment.ts";
import { rendererSwitches } from "./rendering.ts";

const desktop = resolve(import.meta.dirname, "..");
const repo = resolve(desktop, "../..");
const electron = createRequire(import.meta.url)("electron") as string;
const cli = join(repo, "apps/cli/dist/arcue.js");
const clip = "Armature|Walk";
const frame = 12;
const camera: ViewState["camera"] = { position: [0.6, 0.52, 0.8], target: [0, 0.16, 0], up: [0, 1, 0], fov: 35 };
const note = "Does the shell dip here?";
const output = join(desktop, "test-results", "chat-overlap");
const run = promisify(execFile);

async function connected(app: ElectronApplication) {
  const page = await app.firstWindow({ timeout: 20_000 });
  await page.waitForFunction(() => window.arcueWindow?.client.connectionState === "connected");
  return page;
}

async function ready(page: Page, file: string) {
  await page.waitForFunction(
    ({ file, clip, frame }) => {
      const session = window.arcueWindow.store.activeSession();
      const view = session?.state.get();
      if (view?.sceneError || view?.summary.status === "failed")
        throw new Error(view.sceneError ?? view.summary.error ?? "Import failed");
      return (
        view?.summary.path === file &&
        view.viewportReady &&
        view.version === view.summary.version &&
        view.clip === clip &&
        session?.currentFrame() === frame
      );
    },
    { file: fromNativePath(file), clip, frame },
  );
  await page.getByLabel("Message to ChatGPT", { exact: true }).waitFor();
}

async function pin(page: Page) {
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await page.locator(".arcue-vp-surface").click();
  const field = page.getByRole("textbox", { name: "Comment text" });
  await field.fill(note);
  await field.press("Enter");
  await field.waitFor({ state: "hidden" });
  await page.getByLabel("Comments to send").getByText(note, { exact: true }).waitFor();
}

async function savedPin(work: string, message: string) {
  const folder = join(work, "game/.arcue/reviews/beetle.fbx/rounds/round-1");
  const round = roundDataSchema.parse(JSON.parse(await readFile(join(folder, "round.json"), "utf8")));
  expect(round.round).toBe(1);
  expect(round.comments).toHaveLength(1);
  const [comment] = round.comments;
  expect(comment).toMatchObject({ text: note, time: { clip, frame }, anchorState: "exact", target: { kind: "point" } });
  expect(comment?.camera.position).toEqual(camera.position);
  if (comment?.target?.kind !== "point") throw new Error("Missing pin");
  expect(comment.target.weights.reduce((total, x) => total + x, 0)).toBeCloseTo(1);
  expect(comment.screenshot).toBe(`${comment.id}.png`);
  const image = await readFile(join(folder, `${comment.id}.png`));
  expect(image.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  const input = z
    .tuple([
      z.object({ type: z.literal("text"), text: z.literal(message) }),
      z.object({ type: z.literal("text"), text: z.string() }),
      z.object({ type: z.literal("localImage"), path: z.string() }),
    ])
    .parse(JSON.parse(await readFile(join(work, "review-input.json"), "utf8")));
  const prompt = (await readFile(join(folder, "prompt.md"), "utf8")).trim();
  expect(input[1].text).toContain(prompt);
  expect(prompt).toContain(`Clip "Walk", frame ${frame}`);
  expect(prompt).toContain(`point on "${comment.target.mesh}"`);
  expect(prompt).toContain(note);
  expect(await realpath(input[2].path)).toBe(await realpath(join(folder, `${comment.id}.png`)));
  await writeFile(join(output, `${comment.id}.png`), image);
  await writeFile(join(output, "round.json"), JSON.stringify(round, null, 2));
  return { pinId: comment.id, image };
}

async function send(page: Page, text: string) {
  const id = await page.evaluate(() => window.arcueWindow.store.state.get().chat.id);
  const field = page.getByLabel("Message to ChatGPT", { exact: true });
  await field.fill(text);
  const button = page.getByRole("button", { name: "Send", exact: true });
  await button.evaluate((element) =>
    element.addEventListener("click", () => performance.mark("send"), { capture: true, once: true }),
  );
  await button.click();
  await page.getByRole("list", { name: "Conversation" }).getByText(text, { exact: true }).waitFor();
  const visibleMs = await page.evaluate(() =>
    Math.round(performance.measure("send to visible message", "send").duration),
  );
  return { id, visibleMs };
}

function readChat(page: Page, chatId: string): Promise<ChatState> {
  return page.evaluate((chatId) => window.arcueWindow.client.query("chat.get", { chatId }), chatId);
}

async function completed(page: Page, chatId: string, text: string) {
  await expect.poll(async () => (await readChat(page, chatId)).status, { timeout: 20_000 }).toBe("idle");
  const { items, model, queue, frozen } = await readChat(page, chatId);
  expect(model?.name).toBe("beetle.fbx");
  expect(queue).toEqual([]);
  expect(frozen).toBeNull();
  expect(items.flatMap((item) => (item.kind === "user" ? [item.text] : []))).toEqual([text]);
  expect(items.flatMap((item) => (item.kind === "turn" ? [item.outcome] : []))).toEqual(["completed"]);
  expect(items.filter((item) => item.kind === "step" && item.state !== "done")).toEqual([]);
  return { chatId, items };
}

const toolConfig = z.object({
  mcp_servers: z.object({
    arcue: z.object({
      command: z.string(),
      cwd: z.string(),
      args: z.array(z.string()),
      env: z.record(z.string(), z.string()),
      disabled_tools: z.array(z.string()),
    }),
  }),
});

async function render(
  app: ElectronApplication,
  file: string,
  data: string,
  config: string,
  pinImage: Buffer,
  chatId: string,
) {
  const { arcue } = toolConfig.parse(JSON.parse(await readFile(config, "utf8"))).mcp_servers;
  expect(await realpath(arcue.command)).toBe(await realpath(electron));
  expect(arcue.args).toEqual([cli, "mcp", "--core", "desktop"]);
  expect(arcue.env).toEqual({ ELECTRON_RUN_AS_NODE: "1", ARCUE_USER_DATA: data, ARCUE_CHAT_ID: chatId });
  expect(arcue.disabled_tools).toEqual(["send_round"]);
  expect(await realpath(arcue.cwd)).toEqual(await realpath(dirname(file)));
  expect(await readFile(join(data, "agents/skills/arcue-app/SKILL.md"), "utf8")).toContain("name: arcue-app");
  return withDesktopTools(
    electron,
    arcue.args,
    desktopEnv(data, arcue.env),
    async (client) => {
      const models = await client.callTool({ name: "list_models", arguments: {} });
      expect(models.isError).toBeFalsy();
      expect(JSON.stringify(models.content)).toContain("beetle.fbx");
      const feedback = await client.callTool({
        name: "get_comments",
        arguments: { path: file, status: ["sent"], screenshots: true },
      });
      expect(feedback.isError).toBeFalsy();
      expect(JSON.stringify(feedback.content)).toContain(note);
      const images = z
        .array(z.looseObject({ type: z.string() }))
        .parse(feedback.content)
        .filter((part) => part.type === "image");
      expect(images).toHaveLength(1);
      expect(images[0]?.data === pinImage.toString("base64"), "MCP returned the original pin screenshot").toBe(true);
      const start = performance.now();
      const shot = await client.callTool({
        name: "screenshot",
        arguments: { path: file, clip, frame, width: 800, height: 500 },
      });
      const renderMs = Math.round(performance.now() - start);
      expect(shot.isError).toBeFalsy();
      const content = z.array(z.looseObject({ type: z.string() })).parse(shot.content);
      expect(
        content.some((part) => part.type === "text" && String(part.text).includes(`at clip "${clip}", frame ${frame}`)),
      ).toBe(true);
      const png = z
        .object({ mimeType: z.literal("image/png"), data: z.string() })
        .parse(content.find((part) => part.type === "image"));
      const bytes = Buffer.from(png.data, "base64");
      await writeFile(join(output, "frame-12.png"), bytes);
      const pixels = await app.evaluate(({ nativeImage }, bytes) => {
        const image = nativeImage.createFromBuffer(Buffer.from(bytes, "base64"));
        const bitmap = image.toBitmap();
        let lit = 0;
        for (let index = 0; index < bitmap.length; index += 4) if ((bitmap[index + 1] ?? 0) > 90) lit++;
        return { ...image.getSize(), bright: lit / (bitmap.length / 4) };
      }, png.data);
      expect(pixels).toMatchObject({ width: 800, height: 500 });
      expect(pixels.bright).toBeGreaterThan(0.02);
      expect(pixels.bright).toBeLessThan(0.9);
      return { renderMs, ...pixels };
    },
    arcue.cwd,
  );
}

async function diagnostics(data: string) {
  const logs = (
    await Promise.all(
      ["core.log", "main.log"].map(async (name) => parseLog(await readFile(join(data, "logs", name), "utf8"), name)),
    )
  ).flat();
  const report = sessionReport({
    logs,
    rollouts: new Map(),
    since: 0,
    time: (at) => new Date(at).toISOString().slice(11, 23),
  });
  await writeFile(join(output, "report.md"), report);
  const trace = z.looseObject({
    event: z.string(),
    chatId: z.string(),
    traceId: z.string().nullable(),
    comments: z.number().optional(),
  });
  const events = logs
    .filter((line) => line.message.startsWith("chat-trace "))
    .map((line) => ({ at: line.at, ...trace.parse(JSON.parse(line.message.slice("chat-trace ".length))) }));
  const slow = logs
    .filter((line) => line.message.startsWith("ui-trace "))
    .map((line): unknown => JSON.parse(line.message.slice("ui-trace ".length)));
  const { stdout } = await run(
    process.execPath,
    [join(desktop, "scripts/session-report.ts"), "--data", data, "--since", new Date(0).toISOString(), "--share"],
    { env: desktopEnv(data) },
  );
  await writeFile(join(output, "signals.json"), stdout);
  await writeFile(join(output, "trace.json"), JSON.stringify({ events, slow }, null, 2));
  return { report, events, signals: JSON.parse(stdout) as unknown };
}

it("runs two chats on the same model, reaches the desktop tools and restores both turns", async () => {
  const work = await realpath(await mkdtemp(join(tmpdir(), "arcue-chat-")));
  const data = join(work, "data");
  const file = join(work, "game", "beetle.fbx");
  const config = join(work, "tools.json");
  const env = desktopEnv(data, {
    HOME: work,
    USERPROFILE: work,
    FAKE_CODEX_SCENARIOS: "review,table",
    FAKE_CODEX_CAPTURE: work,
  });
  const launch = () => _electron.launch({ executablePath: electron, args: [...rendererSwitches, desktop], env });
  let app: ElectronApplication | undefined;
  let page: Page | undefined;
  const first = "Check the walk";
  const second = "List clips as a table";
  try {
    await rm(output, { recursive: true, force: true });
    await mkdir(output, { recursive: true });
    await mkdir(join(work, "game", ".git"), { recursive: true });
    await copyFile(join(repo, "samples", "beetle.fbx"), file);
    app = await launch();
    page = await connected(app);
    await run(process.execPath, [cli, "open", file, "--clip", clip, "--frame", String(frame)], {
      env,
      cwd: work,
      timeout: 25_000,
    });
    await ready(page, file);
    await page.evaluate((camera) => window.arcueWindow.store.activeSession()?.setCamera(camera, false), camera);
    await pin(page);
    await page.screenshot({ path: join(output, "before.png"), scale: "css" });
    const { id: a, visibleMs: firstVisibleMs } = await send(page, first);
    const answer = page.getByRole("button", { name: "Only this frame" });
    await answer.waitFor();
    expect((await readChat(page, a)).status).toBe("waiting");
    const { pinId, image } = await savedPin(work, first);
    await page.screenshot({ path: join(output, "question.png"), scale: "css" });
    const renderInfo = await render(app, file, data, config, image, a);
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await page.waitForFunction((id) => window.arcueWindow.store.state.get().chat.id !== id, a);
    const { id: b, visibleMs: secondVisibleMs } = await send(page, second);
    expect(a).not.toBe(b);
    await page.getByText("Another chat is also working on beetle.fbx.", { exact: true }).waitFor();
    await page.getByRole("table").waitFor();
    const table = await completed(page, b, second);
    expect(table.items.find((item) => item.kind === "user")).toMatchObject({ comments: [] });
    expect((await readChat(page, a)).status).toBe("waiting");
    await page.screenshot({ path: join(output, "overlap.png"), scale: "css" });
    await page.getByRole("button", { name: /^Chats/ }).click();
    await page.getByRole("button", { name: /Check the walk/ }).click();
    await answer.click();
    await page.getByText("I received the pin and its screenshot.", { exact: false }).waitFor();
    const question = await completed(page, a, first);
    expect(question.items.find((item) => item.kind === "user")).toMatchObject({ comments: [pinId], round: 1 });
    expect(question.items).toContainEqual(expect.objectContaining({ kind: "request", state: "answered" }));
    await app.close();
    app = await launch();
    page = await connected(app);
    await ready(page, file);
    expect(await page.evaluate(() => window.arcueWindow.store.activeSession()?.viewState()?.camera.position)).toEqual(
      camera.position.map((value) => expect.closeTo(value, 4)),
    );
    const restored = [await completed(page, a, first), await completed(page, b, second)];
    expect(restored).toEqual([question, table]);
    await page.getByText(first, { exact: true }).first().waitFor();
    await page.getByText("I received the pin and its screenshot.", { exact: false }).waitFor();
    await page.screenshot({ path: join(output, "restored.png"), scale: "css" });
    await app.close();
    app = undefined;
    const { events, report, signals } = await diagnostics(data);
    expect(signals).toMatchObject({ turns: [{ outcome: "completed" }, { outcome: "completed" }] });
    expect(events.filter((event) => event.event === "sent").map((event) => event.comments)).toEqual([1, 0]);
    const turns = events.filter((event) => event.event === "turn");
    expect(turns).toHaveLength(2);
    expect(turns.map((turn) => turn.chatId)).toEqual([b, a]);
    expect(new Set(turns.map((turn) => turn.traceId)).size).toBe(2);
    for (const turn of turns) {
      expect(turn).toMatchObject({ outcome: "completed", failed: 0, stopped: 0 });
      expect(events.filter((event) => event.traceId === turn.traceId && event.event === "first-text")).toHaveLength(1);
    }
    expect(report.match(/completed in/g)).toHaveLength(2);
    expect(report).not.toMatch(/did not end|unknown outcome/);
    const summary = {
      model: "beetle.fbx",
      clip,
      frame,
      provider: "fake Codex",
      render: renderInfo,
      clickToVisibleMs: [firstVisibleMs, secondVisibleMs],
      chats: restored.map((chat) => ({ id: chat.chatId, items: chat.items.map((i) => ({ id: i.id, kind: i.kind })) })),
      restored: true,
    };
    await writeFile(join(output, "result.json"), JSON.stringify(summary, null, 2));
  } catch (error) {
    await page?.screenshot({ path: join(output, "failure.png"), scale: "css" }).catch(() => undefined);
    await diagnostics(data).catch(() => undefined);
    throw error;
  } finally {
    await app?.close().catch(() => undefined);
    await rm(work, { recursive: true, force: true });
  }
}, 120_000);
