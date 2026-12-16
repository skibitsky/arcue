import type {
  CameraAnchor,
  IndexRange,
  RegionAnchor,
  SpatialAnchor,
  SurfaceAnchor,
  TimeAnchor,
  TopologyFingerprint,
} from "@arcue/scene";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import type { regionAnchorSchema, topologyFingerprintSchema } from "./anchors";
import {
  cameraAnchorSchema,
  indexRangeSchema,
  indexRangesSchema,
  indexSchema,
  spatialAnchorSchema,
  type surfaceAnchorSchema,
  timeAnchorSchema,
} from "./anchors";
import { assetKeySchema, commentIdSchema } from "./assets";
import { authorSchema } from "./author";
import { commands, isCommandName } from "./commands";
import { isEventName } from "./events";
import { importWarningSchema } from "./import-warning";
import { isQueryName } from "./queries";
import type { ReviewFile } from "./review";
import { REVIEW_FORMAT, reviewFileSchema, reviewFormat } from "./review";
import { roundDataSchema } from "./round";
import { settingsSchema } from "./settings";
import {
  DEFAULT_GHOSTS,
  MAX_CHAT_DRAFTS,
  MAX_GHOSTS,
  type PaneSplit,
  type PaneTree,
  paneLeaves,
  viewStateSchema,
  windowTabsSchema,
} from "./view-state";

const specRoundExample = {
  round: 4,
  asset: {
    path: "Assets/Art/Characters/StoneResonator/Models/StoneResonator.fbx",
    version: "3f9a2c1",
    exporter: "Blender 5.2 FBX",
    fps: 60,
    space: { units: "m", up: "+Y", handedness: "right" },
  },
  comments: [
    {
      id: "c7",
      number: 1,
      text: "The thumb tip bends outward. Fold it back toward the palm.",
      time: { clip: "Armature|Charge", clipDisplayName: "Charge", frame: 34, seconds: 0.567 },
      target: {
        kind: "region",
        mesh: "StoneResonator",
        meshPath: "StoneResonator",
        vertices: [
          [2210, 2239],
          [2251, 2266],
        ],
        vertexCount: 46,
        centroid: { rest: [-0.412, 1.018, 0.064], posed: [-0.371, 1.102, 0.118] },
        bones: [
          { name: "Right_ThumbDistal", share: 0.64 },
          { name: "Right_ThumbIntermediate", share: 0.31 },
        ],
      },
      pose: {
        joints: [
          {
            name: "Right_ThumbIntermediate",
            path: "Armature/Right_Hand/Right_ThumbIntermediate",
            position: [-0.352, 1.087, 0.101],
          },
          {
            name: "Right_ThumbDistal",
            path: "Armature/Right_Hand/Right_ThumbIntermediate/Right_ThumbDistal",
            position: [-0.366, 1.096, 0.113],
          },
        ],
      },
      camera: {
        position: [-0.9, 0.95, 0.6],
        target: [-0.37, 1.1, 0.12],
        up: [0, 1, 0],
        fov: 30,
        label: "palm side, slightly below",
      },
      screenshot: "c7.png",
      madeOnVersion: "3f9a2c1",
      anchorState: "exact",
      anchorVersion: "3f9a2c1",
      earlierMessages: [],
    },
  ],
};

const camera: CameraAnchor = { position: [0, 1, 3], target: [0, 1, 0], up: [0, 1, 0], fov: 30 };

const RANDOM_ID = "c01m4gp93004tff59tdwh9edd1r";
const OTHER_RANDOM_ID = "c01m4gp93004tff59tdwh9edd1s";

const surface: SurfaceAnchor = { kind: "surface", mesh: "Hero/Body", vertices: [0, 1, 2], weights: [0.2, 0.5, 0.3] };

const context = {
  vertexCount: 3,
  bones: [{ name: "Head", share: 1 }],
  centroid: { rest: [0, 1.9, 0.1], posed: [0, 1.9, 0.1] },
  joints: [{ name: "Head", path: "Armature/Head", position: [0, 1.8, 0] }],
  viewLabel: "front",
} satisfies z.input<(typeof commands)["comment.create"]["input"]>["context"];

function comment(id: string, status: "draft" | "sent" | "resolved"): ReviewFile["comments"][number] {
  return {
    id,
    text: "This spike is cut off.",
    status,
    createdAt: "2026-10-08T14:05:00.000Z",
    updatedAt: "2026-10-08T14:05:00.000Z",
    madeOnVersion: "3f9a2c1",
    time: { kind: "none" },
    target: surface,
    anchorVersion: "3f9a2c1",
    anchorRestPositions: [
      [0, 1.9, 0.1],
      [0.01, 1.9, 0.1],
      [0, 1.91, 0.1],
    ],
    camera,
    context: { ...context, screenshot: `screenshots/${id}.png` },
    anchorState: "exact",
    followUps: [],
    rounds: status === "draft" ? [] : [1],
    reopenedFrom: null,
  };
}

function review(overrides: Partial<ReviewFile> = {}): ReviewFile {
  return {
    schemaVersion: 1,
    asset: { path: "Assets/Hero.fbx" },
    versions: [
      {
        id: "3f9a2c1",
        fileModifiedAt: "2026-10-08T14:02:00.000Z",
        loadedAt: "2026-10-08T14:02:01.000Z",
        exporter: "Blender 5.2 FBX",
        meshes: [{ mesh: "Hero/Body", topology: { sourceVertexCount: 4, triangleCount: 2, hash: "0123456789abcdef" } }],
      },
    ],
    comments: [comment("c1", "draft"), comment("c2", "sent")],
    queue: ["c1"],
    rounds: [{ number: 1, createdAt: "2026-10-08T14:04:00.000Z", version: "3f9a2c1", comments: ["c2"] }],
    revision: 3,
    ...overrides,
  };
}

describe("anchor schemas", () => {
  it("infer the scene's anchor types", () => {
    expectTypeOf<z.output<typeof surfaceAnchorSchema>>().toEqualTypeOf<SurfaceAnchor>();
    expectTypeOf<z.output<typeof regionAnchorSchema>>().toEqualTypeOf<RegionAnchor>();
    expectTypeOf<z.output<typeof spatialAnchorSchema>>().toEqualTypeOf<SpatialAnchor>();
    expectTypeOf<z.output<typeof timeAnchorSchema>>().toEqualTypeOf<TimeAnchor>();
    expectTypeOf<z.output<typeof cameraAnchorSchema>>().toEqualTypeOf<CameraAnchor>();
    expectTypeOf<z.output<typeof indexRangeSchema>>().toEqualTypeOf<IndexRange>();
    expectTypeOf<z.output<typeof topologyFingerprintSchema>>().toEqualTypeOf<TopologyFingerprint>();
  });

  it("accept an orthographic camera and leave a camera without a projection perspective", () => {
    const camera = { position: [0, 1, 3], target: [0, 1, 0], up: [0, 1, 0], fov: 30 };
    expect(cameraAnchorSchema.parse({ ...camera, projection: "orthographic" }).projection).toBe("orthographic");
    expect(cameraAnchorSchema.parse(camera)).toEqual(camera);
    expect(cameraAnchorSchema.safeParse({ ...camera, projection: "fisheye" }).success).toBe(false);
  });

  it("accept a painted region", () => {
    const region = {
      kind: "region",
      mesh: "Hero/Body",
      triangles: [[10, 12]],
      vertices: [
        [2210, 2239],
        [2251, 2266],
      ],
    };
    expect(spatialAnchorSchema.parse(region)).toEqual(region);
  });

  it("accept time anchors that carry the clip's name in the file and its display name", () => {
    const time = { kind: "frame", clip: "Armature|Charge", clipDisplayName: "Charge", frame: 34 };
    expect(timeAnchorSchema.parse(time)).toEqual(time);
    expect(timeAnchorSchema.safeParse({ kind: "frame", clip: "Armature|Charge", frame: 34 }).success).toBe(false);
  });

  it("take a time in commands without the display name, which the core adds", () => {
    const selection = { kind: "frame", clip: "Armature|Charge", frame: 34 };
    expect(commands["view.screenshot"].input.parse({ assetId: "a1", time: selection }).time).toEqual(selection);
  });

  it("reject ranges that end before they start", () => {
    expect(indexRangeSchema.safeParse([5, 4]).success).toBe(false);
    const range = { kind: "range", clip: "Armature|Run", clipDisplayName: "Run", start: 24, end: 12 };
    expect(timeAnchorSchema.safeParse(range).success).toBe(false);
  });

  it("reject range lists that are unsorted, overlapping or touching", () => {
    expect(
      indexRangesSchema.safeParse([
        [1, 2],
        [4, 6],
      ]).success,
    ).toBe(true);
    expect(
      indexRangesSchema.safeParse([
        [4, 6],
        [1, 2],
      ]).success,
    ).toBe(false);
    expect(
      indexRangesSchema.safeParse([
        [1, 4],
        [4, 6],
      ]).success,
    ).toBe(false);
    expect(
      indexRangesSchema.safeParse([
        [1, 3],
        [4, 6],
      ]).success,
    ).toBe(false);
  });

  it("reject negative, fractional and oversized indices", () => {
    expect(indexSchema.safeParse(-1).success).toBe(false);
    expect(indexSchema.safeParse(1.5).success).toBe(false);
    expect(indexSchema.safeParse(0xffffffff).success).toBe(true);
    expect(indexSchema.safeParse(0x100000000).success).toBe(false);
  });
});

describe("roundDataSchema", () => {
  it("accepts a full round example", () => {
    expect(roundDataSchema.parse(specRoundExample)).toEqual(specRoundExample);
  });

  it("requires the comment number, the region's vertex count and the camera's up vector", () => {
    const [example] = specRoundExample.comments;
    if (!example) throw new Error("The fixture has a comment.");
    const { number: _number, ...withoutNumber } = example;
    const { vertexCount: _vertexCount, ...targetWithoutCount } = example.target;
    const { up: _up, ...cameraWithoutUp } = example.camera;
    for (const changed of [
      withoutNumber,
      { ...example, target: targetWithoutCount },
      { ...example, camera: cameraWithoutUp },
    ]) {
      expect(roundDataSchema.safeParse({ ...specRoundExample, comments: [changed] }).success).toBe(false);
    }
  });

  it("defaults earlier messages to none and accepts a range without a surface target", () => {
    const round = {
      ...specRoundExample,
      comments: [
        {
          id: "c8",
          number: 2,
          text: "The torso bobs too much. Halve the vertical motion.",
          time: { clip: "Armature|Run", clipDisplayName: "Run", frames: [12, 24], seconds: [0.2, 0.4] },
          target: null,
          pose: null,
          camera: { position: [4.3, 1.4, 0.95], target: [0, 0.98, 0.05], up: [0, 1, 0], fov: 30, label: "right side" },
          screenshot: null,
          madeOnVersion: "3f9a2c1",
          anchorState: null,
          anchorVersion: null,
        },
      ],
    };
    expect(roundDataSchema.parse(round).comments[0]?.earlierMessages).toEqual([]);
  });

  it("keeps the file's own frame numbers where a round has them, and loads rounds written without them", () => {
    const [example] = specRoundExample.comments;
    if (!example) throw new Error("The fixture has a comment.");
    const frame = { ...example.time, sourceFrame: 35 };
    const range = { clip: "Armature|Run", clipDisplayName: "Run", frames: [12, 24], seconds: [0.2, 0.4] };
    const parse = (time: object) => roundDataSchema.parse({ ...specRoundExample, comments: [{ ...example, time }] });
    expect(parse(frame).comments[0]?.time).toEqual(frame);
    expect(parse({ ...range, sourceFrames: [112.5, 124.5] }).comments[0]?.time).toEqual({
      ...range,
      sourceFrames: [112.5, 124.5],
    });
    expect(parse(range).comments[0]?.time).toEqual(range);
    expect(() => parse({ ...example.time, sourceFrame: "35" })).toThrow();
  });
});

describe("reviewFileSchema", () => {
  it("accepts a review with a draft and a sent comment", () => {
    const valid = review();
    expect(reviewFileSchema.parse(valid)).toEqual(valid);
  });

  it("keeps a comment's ghost frames and refuses frames that are no frame numbers", () => {
    const valid = review();
    const [first, ...rest] = valid.comments;
    if (!first) throw new Error("No comment.");
    const withGhosts = { ...valid, comments: [{ ...first, ghosts: { before: [3, 6], after: [] } }, ...rest] };
    expect(reviewFileSchema.parse(withGhosts)).toEqual(withGhosts);
    const negative = { ...valid, comments: [{ ...first, ghosts: { before: [-1], after: [] } }, ...rest] };
    expect(reviewFileSchema.safeParse(negative).success).toBe(false);
  });

  it("keeps a model's key, also one of a shape a newer Arcue may give, and refuses an empty one", () => {
    const valid = review();
    for (const key of ["asset_01m4gp93004tff59tdwh9edd1r", "model:01M4GP93004TFF59TDWH9EDD1R/2"]) {
      const keyed = { ...valid, asset: { ...valid.asset, key } };
      expect(reviewFileSchema.parse(keyed)).toEqual(keyed);
    }
    expect(reviewFileSchema.safeParse({ ...valid, asset: { ...valid.asset, key: "" } }).success).toBe(false);
  });

  it("rejects other schema versions", () => {
    expect(reviewFileSchema.safeParse({ ...review(), schemaVersion: 2 }).success).toBe(false);
  });

  it("reads a schema version 1 review without a format as format 1, and keeps a newer format", () => {
    const older = reviewFileSchema.parse(review());
    expect(older).not.toHaveProperty("format");
    expect(reviewFormat(older)).toBe(1);
    expect(reviewFormat(reviewFileSchema.parse(review({ format: REVIEW_FORMAT })))).toBe(REVIEW_FORMAT);
    const newer = reviewFileSchema.parse({ ...review(), format: REVIEW_FORMAT + 1, notes: "From a newer Arcue." });
    expect(reviewFormat(newer)).toBe(REVIEW_FORMAT + 1);
    expect(reviewFileSchema.safeParse(review({ format: 0 })).success).toBe(false);
  });

  it("rejects ids that are neither form, in comments, the queue and rounds", () => {
    expect(reviewFileSchema.safeParse(review({ comments: [comment("x1", "draft")], queue: ["x1"] })).success).toBe(
      false,
    );
    const round = { number: 1, createdAt: "2026-10-08T14:04:00.000Z", version: "3f9a2c1", comments: ["two"] };
    expect(reviewFileSchema.safeParse(review({ rounds: [round] })).success).toBe(false);
  });

  it("accepts random ids beside numbered ones", () => {
    const comments = [comment(RANDOM_ID, "draft"), comment("c2", "sent")];
    expect(reviewFileSchema.safeParse(review({ comments, queue: [RANDOM_ID] })).success).toBe(true);
  });

  it("loads a review written before ids were random, dropping nextCommentNumber and counting saves from 0", () => {
    const { revision: _revision, ...older } = review();
    const parsed = reviewFileSchema.parse({ ...older, nextCommentNumber: 3 });
    expect(parsed.revision).toBe(0);
    expect(parsed).not.toHaveProperty("nextCommentNumber");
    expect(reviewFileSchema.safeParse(review({ revision: -1 })).success).toBe(false);
  });

  it("requires the queue to hold exactly the drafts, each once", () => {
    expect(reviewFileSchema.safeParse(review({ queue: ["c1", "c2"] })).success).toBe(false);
    expect(reviewFileSchema.safeParse(review({ queue: [] })).success).toBe(false);
    expect(reviewFileSchema.safeParse(review({ queue: ["c1", "c1"] })).success).toBe(false);
    expect(reviewFileSchema.safeParse(review({ queue: ["c9"] })).success).toBe(false);
  });

  it("requires one anchor rest position per anchored vertex", () => {
    const withTwo = { ...comment("c1", "draft"), anchorRestPositions: [[0, 0, 0] as [number, number, number]] };
    expect(reviewFileSchema.safeParse(review({ comments: [withTwo, comment("c2", "sent")] })).success).toBe(false);
    const untargeted = { ...comment("c1", "draft"), target: null, anchorRestPositions: [] };
    expect(reviewFileSchema.safeParse(review({ comments: [untargeted, comment("c2", "sent")] })).success).toBe(true);
  });

  it("accepts only the screenshot layouts the core writes, named after the comment", () => {
    const withScreenshot = (screenshot: string | null) =>
      review({ comments: [{ ...comment("c1", "draft"), context: { ...context, screenshot } }, comment("c2", "sent")] });
    for (const screenshot of [null, "screenshots/c1.png", "screenshots/c1-3.png", "rounds/round-2/c1.png"]) {
      expect(reviewFileSchema.safeParse(withScreenshot(screenshot)).success, String(screenshot)).toBe(true);
    }
    const withRandomId = (screenshot: string) =>
      review({
        comments: [{ ...comment(RANDOM_ID, "draft"), context: { ...context, screenshot } }, comment("c2", "sent")],
        queue: [RANDOM_ID],
      });
    for (const screenshot of [`screenshots/${RANDOM_ID}.png`, `screenshots/${RANDOM_ID}-2.png`]) {
      expect(reviewFileSchema.safeParse(withRandomId(screenshot)).success, screenshot).toBe(true);
    }
    for (const screenshot of [`screenshots/${OTHER_RANDOM_ID}.png`, "screenshots/c1.png"]) {
      expect(reviewFileSchema.safeParse(withRandomId(screenshot)).success, screenshot).toBe(false);
    }
    for (const screenshot of [
      "../../../.ssh/id_rsa",
      "/etc/passwd",
      "screenshots/../c1.png",
      "screenshots/c2.png",
      "screenshots/c1.jpg",
      "screenshots/c1-0.png",
      "rounds/round-0/c1.png",
      "C:/c1.png",
    ]) {
      expect(reviewFileSchema.safeParse(withScreenshot(screenshot)).success, screenshot).toBe(false);
    }
  });

  it("records the status a comment was reopened from only on a draft with a follow-up", () => {
    const followUp = { text: "Still bent.", createdAt: "2026-10-08T14:06:00.000Z", afterRound: 1 };
    const reopened = { ...comment("c2", "draft"), rounds: [1], followUps: [followUp], reopenedFrom: "sent" as const };
    expect(
      reviewFileSchema.safeParse(review({ comments: [comment("c1", "draft"), reopened], queue: ["c1", "c2"] })).success,
    ).toBe(true);
    const sent = { ...comment("c2", "sent"), reopenedFrom: "resolved" as const };
    expect(reviewFileSchema.safeParse(review({ comments: [comment("c1", "draft"), sent] })).success).toBe(false);
  });

  it("keeps a comment's parts view and accepts comments without one", () => {
    const parts = { hidden: ["Rocks/Boulder2"], shown: [], isolated: null, lod: 1 };
    const parsed = reviewFileSchema.parse(review({ comments: [{ ...comment("c1", "draft"), parts }] }));
    expect(parsed.comments[0]?.parts).toEqual(parts);
    expect(reviewFileSchema.parse(review()).comments[0]?.parts).toBeUndefined();
  });

  it("keeps the authors of comments, follow-ups and rounds, and accepts them missing", () => {
    const author = { name: "Ana" };
    const followUp = { text: "Still bent.", createdAt: "2026-10-08T14:06:00.000Z", afterRound: 1, author };
    const reopened = {
      ...comment("c2", "draft"),
      author,
      rounds: [1],
      followUps: [followUp],
      reopenedFrom: "sent" as const,
    };
    const [round] = review().rounds;
    if (!round) throw new Error("The fixture has a round.");
    const parsed = reviewFileSchema.parse(
      review({ comments: [comment("c1", "draft"), reopened], queue: ["c1", "c2"], rounds: [{ ...round, author }] }),
    );
    expect(parsed.comments[1]?.author).toEqual(author);
    expect(parsed.comments[1]?.followUps[0]?.author).toEqual(author);
    expect(parsed.rounds[0]?.author).toEqual(author);
    expect(parsed.comments[0]?.author).toBeUndefined();
  });

  it("rejects repeated comment and version ids", () => {
    const [version] = review().versions;
    if (!version) throw new Error("The fixture has a version.");
    expect(reviewFileSchema.safeParse(review({ versions: [version, version] })).success).toBe(false);
    expect(
      reviewFileSchema.safeParse(review({ comments: [comment("c1", "draft"), comment("c1", "sent")] })).success,
    ).toBe(false);
  });
});

describe("commentIdSchema", () => {
  it("accepts a lowercase ULID or a number after the c, and nothing else", () => {
    for (const id of [RANDOM_ID, "c7", "c12"]) expect(commentIdSchema.safeParse(id).success, id).toBe(true);
    for (const id of [
      "c",
      RANDOM_ID.toUpperCase(),
      `${RANDOM_ID}0`,
      RANDOM_ID.slice(0, -1),
      `c01m4gp93004tff59tdwh9edd1i`,
      "c-01m4gp93004tff59tdwh9edd1r",
      "c1/../c2",
    ]) {
      expect(commentIdSchema.safeParse(id).success, id).toBe(false);
    }
  });
});

describe("assetKeySchema", () => {
  it("accepts only the keys this build gives: asset_ and a lowercase ULID", () => {
    expect(assetKeySchema.safeParse("asset_01m4gp93004tff59tdwh9edd1r").success).toBe(true);
    for (const key of [
      "01m4gp93004tff59tdwh9edd1r",
      "asset_01M4GP93004TFF59TDWH9EDD1R",
      "asset_01m4gp93004tff59tdwh9edd1",
      "asset_01m4gp93004tff59tdwh9eddlu",
      "model:01M4GP93004TFF59TDWH9EDD1R/2",
    ]) {
      expect(assetKeySchema.safeParse(key).success, key).toBe(false);
    }
  });
});

describe("authorSchema", () => {
  it("trims the name and refuses a blank or very long one", () => {
    expect(authorSchema.parse({ name: "  Ana  " })).toEqual({ name: "Ana" });
    expect(authorSchema.safeParse({ name: "   " }).success).toBe(false);
    expect(authorSchema.safeParse({ name: "a".repeat(100) }).success).toBe(true);
    expect(authorSchema.safeParse({ name: "a".repeat(101) }).success).toBe(false);
  });

  it("is an optional setting", () => {
    expect(settingsSchema.parse({ coordinates: "y-up" })).toEqual({ coordinates: "y-up" });
    expect(settingsSchema.parse({ coordinates: "y-up", authorName: "Ana" }).authorName).toBe("Ana");
  });
});

describe("windowTabsSchema", () => {
  const chat = "chat_01m4gp93004tff59tdwh9edd1r";

  it("keeps the window's chat and the unsent text of its chats", () => {
    const tabs = {
      tabs: [],
      active: null,
      chat,
      newChat: "chat_01m4gp93004tff59tdwh9edd1s",
      drafts: { [chat]: "Make it wider", chat_01m4gp93004tff59tdwh9edd1s: "Half a thought" },
      answers: { [chat]: { r1: { side: "Left" } } },
      renaming: { chatId: chat, name: "Wider" },
    };
    expect(windowTabsSchema.parse(tabs)).toEqual(tabs);
    expect(windowTabsSchema.parse({ ...tabs, renaming: { chatId: "x", name: "Wider" } }).renaming).toBeUndefined();
    expect(windowTabsSchema.parse({ ...tabs, newChat: "x" }).newChat).toBeUndefined();
    expect(windowTabsSchema.parse({ tabs: [], active: null })).toEqual({ tabs: [], active: null });
  });

  it("drops drafts that do not parse but keeps the tabs", () => {
    const tab = { path: "/models/hero.fbx", view: null };
    for (const drafts of [{ "not-a-chat": "Hi" }, { [chat]: "" }, { [chat]: 4 }]) {
      const parsed = windowTabsSchema.parse({ tabs: [tab], active: 0, chat, drafts });
      expect(parsed).toEqual({ tabs: [tab], active: 0, chat });
    }
    const many = Object.fromEntries(
      Array.from({ length: MAX_CHAT_DRAFTS + 1 }, (_, index) => [`chat_${String(index).padStart(26, "0")}`, "Hi"]),
    );
    expect(windowTabsSchema.parse({ tabs: [], active: null, drafts: many }).drafts).toBeUndefined();
  });

  it("drops answers that do not parse but keeps the tabs and the drafts", () => {
    const drafts = { [chat]: "Hi" };
    for (const answers of [{ "not-a-chat": { r1: { q: "A" } } }, { [chat]: { r1: { q: 4 } } }, { [chat]: "A" }]) {
      expect(windowTabsSchema.parse({ tabs: [], active: null, drafts, answers })).toEqual({
        tabs: [],
        active: null,
        drafts,
      });
    }
  });

  it("leaves the answers and the chat text an earlier build kept with a tab's view out of the view", () => {
    const view = { camera, clip: null, frame: 0, range: null, display: { mode: "lit", skeleton: false } };
    const parsed = viewStateSchema.parse({ ...view, chat: "Hi", answers: { r1: { q: "A" } }, unseen: true });
    expect(parsed).not.toHaveProperty("chat");
    expect(parsed).not.toHaveProperty("answers");
    expect(parsed.unseen).toBe(true);
  });
});

describe("viewStateSchema", () => {
  it("gives a view state saved before parts existed the default parts view", () => {
    const saved = { camera, clip: null, frame: 0, range: null, display: { mode: "lit", skeleton: false } };
    expect(viewStateSchema.parse(saved).parts).toEqual({ hidden: [], shown: [], isolated: null, lod: 0 });
  });

  it("keeps the ghosts' settings, and leaves ghosts off for settings that do not parse", () => {
    const saved = { camera, clip: null, frame: 0, range: null, display: { mode: "lit", skeleton: false } };
    expect(viewStateSchema.parse(saved).ghosts).toBeUndefined();
    const ghosts = { ...DEFAULT_GHOSTS, shown: true, mode: "across" as const, poses: 7 };
    expect(viewStateSchema.parse({ ...saved, ghosts }).ghosts).toEqual(ghosts);
    expect(viewStateSchema.parse({ ...saved, ghosts: { ...ghosts, before: MAX_GHOSTS + 1 } }).ghosts).toBeUndefined();
    expect(viewStateSchema.parse({ ...saved, ghosts: { ...ghosts, mode: "trail" } }).ghosts).toBeUndefined();
  });

  it("keeps the outline closed in a view state saved before the outline existed", () => {
    const saved = { camera, clip: null, frame: 0, range: null, display: { mode: "lit", skeleton: false } };
    expect(viewStateSchema.parse(saved).outlineOpen).toBe(false);
    expect(viewStateSchema.parse({ ...saved, outlineOpen: true }).outlineOpen).toBe(true);
  });

  it("keeps a split view's panes, and leaves a single pane for panes that do not parse", () => {
    const saved = { camera, clip: null, frame: 0, range: null, display: { mode: "lit", skeleton: false } };
    expect(viewStateSchema.parse(saved).split).toBeUndefined();
    const side = { ...camera, projection: "orthographic" as const };
    const panes: PaneSplit<CameraAnchor> = {
      split: "columns",
      share: 0.3,
      first: camera,
      second: { split: "rows", share: 0.5, first: side, second: side },
    };
    const split = { panes, focused: 2 };
    expect(viewStateSchema.parse({ ...saved, split }).split).toEqual(split);
    expect(paneLeaves(panes)).toEqual([camera, side, side]);
    const parsed = (value: unknown) => viewStateSchema.parse({ ...saved, split: value }).split;
    expect(parsed({ ...split, focused: 3 })).toBeUndefined();
    expect(parsed({ panes: camera, focused: 0 })).toBeUndefined();
    expect(parsed({ panes: { ...panes, share: 2 }, focused: 0 })).toBeUndefined();
    expect(parsed({ layout: "quad", cameras: [camera, camera, camera, camera], focused: 1 })).toBeUndefined();
    let many: PaneTree<CameraAnchor> = camera;
    for (let count = 1; count < 9; count++) many = { split: "rows", share: 0.5, first: camera, second: many };
    expect(parsed({ panes: many, focused: 0 })).toBeUndefined();
    let deep: PaneTree<CameraAnchor> = camera;
    for (let count = 0; count < 5000; count++) deep = { split: "rows", share: 0.5, first: deep, second: camera };
    expect(parsed({ panes: deep, focused: 0 })).toBeUndefined();
  });
});

describe("command definitions", () => {
  it("apply input defaults", () => {
    expect(commands["view.screenshot"].input.parse({ assetId: "a1" })).toEqual({
      assetId: "a1",
      width: 1280,
      height: 720,
      drawComments: false,
    });
  });

  it("trim comment text and reject blank text", () => {
    const reopen = commands["comment.reopen"].input;
    expect(reopen.parse({ assetId: "a1", commentId: "c3", text: "  Still bent. " }).text).toBe("Still bent.");
    expect(reopen.safeParse({ assetId: "a1", commentId: "c3", text: "   " }).success).toBe(false);
  });

  it("require a new context and screenshot when an update changes time or target", () => {
    const update = commands["comment.update"].input;
    const ref = { assetId: "a1", commentId: "c3" };
    expect(update.safeParse({ ...ref, text: "Sharper." }).success).toBe(true);
    expect(update.safeParse({ ...ref, target: null }).success).toBe(false);
    expect(update.safeParse({ ...ref, time: { kind: "none" }, context }).success).toBe(false);
    expect(update.safeParse({ ...ref, time: { kind: "none" }, context, screenshot: null }).success).toBe(false);
    expect(
      update.safeParse({ ...ref, time: { kind: "none" }, context, screenshot: null, version: "3f9a2c1" }).success,
    ).toBe(true);
  });

  it("require the version a new comment's target was picked on", () => {
    const create = commands["comment.create"].input;
    const input = { assetId: "a1", text: "Spike.", time: { kind: "none" }, target: surface, camera, context };
    expect(create.safeParse({ ...input, screenshot: null }).success).toBe(false);
    expect(create.safeParse({ ...input, screenshot: null, version: "3f9a2c1" }).success).toBe(true);
  });

  it("recognize defined names only", () => {
    expect(isCommandName("asset.open")).toBe(true);
    expect(isCommandName("asset.delete")).toBe(false);
    expect(isCommandName("toString")).toBe(false);
    expect(isQueryName("review.get")).toBe(true);
    expect(isQueryName("viewState.get")).toBe(true);
    expect(isEventName("review.changed")).toBe(true);
  });
});

describe("importWarningSchema", () => {
  it("accepts a warning with a code, severity, subject and message", () => {
    const warning = {
      code: "texture-not-found",
      severity: "error",
      subject: { kind: "texture", name: "StoneStriker-BaseColor.png" },
      message: "Texture not found: StoneStriker-BaseColor.png",
    };
    expect(importWarningSchema.parse(warning)).toEqual(warning);
  });

  it("accepts the composition member a warning comes from", () => {
    const warning = {
      code: "file-not-found",
      severity: "error",
      subject: { kind: "file", name: "beetle-shells.fbx" },
      message: "File not found: beetle-shells.fbx",
      file: "beetle-shells.fbx",
    };
    expect(importWarningSchema.parse(warning)).toEqual(warning);
  });

  it("rejects unknown codes and subjects", () => {
    const base = { severity: "warning", message: "Root scale x100: Armature" };
    expect(
      importWarningSchema.safeParse({ ...base, code: "other", subject: { kind: "node", name: "A" } }).success,
    ).toBe(false);
    expect(importWarningSchema.safeParse({ ...base, code: "root-scale", subject: "Armature" }).success).toBe(false);
  });
});
