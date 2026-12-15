import type { ChangeCause, ChangeEntry, Comment, ReviewFile } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { flush, openStone } from "../test-helpers";
import { changeHistory } from "./history";

function entry(minute: number, to: string, cause: ChangeCause): ChangeEntry {
  return {
    id: `change_${String(minute).padStart(26, "0")}`,
    at: `2026-12-15T10:${String(minute).padStart(2, "0")}:00.000Z`,
    from: null,
    to,
    files: [{ file: "Hero.fbx", sha256: "0".repeat(64), size: 1 }],
    cause,
    shows: { from: true, to: true },
  };
}

function chat(text: string, comments: string[], round?: number): ChangeCause {
  return {
    kind: "chat",
    chat: "chat_01jfz2hq7m8vxk3r5t9wbcdefg",
    message: "m1",
    text,
    comments,
    ...(round === undefined ? {} : { round }),
    provider: "codex",
  };
}

function sent(id: string, round: number, status: Comment["status"] = "sent"): Comment {
  return {
    id,
    text: `Comment ${id}`,
    status,
    rounds: [round],
    followUps: [],
    reopenedFrom: null,
  } as unknown as Comment;
}

function review(comments: Comment[], rounds: { number: number; minute: number; comments: string[] }[]): ReviewFile {
  return {
    comments,
    rounds: rounds.map(({ number, minute, comments: ids }) => ({
      number,
      createdAt: `2026-12-15T10:${String(minute).padStart(2, "0")}:00.000Z`,
      comments: ids,
      version: "v1",
    })),
  } as unknown as ReviewFile;
}

describe("the change history", () => {
  const file = review(
    [sent("c1", 1), sent("c2", 2, "resolved"), sent("c3", 3)],
    [
      { number: 1, minute: 2, comments: ["c1"] },
      { number: 2, minute: 5, comments: ["c2"] },
      { number: 3, minute: 8, comments: ["c3"] },
    ],
  );
  const changes = [
    entry(9, "v3", chat("Longer horns", ["c3"], 3)),
    entry(6, "v2", { kind: "outside" }),
    entry(4, "v1", { kind: "opened" }),
  ];

  it("puts the rounds no change came of between the changes by time, and the comments a message carried under it", () => {
    const rows = changeHistory(changes, file, true);
    expect(rows.map((row) => (row.kind === "change" ? row.change.to : `round ${row.round.number}`))).toEqual([
      "v3",
      "v2",
      "round 2",
      "v1",
      "round 1",
    ]);
    const first = rows[0];
    expect(
      first?.kind === "change" ? first.items.map((item) => [item.comment.id, item.status, item.actions]) : [],
    ).toEqual([["c3", "sent", ["resolve", "reopen"]]]);
  });

  it("leaves out rounds older than the oldest change read until the earlier changes are read", () => {
    const rows = changeHistory(changes.slice(0, 2), file, false);
    expect(rows.map((row) => (row.kind === "change" ? row.change.to : `round ${row.round.number}`))).toEqual([
      "v3",
      "v2",
    ]);
  });
});

describe("the change list", () => {
  it("takes in each change the core records at the top, and reads the newest page again when told to", async () => {
    const { client, session, assetId } = await openStone();
    await flush();
    expect(session.changes.state.get()).toMatchObject({ loaded: true, earlier: null });
    expect(session.changes.state.get().entries.map((change) => change.cause.kind)).toEqual(["opened"]);
    await client.simulateExport(assetId);
    await flush();
    expect(session.changes.state.get().entries.map((change) => change.cause.kind)).toEqual(["outside", "opened"]);
    const reads = () => client.calls.filter((call) => call.name === "changes.list").length;
    const before = reads();
    session.changes.apply(null);
    await flush();
    expect(reads()).toBe(before + 1);
    expect(session.changes.state.get().entries).toHaveLength(2);
  });
});
