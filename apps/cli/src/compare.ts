import { isDeepStrictEqual } from "node:util";
import type { AssetSummary, CoreClient, QueryOutput } from "@arcue/protocol";

type Start = QueryOutput<"chat.comparison">;
type Loaded = AssetSummary & { version: string };
const changed = () => new Error("The model changed during comparison. Check the latest version and compare again.");

async function summary(client: CoreClient, assetId: string): Promise<AssetSummary> {
  const { assets } = await client.query("asset.list", {});
  const asset = assets.find((entry) => entry.assetId === assetId);
  if (!asset) throw new Error("Arcue closed the model.");
  return asset;
}

async function reload(client: CoreClient, assetId: string, expected?: string): Promise<Loaded> {
  const { version } = await client.execute("asset.reload", { assetId });
  const asset = await summary(client, assetId);
  if (asset.status !== "ready" || asset.version !== version) throw changed();
  if (expected !== undefined && expected !== version) {
    throw new Error(`Expected version ${expected} of ${asset.name}, but observed ${version}. Check the latest edit.`);
  }
  return { ...asset, version };
}

/**
 * The agent's starting version is immutable. Only a caller outside a chat can fall back to another held version.
 */
export async function versionBefore(
  client: CoreClient,
  assetId: string,
  start?: Start,
  expected?: string,
): Promise<{ asset: Loaded; version: string }> {
  const before = await summary(client, assetId);
  if (before.version === null) throw noEarlierVersion(before.name);
  if (start && start.asset !== before.key) throw changed();
  const asset = await reload(client, assetId, expected);
  if (before.key !== asset.key || before.path !== asset.path) throw changed();
  if (start) {
    if (start.version === asset.version)
      throw new Error(`${asset.name} still shows the starting version ${start.version}. No new export was observed.`);
    return { asset, version: start.version };
  }
  return { asset, version: asset.baseline ?? earlierVersion(asset) };
}

/** Only return evidence if the same two versions produced the measurements and images and the export is still current. */
export async function compareTurn(client: CoreClient, asset: Loaded, start: Start, clip: string | null, frame: number) {
  const { assetId, version: to } = asset;
  const { version: from, camera } = start;
  const pair = { assetId, from, to };
  const measured = async (pose?: { clip: string; frame: number }) => {
    const diff = await client.query("scene.diff", { ...pair, ...(pose ? { pose } : {}) });
    if (diff.from !== from || diff.to !== to || !isDeepStrictEqual(diff.pose, pose)) throw changed();
    return diff;
  };
  const rest = await measured();
  const posed = clip === null ? null : await measured({ clip, frame });
  const { before, after, ...rendered } = await client.execute("view.compareFrames", { ...pair, clip, frame, camera });
  if (!isDeepStrictEqual(rendered, { from, to, clip, frame, camera })) throw changed();
  // A file save during rendering may still be waiting for the file watcher's stability check.
  const latest = await reload(client, assetId, to);
  if (latest.key !== start.asset || latest.path !== asset.path) throw changed();
  return { before, after, comparison: { start, ...rendered, rest, posed } };
}

/** The latest version before the one on screen that Arcue still holds. */
function earlierVersion(asset: AssetSummary): string {
  const version = asset.earlierVersions?.[0];
  if (version === undefined) throw noEarlierVersion(asset.name);
  return version;
}

export function noEarlierVersion(name: string): Error {
  return new Error(
    `Arcue holds no earlier version of ${name}. It keeps the versions it loads while the model is open, until it stops: open the model before changing it, then export again and compare.`,
  );
}

/** Shows the version beside the one on screen, and says what changed at rest. */
export async function compareInView(client: CoreClient, asset: AssetSummary, version: string): Promise<string> {
  await client.execute("view.compare", { assetId: asset.assetId, version });
  return describeChange(client, asset, version);
}

/** What changed at rest from the version to the one `asset` has on screen. */
export async function describeChange(client: CoreClient, asset: AssetSummary, version: string): Promise<string> {
  const shown = asset.version ?? undefined;
  const diff = await client.query("scene.diff", {
    assetId: asset.assetId,
    from: version,
    ...(shown ? { to: shown } : {}),
  });
  const current = await summary(client, asset.assetId);
  if (
    diff.from !== version ||
    diff.to !== shown ||
    current.version !== shown ||
    current.status !== "ready" ||
    current.key !== asset.key
  )
    throw changed();
  return describeDiff(diff);
}

/** Why a comparison failed, for a result that still shows the model. */
export function compareFailure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A line per mesh that changed, at rest or at the exact measured frame. */
export function describeDiff(diff: QueryOutput<"scene.diff">): string {
  const lines = diff.meshes.flatMap((mesh) => {
    const moved = `${mesh.moved.toLocaleString("en-US")} of ${mesh.vertices.toLocaleString("en-US")} vertices`;
    const distance = formatDistance(mesh.maxDistance);
    if (mesh.change === "added") return [`  ${mesh.mesh}: added`];
    if (mesh.change === "removed") return [`  ${mesh.mesh}: removed`];
    if (mesh.change === "moved") return [`  ${mesh.mesh}: ${moved} moved, up to ${distance}`];
    if (mesh.change === "remeshed") {
      return [
        `  ${mesh.mesh}: remeshed${mesh.moved > 0 ? `, ${mesh.moved.toLocaleString("en-US")} vertices of either version off the other's surface, up to ${distance}` : ""}`,
      ];
    }
    return [];
  });
  const head = diff.pose ? "" : `Beside it, the earlier version ${diff.from}. `;
  const where = diff.pose ? `at clip "${diff.pose.clip}", frame ${diff.pose.frame}` : "at rest";
  return lines.length === 0 ? `${head}Nothing moved ${where}.` : [`${head}Changed ${where}:`, ...lines].join("\n");
}

function formatDistance(meters: number): string {
  if (meters >= 1) return `${Number(meters.toPrecision(3))} m`;
  if (meters >= 0.01) return `${Number((meters * 100).toPrecision(3))} cm`;
  return `${Number((meters * 1000).toPrecision(3))} mm`;
}
