import { describe, expect, it } from "vitest";
import { ChannelClosedError, JsonRpcConnection, type LineChannel, RpcError, RpcTimeoutError } from "./json-rpc";
import { TestClock } from "./testing/fake-codex";

function pair() {
  const written: Record<string, unknown>[] = [];
  let receive: (line: string) => void = () => undefined;
  let close: (closed: { code: number | null; stderr: string }) => void = () => undefined;
  let oversized: (head: string) => void = () => undefined;
  const channel: LineChannel = {
    send: (line) => written.push(JSON.parse(line) as Record<string, unknown>),
    onLine: (listener) => {
      receive = listener;
      return () => undefined;
    },
    onClose: (listener) => {
      close = listener;
      return () => undefined;
    },
    onOversized: (listener) => {
      oversized = listener;
      return () => undefined;
    },
    close: () => close({ code: 0, stderr: "" }),
  };
  const clock = new TestClock();
  const malformed: string[] = [];
  const lost: string[] = [];
  const rpc = new JsonRpcConnection(channel, clock, {
    onMalformed: (_line, reason) => malformed.push(reason),
    onLostNotification: (method) => lost.push(method),
  });
  return {
    rpc,
    written,
    clock,
    malformed,
    lost,
    oversized: (head: string) => oversized(head),
    receive: (message: unknown) => receive(JSON.stringify(message)),
    close: (code: number | null) => close({ code, stderr: "panic" }),
  };
}

describe("JsonRpcConnection", () => {
  it("matches answers to requests by id, in any order", async () => {
    const { rpc, written, receive } = pair();
    const first = rpc.request("a", { x: 1 });
    const second = rpc.request("b");
    expect(written).toEqual([
      { id: 1, method: "a", params: { x: 1 } },
      { id: 2, method: "b" },
    ]);
    receive({ id: 2, result: "two" });
    receive({ id: 1, error: { code: -32600, message: "bad", data: { why: 1 } } });
    await expect(second).resolves.toBe("two");
    await expect(first).rejects.toEqual(new RpcError(-32600, "bad", { why: 1 }));
  });

  it("times out a request the other side never answers, and ignores a late answer", async () => {
    const { rpc, clock, receive } = pair();
    const request = rpc.request("slow", {}, { timeoutMs: 1000 });
    clock.advance(1000);
    await expect(request).rejects.toBeInstanceOf(RpcTimeoutError);
    receive({ id: 1, result: "late" });
  });

  it("rejects what waits when the channel closes, and every later request", async () => {
    const { rpc, close } = pair();
    const request = rpc.request("a");
    close(null);
    await expect(request).rejects.toBeInstanceOf(ChannelClosedError);
    await expect(rpc.request("b")).rejects.toBeInstanceOf(ChannelClosedError);
    expect(rpc.closed).toBe(true);
  });

  it("fails a request at once when its line can't be written", async () => {
    const channel: LineChannel = {
      send: () => {
        throw new Error("Codex is not running.");
      },
      onLine: () => () => undefined,
      onClose: () => () => undefined,
      close: () => undefined,
    };
    const malformed: string[] = [];
    const rpc = new JsonRpcConnection(channel, new TestClock(), {
      onMalformed: (_line, reason) => malformed.push(reason),
    });
    await expect(rpc.request("turn/start", { threadId: "t" }, { timeoutMs: 60_000 })).rejects.toBeInstanceOf(
      ChannelClosedError,
    );
    expect(malformed).toEqual(["Could not write to the agent: Codex is not running."]);
  });

  it("answers the other side's requests, with an error when there is no handler or it throws", async () => {
    const { rpc, written, receive } = pair();
    receive({ id: 7, method: "ask", params: {} });
    await Promise.resolve();
    expect(written.at(-1)).toMatchObject({ id: 7, error: { code: -32601 } });
    rpc.handleRequests(async (method) => {
      if (method === "fail") throw new RpcError(-32000, "no");
      return { ok: true };
    });
    receive({ id: 8, method: "ask", params: {} });
    receive({ id: 9, method: "fail" });
    for (let index = 0; index < 5; index++) await Promise.resolve();
    expect(written.slice(-2)).toEqual([
      { id: 8, result: { ok: true } },
      { id: 9, error: { code: -32000, message: "no" } },
    ]);
  });

  it("skips lines that are not messages and keeps a failing listener from stopping the others", () => {
    const { rpc, receive, malformed } = pair();
    const seen: string[] = [];
    rpc.onNotification(() => {
      throw new Error("listener bug");
    });
    rpc.onNotification((method) => seen.push(method));
    receive("text");
    receive([1]);
    receive({ result: 1 });
    receive({ method: "note", params: {} });
    expect(seen).toEqual(["note"]);
    expect(malformed).toEqual([
      "not a JSON-RPC message",
      "not a JSON-RPC message",
      "a reply without an id",
      "a listener failed: listener bug",
    ]);
  });

  it("tells which message a line too long to read was, by its top-level id and method", async () => {
    const { rpc, written, oversized, lost } = pair();
    const answer = rpc.request("thread/turns/list");
    oversized('{"id":1,"result":{"data":[{"id":"turn-1","items":[{"type":"agentMessage","text":"');
    await expect(answer).rejects.toMatchObject({ message: expect.stringContaining("too large") });
    oversized('{"id":"r-9","method":"item/tool/requestUserInput","params":{"questions":[{"id":"q');
    expect(written.at(-1)).toMatchObject({ id: "r-9", error: { code: -32000 } });
    oversized('{"method":"item/completed","params":{"turnId":"t","item":{"id":"7","method":"x","text":"');
    expect(lost).toEqual(["item/completed"]);
    expect(written.filter((message) => message.id === "7")).toEqual([]);
  });
});
