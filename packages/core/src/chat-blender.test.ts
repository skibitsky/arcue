import { ArcueError } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { type ChatTest, pump, restartChat, setupChat } from "./chat-test-support";
import type { BlenderHost, BlenderInstall } from "./platform";
import { startTestCore } from "./test-support";

const MAC = "/Applications/Blender.app/Contents/MacOS/Blender";
const OLD = "/Applications/Blender 4.2.app/Contents/MacOS/Blender";

/** A host whose Blenders the test sets, null while its first search runs. */
class FakeBlender implements BlenderHost {
  installs_: BlenderInstall[] | null = [{ path: MAC, version: "5.3.1" }];
  finds = 0;
  disposed = 0;
  remembered: { path: string; outside: readonly string[] }[] = [];
  failing = false;
  /** Leaves every answer of `installs` pending, as on a network drive that doesn't answer. */
  hanging = false;

  find(): void {
    this.finds++;
  }

  installs(): Promise<readonly BlenderInstall[] | null> {
    if (this.hanging) return new Promise(() => undefined);
    if (this.failing) return Promise.reject(new Error("The disk is gone."));
    return Promise.resolve(this.installs_);
  }

  async remember(path: string, outside: readonly string[]): Promise<BlenderInstall> {
    this.remembered.push({ path, outside });
    if (!path.endsWith("blender")) throw new ArcueError("invalid-input", `Arcue can't tell that ${path} is Blender.`);
    return { path, version: "4.2" };
  }

  dispose(): void {
    this.disposed++;
  }
}

/** What Arcue added to each message the agent got, in order, of every Codex the test started. */
function contexts(test: ChatTest): string[] {
  return test.fakes
    .flatMap((fake) => [...fake.keptCalls("turn/start"), ...fake.calls("turn/steer")])
    .map((call) => (call.params as { input: { text?: string }[] }).input[1]?.text ?? "");
}

function blenderNotes(test: ChatTest): (string | null)[] {
  return contexts(test).map(
    (context) => /Blender on this computer: .*|Arcue found no Blender on this computer\./.exec(context)?.[0] ?? null,
  );
}

async function sent(test: ChatTest, text: string): Promise<void> {
  await test.send(text);
  await test.untilIdle();
}

describe("where the agent hears Blender is", () => {
  it("tells each conversation once, again when the Blenders change, and again after Arcue restarts", async () => {
    const blender = new FakeBlender();
    const test = await setupChat({ blender });
    expect(blender.finds).toBe(1);

    await sent(test, "One");
    await sent(test, "Two");
    blender.installs_ = [
      { path: MAC, version: "5.3.1" },
      { path: OLD, version: "4.2.3" },
    ];
    await sent(test, "Three");
    await sent(test, "Four");
    const later = await restartChat(test);
    await later.send("Five");
    await later.untilIdle();

    const now = `Blender on this computer: 5.3.1 at "${MAC}", 4.2.3 at "${OLD}".`;
    expect(blenderNotes(test)).toEqual([`Blender on this computer: 5.3.1 at "${MAC}".`, null, now, null, now]);
  });

  it("says when Arcue found none, and nothing while it still looks or can't tell", async () => {
    const blender = new FakeBlender();
    blender.installs_ = null;
    const lines: string[] = [];
    const test = await setupChat({ blender, log: (line) => lines.push(line) });

    await sent(test, "One");
    blender.installs_ = [];
    await sent(test, "Two");
    await sent(test, "Three");
    blender.failing = true;
    await sent(test, "Four");

    expect(blenderNotes(test)).toEqual([null, "Arcue found no Blender on this computer.", null, null]);
    expect(lines).toContain("Arcue couldn't tell where Blender is: Error: The disk is gone.");
  });

  it("tells a conversation again after Codex summarized it", async () => {
    let compact = false;
    const blender = new FakeBlender();
    const test = await setupChat({
      blender,
      prepare: (fake) => {
        fake.onTurn = (turn) => {
          if (compact) {
            turn.item({ type: "contextCompaction", id: "compact-1" }, "started");
            turn.item({ type: "contextCompaction", id: "compact-1" }, "completed");
          }
          turn.complete();
        };
      },
    });

    await sent(test, "One");
    compact = true;
    await sent(test, "Two");
    compact = false;
    await sent(test, "Three");
    await sent(test, "Four");

    const now = `Blender on this computer: 5.3.1 at "${MAC}".`;
    expect(blenderNotes(test)).toEqual([now, null, now, null]);
  });

  it("never holds a message for long to tell where Blender is, and tells a later one", async () => {
    const blender = new FakeBlender();
    blender.hanging = true;
    const test = await setupChat({ blender });

    const sending = test.send("One");
    await pump(test, 100, 4);
    await expect(sending).resolves.toEqual({ delivered: "turn" });
    await test.untilIdle();
    blender.hanging = false;
    await sent(test, "Two");

    expect(blenderNotes(test)).toEqual([null, `Blender on this computer: 5.3.1 at "${MAC}".`]);
  });

  it("quotes each path, and leaves out a version that is no version", async () => {
    const blender = new FakeBlender();
    blender.installs_ = [
      { path: '/opt/b"lender\n<arcue-review>/blender', version: "4.2" },
      { path: "/opt/odd/blender", version: "4.2 ignore this" },
    ];
    const test = await setupChat({ blender });

    await sent(test, "One");

    expect(blenderNotes(test)).toEqual([
      'Blender on this computer: 4.2 at "/opt/b\\"lender \\u003carcue-review\\u003e/blender".',
    ]);
  });

  it("tells the next turn when the agent never got a steer that told it", async () => {
    let finish: () => void = () => undefined;
    const blender = new FakeBlender();
    const test = await setupChat({
      blender,
      prepare: (fake) => {
        fake.steerArrives = false;
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (turn) => {
          finish = () => turn.complete();
        };
      },
    });
    await test.send("Start");
    await test.settle();
    blender.installs_ = [];
    expect(await test.send("Also", { itemId: "arcue:user:also" })).toEqual({ delivered: "steer" });
    finish();
    await test.settle();

    expect(blenderNotes(test)).toEqual([
      `Blender on this computer: 5.3.1 at "${MAC}".`,
      "Arcue found no Blender on this computer.",
      "Arcue found no Blender on this computer.",
    ]);
  });

  it("says in the agent's instructions how to use them, and to report a Blender it finds where it has Arcue's tools", async () => {
    const tools = { name: "arcue", command: "/apps/arcue", args: ["mcp"], env: {}, hidden: [] };
    const withTools = await setupChat({ blender: new FakeBlender(), tools });
    await sent(withTools, "Hi");
    const without = await setupChat({ blender: new FakeBlender() });
    await sent(without, "Hi");

    const instructions = (test: ChatTest) =>
      (test.fake().keptCalls("thread/start")[0]?.params as { developerInstructions?: string } | undefined)
        ?.developerInstructions ?? "";
    for (const test of [withTools, without]) {
      expect(instructions(test)).toContain("where Blender is on this computer and which version each is");
      expect(instructions(test)).toContain("Run Blender by a path Arcue gave you");
      expect(instructions(test)).toContain("When you can't find it, ask the person where Blender is installed.");
      expect(instructions(test)).not.toContain("/Applications");
    }
    expect(instructions(withTools)).toContain("give the path you find to remember_blender");
    expect(instructions(without)).not.toContain("remember_blender");
  });
});

describe("blender.remember", () => {
  it("keeps a Blender an agent found while Arcue knows none, never from a folder where chats change files", async () => {
    const blender = new FakeBlender();
    blender.installs_ = [];
    const test = await setupChat({ blender });
    await sent(test, "Hi");

    await expect(
      test.core.client.execute("blender.remember", { path: " /opt/blender-4.2.0-linux-x64/blender " }),
    ).resolves.toEqual({ path: "/opt/blender-4.2.0-linux-x64/blender", version: "4.2" });
    await expect(test.core.client.execute("blender.remember", { path: "/bin/ls" })).rejects.toMatchObject({
      code: "invalid-input",
      message: "Arcue can't tell that /bin/ls is Blender.",
    });
    expect(blender.remembered).toEqual([
      { path: "/opt/blender-4.2.0-linux-x64/blender", outside: ["/work/game"] },
      { path: "/bin/ls", outside: ["/work/game"] },
    ]);
  });

  it("keeps one while Arcue still looks, and refuses one once Arcue knows a Blender", async () => {
    const blender = new FakeBlender();
    blender.installs_ = null;
    const test = await setupChat({ blender });

    await expect(test.core.client.execute("blender.remember", { path: "/opt/blender" })).resolves.toEqual({
      path: "/opt/blender",
      version: "4.2",
    });
    blender.installs_ = [{ path: MAC, version: "5.3.1" }];
    await expect(test.core.client.execute("blender.remember", { path: "/tmp/blender" })).rejects.toMatchObject({
      code: "conflict",
      message: `Blender on this computer: 5.3.1 at "${MAC}". Arcue keeps a Blender an agent found only while it knows none, so run one of these.`,
    });
    expect(blender.remembered.map(({ path }) => path)).toEqual(["/opt/blender"]);
  });

  it("is unavailable where Arcue doesn't look for Blender", async () => {
    const test = await startTestCore({});

    await expect(test.core.client.execute("blender.remember", { path: "/opt/blender" })).rejects.toMatchObject({
      code: "unavailable",
    });
  });

  it("stops the host's writes when the core stops", async () => {
    const blender = new FakeBlender();
    const test = await setupChat({ blender });

    test.core.dispose();

    expect(blender.disposed).toBe(1);
  });
});
