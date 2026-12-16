import { chatIdSchema } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { newChatId } from "./chat-ids";

describe("newChatId", () => {
  it("makes a chat id the core accepts, ordered by time", () => {
    const zeros = newChatId(0, (bytes) => bytes.fill(0));
    expect(zeros).toBe(`chat_${"0".repeat(26)}`);
    const ones = newChatId(1_765_000_000_000, (bytes) => bytes.fill(255));
    expect(chatIdSchema.safeParse(ones).success).toBe(true);
    expect(ones.endsWith("z".repeat(16))).toBe(true);
    const earlier = newChatId(1_765_000_000_000);
    const later = newChatId(1_765_000_000_001);
    expect(chatIdSchema.safeParse(earlier).success).toBe(true);
    expect(earlier < later).toBe(true);
    expect(newChatId()).not.toBe(newChatId());
  });
});
