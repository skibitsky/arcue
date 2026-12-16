import type { ChatItem } from "@arcue/protocol";
import { expect, it } from "vitest";
import { ChatTrace, TRACE_PREFIX } from "./chat-trace";
import { ManualClock } from "./manual-clock";

it("measures a turn, its steps and questions independently of wall-clock changes", () => {
  const clock = new ManualClock();
  const records: Record<string, unknown>[] = [];
  const trace = new ChatTrace(clock, (line) => records.push(JSON.parse(line.slice(TRACE_PREFIX.length))));
  const sent = { event: "sent", mode: "turn", chars: 5, comments: 0, thread: null } as const;
  const step = { kind: "step", id: "s", tool: "tool", title: "Read comments" } as const;
  const question: ChatItem = {
    kind: "request",
    request: "question",
    id: "q",
    title: "Which clip?",
    state: "pending",
    questions: [],
    detail: null,
    always: false,
  };
  trace.sent("chat", "Hero.fbx", sent);
  clock.advance(400);
  clock.jump(-120_000);
  trace.started("chat", "Hero.fbx", "thread");
  trace.item("chat", "Hero.fbx", { ...step, state: "running" });
  trace.item("chat", "Hero.fbx", question);
  clock.advance(600);
  trace.text("chat", "Hero.fbx");
  clock.jump(60_000);
  clock.advance(2_000);
  trace.item("chat", "Hero.fbx", { ...question, state: "answered" });
  trace.item("chat", "Hero.fbx", { ...step, state: "done" });
  trace.item("chat", "Hero.fbx", { kind: "turn", id: "t", outcome: "completed", durationMs: null });
  expect(records).toMatchObject([
    sent,
    { event: "started", afterMs: 400 },
    { event: "request", state: "pending", waitedMs: null },
    { event: "first-text", afterMs: 1000 },
    { event: "request", state: "answered", waitedMs: 2600 },
    { event: "step", ms: 2600 },
    { event: "turn", ms: 3000, outcome: "completed" },
  ]);
});
