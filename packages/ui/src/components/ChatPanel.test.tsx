import type {
  AgentStatus,
  ChatChange,
  ChatItem,
  CommandInput,
  CommandName,
  CommandOutput,
  Settings,
} from "@arcue/protocol";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { STONE_RESONATOR_PATH } from "../../dev/sample-data";
import { flush, NOW, setup, TestViewport } from "../test-helpers";
import { Workspace } from "./Workspace";

const CODEX: AgentStatus = {
  provider: "codex",
  name: "Codex",
  state: "ready",
  version: "0.177.4",
  account: { label: null, plan: "plus" },
  usage: null,
  problem: null,
  installable: true,
  progress: null,
  bundled: true,
  ownSignIn: false,
  windowsSandbox: null,
  models: [{ id: "gpt-5.5", name: "GPT-5.5", isDefault: true, efforts: [], defaultEffort: null }],
};

const CONNECTED: Settings = { coordinates: "y-up", agents: { codex: { connected: true } } };

const WORKING: Omit<Extract<ChatChange, { type: "state" }>, "type"> = {
  status: "working",
  startedAt: NOW.getTime(),
  queue: [],
  paused: false,
  loading: false,
  retrying: null,
};

afterEach(() => cleanup());

async function renderStone(options: Parameters<typeof setup>[0] = {}) {
  const context = setup(options);
  render(
    <Workspace
      store={context.store}
      createViewport={(viewportOptions) => new TestViewport(viewportOptions)}
      samples={[]}
      now={() => NOW}
    />,
  );
  await act(async () => {
    await context.client.execute("asset.open", { path: STONE_RESONATOR_PATH, clip: "Armature|Charge", frame: 34 });
    await flush(10);
  });
  const session = context.store.activeSession();
  if (!session) throw new Error("No active session.");
  const chat = await screen.findByRole("complementary", { name: "Agent chat" });
  return { ...context, session, chat };
}

/** Answers `chat.send` as the core does, with `answer`, and keeps what each send asked for. */
function answerSends(
  client: Awaited<ReturnType<typeof renderStone>>["client"],
  answer: (send: CommandInput<"chat.send">) => CommandOutput<"chat.send">,
): CommandInput<"chat.send">[] {
  const sends: CommandInput<"chat.send">[] = [];
  const execute = client.execute.bind(client);
  client.execute = async <Name extends CommandName>(
    name: Name,
    input: CommandInput<Name>,
  ): Promise<CommandOutput<Name>> => {
    if (name !== "chat.send") return execute(name, input);
    const send = input as CommandInput<"chat.send">;
    sends.push(send);
    return answer(send) as CommandOutput<Name>;
  };
  return sends;
}

const failedReply: ChatItem = {
  kind: "notice",
  id: "failed:t1",
  tone: "error",
  text: "Lost the connection.",
  problem: { code: "network", message: "Lost the connection.", resetsAt: null },
};

describe("ChatPanel", () => {
  it("leaves the queued comments to a follow-up queued while the agent works, and queues it once while the keys are held", async () => {
    const { client, session, chat } = await renderStone({ agents: [CODEX], settings: CONNECTED });
    const queue: { id: string; text: string }[] = [];
    const sends = answerSends(client, (send) => {
      queue.push({ id: `q${queue.length}`, text: send.text });
      client.simulateChat(session.assetId, [{ type: "state", ...WORKING, queue: [...queue] }]);
      return { delivered: "queue" };
    });
    act(() => client.simulateChat(session.assetId, [{ type: "state", ...WORKING }]));
    await act(() => flush());
    const comments = session.state.get().review?.queue.length ?? 0;
    expect(comments).toBeGreaterThan(1);
    expect(within(chat).getByRole("list", { name: "Comments to send" })).toBeTruthy();

    const box = within(chat).getByRole("textbox", { name: "Message to Codex" });
    await userEvent.setup().type(box, "Also fix the tail");
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true, shiftKey: true, repeat: true });
    await act(() => flush());
    expect(sends.map((send) => send.text)).toEqual(["Also fix the tail"]);
    expect(within(chat).queryByRole("list", { name: "Comments to send" })).toBeNull();
    const queued = within(chat).getByRole("list", { name: "Queued messages" });
    expect(within(queued).getByRole("listitem").textContent).toBe(`Also fix the tail · ${comments} comments`);
    expect(within(chat).queryByRole("button", { name: "Send now" })).toBeNull();

    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true, shiftKey: true });
    await act(() => flush());
    expect(sends).toHaveLength(1);
  });

  it("saves the comment being edited before Ctrl+Enter sends the comments to the agent", async () => {
    const { client, session } = await renderStone({ agents: [CODEX], settings: CONNECTED });
    const sentTexts: (string | undefined)[] = [];
    const sends = answerSends(client, () => {
      sentTexts.push(session.comment("c7")?.text);
      return { delivered: "turn" };
    });
    act(() => {
      session.selectComment("c7");
    });
    const text = within(screen.getByRole("form", { name: /^Comment/ })).getByRole("textbox", { name: "Comment text" });
    const user = userEvent.setup();
    await user.clear(text);
    await user.type(text, "Fold the thumb inward.");
    fireEvent.keyDown(text, { key: "Enter", ctrlKey: true });
    await act(() => flush());
    expect(sends).toHaveLength(1);
    expect(sentTexts).toEqual(["Fold the thumb inward."]);
    expect(client.calls.find((call) => call.name === "comment.update")?.input).toMatchObject({
      commentId: "c7",
      text: "Fold the thumb inward.",
    });
  });

  it("adds the note as one comment however fast Copy prompt is pressed again before an agent is set up", async () => {
    const { session, chat } = await renderStone({
      agents: [CODEX],
      settings: { coordinates: "y-up", agents: { codex: { connected: false } } },
    });
    const before = session.state.get().review?.comments.length ?? 0;
    const box = within(chat).getByRole("textbox", { name: "Note for the prompt" });
    await userEvent.setup().type(box, "Make it taller");
    const copy = within(chat).getByRole("button", { name: "Copy prompt" });
    fireEvent.click(copy, { detail: 1 });
    fireEvent.click(copy, { detail: 2 });
    fireEvent.keyDown(box, { key: "Enter", repeat: true });
    await act(() => flush(20));
    const comments = session.state.get().review?.comments ?? [];
    expect(comments).toHaveLength(before + 1);
    expect(comments.filter((comment) => comment.text === "Make it taller")).toHaveLength(1);
    expect(session.state.get().chatDraft).toBe("");
  });

  it("lets the person send again after a usage limit once the plan has room, or once they try again", async () => {
    const resetsAt = Date.now() + 5 * 24 * 3_600_000;
    const full = { ...CODEX, usage: { windows: [{ minutes: 10080, usedPercent: 100, resetsAt }] } };
    const { client, session, chat } = await renderStone({ agents: [full], settings: CONNECTED });
    const limited = (id: string): ChatChange => ({
      type: "item",
      item: {
        kind: "notice",
        id,
        tone: "error",
        text: "You've hit your usage limit.",
        problem: { code: "limit", message: "You've hit your usage limit.", resetsAt },
      },
    });
    act(() => client.simulateChat(session.assetId, [limited("n1")]));
    await act(() => flush());
    const user = userEvent.setup();
    const box = within(chat).getByRole("textbox", { name: "Message to Codex" });
    await user.type(box, "Try again");
    const send = () => within(chat).getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(within(chat).getByText("You've reached your Codex limit")).toBeTruthy();
    expect(send().disabled).toBe(true);

    act(() => client.simulateAgent({ ...CODEX, usage: { windows: [{ minutes: 10080, usedPercent: 12, resetsAt }] } }));
    await act(() => flush());
    expect(within(chat).queryByText("You've reached your Codex limit")).toBeNull();
    expect(send().disabled).toBe(false);

    act(() => client.simulateAgent(full));
    act(() => client.simulateChat(session.assetId, [limited("n2")]));
    await act(() => flush());
    expect(send().disabled).toBe(true);
    await user.click(within(chat).getByRole("button", { name: "Try again" }));
    expect(within(chat).queryByText("You've reached your Codex limit")).toBeNull();
    expect(send().disabled).toBe(false);
    expect(document.activeElement).toBe(box);
  });

  it("says that Retry after a failed reply takes the comments waiting to be sent, and shows them going", async () => {
    const { client, session, chat } = await renderStone({ agents: [CODEX], settings: CONNECTED });
    const sends = answerSends(client, () => ({ delivered: "turn" }));
    await act(async () => {
      for (const commentId of session.state.get().review?.queue ?? []) {
        await client.execute("comment.delete", { assetId: session.assetId, commentId });
      }
      client.simulateChat(session.assetId, [{ type: "item", item: failedReply }]);
      await flush();
    });
    expect(within(chat).getByRole("button", { name: "Retry" })).toBeTruthy();

    await act(async () => {
      await session.addTextComment("Make it taller");
      await flush();
    });
    await userEvent.setup().click(within(chat).getByRole("button", { name: "Retry with 1 comment" }));
    expect(sends.map((send) => send.text)).toEqual(["Continue"]);
    const conversation = within(chat).getByRole("list", { name: "Conversation" });
    expect(within(conversation).getByRole("button", { name: "Comment 1: Make it taller" })).toBeTruthy();
    expect(within(chat).queryByRole("list", { name: "Comments to send" })).toBeNull();
  });

  it("marks the chosen option of the agent's question as pressed", async () => {
    const { client, session, chat } = await renderStone({ agents: [CODEX], settings: CONNECTED });
    act(() =>
      client.simulateChat(session.assetId, [
        { type: "state", ...WORKING, status: "waiting" },
        {
          type: "item",
          item: {
            kind: "request",
            id: "r1",
            request: "question",
            title: "Which side?",
            detail: null,
            always: false,
            questions: [
              { id: "side", question: "Which side?", options: ["Left", "Right"], other: true, secret: false },
            ],
            state: "pending",
          },
        },
      ]),
    );
    await act(() => flush());
    const left = within(chat).getByRole("button", { name: "Left" });
    expect(left.getAttribute("aria-pressed")).toBe("false");
    await userEvent.setup().click(left);
    expect(left.getAttribute("aria-pressed")).toBe("true");
    expect(within(chat).getByRole("button", { name: "Right" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("asks Windows once to allow the agent's sandbox before the chat, and lets the person go on without it", async () => {
    const { client, chat } = await renderStone({
      agents: [{ ...CODEX, windowsSandbox: "needed" }],
      settings: CONNECTED,
    });
    const user = userEvent.setup();
    expect(within(chat).getByText(/Windows asks once/)).toBeTruthy();
    expect(within(chat).getByRole("textbox", { name: "Note for the prompt" })).toBeTruthy();
    const execute = client.execute.bind(client);
    const asked: string[] = [];
    client.execute = async <Name extends CommandName>(name: Name, args: CommandInput<Name>) => {
      asked.push(name);
      return execute(name, args);
    };
    await user.click(within(chat).getByRole("button", { name: "Allow in Windows" }));
    expect(within(chat).getByRole("status").textContent).toBe("Allow it in the Windows prompt");
    expect(asked).toEqual(["agent.setUpWindowsSandbox"]);
    await act(() => flush());
    expect(document.activeElement).toBe(within(chat).getByRole("button", { name: "Not now" }));

    act(() => client.simulateAgent({ ...CODEX, windowsSandbox: "failed" }));
    await act(() => flush());
    expect(within(chat).getByRole("alert").textContent).toBe("Windows didn't finish the setup.");
    await user.click(within(chat).getByRole("button", { name: "Not now" }));
    expect(asked).toEqual(["agent.setUpWindowsSandbox", "agent.skipWindowsSandbox"]);
    expect(within(chat).queryByText(/Windows asks once/)).toBeNull();
  });

  it("says why the setup didn't start when the core refuses it", async () => {
    const { client, chat } = await renderStone({
      agents: [{ ...CODEX, windowsSandbox: "needed" }],
      settings: CONNECTED,
    });
    const execute = client.execute.bind(client);
    client.execute = async <Name extends CommandName>(name: Name, args: CommandInput<Name>) => {
      if (name === "agent.setUpWindowsSandbox") throw new Error("ChatGPT couldn't start the Windows setup.");
      return execute(name, args);
    };
    await userEvent.setup().click(within(chat).getByRole("button", { name: "Allow in Windows" }));
    await act(() => flush());
    expect(within(chat).getByRole("alert").textContent).toBe("ChatGPT couldn't start the Windows setup.");
    expect(within(chat).getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("shows what fixes a failed agent rather than the Windows setup it still waits for", async () => {
    const { chat } = await renderStone({
      agents: [
        {
          ...CODEX,
          state: "failed",
          windowsSandbox: "needed",
          problem: { code: "stopped", message: "ChatGPT stopped several times.", resetsAt: null },
        },
      ],
      settings: CONNECTED,
    });
    expect(within(chat).queryByText(/Windows asks once/)).toBeNull();
  });

  it("asks nothing about Windows before the agent is connected", async () => {
    const { chat } = await renderStone({ agents: [{ ...CODEX, windowsSandbox: "needed" }] });
    expect(within(chat).queryByText(/Windows asks once/)).toBeNull();
    expect(within(chat).getByRole("button", { name: /Continue with/ })).toBeTruthy();
  });
});
