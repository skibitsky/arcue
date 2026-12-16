import { expect, it } from "vitest";
import { newChatId, setupChat } from "./chat-test-support";

const tools = { name: "arcue", command: "arcue", args: ["mcp"], env: {}, hidden: ["send_round"], guide: "arcue-app" };
const event = "mcpServer/startupStatus/updated";

it("updates the artist and the next message when an accepted tool server fails or recovers", async () => {
  const test = await setupChat({ tools });
  await test.send("Look");
  await test.untilIdle();
  const fake = test.fake();
  for (const name of ["elsewhere", "arcue", "arcue"])
    fake.notify(event, { name, status: "failed", error: "private path" });
  await test.settle();
  const warnings = (await test.state()).items.filter((item) => item.kind === "notice" && item.tone === "warning");
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatchObject({ text: expect.stringContaining("3D view") });
  expect(JSON.stringify(warnings)).not.toContain("private path");
  await test.send("Again");
  await test.untilIdle();
  const sent = () => JSON.stringify(fake.keptCalls("turn/start").at(-1)?.params);
  expect(sent()).toContain("replace any it gave before");
  expect(sent()).not.toContain("open_model");
  fake.notify(event, { name: "arcue", status: "ready" });
  await test.settle();
  await test.send("Show");
  await test.untilIdle();
  expect(sent()).toContain("open_model");
});

it("doesn't give another chat's tool failure to a conversation that still has tools", async () => {
  const test = await setupChat({ tools });
  const other = newChatId();
  await test.send("One");
  await test.untilIdle();
  await test.send("Two", { chatId: other });
  await test.untilIdle(other);
  const fake = test.fake();
  const threadId = fake.turns[1]?.threadId;
  expect(threadId).toBeDefined();
  fake.notify(event, { name: "arcue", status: "failed" });
  await test.settle();
  const warned = async (chatId: string) =>
    (await test.state(chatId)).items.some((item) => item.kind === "notice" && item.tone === "warning");
  expect(await warned(test.chatId)).toBe(false);
  expect(await warned(other)).toBe(false);
  fake.notify(event, { name: "arcue", threadId, status: "failed" });
  await test.settle();
  expect(await warned(test.chatId)).toBe(false);
  expect(await warned(other)).toBe(true);
});

it("remembers a startup failure reported before the thread response arrives", async () => {
  const test = await setupChat({
    tools,
    prepare(fake) {
      fake.beforeAnswer = (method, params) => {
        if (method === "thread/start" && params.config) fake.notify(event, { name: "arcue", status: "failed" });
        return undefined;
      };
    },
  });
  await test.send("Check");
  const state = await test.untilIdle();
  expect(state.items).toContainEqual(
    expect.objectContaining({ kind: "notice", tone: "warning", text: expect.stringContaining("3D view") }),
  );
  const request = JSON.stringify(test.fake().keptCalls("turn/start")[0]?.params);
  expect(request).toContain("replace any it gave before");
  expect(request).not.toContain("open_model");
});
