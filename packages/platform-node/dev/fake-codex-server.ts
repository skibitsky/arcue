import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeCodex, FakeRpcError, type TurnScript } from "@arcue/agents/testing";

/*
 * Codex's app-server on stdin and stdout, for trying Arcue's chat without Codex or an account. Point
 * ARCUE_CODEX_PATH at this file. A message with "approve" asks for approval first, "tool" asks before a tool runs,
 * "question" asks a question, "name it" asks one that takes typed text, "limit" fails on a usage limit, "nearly"
 * uses 92% of the 5-hour limit, "offline" retries and then fails to connect, "too long" fails on the conversation's
 * length, "compact" summarizes the earlier conversation for 2 seconds first, "expire" ends the sign-in, "fast" streams a long reply in thousands of small parts, "numbered" a list of 12, "table" a table, "long" streams a long reply of paragraphs,
 * lists and code at a quick reading pace, "work" says something, then uses Arcue's tools, Blender and a script, "hang"
 * does that with a screenshot that never ends, "refuse" fails to start the turn ("refuse once" only the first time), "folders" says
 * the folder and sandbox the turn got, and "crash" ends the program. A request with images, as for a model's look, gets a
 * short look after 2.5 seconds.
 * FAKE_CODEX_SIGNED_OUT=1 starts signed out, FAKE_CODEX_USED sets the 5-hour limit's percentage,
 * FAKE_CODEX_LOGIN_MS how long a sign-in takes, FAKE_CODEX_START_MS how long it takes to start, and FAKE_CODEX_VERSION
 * the version it reports. With CODEX_HOME set, as
 * for Arcue's own sign-in, it starts signed out and keeps its sign-in in that folder.
 */

const fake = new FakeCodex();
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
const refusedOnce = new Set<string>();
fake.refuseTurn = (params) => {
  const input = JSON.stringify(params.input ?? "").toLowerCase();
  if (!input.includes("refuse")) return null;
  if (input.includes("refuse once")) {
    if (refusedOnce.has(input)) return null;
    refusedOnce.add(input);
  }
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

function said(turn: TurnScript, word: string): boolean {
  return turn.input.some(
    (part) =>
      typeof part === "object" &&
      part !== null &&
      String((part as { text?: unknown }).text ?? "")
        .toLowerCase()
        .includes(word),
  );
}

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
  if (said(turn, "crash")) process.exit(3);
  if (said(turn, "limit")) {
    await wait(400);
    used = 100;
    fake.notify("account/rateLimits/updated", { rateLimits: usage() });
    turn.complete("failed", { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" });
    return;
  }
  if (said(turn, "expire")) {
    await wait(300);
    fake.signedIn = false;
    fake.notify("account/updated", { authMode: null });
    turn.complete("failed", { message: "Your access token could not be refreshed.", codexErrorInfo: "unauthorized" });
    return;
  }
  if (said(turn, "nearly")) {
    used = 92;
    fake.notify("account/rateLimits/updated", { rateLimits: usage() });
  }
  if (said(turn, "offline")) {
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
  if (said(turn, "compact")) {
    const compaction = { type: "contextCompaction", id: `${turn.turnId}-compaction` };
    turn.item(compaction, "started");
    await wait(2000);
    turn.item(compaction, "completed");
  }
  if (said(turn, "too long")) {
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
  if (said(turn, "approve")) {
    const answer = await turn.request("item/commandExecution/requestApproval", {
      itemId: "a",
      command: "/bin/zsh -lc 'blender -b Hero.blend -P widen.py'",
      reason: "Run Blender to edit the model",
      startedAtMs: Date.now(),
    });
    await stream(turn, `${turn.turnId}-answer`, `You answered ${JSON.stringify(answer)}.`, 4, 20);
  }
  if (said(turn, "tool")) {
    const answer = await turn.request("mcpServer/elicitation/request", {
      serverName: "blender",
      mode: "form",
      message: "Run export_fbx on Hero.blend?",
      requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"] },
    });
    await stream(turn, `${turn.turnId}-answer`, `You answered ${JSON.stringify(answer)}.`, 4, 20);
  }
  if (said(turn, "name it")) {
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
  if (said(turn, "question")) {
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
  if (said(turn, "work") || said(turn, "hang")) {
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
      if (tool === "screenshot" && said(turn, "hang")) {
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
  if (said(turn, "folders")) {
    const got = fake.turns.find((entry) => entry.turnId === turn.turnId);
    const roots = got?.sandbox?.writableRoots;
    const text = [
      `Folder: ${got?.cwd ?? "unknown"}`,
      `Sandbox: ${String(got?.sandbox?.type ?? "unknown")}`,
      `Writable: ${Array.isArray(roots) && roots.length > 0 ? roots.join(", ") : "nothing else"}`,
    ].join("\n\n");
    await stream(turn, `${turn.turnId}-reply`, text, 4, 10);
  } else if (said(turn, "fast")) {
    const long = Array.from(
      { length: 400 },
      (_, index) => `Line ${index + 1}: the quick brown fox jumps over the lazy dog.`,
    ).join("\n");
    await stream(turn, `${turn.turnId}-reply`, long, 3, 1);
  } else if (said(turn, "table")) {
    const rows = ["| Clip | Frames |", "| --- | ---: |", "| Idle | 121 |", "| Walk | 33 |", "| Death | 96 |"];
    await stream(turn, `${turn.turnId}-reply`, `The clips:\n\n${rows.join("\n")}\n\nAll loop but Death.`, 4, 10);
  } else if (said(turn, "numbered")) {
    const list = Array.from({ length: 12 }, (_, index) => `${index + 1}. Basalt fact number ${index + 1}.`).join("\n");
    await stream(turn, `${turn.turnId}-reply`, `Here they are:\n\n${list}`, 4, 10);
  } else if (said(turn, "long")) {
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
