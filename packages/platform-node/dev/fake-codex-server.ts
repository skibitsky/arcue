import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { FakeCodex, FakeRpcError, type TurnScript } from "@arcue/agents/testing";

/*
 * Codex's app-server on stdin and stdout, for trying Arcue's chat without Codex or an account. Point
 * ARCUE_CODEX_PATH at this file. FAKE_CODEX_SCENARIOS selects one scenario per non-ephemeral turn attempt,
 * such as "question,table,refuse,fast". Join effects within a turn with "+". Unscripted turns use the short reply.
 * FAKE_CODEX_SIGNED_OUT=1 starts signed out, FAKE_CODEX_USED sets the 5-hour limit's percentage,
 * FAKE_CODEX_LOGIN_MS how long a sign-in takes, FAKE_CODEX_START_MS how long it takes to start, and FAKE_CODEX_VERSION
 * the version it reports. With CODEX_HOME set it keeps its sign-in there and starts signed out.
 */

export const fake = new FakeCodex();
const capture = process.env.FAKE_CODEX_CAPTURE;
if (capture) {
  fake.beforeAnswer = (method, params) => {
    if ((method === "thread/start" || method === "thread/resume") && !params.ephemeral) {
      writeFileSync(join(capture, "tools.json"), JSON.stringify(params.config ?? {}));
    }
    return undefined;
  };
}
fake.signedIn = process.env.FAKE_CODEX_SIGNED_OUT !== "1";
if (process.env.FAKE_CODEX_VERSION) fake.version = process.env.FAKE_CODEX_VERSION;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const inSeconds = (minutes: number) => Math.floor(Date.now() / 1000) + minutes * 60;
let used = Number(process.env.FAKE_CODEX_USED ?? 42);

function usage() {
  return {
    limitId: "codex",
    primary: { usedPercent: used, windowDurationMins: 300, resetsAt: inSeconds(130) },
    secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: inSeconds(60 * 24 * 4) },
  };
}

const startMs = Number(process.env.FAKE_CODEX_START_MS ?? 0);
if (startMs > 0) {
  const started = Date.now();
  fake.handle("initialize", async () => {
    await wait(Math.max(0, startMs - (Date.now() - started)));
    return {
      userAgent: `arcue/${fake.version} (Fake 1.0; x86_64) fake (arcue; 0.0.0)`,
      codexHome: process.env.CODEX_HOME ?? "/home/fake/.codex",
      platformFamily: "unix",
      platformOs: "linux",
    };
  });
}
const effects = [
  "reply",
  "refuse",
  "crash",
  "limit",
  "expire",
  "nearly",
  "offline",
  "compact",
  "too-long",
  "approve",
  "tool",
  "name-it",
  "question",
  "review",
  "work",
  "hang",
  "folders",
  "fast",
  "table",
  "numbered",
  "long",
] as const;
type Effect = (typeof effects)[number];

const scenarios = (process.env.FAKE_CODEX_SCENARIOS || "reply").split(",").map((scenario) => {
  const turn = new Set<Effect>();
  for (const name of scenario.split("+")) {
    const effect = effects.find((entry) => entry === name.trim());
    if (!effect) throw new Error(`Unknown fake Codex scenario "${name}". Choose from ${effects.join(", ")}.`);
    turn.add(effect);
  }
  return turn;
});

fake.refuseTurn = () => {
  if (!scenarios[0]?.has("refuse")) return null;
  scenarios.shift();
  return new FakeRpcError(-32603, "Codex couldn't start a turn right now.");
};

fake.handle("account/rateLimits/read", () => ({ rateLimits: usage(), rateLimitsByLimitId: null }));

const REPLY = [
  "I widened the **shoulders** on `Body` by moving the deltoid ring out 2 cm on each side.",
  "",
  "- Kept the vertex order, so your pins stay where they are",
  "- Left the weights alone",
  "",
  "Open the new version to compare.",
].join("\n");

const signInFile = process.env.CODEX_HOME ? join(process.env.CODEX_HOME, "fake-sign-in.json") : null;
if (signInFile) fake.signedIn = existsSync(signInFile);
const ownEmail = (): string | null => {
  if (!signInFile || !existsSync(signInFile)) return null;
  return (JSON.parse(readFileSync(signInFile, "utf8")) as { email: string }).email;
};

const startedSignedOut = !fake.signedIn;
let logins = 0;
const firstAccount = () => logins === 0 || (startedSignedOut && logins === 1);
const email = () => (firstAccount() ? "artist@example.com" : `studio${logins}@example.com`);
fake.handle("account/read", () => ({
  account: fake.signedIn
    ? { type: "chatgpt", email: ownEmail() ?? email(), planType: signInFile ? "pro" : "plus", workspaceName: null }
    : null,
  userId: null,
  requiresOpenaiAuth: true,
}));

fake.handle("account/login/start", () => {
  setTimeout(
    () => {
      logins += 1;
      fake.signedIn = true;
      if (signInFile) writeFileSync(signInFile, JSON.stringify({ email: `personal${logins}@example.com` }));
      fake.notify("account/login/completed", { loginId: "login-1", success: true, error: null });
      fake.notify("account/updated", { authMode: "chatgpt" });
    },
    Number(process.env.FAKE_CODEX_LOGIN_MS ?? 1500),
  );
  return { type: "chatgpt", loginId: "login-1", authUrl: "https://auth.openai.com/oauth/authorize?fake=1" };
});

fake.handle("account/logout", () => {
  fake.signedIn = false;
  if (signInFile) rmSync(signInFile, { force: true });
  fake.notify("account/updated", { authMode: null });
  return {};
});

async function stream(turn: TurnScript, id: string, text: string, chunk: number, delay: number): Promise<void> {
  turn.item({ type: "agentMessage", id, text: "" }, "started");
  for (let index = 0; index < text.length; index += chunk) {
    turn.delta(id, text.slice(index, index + chunk));
    if (delay > 0) await wait(delay);
  }
  turn.item({ type: "agentMessage", id, text });
}

fake.onEphemeralTurn = async (turn) => {
  const images = turn.input.flatMap((part) =>
    (part as { type?: string }).type === "localImage" ? [String((part as { path?: string }).path)] : [],
  );
  if (images.length > 0) {
    await wait(2500);
    if (!images.every((path) => existsSync(path))) {
      turn.complete("failed", { message: "Codex could not read the images.", codexErrorInfo: null });
      return;
    }
    turn.item({
      type: "agentMessage",
      id: `${turn.turnId}-look`,
      text: "A chunky stone creature in a stylized, hand-painted style. It has a stone body, a crystal in the chest and two horns.",
    });
    turn.complete();
    return;
  }
  const text = turn.input.map((part) => String((part as { text?: string }).text ?? "")).join("\n");
  const message = /Their message: (.*)/.exec(text)?.[1] ?? "Review notes";
  const words = message
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4);
  await wait(1500);
  const name = words.join(" ") || "Review notes";
  turn.item({ type: "agentMessage", id: `${turn.turnId}-name`, text: name.charAt(0).toUpperCase() + name.slice(1) });
  turn.complete();
};

fake.onTurn = async (turn) => {
  const scenario = scenarios.shift() ?? new Set<Effect>();
  if (scenario.has("review")) {
    if (capture) writeFileSync(join(capture, "review-input.json"), JSON.stringify(turn.input));
    const images = turn.input.flatMap((part) =>
      typeof part === "object" &&
      part &&
      "type" in part &&
      part.type === "localImage" &&
      "path" in part &&
      typeof part.path === "string"
        ? [part.path]
        : [],
    );
    const context = turn.input
      .flatMap((part) =>
        typeof part === "object" &&
        part &&
        "text" in part &&
        typeof part.text === "string" &&
        part.text.startsWith("<arcue-review>")
          ? [part.text]
          : [],
      )
      .join("\n");
    const [image] = images;
    if (images.length !== 1 || !image || !existsSync(image) || !context.includes(basename(image))) {
      turn.complete("failed", { message: "Expected one review screenshot with its prompt." });
      return;
    }
    const choices = ["Only this frame", "The whole clip"] as const;
    const answer = await turn.request("item/tool/requestUserInput", {
      itemId: "review",
      isBlocking: true,
      autoResolutionMs: null,
      questions: [
        {
          id: "scope",
          header: "Review the walk",
          question: "Which part should I check?",
          isOther: false,
          isSecret: false,
          options: choices.map((label) => ({ label, description: "" })),
        },
      ],
    });
    const single = isDeepStrictEqual(answer, { answers: { scope: { answers: [choices[0]] } } });
    await stream(
      turn,
      `${turn.turnId}-reply`,
      single ? "I’ll focus on the marked frame. I received the pin and its screenshot." : "I’ll check the whole clip.",
      3,
      20,
    );
    turn.complete();
    return;
  }
  if (scenario.has("crash")) process.exit(3);
  if (scenario.has("limit")) {
    await wait(400);
    used = 100;
    fake.notify("account/rateLimits/updated", { rateLimits: usage() });
    turn.complete("failed", { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" });
    return;
  }
  if (scenario.has("expire")) {
    await wait(300);
    fake.signedIn = false;
    fake.notify("account/updated", { authMode: null });
    turn.complete("failed", { message: "Your access token could not be refreshed.", codexErrorInfo: "unauthorized" });
    return;
  }
  if (scenario.has("nearly")) {
    used = 92;
    fake.notify("account/rateLimits/updated", { rateLimits: usage() });
  }
  if (scenario.has("offline")) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      fake.notify("error", {
        threadId: turn.threadId,
        turnId: turn.turnId,
        willRetry: true,
        error: { message: `Reconnecting... ${attempt}/5`, codexErrorInfo: null, additionalDetails: null },
      });
      await wait(700);
    }
    turn.complete("failed", {
      message: "stream disconnected before completion",
      codexErrorInfo: { httpConnectionFailed: { httpStatusCode: null } },
    });
    return;
  }
  if (scenario.has("compact")) {
    const compaction = { type: "contextCompaction", id: `${turn.turnId}-compaction` };
    turn.item(compaction, "started");
    await wait(2000);
    turn.item(compaction, "completed");
  }
  if (scenario.has("too-long")) {
    await wait(300);
    turn.complete("failed", { message: null, codexErrorInfo: "contextWindowExceeded" });
    return;
  }
  const search = {
    type: "commandExecution",
    id: `${turn.turnId}-search`,
    command: "/bin/zsh -lc 'rg -n Deltoid tools'",
    commandActions: [{ type: "search", command: "rg -n Deltoid tools", query: "Deltoid", path: "tools" }],
  };
  turn.item({ ...search, status: "inProgress" }, "started");
  await wait(500);
  turn.item({ ...search, status: "completed", exitCode: 0 });
  if (scenario.has("approve")) {
    const answer = await turn.request("item/commandExecution/requestApproval", {
      itemId: "a",
      command: "/bin/zsh -lc 'blender -b Hero.blend -P widen.py'",
      reason: "Run Blender to edit the model",
      startedAtMs: Date.now(),
    });
    await stream(turn, `${turn.turnId}-answer`, `You answered ${JSON.stringify(answer)}.`, 4, 20);
  }
  if (scenario.has("tool")) {
    const answer = await turn.request("mcpServer/elicitation/request", {
      serverName: "blender",
      mode: "form",
      message: "Run export_fbx on Hero.blend?",
      requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"] },
    });
    await stream(turn, `${turn.turnId}-answer`, `You answered ${JSON.stringify(answer)}.`, 4, 20);
  }
  if (scenario.has("name-it")) {
    const answer = await turn.request("item/tool/requestUserInput", {
      itemId: "n",
      isBlocking: true,
      autoResolutionMs: null,
      questions: [
        {
          id: "name",
          header: "Name the new clip",
          question: "What should the new clip be called?",
          isOther: true,
          isSecret: false,
          options: [{ label: "Armature|Walk_v2", description: "" }],
        },
      ],
    });
    await stream(turn, `${turn.turnId}-answer`, `You answered ${JSON.stringify(answer)}.`, 4, 20);
  }
  if (scenario.has("question")) {
    const answer = await turn.request("item/tool/requestUserInput", {
      itemId: "q",
      isBlocking: true,
      autoResolutionMs: null,
      questions: [
        {
          id: "bone",
          header: "Rename a standard bone?",
          question: 'Unity\'s Humanoid expects "LeftUpperArm". Rename it anyway?',
          isOther: false,
          isSecret: false,
          options: [
            { label: "Keep the standard name", description: "" },
            { label: "Rename it", description: "" },
          ],
        },
      ],
    });
    await stream(turn, `${turn.turnId}-answer`, `You answered ${JSON.stringify(answer)}.`, 4, 20);
  }
  if (scenario.has("work") || scenario.has("hang")) {
    await stream(turn, `${turn.turnId}-look`, "Let me look at the head first.", 3, 20);
    const call = (id: string, tool: string) => ({
      type: "mcpToolCall",
      id: `${turn.turnId}-${id}`,
      server: "arcue",
      tool,
    });
    for (const [id, tool] of [
      ["comments", "get_comments"],
      ["shot", "screenshot"],
    ] as const) {
      turn.item({ ...call(id, tool), status: "inProgress" }, "started");
      if (tool === "screenshot" && scenario.has("hang")) {
        await wait(1500);
        break;
      }
      await wait(400);
      turn.item({ ...call(id, tool), status: "completed" });
    }
    for (const [id, line] of [
      ["blender", "blender -b Hero.blend -P shrink_head.py"],
      ["measure", "python3 tools/measure.py Hero.fbx"],
    ] as const) {
      const command = {
        type: "commandExecution",
        id: `${turn.turnId}-${id}`,
        command: `/bin/zsh -lc '${line}'`,
        commandActions: [{ type: "unknown", command: line }],
      };
      turn.item({ ...command, status: "inProgress" }, "started");
      await wait(600);
      turn.item({ ...command, status: "completed", exitCode: 0 });
    }
  }
  const edit = {
    type: "fileChange",
    id: `${turn.turnId}-edit`,
    changes: [{ path: "/work/game/tools/widen.py", kind: { type: "update", move_path: null }, diff: "" }],
  };
  turn.item({ ...edit, status: "inProgress" }, "started");
  await wait(300);
  turn.item({ ...edit, status: "completed" });
  if (scenario.has("folders")) {
    const got = fake.turns.find((entry) => entry.turnId === turn.turnId);
    const roots = got?.sandbox?.writableRoots;
    const text = [
      `Folder: ${got?.cwd ?? "unknown"}`,
      `Sandbox: ${String(got?.sandbox?.type ?? "unknown")}`,
      `Writable: ${Array.isArray(roots) && roots.length > 0 ? roots.join(", ") : "nothing else"}`,
    ].join("\n\n");
    await stream(turn, `${turn.turnId}-reply`, text, 4, 10);
  } else if (scenario.has("fast")) {
    const long = Array.from(
      { length: 400 },
      (_, index) => `Line ${index + 1}: the quick brown fox jumps over the lazy dog.`,
    ).join("\n");
    await stream(turn, `${turn.turnId}-reply`, long, 3, 1);
  } else if (scenario.has("table")) {
    const rows = ["| Clip | Frames |", "| --- | ---: |", "| Idle | 121 |", "| Walk | 33 |", "| Death | 96 |"];
    await stream(turn, `${turn.turnId}-reply`, `The clips:\n\n${rows.join("\n")}\n\nAll loop but Death.`, 4, 10);
  } else if (scenario.has("numbered")) {
    const list = Array.from({ length: 12 }, (_, index) => `${index + 1}. Basalt fact number ${index + 1}.`).join("\n");
    await stream(turn, `${turn.turnId}-reply`, `Here they are:\n\n${list}`, 4, 10);
  } else if (scenario.has("long")) {
    const section = (index: number) =>
      [
        `### Pass ${index + 1}`,
        "I moved the **deltoid ring** out by 2 cm and kept the vertex order, so every pin stays where it was.",
        "- Weights on `UpperArm.L` and `UpperArm.R` are unchanged\n- The seam on the back stays welded",
        "```python\nfor vertex in ring:\n    vertex.co.x *= 1.02\n```",
        "Open the new version to compare it with the one before.",
      ].join("\n\n");
    const long = Array.from({ length: 30 }, (_, index) => section(index)).join("\n\n");
    await stream(turn, `${turn.turnId}-reply`, long, 4, 10);
  } else {
    await stream(turn, `${turn.turnId}-reply`, REPLY, 3, 25);
  }
  turn.complete();
};

fake.channel.onLine((line) => process.stdout.write(`${line}\n`));
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    if (line.trim()) fake.channel.send(line);
  }
});
process.stdin.on("end", () => process.exit(0));
