import type { ChatItem } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { type ChatEntry, type ChatFold, duration, foldLabel, foldTurns, withoutRepeatedLines } from "./chat-turns";

const user = (id: string, delivery: "turn" | "steer" = "turn"): ChatItem => ({
  kind: "user",
  id,
  text: id,
  comments: [],
  delivery,
});
const agent = (id: string): ChatItem => ({ kind: "agent", id, text: id });
const step = (id: string, state: "running" | "done" | "failed" = "done"): ChatItem => ({
  kind: "step",
  id,
  tool: "tool",
  title: id,
  state,
});
const turn = (id: string, durationMs: number | null, outcome: "completed" | "interrupted" = "completed"): ChatItem => ({
  kind: "turn",
  id,
  outcome,
  durationMs,
});
const notice = (id: string): ChatItem => ({ kind: "notice", id, tone: "error", text: id, problem: null });
const line = (id: string, asset: string): ChatItem => ({ kind: "model", id: `${id}:model`, asset, name: asset });

const ids = (entries: ChatEntry[]) =>
  entries.map((entry) =>
    entry.kind === "fold" ? `${entry.id}[${entry.items.map((item) => item.id)}]` : entry.item.id,
  );

describe("foldTurns", () => {
  it("folds an ended turn's steps and earlier replies under one line before its last reply", () => {
    const entries = foldTurns(
      [user("u1"), agent("a1"), step("s1"), step("s2", "failed"), agent("a2"), turn("t1", 108_000), notice("n1")],
      false,
    );
    expect(ids(entries)).toEqual(["u1", "fold:u1[a1,s1,s2]", "a2", "n1"]);
    const fold = entries[1] as ChatFold;
    expect(fold.running).toBe(false);
    expect(foldLabel(fold)).toBe("Worked for 1m 48s · 2 steps · 1 failed");
  });

  it("folds the running turn's steps in the same place, under the same id, keeping its latest words and a steer", () => {
    const entries = foldTurns(
      [user("u1"), agent("a1"), step("s1"), user("u2", "steer"), step("s2", "running"), agent("a2")],
      true,
    );
    expect(ids(entries)).toEqual(["u1", "fold:u1[a1,s1,s2]", "u2", "a2"]);
    const fold = entries[1] as ChatFold;
    expect(fold.running).toBe(true);
    expect(foldLabel(fold)).toBe("2 steps");
    const ended = foldTurns(
      [user("u1"), agent("a1"), step("s1"), user("u2", "steer"), step("s2"), agent("a2"), turn("t1", 9000)],
      false,
    );
    expect(ids(ended)[1]).toBe("fold:u1[a1,s1,s2]");
  });

  it("shows a turn without steps as it is, and names a turn that ended without saying how long", () => {
    expect(ids(foldTurns([user("u1"), agent("a1"), agent("a2"), turn("t1", 4000)], false))).toEqual(["u1", "a1", "a2"]);
    const cut = foldTurns([user("u1"), step("s1"), step("s2"), user("u2"), step("s3", "running")], true);
    expect(ids(cut)).toEqual(["u1", "fold:u1[s1,s2]", "u2", "fold:u2[s3]"]);
    expect(foldLabel(cut[1] as ChatFold)).toBe("2 steps");
  });

  it("keeps a request that waits for the person outside the fold", () => {
    const request: ChatItem = {
      kind: "request",
      id: "r1",
      request: "command",
      title: "Run it?",
      detail: null,
      state: "pending",
    } as ChatItem;
    expect(ids(foldTurns([user("u1"), step("s1"), request], true))).toEqual(["u1", "fold:u1[s1]", "r1"]);
  });

  it("counts the steps a completed turn never finished, such as a tool the agent gave up waiting on", () => {
    const stopped: ChatItem = { kind: "step", id: "s2", tool: "tool", title: "Took a screenshot", state: "stopped" };
    const entries = foldTurns([user("u1"), step("s1"), stopped, agent("a1"), turn("t1", 164_000)], false);
    expect(foldLabel(entries[1] as ChatFold)).toBe("Worked for 2m 44s · 2 steps · 1 didn't finish");
  });

  it("says a stopped turn stopped", () => {
    const entries = foldTurns([user("u1"), step("s1"), turn("t1", 20_000, "interrupted")], false);
    expect(foldLabel(entries[1] as ChatFold)).toBe("Stopped after 20s · 1 step");
  });
});

describe("withoutRepeatedLines", () => {
  it("hides a model line on the model of the line before it, also across a folded turn, and keeps the rest as they are", () => {
    const items = [
      line("u1", "hero"),
      user("u1"),
      step("s1"),
      agent("a1"),
      turn("t1", 1_000),
      line("u3", "hero"),
      user("u3"),
      line("u2", "rock"),
      user("u2"),
      line("u4", "rock"),
      user("u4"),
      line("u5", "hero"),
      user("u5"),
    ];
    const shown = withoutRepeatedLines(items);
    expect(shown.map((item) => item.id)).toEqual([
      "u1:model",
      "u1",
      "s1",
      "a1",
      "t1",
      "u3",
      "u2:model",
      "u2",
      "u4",
      "u5:model",
      "u5",
    ]);
    expect(ids(foldTurns(shown, false))).toEqual([
      "u1:model",
      "u1",
      "fold:u1[s1]",
      "a1",
      "u3",
      "u2:model",
      "u2",
      "u4",
      "u5:model",
      "u5",
    ]);
  });

  it("gives back the same items when no line repeats, and shows the first line of a later page", () => {
    const items = [line("u2", "rock"), user("u2"), line("u3", "hero"), user("u3")];
    expect(withoutRepeatedLines(items)).toBe(items);
    expect(withoutRepeatedLines([])).toEqual([]);
  });
});

describe("duration", () => {
  it("reads as seconds, minutes and hours", () => {
    expect(duration(400)).toBe("1s");
    expect(duration(48_000)).toBe("48s");
    expect(duration(108_000)).toBe("1m 48s");
    expect(duration(3_720_000)).toBe("1h 2m");
  });
});
