import { type AgentProvider, askOnce, quickChoice } from "@arcue/agents";
import {
  boundsOfPoints,
  type CameraAnchor,
  type Material,
  type SceneDescription,
  shownByDefault,
  visibleMeshes,
} from "@arcue/scene";
import { oneLine, quotedName } from "./chat-context";
import { Ulids } from "./comment-ids";
import type { ArcueDatabase } from "./database";
import { contentHash } from "./hash";
import { joinPath } from "./paths";
import type { Platform } from "./platform";

/** The width and height of each screenshot a look is written from, in pixels. */
export const LOOK_SIZE = 512;
/** How long a look's text may be, in characters, before names in it are quoted. */
export const LOOK_CHARS = 400;
/** The folder of Arcue's data folder that holds the screenshots of the looks being written. */
export const LOOKS_FOLDER = "looks";
/** How long a look may take, its screenshots and the agent's answer together. */
export const LOOK_MS = 120_000;
/**
 * How long a core's claim on writing a model's look keeps other cores from asking for it, when the core stops without
 * giving it up: longer than a look and the agent's stop take.
 */
export const CLAIM_MS = LOOK_MS + 60_000;
/** How soon a look that failed may be tried again, doubled after each failure up to `MAX_RETRY_MS`. */
export const RETRY_MS = 5_000;
const MAX_RETRY_MS = 10 * 60_000;
/** How soon a look the database could not take is written again, times the tries so far, and how many tries it gets. */
const WRITE_RETRY_MS = 2_000;
const WRITE_TRIES = 5;
/** A folder of screenshots older than this was left by a core that stopped while writing a look. */
const STALE_MS = 60 * 60_000;
/** How many of the model's part names the agent gets. */
const NAMES = 30;
/** Raised when what a look is written from changes, so that every model's look is written again. */
const LOOK_FORMAT = 1;
const FOV = 30;
/** The first of the private-use characters that stand in for part names while they are quoted. */
const MARKS = 0xf0000;

/** The sides a look's screenshots show the model from, in the model's space, which faces +Z with +Y up. */
const VIEWS = [
  { name: "front", direction: [0, 0.15, 1] },
  { name: "three-quarter", direction: [-0.7, 0.35, 0.7] },
  { name: "side", direction: [1, 0.15, 0] },
] as const;

const INSTRUCTIONS =
  "You describe 3D models from screenshots for an assistant that changes them. Reply with the description alone, in plain text.";

/** A model whose look a core wants, as it is open now. */
export interface LookTarget {
  /** The model's permanent key. */
  key: string;
  /** The model's file name. */
  name: string;
  /** The version on screen, whose meshes the look describes. */
  scene: SceneDescription;
  /** A PNG of that version from the camera, `LOOK_SIZE` pixels square. Rejects when no window can draw it. */
  screenshot(camera: CameraAnchor): Promise<Uint8Array>;
}

export interface ModelLooksOptions {
  platform: Platform;
  /** Arcue's database, which keeps each model's look in its `asset` row; null where the host keeps none. */
  database(): ArcueDatabase | null;
  /** The agent that writes looks, or null while none is set up and able to answer. */
  agent(): AgentProvider | null;
  log(message: string): void;
}

/**
 * A model's look: two or three sentences on what it depicts, its style and the parts a person would name, which the
 * agent's quickest model writes at low effort from three screenshots in a conversation it does not keep. It is kept in
 * the model's `asset` row with the fingerprint of what it saw, shared by every chat and both cores, and written again
 * when that changes. A core claims a look in the row before it asks, so one core at a time asks for a model's look;
 * should two write one, the first write wins and the other core takes it. Without a database, a window that shows the
 * model, or an agent that lists such a model and effort, there is no look.
 */
export class ModelLooks {
  readonly #options: ModelLooksOptions;
  readonly #folders = new Ulids("look_");
  /** This core's name in the claims it makes on looks. */
  readonly #claimant: string;
  /** The look this core wrote or took last for each key, which stays when the database holds another core's. */
  readonly #kept = new Map<string, { fingerprint: string; look: string }>();
  /** The fingerprint each key's look is being written for. */
  readonly #writing = new Map<string, string>();
  /** A model whose look was wanted for other meshes while one was being written for it. */
  readonly #waiting = new Map<string, LookTarget>();
  readonly #failures = new Map<string, { fingerprint: string; count: number; retryAt: number }>();
  readonly #timers = new Set<() => void>();
  /** Stops each look being written. */
  readonly #stops = new Set<() => void>();
  /** The models wanted while the agent had listed no models yet, by key, asked for once it lists them. */
  readonly #unlisted = new Map<string, LookTarget>();
  #swept = false;
  #disposed = false;

  constructor(options: ModelLooksOptions) {
    this.#options = options;
    this.#claimant = new Ulids("looks_").next(options.platform.clock.now());
  }

  /** The look of the meshes the scene has, as this core or another wrote it, or null while there is none. */
  look(key: string, scene: SceneDescription): string | null {
    const fingerprint = meshFingerprint(scene);
    if (fingerprint === null) return null;
    const stored = this.#stored(key);
    if (stored?.fingerprint === fingerprint && stored.look !== null) return stored.look;
    const kept = this.#kept.get(key);
    return kept?.fingerprint === fingerprint ? kept.look : null;
  }

  /**
   * Starts writing the look of the target's meshes in the background, unless there is one, one is being written, or
   * one failed a moment ago. Never waits and never throws.
   */
  want(target: LookTarget): void {
    if (this.#disposed) return;
    const fingerprint = meshFingerprint(target.scene);
    if (fingerprint === null || this.look(target.key, target.scene) !== null) return;
    const writing = this.#writing.get(target.key);
    if (writing !== undefined) {
      if (writing !== fingerprint) this.#waiting.set(target.key, target);
      return;
    }
    const failure = this.#failures.get(target.key);
    if (failure?.fingerprint === fingerprint && this.#options.platform.clock.monotonicMs() < failure.retryAt) return;
    if (this.#writable() === null) return;
    const agent = this.#options.agent();
    const choice = agent ? quickChoice(agent.status, { images: true }) : null;
    if (agent === null || choice === null) return;
    const { model, effort } = choice;
    if (model === undefined || effort === undefined) {
      if (agent.status.models.length === 0) this.#untilListed(agent, target);
      return;
    }
    if (!this.#claim(target.key, fingerprint)) return;
    this.#writing.set(target.key, fingerprint);
    void this.#write(target, fingerprint, agent, { model, effort }).finally(() => {
      this.#writing.delete(target.key);
      const next = this.#waiting.get(target.key);
      this.#waiting.delete(target.key);
      if (next) this.want(next);
    });
  }

  /** Wants the target's look again once the agent lists its models, as when it starts for a chat that shows. */
  #untilListed(agent: AgentProvider, target: LookTarget): void {
    const listening = this.#unlisted.size > 0;
    this.#unlisted.set(target.key, target);
    if (listening) return;
    const stop = agent.onStatus((status) => {
      if (status.models.length === 0) return;
      stop();
      this.#stops.delete(stop);
      const targets = [...this.#unlisted.values()];
      this.#unlisted.clear();
      for (const each of targets) this.want(each);
    });
    this.#stops.add(stop);
  }

  /** Stops the looks being written; their screenshots are removed. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const stop of [...this.#stops, ...this.#timers]) stop();
    this.#timers.clear();
  }

  async #write(
    target: LookTarget,
    fingerprint: string,
    agent: AgentProvider,
    choice: { model: string; effort: string },
  ): Promise<void> {
    const { platform, log } = this.#options;
    const started = platform.clock.monotonicMs();
    const before = this.#stored(target.key)?.fingerprint ?? null;
    const folder = joinPath(platform.appDataDir, LOOKS_FOLDER, this.#folders.next(platform.clock.now()));
    const until = Promise.withResolvers<void>();
    const cancelTimer = platform.clock.setTimer(LOOK_MS, until.resolve);
    this.#stops.add(until.resolve);
    const stopped = until.promise.then(() => {
      throw new Error(this.#disposed ? "Arcue stopped." : "It took too long.");
    });
    stopped.catch(() => undefined);
    try {
      await Promise.race([this.#sweep(), stopped]);
      const images: string[] = [];
      for (const [index, camera] of lookCameras(target.scene).entries()) {
        const png = await Promise.race([target.screenshot(camera), stopped]);
        if (!(png instanceof Uint8Array) || png.length === 0) throw new Error("The window drew no screenshot.");
        const path = joinPath(folder, `${VIEWS[index]?.name ?? index}.png`);
        await platform.writeFile(path, png);
        images.push(path);
      }
      const answer = await askOnce(agent, {
        cwd: folder,
        instructions: INSTRUCTIONS,
        prompt: lookPrompt(target),
        images,
        until: until.promise,
        ...choice,
      });
      const look = lookText(answer, partNames(target.scene));
      if (look === null) throw new Error(`${agent.name} said nothing.`);
      this.#failures.delete(target.key);
      this.#kept.set(target.key, { fingerprint, look });
      this.#save(target.key, fingerprint, look, before, 1);
      log(`Wrote the look of ${target.name} in ${platform.clock.monotonicMs() - started} ms.`);
    } catch (error) {
      if (this.#disposed) return;
      const previous = this.#failures.get(target.key);
      const count = previous?.fingerprint === fingerprint ? previous.count : 0;
      const retryAt = platform.clock.monotonicMs() + Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** count);
      this.#failures.set(target.key, { fingerprint, count: count + 1, retryAt });
      log(`Couldn't write the look of ${target.name}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      cancelTimer();
      this.#stops.delete(until.resolve);
      until.resolve();
      this.#release(target.key);
      await platform.remove(folder).catch(() => undefined);
    }
  }

  /**
   * Claims the writing of the key's look in its row, unless another core's claim on it holds or the row has a look of
   * these meshes. False without a row or a writable database.
   */
  #claim(key: string, fingerprint: string): boolean {
    const database = this.#writable();
    if (database === null) return false;
    const now = this.#options.platform.clock.now();
    try {
      const row = database.get("SELECT look_claim, look_claim_until FROM asset WHERE id = ?", [key]);
      if (row === undefined) return false;
      const until = typeof row.look_claim_until === "number" ? row.look_claim_until : 0;
      if (row.look_claim !== null && row.look_claim !== this.#claimant && until > now) return false;
      return database.transaction(
        (db) =>
          db.run(
            `UPDATE asset SET look_claim = ?, look_claim_until = ?
             WHERE id = ? AND (look_claim IS NULL OR look_claim = ? OR look_claim_until <= ?)
             AND NOT (look_version IS ? AND look IS NOT NULL)`,
            [this.#claimant, now + CLAIM_MS, key, this.#claimant, now, fingerprint],
          ).changes === 1,
      );
    } catch (error) {
      this.#options.log(`Couldn't claim a model's look: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /** Gives up this core's claim on the key's look; one that can't be given up runs out. */
  #release(key: string): void {
    try {
      this.#writable()?.transaction((db) =>
        db.run("UPDATE asset SET look_claim = NULL, look_claim_until = NULL WHERE id = ? AND look_claim = ?", [
          key,
          this.#claimant,
        ]),
      );
    } catch {}
  }

  /**
   * Writes the look into the key's row when the row still has the look it had before the look was written, as the first
   * of two cores to write one wins. When another core's write won for the same meshes, its look is the one kept.
   */
  #save(key: string, fingerprint: string, look: string, before: string | null, attempt: number): void {
    const database = this.#writable();
    if (database === null || this.#disposed) return;
    try {
      const written = database.transaction(
        (db) =>
          db.run("UPDATE asset SET look = ?, look_version = ? WHERE id = ? AND look_version IS ?", [
            look,
            fingerprint,
            key,
            before,
          ]).changes === 1,
      );
      const stored = written ? null : this.#stored(key);
      if (stored?.fingerprint === fingerprint && stored.look !== null) {
        this.#kept.set(key, { fingerprint, look: stored.look });
      }
    } catch (error) {
      if (database.readOnly !== null) return;
      if (attempt >= WRITE_TRIES) {
        this.#options.log(`Couldn't save a model's look: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      const cancel = this.#options.platform.clock.setTimer(WRITE_RETRY_MS * attempt, () => {
        this.#timers.delete(cancel);
        this.#save(key, fingerprint, look, before, attempt + 1);
      });
      this.#timers.add(cancel);
    }
  }

  /** The look and its fingerprint in the key's row, or null without a row or a database. */
  #stored(key: string): { fingerprint: string; look: string | null } | null {
    const database = this.#options.database();
    if (database === null) return null;
    try {
      const row = database.get("SELECT look, look_version FROM asset WHERE id = ?", [key]);
      if (row === undefined || typeof row.look_version !== "string") return null;
      return { fingerprint: row.look_version, look: typeof row.look === "string" && row.look !== "" ? row.look : null };
    } catch {
      return null;
    }
  }

  #writable(): ArcueDatabase | null {
    const database = this.#options.database();
    return database !== null && database.readOnly === null ? database : null;
  }

  /** Removes the folders of screenshots that a core left as it stopped while writing a look, once a core. */
  async #sweep(): Promise<void> {
    if (this.#swept) return;
    this.#swept = true;
    const { platform } = this.#options;
    const root = joinPath(platform.appDataDir, LOOKS_FOLDER);
    const entries = await platform.list(root).catch(() => []);
    for (const entry of entries) {
      const path = joinPath(root, entry.name);
      const stat = await platform.stat(path).catch(() => null);
      if (stat !== null && platform.clock.now() - stat.modifiedMs > STALE_MS) {
        await platform.remove(path).catch(() => undefined);
      }
    }
  }
}

const fingerprints = new WeakMap<SceneDescription, string | null>();

/**
 * A fingerprint of what a default view of the rest pose draws: each mesh's node path, topology, bounds and center, the
 * rest transforms of the nodes that place the meshes and their bones, the names and base colors of the meshes'
 * materials, and the names and sizes of the scene's textures. Places count to a hundredth of the model's size, centers
 * to a thousandth, turns and scales to about a hundredth, so an export that moves nothing keeps it. A change of clips
 * or of a composition's animation files leaves it as it is. Null when the view draws no mesh.
 */
export function meshFingerprint(scene: SceneDescription): string | null {
  const known = fingerprints.get(scene);
  if (known !== undefined) return known;
  const { min, max } = scene.bounds;
  const size = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  const unit = Number.isFinite(size) && size > 0 ? size / 100 : 0.01;
  const coarse = (value: number) => Math.round(value / unit);
  const fine = (value: number) => Math.round((value * 10) / unit);
  const hundredths = (value: number) => Math.round(value * 100);
  const nodeOf = new Map<number, number>();
  scene.nodes.forEach((node, index) => {
    if (node.mesh !== null) nodeOf.set(node.mesh, index);
  });
  const placing = new Set<number>();
  const addPlacing = (node: number | undefined) => {
    for (let index = node ?? -1; index >= 0 && !placing.has(index); index = scene.nodes[index]?.parent ?? -1) {
      placing.add(index);
    }
  };
  const materials = new Set<number>();
  const meshes = [...visibleMeshes(scene.parts)].flatMap((index) => {
    const mesh = scene.meshes[index];
    if (!mesh) return [];
    addPlacing(nodeOf.get(index));
    for (const joint of mesh.skeleton === null ? [] : (scene.skeletons[mesh.skeleton]?.joints ?? [])) addPlacing(joint);
    for (const group of mesh.groups) materials.add(group.material);
    const { sourceVertexCount, triangleCount, hash } = mesh.topology;
    const bounds = boundsOfPoints([mesh.restPositions]);
    const shape = [...bounds.min, ...bounds.max].map(coarse);
    const center = centerOf(mesh.restPositions).map(fine);
    const path = scene.nodes[nodeOf.get(index) ?? -1]?.path ?? mesh.name;
    return [[path, sourceVertexCount, triangleCount, hash, ...shape, ...center].join("\t")];
  });
  let fingerprint: string | null = null;
  if (meshes.length > 0) {
    const nodes = [...placing].flatMap((index) => {
      const node = scene.nodes[index];
      if (!node) return [];
      const { path, translation, rotation, scale } = node;
      const sign = rotation[3] < 0 ? -1 : 1;
      const turn = rotation.map((value) => hundredths(value * sign));
      return [["node", path, ...translation.map(coarse), ...turn, ...scale.map(hundredths)].join("\t")];
    });
    const looks = [...materials].flatMap((index) => {
      const material = scene.materials[index];
      return material ? [materialLine(material)] : [];
    });
    const textures = scene.textures.map((texture) => `texture\t${texture.name}\t${texture.bytes.length}`);
    const lines = [...meshes, ...nodes, ...looks, ...textures].sort();
    fingerprint = contentHash(new TextEncoder().encode([`look ${LOOK_FORMAT}`, ...lines].join("\n")));
  }
  fingerprints.set(scene, fingerprint);
  return fingerprint;
}

function materialLine(material: Material): string {
  return ["material", material.name, ...material.baseColor.map((value) => Math.round(value * 20))].join("\t");
}

/** The mean of xyz triples, the origin for none. */
function centerOf(points: Float32Array): [number, number, number] {
  const count = Math.floor(points.length / 3);
  if (count === 0) return [0, 0, 0];
  let x = 0;
  let y = 0;
  let z = 0;
  for (let index = 0; index < count * 3; index += 3) {
    x += points[index] ?? 0;
    y += points[index + 1] ?? 0;
    z += points[index + 2] ?? 0;
  }
  return [x / count, y / count, z / count];
}

/** Cameras that frame the scene's rest pose from the front, from three quarters and from the side, each as close as fits. */
export function lookCameras(scene: SceneDescription): CameraAnchor[] {
  const { min, max } = scene.bounds;
  const finite = [...min, ...max].every(Number.isFinite);
  const low: Vector = finite ? [min[0], min[1], min[2]] : [-1, -1, -1];
  const high: Vector = finite ? [max[0], max[1], max[2]] : [1, 1, 1];
  const center: Vector = [(low[0] + high[0]) / 2, (low[1] + high[1]) / 2, (low[2] + high[2]) / 2];
  const half: Vector = [(high[0] - low[0]) / 2, (high[1] - low[1]) / 2, (high[2] - low[2]) / 2];
  const near = Math.max(0.01, Math.hypot(...half)) * 0.1;
  const tan = Math.tan((FOV * Math.PI) / 360);
  return VIEWS.map(({ direction }) => {
    const back = unit(direction);
    const right = unit(cross([0, 1, 0], back));
    const up = cross(back, right);
    let distance = 0;
    for (const sign of CORNERS) {
      const offset: Vector = [sign[0] * half[0], sign[1] * half[1], sign[2] * half[2]];
      const across = Math.max(Math.abs(dot(offset, right)), Math.abs(dot(offset, up)));
      const toward = dot(offset, back);
      distance = Math.max(distance, (across * MARGIN) / tan + toward, toward + near);
    }
    const position: Vector = [
      center[0] + back[0] * distance,
      center[1] + back[1] * distance,
      center[2] + back[2] * distance,
    ];
    return { position, target: center, up: [0, 1, 0], fov: FOV };
  });
}

type Vector = [number, number, number];

const CORNERS = [-1, 1].flatMap((x) => [-1, 1].flatMap((y) => [-1, 1].map((z): Vector => [x, y, z])));
/** How much wider than the model's box a look's screenshot is. */
const MARGIN = 1.05;

function dot(a: Vector, b: Vector): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a: Vector, b: Vector): Vector {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function unit(vector: readonly [number, number, number]): Vector {
  const length = Math.hypot(...vector);
  return [vector[0] / length, vector[1] / length, vector[2] / length];
}

/** The names of the parts a default view shows, as the file names them, up to `NAMES` of them. */
function partNames(scene: SceneDescription): string[] {
  const names = scene.parts.filter((part) => part.role === "model" && shownByDefault(part)).map((part) => part.name);
  return [...new Set(names)].slice(0, NAMES);
}

function lookPrompt(target: LookTarget): string {
  const names = partNames(target.scene);
  return [
    `Three screenshots show the 3D model ${quotedName(target.name)} in its rest pose: from the front, from three quarters and from the side.`,
    "In two or three short sentences, say what it depicts, its style, and the parts a person would name, such as: stone body, crystal in the chest, two horns.",
    ...(names.length > 0
      ? [
          `Its parts in the file are ${names.map(quotedName).join(", ")}. Where you mention one of them, add its name in double quotes as written here.`,
        ]
      : []),
  ].join("\n");
}

/**
 * The agent's answer as a look: on one line, cut after the last sentence that fits in `LOOK_CHARS`, with the model's
 * part names that it quotes in quotes as `quotedName` writes them. Null when it said nothing.
 */
export function lookText(answer: string, names: readonly string[]): string | null {
  let text = oneLine(answer.replaceAll("**", "").replaceAll(/[\u{F0000}-\u{FFFFF}]/gu, ""), 10_000);
  if (text.length > LOOK_CHARS) {
    const head = text.slice(0, LOOK_CHARS);
    const sentence = Math.max(...[". ", "! ", "? ", '." ', ".” "].map((end) => head.lastIndexOf(end) + end.length - 1));
    const space = head.lastIndexOf(" ");
    text =
      sentence >= LOOK_CHARS / 4
        ? head.slice(0, sentence).trimEnd()
        : `${head.slice(0, space > 0 ? space : LOOK_CHARS - 1).trimEnd()}…`;
  }
  const quoted: string[] = [];
  for (const name of [...new Set(names.map((name) => oneLine(name, 80)))].sort((a, b) => b.length - a.length)) {
    const forms = [JSON.stringify(name), `"${name}"`, `“${name}”`, `\`${name}\``].filter((form) => text.includes(form));
    if (forms.length === 0) continue;
    const mark = String.fromCodePoint(MARKS + quoted.length);
    for (const form of forms) text = text.replaceAll(form, mark);
    quoted.push(name);
  }
  quoted.forEach((name, index) => {
    text = text.replaceAll(String.fromCodePoint(MARKS + index), JSON.stringify(name));
  });
  return text === "" ? null : text;
}
