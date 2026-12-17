import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { commands, queries, type RoundComment } from "@arcue/protocol";
import type { ElectronApplication, Page } from "playwright";
import { expect } from "vitest";
import { z } from "zod";
import { BEETLE_VERTICES, BODY_VERTICES, WALK_FRAME } from "./beetle-edits.ts";

const clip = "Armature|Walk";
const png = z.object({ type: z.literal("image"), mimeType: z.literal("image/png"), data: z.string() });
const comparison = commands["view.compareFrames"].output.omit({ before: true, after: true }).extend({
  start: queries["chat.comparison"].output,
  rest: queries["scene.diff"].output,
  posed: queries["scene.diff"].output,
});
const proof = z.object({
  content: z.tuple([z.object({ type: z.literal("text"), text: z.string() }), png, png]),
  structuredContent: z.object({ comparison }),
});

export function fileHash(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function pixelDifference(app: ElectronApplication, first: string, second: string) {
  return app.evaluate(
    ({ nativeImage }, images) => {
      const bitmaps = images.map((data) => {
        const image = nativeImage.createFromBuffer(Buffer.from(data, "base64"));
        const { width, height } = image.getSize();
        if (width !== 800 || height !== 500) throw new Error("Missing 800 × 500 render.");
        return image.toBitmap();
      });
      const [a, b] = bitmaps;
      if (!a || !b) throw new Error("Expected two bitmaps.");
      let changed = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (Math.abs((a[i + 1] ?? 0) - (b[i + 1] ?? 0)) > 10) changed++;
      }
      return { changed, total: a.length / 4 };
    },
    [first, second],
  );
}

/** Separate encoders and GPUs can round colors differently. Reject a displaced model or a different pose. */
export async function matchImages(app: ElectronApplication, output: string, first: string, second: string) {
  const image = async (name: string) => (await readFile(join(output, `${name}.png`))).toString("base64");
  const { changed, total } = await pixelDifference(app, await image(first), await image(second));
  expect(changed / total, `${first} compared with ${second}`).toBeLessThan(0.0005);
  return changed;
}

export async function inspectPair(app: ElectronApplication, output: string, name: string, raw: unknown) {
  const {
    content: [summary, before, after],
    structuredContent: { comparison: pair },
  } = proof.parse(raw);
  const pixels = await pixelDifference(app, before.data, after.data);
  for (const [suffix, content] of [
    ["before", before],
    ["after", after],
  ] as const) {
    await writeFile(join(output, `${name}-${suffix}.png`), Buffer.from(content.data, "base64"));
  }
  expect(pixels.changed).toBeGreaterThan(300);
  expect(pixels.changed).toBeLessThan(pixels.total / 2);
  expect(pair).toMatchObject({ clip, frame: WALK_FRAME, camera: pair.start.camera, from: pair.start.version });
  expect(pair.posed.pose).toEqual({ clip, frame: WALK_FRAME });
  for (const diff of [pair.rest, pair.posed]) {
    expect(diff).toMatchObject({ from: pair.from, to: pair.to });
    expect(diff.meshes).toHaveLength(1);
    expect(diff.meshes[0]).toMatchObject({ mesh: "Legs", vertices: BEETLE_VERTICES });
  }
  return { ...pair, pixels, text: summary.text };
}

/** Check every source index, rather than relying on a count or a single maximum. */
export async function measured(page: Page, from: string, to: string, mm: number, moved: number, frame?: number) {
  const input = { from, to, distances: true, ...(frame === undefined ? {} : { pose: { clip, frame } }) };
  const distances = await page.evaluate(async (input) => {
    const { client, store } = window.arcueWindow;
    const session = store.activeSession();
    if (!session) throw new Error("Model closed");
    const result = await client.query("scene.diff", { assetId: session.assetId, ...input });
    const mesh = result.meshes[0];
    if (
      !mesh?.newer ||
      !mesh.older ||
      result.from !== input.from ||
      result.to !== input.to ||
      result.pose?.frame !== input.pose?.frame
    ) {
      throw new Error("Missing distances for this version pair and frame.");
    }
    return { newer: Array.from(mesh.newer), older: Array.from(mesh.older) };
  }, input);
  expect(distances.newer).toHaveLength(BEETLE_VERTICES);
  expect(distances.older).toEqual(distances.newer);
  const wrong = distances.newer.flatMap((meters, index) => {
    const expected = index < moved ? mm : 0;
    return Math.abs(meters * 1000 - expected) < 0.001 ? [] : [{ index, expected, observed: meters * 1000 }];
  });
  expect(wrong.slice(0, 5), `${from} to ${to} at ${frame ?? "rest"}`).toEqual([]);
  return {
    frame: frame ?? "rest",
    moved,
    unchanged: BEETLE_VERTICES - moved,
    maxMm: Math.max(...distances.newer) * 1000,
  };
}

export async function history(page: Page, sha256: string, pin: RoundComment) {
  const inspect = () =>
    page.evaluate(async (id) => {
      const { store, client } = window.arcueWindow;
      const session = store.activeSession();
      if (!session) throw new Error("Model closed");
      const assetId = session.assetId;
      const review = await client.query("review.get", { assetId });
      const { changes } = await client.query("changes.list", { assetId });
      const view = session.state.get();
      return {
        key: review.asset.key,
        version: view.version,
        compare: view.compare?.version,
        changes,
        pin: review.comments.find((c) => c.id === id),
      };
    }, pin.id);
  await expect.poll(async () => (await inspect()).changes[0]?.files[0]?.sha256, { timeout: 15000 }).toBe(sha256);
  const current = await inspect();
  expect(current.version).toBe(current.changes[0]?.to);
  if (!current.version || !current.key || pin.target?.kind !== "point")
    throw new Error("Missing model or original pin");
  expect(pin.target.vertices.every((index) => index < BODY_VERTICES)).toBe(true);
  expect(current.pin).toMatchObject({
    status: "sent",
    madeOnVersion: pin.madeOnVersion,
    anchorVersion: current.version,
    anchorState: "exact",
    time: { clip, frame: WALK_FRAME },
    target: {
      kind: "surface",
      mesh: pin.target.meshPath,
      vertices: pin.target.vertices,
      weights: pin.target.weights.map((weight) => expect.closeTo(weight, 5)),
    },
  });
  return { ...current, version: current.version, key: current.key };
}

export async function readProof(work: string, step: "second" | "animation"): Promise<unknown> {
  return JSON.parse(await readFile(join(work, `${step}.json`), "utf8"));
}
