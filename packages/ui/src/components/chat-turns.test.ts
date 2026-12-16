import type { ChatItem } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import {
  type ChatEntry,
  type ChatFold,
  duration,
  foldLabel,
  foldTurns,
  sameFold,
  withoutRepeatedLines,
} from "./chat-turns";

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
  it("keeps the agent's words in place and folds each run of steps between them", () => {
    const entries = foldTurns([
      user("u1"),
      agent("a1"),
      step("s1"),
      step("s2", "failed"),
      agent("a2"),
      step("s3"),
      agent("a3"),
      turn("t1", 108_000),
      notice("n1"),
    ]);
    expect(ids(entries)).toEqual(["u1", "a1", "fold:s1[s1,s2]", "a2", "fold:s3[s3]", "a3", "t1", "n1"]);
    expect(foldLabel(entries[2] as ChatFold)).toBe("2 steps · 1 failed");
    expect(foldLabel(entries[4] as ChatFold)).toBe("1 step");
  });

  it("shows the steps after a message sent while the agent worked after that message, in the order they ran", () => {
    const running = [user("u1"), agent("a1"), step("s1"), step("s2"), user("u2", "steer"), step("s3", "running")];
    expect(ids(foldTurns(running))).toEqual(["u1", "a1", "fold:s1[s1,s2]", "u2", "fold:s3[s3]"]);
    const ended = foldTurns([...running.slice(0, -1), step("s3"), step("s4"), agent("a2"), turn("t1", 467_000)]);
    expect(ids(ended)).toEqual(["u1", "a1", "fold:s1[s1,s2]", "u2", "fold:s3[s3,s4]", "a2", "t1"]);
  });

  it("keeps a fold's id while the run grows, so a fold the person opened stays open", () => {
    const before = foldTurns([user("u1"), agent("a1"), step("s1", "running")]);
    const after = foldTurns([user("u1"), agent("a1"), step("s1"), step("s2", "running")]);
    expect((before[2] as ChatFold).id).toBe((after[2] as ChatFold).id);
  });

  it("keeps a fold's id when an answered request joins the start of its run", () => {
    const request = (state: "pending" | "accepted"): ChatItem => ({
      kind: "request",
      id: "r1",
      request: "command",
      title: "Run it?",
      detail: null,
      always: true,
      questions: [],
      state,
    });
    const waiting = foldTurns([user("u1"), request("pending"), step("s1")]);
    const answered = foldTurns([user("u1"), request("accepted"), step("s1")]);
    expect(ids(waiting)).toEqual(["u1", "r1", "fold:s1[s1]"]);
    expect(ids(answered)).toEqual(["u1", "fold:s1[r1,s1]"]);
  });

  it("shows nothing for a reply that has no words, and lets the steps around it fold together", () => {
    const empty: ChatItem = { kind: "agent", id: "a0", text: "  " };
    expect(ids(foldTurns([user("u1"), step("s1"), empty, step("s2"), agent("a1")]))).toEqual([
      "u1",
      "fold:s1[s1,s2]",
      "a1",
    ]);
  });

  it("tells a fold that shows the same items from one that changed", () => {
    const items = [user("u1"), step("s1"), step("s2", "running")];
    const before = foldTurns(items)[1] as ChatFold;
    expect(sameFold(before, foldTurns([...items, agent("a1")])[1] as ChatFold)).toBe(true);
    expect(sameFold(before, foldTurns([...items.slice(0, 2), step("s2")])[1] as ChatFold)).toBe(false);
  });

  it("shows a turn without steps as it is, without a line for how long it took", () => {
    expect(ids(foldTurns([user("u1"), agent("a1"), agent("a2"), turn("t1", 4000)]))).toEqual(["u1", "a1", "a2"]);
    expect(ids(foldTurns([user("u1"), step("s1"), agent("a1"), turn("t1", null)]))).toEqual([
      "u1",
      "fold:s1[s1]",
      "a1",
    ]);
  });

  it("ends each turn with its own line, even when the next turn starts with steps", () => {
    const entries = foldTurns([user("u1"), step("s1"), turn("t1", 9000), user("u2"), step("s2", "running")]);
    expect(ids(entries)).toEqual(["u1", "fold:s1[s1]", "t1", "u2", "fold:s2[s2]"]);
  });

  it("keeps a request that waits for the person outside the folds, and folds one that was answered", () => {
    const request = (state: "pending" | "accepted"): ChatItem => ({
      kind: "request",
      id: `r-${state}`,
      request: "command",
      title: "Run it?",
      detail: null,
      always: true,
      questions: [],
      state,
    });
    expect(ids(foldTurns([user("u1"), step("s1"), request("pending")]))).toEqual(["u1", "fold:s1[s1]", "r-pending"]);
    expect(ids(foldTurns([user("u1"), step("s1"), request("accepted"), step("s2")]))).toEqual([
      "u1",
      "fold:s1[s1,r-accepted,s2]",
    ]);
    expect(ids(foldTurns([user("u1"), request("accepted"), agent("a1")]))).toEqual(["u1", "r-accepted", "a1"]);
  });

  it("counts the steps a completed turn never finished, such as a tool the agent gave up waiting on", () => {
    const stopped: ChatItem = { kind: "step", id: "s2", tool: "tool", title: "Took a screenshot", state: "stopped" };
    const done = foldTurns([user("u1"), step("s1"), stopped, agent("a1"), turn("t1", 164_000)]);
    expect(foldLabel(done[1] as ChatFold)).toBe("2 steps · 1 didn't finish");
    const interrupted = foldTurns([user("u1"), step("s1"), stopped, turn("t1", 20_000, "interrupted"), notice("n1")]);
    expect(ids(interrupted)).toEqual(["u1", "fold:s1[s1,s2]", "t1", "n1"]);
    expect(foldLabel(interrupted[1] as ChatFold)).toBe("2 steps");
    const unmarked = foldTurns([user("u1"), step("s1"), stopped, user("u2"), step("s3"), turn("t2", 5000)]);
    expect(ids(unmarked)).toEqual(["u1", "fold:s1[s1,s2]", "u2", "fold:s3[s3]", "t2"]);
    expect(foldLabel(unmarked[1] as ChatFold)).toBe("2 steps");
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
    expect(ids(foldTurns(shown))).toEqual([
      "u1:model",
      "u1",
      "fold:s1[s1]",
      "a1",
      "t1",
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
