import type { ChangeCause, ChangeEntry, Comment, CoreClient, ReviewFile } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { flush, ManualTimers, openStone } from "../test-helpers";
import { ChangeList } from "./changes";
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

/** A core that pages `changes` (oldest first) 16 at a time, and can hold each read until the test lets it go. */
function pagedCore(changes: ChangeEntry[]) {
  let release: () => void = () => undefined;
  let gate: Promise<void> | null = null;
  let failures = 0;
  const reads: (string | undefined)[] = [];
  const client = {
    query: async (_name: "changes.list", args: { assetId: string; before?: string }) => {
      reads.push(args.before);
      if (gate) await gate;
      if (failures > 0) {
        failures--;
        throw new Error("The disk is busy.");
      }
      const end = args.before === undefined ? changes.length : Number(args.before);
      const start = Math.max(0, end - 16);
      return { changes: changes.slice(start, end).reverse(), earlier: start > 0 ? String(start) : null };
    },
  } as unknown as CoreClient;
  const timers = new ManualTimers();
  return {
    list: new ChangeList("a1", () => client, timers.setTimer),
    timers,
    reads,
    hold() {
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    letGo() {
      gate = null;
      release();
    },
    fail(times: number) {
      failures = times;
    },
  };
}

const outside = (minute: number) => entry(minute, `v${minute}`, { kind: "outside" });
const many = (count: number) => Array.from({ length: count }, (_, minute) => outside(minute));

describe("reading the change list", () => {
  it("reads the newest page first, older ones on request, and as deep again without emptying the list", async () => {
    const core = pagedCore(many(22));
    await core.list.load();
    expect(core.list.state.get()).toMatchObject({ loaded: true, earlier: "6" });
    expect(core.list.state.get().entries).toHaveLength(16);
    await core.list.more();
    expect(core.list.state.get()).toMatchObject({ earlier: null });
    expect(core.list.state.get().entries).toHaveLength(22);

    core.hold();
    core.list.apply(null);
    await flush();
    expect(core.list.state.get()).toMatchObject({ loading: true });
    expect(core.list.state.get().entries).toHaveLength(22);
    core.letGo();
    await flush();
    expect(core.list.state.get()).toMatchObject({ loading: false, earlier: null });
    expect(core.list.state.get().entries.map((change) => change.to)).toEqual(
      many(22)
        .reverse()
        .map((change) => change.to),
    );
  });

  it("keeps a change the core told of while the first page was on its way, and shows it once", async () => {
    const changes = many(3);
    const core = pagedCore(changes);
    core.hold();
    const loading = core.list.load();
    const told = outside(3);
    core.list.apply(told);
    expect(core.list.load()).toBe(loading);
    core.letGo();
    await loading;
    expect(core.list.state.get().entries.map((change) => change.to)).toEqual(["v3", "v2", "v1", "v0"]);

    core.hold();
    const again = core.list.reload();
    const later = outside(4);
    changes.push(told, later);
    core.list.apply(later);
    core.letGo();
    await again;
    expect(core.list.state.get().entries.map((change) => change.to)).toEqual(["v4", "v3", "v2", "v1", "v0"]);
  });

  it("forgets a change the core told of before it said to read the list again, as when a turn dropped it", async () => {
    const core = pagedCore(many(3));
    core.hold();
    const loading = core.list.load();
    core.list.apply(outside(3));
    core.list.apply(null);
    core.letGo();
    await loading;
    await flush();
    expect(core.list.state.get()).toMatchObject({ loaded: true, loading: false });
    expect(core.list.state.get().entries.map((change) => change.to)).toEqual(["v2", "v1", "v0"]);
  });

  it("says why a page could not be read, waits before reading it again, and reads it at once on retry", async () => {
    const core = pagedCore(many(22));
    core.fail(1);
    await core.list.load();
    expect(core.list.state.get()).toMatchObject({ loaded: false, failed: "The disk is busy." });
    core.list.apply(outside(22));
    await flush();
    expect(core.list.state.get()).toMatchObject({ loaded: true, failed: null });
    expect(core.list.state.get().entries[0]?.to).toBe("v22");

    core.fail(1);
    await core.list.more();
    expect(core.list.state.get()).toMatchObject({ failed: "The disk is busy.", earlier: "6" });
    const reads = core.reads.length;
    await core.list.more();
    expect(core.reads).toHaveLength(reads);
    core.timers.advance(2000);
    await core.list.more();
    expect(core.reads).toHaveLength(reads + 1);
    expect(core.list.state.get()).toMatchObject({ failed: null, earlier: null });

    const failed = pagedCore(many(22));
    await failed.list.load();
    failed.fail(1);
    await failed.list.more();
    await failed.list.retry();
    expect(failed.list.state.get()).toMatchObject({ failed: null, earlier: null });
    expect(failed.list.state.get().entries).toHaveLength(22);
  });
});
