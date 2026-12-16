import { expect, test } from "@playwright/test";
import { readyAsset } from "./ready-asset";

test("hidden tabs and reduced motion take precedence over component and inline styles", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/?sample=crate");
  await readyAsset(page, "crate.fbx");
  await page.evaluate(() => window.arcue.openSample("blob"));
  await readyAsset(page, "blob.fbx");
  const hidden = page.locator(".ws[hidden]");
  await hidden.evaluate((element) => element.style.setProperty("display", "grid"));
  await expect(hidden).toHaveCSS("display", "none");

  await page.addStyleTag({
    content: `
      @keyframes check-motion { to { opacity: 0.9 } }
      #app .ws::before, #app .ws::after {
        content: "";
        animation: check-motion 10s infinite;
        transition: opacity 10s;
      }
    `,
  });
  const active = page.locator(".ws:not([hidden])");
  await active.evaluate((element) => {
    element.style.animation = "check-motion 10s infinite";
    element.style.transition = "opacity 10s";
  });
  const motion = () =>
    active.evaluate((element) =>
      [null, "::before", "::after"].map((pseudo) => {
        const style = getComputedStyle(element, pseudo);
        return [style.animationName, style.transitionProperty];
      }),
    );
  const moving = Array.from({ length: 3 }, () => ["check-motion", "opacity"]);
  expect(await motion()).toEqual(moving);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(motion).toEqual(Array.from({ length: 3 }, () => ["none", "none"]));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect.poll(motion).toEqual(moving);
});
