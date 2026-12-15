import { describe, expect, it, vi } from "vitest";
import { handledDuring, handlingMessage } from "./slowness";

describe("handledDuring", () => {
  it("names the core's messages a frame handled, slowest first, with how long their handlers took", () => {
    let now = 1000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const handle = (message: unknown, ms: number) => {
      const done = handlingMessage(message);
      now += ms;
      done();
    };
    handle({ type: "event", name: "chat.changed", payload: {} }, 5);
    handle({ type: "event", name: "review.changed", payload: {} }, 800);
    handle({ type: "event", name: "chat.changed", payload: {} }, 7);
    handle({ type: "response", id: 3, ok: true, output: {} }, 1);
    now += 5000;
    handle({ type: "event", name: "agent.changed", payload: {} }, 2);
    clock.mockRestore();
    expect(handledDuring(1000, 1900)).toBe("review.changed (800 ms), chat.changed ×2 (12 ms), response (1 ms)");
    expect(handledDuring(0, 999)).toBeNull();
  });
});
