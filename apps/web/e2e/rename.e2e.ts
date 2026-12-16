import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { readyAsset } from "./ready-asset";

const SHOTS = fileURLToPath(new URL("../screenshots/", import.meta.url));

test("follows a model renamed while its tab is open, with its comments, and says so once", async ({ page }) => {
  await page.goto("/?sample=stone-striker");
  const { assetId } = await readyAsset(page, "stone-striker.fbx");
  await page.evaluate(async (id) => {
    await window.arcue.store.session(id)?.addTextComment("Soften the brow.");
  }, assetId);
  await expect(page.getByRole("list", { name: "Drafts" }).getByRole("listitem")).toHaveCount(1);

  await page.evaluate(() => window.arcue.renameFile("/samples/stone-striker.fbx", "/samples/stone-striker-v2.fbx"));
  await expect(page.getByRole("tab", { name: "stone-striker-v2.fbx" })).toBeVisible();
  await expect(page.locator(".toast.is-on")).toHaveText("Continued the review of stone-striker.fbx");
  await page.screenshot({ path: `${SHOTS}rename-followed.png` });

  const after = await page.evaluate(async (id) => {
    const { client } = window.arcue;
    const { assets } = await client.query("asset.list", {});
    const review = await client.query("review.get", { assetId: id });
    return { assets: assets.map((asset) => [asset.assetId, asset.path]), comments: review.comments.length };
  }, assetId);
  expect(after).toEqual({ assets: [[assetId, "/samples/stone-striker-v2.fbx"]], comments: 1 });
  await expect(page.getByRole("list", { name: "Drafts" }).getByRole("listitem")).toHaveCount(1);
  await expect(page.locator(".sb-warn")).toHaveCount(0);
});
