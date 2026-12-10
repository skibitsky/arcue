import type { AssetSummary, CoreClient, QueryOutput } from "@arcue/protocol";

/**
 * Reads an open model's file again, so that its latest export is on screen, and returns the model and the latest
 * version before it that Arcue still holds. Fails, without reading it, for a model that is still loading for the first
 * time, and when Arcue holds no earlier version.
 */
export async function versionBefore(
  client: CoreClient,
  assetId: string,
): Promise<{ asset: AssetSummary; version: string }> {
  const summary = async () => {
    const { assets } = await client.query("asset.list", {});
    const asset = assets.find((entry) => entry.assetId === assetId);
    if (!asset) throw new Error("Arcue closed the model.");
    return asset;
  };
  const before = await summary();
  if (before.version !== null) await client.execute("asset.reload", { assetId });
  const asset = before.version === null ? before : await summary();
  return { asset, version: earlierVersion(asset) };
}

/** The latest version before the one on screen that Arcue still holds. */
function earlierVersion(asset: AssetSummary): string {
  const version = asset.earlierVersions?.[0];
  if (version === undefined) throw noEarlierVersion(asset.name);
  return version;
}

export function noEarlierVersion(name: string): Error {
  return new Error(
    `Arcue holds no earlier version of ${name}. It keeps the last versions it loaded while the model was open, until it stops: export the model again while Arcue has it open, then compare.`,
  );
}

/** Shows the version beside the one on screen with the heatmap, and says what changed. */
export async function compareInView(client: CoreClient, asset: AssetSummary, version: string): Promise<string> {
  await client.execute("view.compare", { assetId: asset.assetId, version });
  return describeDiff(await client.query("scene.diff", { assetId: asset.assetId, from: version }));
}

/** What changed at rest from one version to the other, a line per mesh that changed. */
export function describeDiff(diff: QueryOutput<"scene.diff">): string {
  const lines = diff.meshes.flatMap((mesh) => {
    const moved = `${mesh.moved.toLocaleString("en-US")} of ${mesh.vertices.toLocaleString("en-US")} vertices`;
    const distance = formatDistance(mesh.maxDistance);
    if (mesh.change === "added") return [`  ${mesh.mesh}: added`];
    if (mesh.change === "removed") return [`  ${mesh.mesh}: removed`];
    if (mesh.change === "moved") return [`  ${mesh.mesh}: ${moved} moved, up to ${distance}`];
    if (mesh.change === "remeshed") {
      return [
        `  ${mesh.mesh}: remeshed${mesh.moved > 0 ? `, ${moved} off the earlier surface, up to ${distance}` : ""}`,
      ];
    }
    return [];
  });
  const head = `Beside it, version ${diff.from}, with a heatmap of what moved at rest.`;
  return lines.length === 0 ? `${head} Nothing moved.` : [`${head} Changed:`, ...lines].join("\n");
}

function formatDistance(meters: number): string {
  if (meters >= 1) return `${Number(meters.toPrecision(3))} m`;
  if (meters >= 0.01) return `${Number((meters * 100).toPrecision(3))} cm`;
  return `${Number((meters * 1000).toPrecision(3))} mm`;
}
