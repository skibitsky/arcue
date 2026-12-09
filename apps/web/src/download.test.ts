import { describe, expect, it } from "vitest";
import { readBody } from "./download";

describe("readBody", () => {
  it("reads every chunk in order and reports the bytes received as they arrive", async () => {
    const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4]), new Uint8Array([5, 6])];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    const received: number[] = [];

    const bytes = await readBody(new Response(body), (count) => received.push(count));

    expect([...bytes]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(received).toEqual([3, 4, 6]);
  });

  it("reads a response without a body as empty", async () => {
    const bytes = await readBody(new Response(null), () => {
      throw new Error("No bytes arrive.");
    });
    expect(bytes).toHaveLength(0);
  });
});
