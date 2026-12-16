import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ManualClock } from "@arcue/core";
import { ChatTrace } from "@arcue/core/test-support";
import { describe, expect, it } from "vitest";
import { parseLog, sessionReport, sessionSignals } from "./session-report";

const at = (time: string) => `2026-12-15T${time}Z`;
const trace = (time: string, record: object) => `${at(time)} info chat-trace ${JSON.stringify(record)}`;

const core = [
  trace("10:25:03.000", {
    asset: "Hero.fbx",
    event: "sent",
    mode: "turn",
    chars: 24,
    comments: 0,
    images: 0,
    thread: "019b-aaaa",
  }),
  trace("10:25:06.060", { asset: "Hero.fbx", event: "first-text", afterMs: 3060 }),
  trace("10:27:33.000", {
    asset: "Hero.fbx",
    event: "step",
    state: "stopped",
    ms: 133_670,
    title: "Took a screenshot",
    detail: "arcue.screenshot",
  }),
  trace("10:27:47.000", {
    asset: "Hero.fbx",
    event: "turn",
    outcome: "completed",
    ms: 164_000,
    agentMs: 163_970,
    steps: 16,
    failed: 0,
    stopped: 1,
  }),
  `${at("10:25:49.400")} info The window failed "view.screenshot" after 30000 ms: The window did not answer "view.screenshot" within 30000 ms.`,
  `${at("10:25:19.400")} info window-1 sent a message Arcue can't read: null`,
  `${at("10:30:00.000")} info ui-trace ${JSON.stringify({ window: "window-1", kind: "input", name: "click", target: 'button "Model details"', ms: 240, at: Date.parse(at("10:30:00.000")), detail: "waited 180 ms, handled in 40 ms, shown 20 ms later" })}`,
  `${at("10:26:00.000")} info ui-trace ${JSON.stringify({ window: "window-1", kind: "frame", name: "frame", target: "rendering", ms: 130, at: Date.parse(at("10:26:00.000")), detail: "blocked 80 ms" })}`,
].join("\n");

const lines = (entries: object[]) => entries.map((line) => JSON.stringify(line)).join("\n");
const ms = (time: string) => Date.parse(at(time));

const rollout = lines([
  { timestamp: at("10:25:03.418"), type: "session_meta", payload: { id: "019b-aaaa", originator: "arcue" } },
  { timestamp: at("10:25:03.418"), type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
  {
    timestamp: at("10:25:19.238"),
    type: "response_item",
    payload: {
      type: "custom_tool_call",
      call_id: "c1",
      name: "exec",
      input:
        "image((await tools.mcp__arcue__screenshot({clip:'Charge'})).content[0]);text(await tools.exec_command({cmd:`ls`}))",
    },
  },
  {
    timestamp: at("10:25:50.248"),
    type: "response_item",
    payload: {
      type: "custom_tool_call_output",
      call_id: "c1",
      output: "Script running with cell ID 3\nWall time 31.0 seconds\nOutput:\n",
    },
  },
  {
    timestamp: at("10:25:56.129"),
    type: "response_item",
    payload: { type: "function_call", name: "wait", arguments: '{"cell_id":"3","yield_time_ms":1}', call_id: "w1" },
  },
  {
    timestamp: at("10:25:56.133"),
    type: "response_item",
    payload: {
      type: "function_call_output",
      call_id: "w1",
      output: "Script running with cell ID 3\nWall time 0.0 seconds",
    },
  },
  {
    timestamp: at("10:27:00.119"),
    type: "response_item",
    payload: {
      type: "custom_tool_call",
      call_id: "c2",
      name: "exec",
      input: "text(await tools.exec_command({cmd:`find ~ -name Blender`,yield_time_ms:1}))",
    },
  },
  {
    timestamp: at("10:27:00.533"),
    type: "response_item",
    payload: {
      type: "custom_tool_call_output",
      call_id: "c2",
      output: [{ type: "input_text", text: "Script completed\nWall time 0.4 seconds" }],
    },
  },
  {
    timestamp: at("10:27:32.919"),
    type: "response_item",
    payload: { type: "function_call", name: "wait", arguments: '{"cell_id":"3","terminate":true}', call_id: "w2" },
  },
  {
    timestamp: at("10:27:32.936"),
    type: "response_item",
    payload: { type: "function_call_output", call_id: "w2", output: "Script terminated\nWall time 0.0 seconds" },
  },
  {
    timestamp: at("10:27:43.730"),
    type: "event_msg",
    payload: {
      type: "item_completed",
      item: {
        type: "CommandExecution",
        command: ["/bin/zsh", "-lc", "kill 4242"],
        exit_code: 1,
        aggregated_output: "kill: kill 4242 failed: operation not permitted\n",
      },
      started_at_ms: ms("10:27:43.730"),
      completed_at_ms: ms("10:27:43.730"),
    },
  },
  {
    timestamp: at("10:27:47.124"),
    type: "event_msg",
    payload: { type: "task_complete", duration_ms: 163_973, time_to_first_token_ms: 3064 },
  },
  {
    timestamp: at("10:29:38.577"),
    type: "event_msg",
    payload: {
      type: "item_completed",
      item: { type: "CommandExecution", command: ["/bin/zsh", "-lc", "find ~ -name Blender"], exit_code: 0 },
      started_at_ms: ms("10:27:00.281"),
      completed_at_ms: ms("10:29:38.577"),
    },
  },
]);

const review = lines([
  {
    timestamp: at("10:26:00.000"),
    type: "session_meta",
    payload: {
      id: "019b-bbbb",
      parent_thread_id: "019b-aaaa",
      originator: "arcue",
      source: { subagent: { other: "guardian" } },
    },
  },
  { timestamp: at("10:26:00.000"), type: "event_msg", payload: { type: "task_started" } },
  { timestamp: at("10:26:21.000"), type: "event_msg", payload: { type: "task_complete", duration_ms: 21_000 } },
]);

const elsewhere = lines([
  { timestamp: at("10:25:00.000"), type: "session_meta", payload: { id: "019b-cccc", originator: "codex_cli_rs" } },
  {
    timestamp: at("10:25:01.000"),
    type: "event_msg",
    payload: { type: "exec_command_begin", call_id: "x", command: ["secret-project-command"] },
  },
]);

const older = lines([
  {
    timestamp: at("10:25:19.330"),
    type: "event_msg",
    payload: { type: "mcp_tool_call_begin", call_id: "c1", invocation: { server: "arcue", tool: "screenshot" } },
  },
  { timestamp: at("10:27:47.000"), type: "event_msg", payload: { type: "task_complete" } },
]);

const time = (moment: number) => new Date(moment).toISOString().slice(11, 19);

describe("sessionReport", () => {
  it("uses log order when a clock correction puts a completion before its send and the session start", () => {
    const identity = { chatId: "chat_A", traceId: "trace_A", asset: "Hero.fbx" };
    const lines = [
      trace("10:00:00.000", { ...identity, event: "sent", mode: "turn" }),
      trace("09:58:01.000", { ...identity, event: "first-text", afterMs: 1000 }),
      trace("09:58:03.000", { ...identity, event: "turn", outcome: "completed", ms: 3000 }),
    ];
    for (const since of [0, ms("09:59:59.000")]) {
      const report = sessionReport({ logs: parseLog(lines.join("\n"), "core.log"), rollouts: new Map(), since, time });
      expect(report).toContain("first words after 1.0 s, completed in 3.0 s");
    }
  });

  it("only includes counts, known outcomes and durations in shareable signals", () => {
    const secret = "private customer project";
    const identity = { asset: secret, chatId: secret, traceId: secret, thread: secret };
    const logs = [
      trace("10:00:00.000", { ...identity, event: "sent", mode: "turn" }),
      trace("10:00:00.001", { ...identity, event: "notice", tone: "error", text: secret }),
      trace("10:00:00.050", { ...identity, event: "first-text", afterMs: 50 }),
      trace("10:00:00.300", { ...identity, event: "turn", ms: 300, outcome: secret, steps: 2, stopped: 1 }),
      `${at("10:00:00.300")} info ui-trace ${JSON.stringify({ kind: "input", target: secret, name: secret, ms: 232 })}`,
      `${at("10:00:00.400")} error ${secret}`,
    ];
    const signals = sessionSignals(parseLog(logs.join("\n"), "core.log"), 0);
    expect(JSON.stringify(signals)).not.toContain(secret);
    expect(signals).toMatchObject({
      turns: [{ outcome: "unknown", ms: 300, firstTextMs: 50, steps: 2, stopped: 1 }],
      slowInputs: { count: 1, maxMs: 232 },
    });
  });
  it("keeps the first words and outcome of each overlapping turn through renames and steers", () => {
    const clock = new ManualClock(ms("10:00:00.000"));
    const log: string[] = [];
    const writer = new ChatTrace(clock, (line) => log.push(`${new Date(clock.now()).toISOString()} info ${line}`));
    const start = { event: "sent", mode: "turn", chars: 5, comments: 0, thread: null } as const;
    const end = { kind: "turn", id: "end", outcome: "completed", durationMs: null } as const;
    writer.sent("chat_A", "Hero.fbx", start);
    clock.advance(1000);
    writer.sent("chat_B", "Hero.fbx", start);
    clock.advance(500);
    writer.text("chat_B", "Hero.fbx");
    clock.advance(500);
    writer.item("chat_B", "Hero.fbx", end);
    writer.sent("chat_A", "Other.fbx", { ...start, mode: "steer" });
    clock.advance(9000);
    writer.text("chat_A", "Renamed.fbx");
    clock.advance(2000);
    writer.item("chat_A", "Renamed.fbx", end);
    const report = sessionReport({ logs: parseLog(log.join("\n"), "core.log"), rollouts: new Map(), since: 0, time });
    expect(report).toContain("10:00:00 Hero.fbx: first words after 11 s, completed in 13 s");
    expect(report).toContain("10:00:01 Hero.fbx: first words after 500 ms, completed in 1.0 s");
    expect(report).toContain("the first words came 11 s after the message");
    expect(report).not.toContain("did not end");
  });

  it("labels overlapping legacy turns as unknown without confusing later sends", () => {
    const send = { event: "sent", mode: "turn", asset: "Hero.fbx" };
    const end = { event: "turn", asset: "Hero.fbx", outcome: "completed", ms: 1000 };
    const lines = [send, send, end, end, send, end].map((record, i) => trace(`10:00:0${i}.000`, record));
    const report = sessionReport({ logs: parseLog(lines.join("\n"), "core.log"), rollouts: new Map(), since: 0, time });
    expect(report.match(/unknown outcome/g)).toHaveLength(2);
    expect(report.match(/completed in/g)).toHaveLength(1);
    expect(report).not.toContain("did not end");
  });

  it("leads with a step that hung, the window that never answered, and the calls that ran on", () => {
    const report = sessionReport({
      logs: parseLog(core, "core.log"),
      rollouts: new Map([
        ["019b-aaaa", rollout],
        ["019b-bbbb", review],
        ["019b-cccc", elsewhere],
      ]),
      since: Date.parse(at("10:24:00.000")),
      time,
    });
    const needs = report.split("## Turns")[0] ?? "";
    expect(needs).toContain(
      '10:25:19 Hero.fbx: "Took a screenshot" (arcue.screenshot) never finished; it ended with its turn after 2 min 14 s.',
    );
    expect(needs).toContain('10:25:49 The window failed "view.screenshot" after 30000 ms');
    expect(needs).toContain("10:25:19 window-1 sent a message Arcue can't read: null");
    expect(needs).toContain("10:25:19 The agent gave up on arcue.screenshot after 2 min 14 s: it never answered.");
    expect(needs).toContain("10:27:00 A command ran 1 min 51 s past the end of its turn: find ~ -name Blender");
    expect(needs).toContain("10:27:43 The sandbox stopped part of a command: kill 4242");
    expect(needs).toContain("10:26:00 Reviewing a request for the person took 21 s.");
    expect(needs).toContain('UI: click on button "Model details" took 240 ms to show');
    expect(needs).toContain("UI: 1 frames took 100 ms or more, 1 of them while the agent worked");
    expect(needs.indexOf("never finished")).toBeLessThan(needs.indexOf("UI: click"));
    expect(report).toContain(
      "- 10:25:03 Hero.fbx: first words after 3.1 s, completed in 2 min 44 s, 16 steps, 1 unfinished",
    );
    expect(report).toContain("- 10:25:19 2 min 14 s terminated: arcue.screenshot");
    expect(report).toContain("- 10:27:00 2 min 38 s, 1 min 51 s past its turn: find ~ -name Blender");
    expect(report).toContain("- 10:26:00 guardian: 21 s");
    expect(report).not.toContain("secret-project-command");
    expect(report).toContain("# Session report, 10:25:03 to 10:30:00");
  });

  it("reads Codex's record alone when Arcue's log has no turns, and counts a line that repeats once", () => {
    const repeated = `${at("10:24:41.000")} info Codex could not start the tools "cloudflare": sign in again.`;
    const report = sessionReport({
      logs: parseLog(`${repeated}\n${repeated.replace("10:24:41", "10:25:03")}`, "core.log"),
      rollouts: new Map([["019b-aaaa", rollout]]),
      since: Date.parse(at("10:24:00.000")),
      time,
    });
    expect(report).toContain('- 10:24:41 Codex could not start the tools "cloudflare": sign in again. (2 times)');
    expect(report).toContain("- 10:25:03 Codex's record: first words after 3.1 s, ended after 2 min 44 s");
    expect(report.indexOf("gave up on arcue.screenshot")).toBeLessThan(report.indexOf("cloudflare"));
  });

  it("flags a call from an older Codex that never ended before its turn did", () => {
    const report = sessionReport({
      logs: [],
      rollouts: new Map([["019b-dddd", older]]),
      since: 0,
      time,
    });
    expect(report).toContain("arcue.screenshot never answered; its turn ended 2 min 28 s after the call.");
  });

  it("flags a message Codex took late and a step that waited on something other than its commands", () => {
    const stalled = lines([
      { timestamp: at("13:55:21.000"), type: "session_meta", payload: { id: "019b-eeee", originator: "arcue" } },
      { timestamp: at("13:55:21.000"), type: "event_msg", payload: { type: "task_started" } },
      {
        timestamp: at("13:55:33.000"),
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "c3",
          name: "exec",
          input: "text(await tools.exec_command({cmd:`ls`}))",
        },
      },
      {
        timestamp: at("13:55:53.000"),
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: { type: "CommandExecution", command: ["/bin/zsh", "-lc", "ls"], exit_code: 0 },
          started_at_ms: ms("13:55:51.500"),
          completed_at_ms: ms("13:55:52.700"),
        },
      },
      {
        timestamp: at("13:55:53.000"),
        type: "response_item",
        payload: { type: "custom_tool_call_output", call_id: "c3", output: "Script completed\nWall time 20.0 seconds" },
      },
      {
        timestamp: at("13:56:00.000"),
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "c4",
          name: "exec",
          input: "text(await tools.exec_command({cmd:`pwd`}))",
        },
      },
      {
        timestamp: at("13:56:12.000"),
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: { type: "CommandExecution", command: ["/bin/zsh", "-lc", "pwd"], exit_code: 0 },
          started_at_ms: ms("13:56:00.100"),
          completed_at_ms: ms("13:56:11.900"),
        },
      },
      {
        timestamp: at("13:56:12.000"),
        type: "response_item",
        payload: { type: "custom_tool_call_output", call_id: "c4", output: "Script completed\nWall time 12.0 seconds" },
      },
      { timestamp: at("13:57:02.000"), type: "event_msg", payload: { type: "task_complete", duration_ms: 101_000 } },
    ]);
    const log = [
      trace("13:55:17.000", { event: "sent", asset: "Hero.fbx", mode: "turn", chars: 5, comments: 0 }),
      trace("13:55:21.000", { event: "started", asset: "Hero.fbx", afterMs: 4000 }),
    ].join("\n");
    const report = sessionReport({
      logs: parseLog(log, "core.log"),
      rollouts: new Map([["019b-eeee", stalled]]),
      since: 0,
      time,
    });
    expect(report).toContain("13:55:17 Hero.fbx: the message waited 4.0 s before Codex took it");
    expect(report).toContain(
      "13:55:33 A step took 20 s while its commands ran 1.2 s: 19 s went to something else, such as macOS asking",
    );
    expect(report).not.toContain("13:56:00 A step took");
  });

  it("says the sandbox stopped a command only when Codex would: the command failed with a refusal", () => {
    const command = (time: string, script: string, exitCode: number, output: string) => ({
      timestamp: at(time),
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "CommandExecution",
          command: ["/bin/zsh", "-lc", script],
          status: exitCode === 0 ? "completed" : "failed",
          exit_code: exitCode,
          aggregated_output: output,
        },
        started_at_ms: ms(time),
        completed_at_ms: ms(time),
      },
    });
    const commands = lines([
      { timestamp: at("14:00:00.000"), type: "session_meta", payload: { id: "019b-ffff", originator: "arcue" } },
      command(
        "14:00:01.000",
        "grep -n arcue MEMORY.md; cat '/skills/arcue-app/SKILL.md'",
        0,
        "Codex runs in a sandbox: the arcue command can't reach Arcue.\n",
      ),
      command("14:00:02.000", "pkill -f find || true", 0, "pkill: Cannot get process list\n"),
      command("14:00:03.000", "ls missing", 1, "ls: missing: No such file or directory\n"),
      command(
        "14:00:04.000",
        "touch ~/Desktop/notes.txt",
        1,
        "touch: /Users/p/Desktop/notes.txt: Operation not permitted\n",
      ),
      command("14:00:05.000", "mkdir /work/out", 1, "mkdir: /work/out: Read-only file system\n"),
    ]);
    const report = sessionReport({ logs: [], rollouts: new Map([["019b-ffff", commands]]), since: 0, time });
    const flagged = report.split("\n").filter((line) => line.includes("The sandbox stopped"));
    expect(flagged).toEqual([
      "- 14:00:04 The sandbox stopped part of a command: touch ~/Desktop/notes.txt",
      "- 14:00:05 The sandbox stopped part of a command: mkdir /work/out",
    ]);
  });

  it("says when nothing stood out", () => {
    const report = sessionReport({ logs: [], rollouts: new Map(), since: 0, time: String });
    expect(report).toContain("Nothing stood out.");
  });

  it("runs as a script on Node", () => {
    const script = fileURLToPath(new URL("../../scripts/session-report.ts", import.meta.url));
    expect(execFileSync(process.execPath, [script, "--help"], { encoding: "utf8" })).toContain("Usage:");
  });
});
