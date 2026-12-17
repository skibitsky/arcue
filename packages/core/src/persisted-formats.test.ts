import { createHash } from "node:crypto";
import {
  CHANGES_FORMAT,
  CHAT_FORMAT,
  changeRecordSchema,
  chatItemSchema,
  type JsonSchema,
  REVIEW_FORMAT,
  reviewFileSchema,
  reviewFormat,
} from "@arcue/protocol";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { parseChange } from "./change-log";
import { headSchema } from "./chat";
import { restartChat, setupChat, storedChat, userTexts } from "./chat-test-support";
import { MIGRATIONS } from "./database";
import { checkSavable, parseReview, reviewLocationIn, savedReview } from "./review-store";
import { openTestDatabase } from "./test-database";

function signature(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

function shape(schema: JsonSchema | boolean): unknown {
  if (typeof schema === "boolean") return schema;
  if (schema.$ref) throw new Error(`Unexpanded schema reference: ${schema.$ref}`);
  const { properties, items, additionalProperties } = schema;
  const alternatives = schema.anyOf ?? schema.oneOf ?? schema.allOf;
  return {
    type: schema.type,
    literal: schema.const,
    values: schema.enum?.toSorted(),
    required: schema.required?.toSorted(),
    fields:
      properties &&
      Object.keys(properties)
        .sort()
        .map((key) => [key, shape(properties[key] ?? true)]),
    extra: additionalProperties === undefined ? undefined : shape(additionalProperties),
    tuple: schema.prefixItems?.map(shape),
    items: items === undefined ? undefined : Array.isArray(items) ? items.map(shape) : shape(items),
    alternatives: alternatives?.map((option) => JSON.stringify(shape(option))).sort(),
  };
}

function formatSignature(schema: z.ZodType): string {
  return signature(shape(z.toJSONSchema(schema, { io: "output", reused: "inline" })));
}

describe("persisted formats", () => {
  it.each<[string, number, z.ZodType, Record<number, string>]>([
    ["REVIEW_FORMAT", REVIEW_FORMAT, reviewFileSchema, { 4: "b8e7afb060542332" }],
    [
      "CHAT_FORMAT",
      CHAT_FORMAT,
      z.object({ head: headSchema, item: chatItemSchema }),
      { 3: "22383f485992edd8", 4: "5ea82d3a14ab0571" },
    ],
    ["CHANGES_FORMAT", CHANGES_FORMAT, changeRecordSchema, { 1: "15fd3c2cae0561cb" }],
  ])("pins the stored fields and variants of %s", (name, version, schema, known) => {
    const actual = formatSignature(schema);
    expect(
      actual,
      `For a new stored shape, raise ${name} and append its signature "${actual}" under the new version.`,
    ).toBe(known[version]);
    expect(version).toBe(Math.max(...Object.keys(known).map(Number)));
  });

  it("ignores field order and validation text but detects nested optional fields and new variants", () => {
    const before = z.object({ a: z.string(), b: z.enum(["yes", "no"]) });
    const reordered = z.object({ b: z.enum(["no", "yes"]), a: z.string().min(1).describe("Name") });
    expect(formatSignature(reordered)).toBe(formatSignature(before));
    expect(formatSignature(before.array())).not.toBe(
      formatSignature(before.extend({ c: z.string().optional() }).array()),
    );
    expect(formatSignature(before)).not.toBe(formatSignature(before.extend({ b: z.enum(["yes", "no", "later"]) })));
  });

  it("upgrades an unnumbered review and refuses to save a future one", () => {
    const location = reviewLocationIn("/data", null, "/models/Hero.fbx");
    const at = "2026-10-12T10:00:00Z";
    const review = {
      schemaVersion: 1,
      asset: { path: location.assetPath },
      versions: [{ id: "abc1234", fileModifiedAt: at, loadedAt: at, exporter: null, meshes: [] }],
      comments: [
        {
          id: "c7",
          status: "draft",
          text: "Lift the left foot.",
          createdAt: at,
          updatedAt: at,
          madeOnVersion: "abc1234",
          time: { kind: "none" },
          target: null,
          anchorVersion: "abc1234",
          anchorRestPositions: [],
          anchorState: "exact",
          camera: { position: [1, 2, 3], target: [0, 0, 0], up: [0, 1, 0], fov: 40 },
          context: { vertexCount: 0, bones: [], centroid: null, joints: [], viewLabel: "front", screenshot: null },
          followUps: [],
          rounds: [],
          reopenedFrom: null,
        },
      ],
      queue: ["c7"],
      rounds: [],
    };
    const legacy = parseReview(JSON.stringify({ ...review, nextCommentNumber: 8 }), "review.json");
    expect(reviewFormat(legacy)).toBe(1);
    expect(savedReview(legacy, 1)).toEqual({ ...review, format: REVIEW_FORMAT, revision: 1 });
    const future = parseReview(JSON.stringify({ ...review, format: REVIEW_FORMAT + 1, extra: true }), "review.json");
    expect(() => checkSavable(future, location)).toThrow(/newer version/);
  });

  it("resumes a format 2 queue only on request, and leaves an unknown future queue untouched", async () => {
    const test = await setupChat();
    await test.send("First");
    await test.untilIdle();
    const later = await restartChat(test);
    const db = test.sql();
    const queue = [{ text: "Next", input: null, asset: null, comments: [] }];
    const replace = (text: string) => db.run("UPDATE chat SET head = ? WHERE id = ?", [text, test.chatId]);
    replace(JSON.stringify({ format: 2, items: [], queue }));
    expect(await later.state()).toMatchObject({ paused: true, queue: [{ text: "Next" }] });
    await later.window.client.execute("chat.resume", { chatId: test.chatId });
    expect(userTexts((await later.untilIdle()).items)).toEqual(["First", "Next"]);
    const reopened = await restartChat(test, later);
    expect(storedChat(db, test.chatId)?.head).toMatchObject({ format: CHAT_FORMAT, queue: [] });
    const future = JSON.stringify({ format: CHAT_FORMAT + 1, items: [], queue, extra: true });
    replace(future);
    expect((await reopened.state()).frozen).toMatch(/newer version/);
    await expect(reopened.window.client.execute("chat.resume", { chatId: test.chatId })).rejects.toThrow(
      /newer version/,
    );
    expect(storedChat(db, test.chatId)?.row.head).toBe(future);
  });

  it("reads unnumbered changes and skips future ones even when the cause is familiar", () => {
    const record = {
      id: "change_00000000000000000000000001",
      at: "2026-12-14T12:00:00Z",
      from: "abc1233",
      to: "abc1234",
      files: [{ file: "Hero.fbx", sha256: "a".repeat(64), size: 12 }],
      cause: {
        kind: "chat",
        chat: "chat_00000000000000000000000001",
        message: "one",
        text: "Move it.",
        comments: ["c7"],
        provider: "codex",
      },
    };
    expect(parseChange(JSON.stringify(record))).toEqual(record);
    expect(parseChange(JSON.stringify({ ...record, format: CHANGES_FORMAT + 1, extra: true }))).toBeNull();
  });
});

it("preserves the SQLite layout and sample records after each migration", () => {
  const db = openTestDatabase(":memory:");
  onTestFinished(() => db.close());
  const samples = [
    `INSERT INTO project (id, name, created_at) VALUES ('p', 'Test', 1);
     INSERT INTO asset (id, path, seen_at) VALUES ('a', '/test', 2);`,
    `INSERT INTO chat (id, project_id, preview, provider, status, created_at, updated_at, revision, changed, head)
       VALUES ('c', 'p', 'Hello', 'codex', 'idle', 1, 2, 1, 1, '{}');
     INSERT INTO chat_block (chat_id, seq, at, items) VALUES ('c', 0, 2, '[]');
     INSERT INTO chat_model (chat_id, asset_id, first_at, last_at) VALUES ('c', 'a', 1, 2);`,
    "INSERT INTO asset_alias (id, to_id) VALUES ('old', 'a');",
  ];
  const layouts = MIGRATIONS.map((migrate, index) => {
    db.exec("BEGIN IMMEDIATE");
    migrate(db);
    db.exec(`PRAGMA user_version = ${index + 1}; COMMIT`);
    const schema = db.all("SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name");
    const layout = schema.map(({ type, name, sql }) => [
      String(sql)
        .match(/'(?:''|[^'])*'|--[^\n]*|\/\*[\s\S]*?\*\/|\w+|\S/g)
        ?.filter((token) => !token.startsWith("--") && !token.startsWith("/*"))
        .map((token) => (token.startsWith("'") ? token : token.toLowerCase())),
      type === "table"
        ? db
            .all(`SELECT * FROM "${name}"`)
            .map((row) => JSON.stringify(row))
            .sort()
        : null,
    ]);
    const sample = samples[index];
    if (sample) db.exec(sample);
    return signature(layout);
  });
  expect(layouts, "Append new migrations and their signatures. Keep earlier layouts and rows intact.").toEqual([
    "bd133a98e5e4e9c5",
    "f9787526da09559c",
    "3d270ce1656c0636",
    "358e2d9fadba6e76",
    "a76e5d23c8b408c3",
  ]);
});
