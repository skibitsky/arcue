import { Ulids } from "./comment-ids";
import type { ArcueDatabase } from "./database";

const assetIds = new Ulids("asset_");

/**
 * STAND-IN for step 1's permanent asset id, which `ArcueCore`'s `assetKey` gives until step 1 lands: the `asset` row of
 * the model's path, made the first time. Unlike the real id it doesn't follow a model through a rename.
 */
export function standInAssetKey(database: ArcueDatabase, path: string, root: string | null, now: number): string {
  const find = (row: { id?: unknown } | undefined) => (typeof row?.id === "string" ? row.id : null);
  const query = "SELECT id FROM asset WHERE path = ? ORDER BY seen_at, id LIMIT 1";
  const found = find(database.get(query, [path]));
  if (found !== null) return found;
  return database.transaction((db) => {
    const again = find(db.get(query, [path]));
    if (again !== null) return again;
    const id = assetIds.next(now);
    db.run("INSERT INTO asset (id, path, root, seen_at) VALUES (?, ?, ?, ?)", [id, path, root, now]);
    return id;
  });
}
