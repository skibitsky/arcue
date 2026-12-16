import type { Page } from "@playwright/test";

export async function readyAsset(page: Page, file: string) {
  const ready = await page.waitForFunction((name) => {
    const { store } = window.arcue;
    for (const tab of store.state.get().tabs) {
      const state = store.session(tab.id)?.state.get();
      if (!state || state.summary.name !== name) continue;
      const { assetId, version, status, error } = state.summary;
      if (status === "failed" || state.sceneError)
        throw new Error(error ?? state.sceneError ?? `${name} failed to load.`);
      if (status === "ready" && version && state.version === version && state.viewportReady)
        return { assetId, version };
    }
    return null;
  }, file);
  const asset = await ready.jsonValue();
  await ready.dispose();
  if (!asset) throw new Error(`${file} did not load.`);
  return asset;
}
