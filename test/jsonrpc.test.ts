import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawnJsonRpc, type JsonRpcTransport } from "../src/runtime/jsonrpc.js";

type RpcMessage = Record<string, unknown>;
type ServerBehavior = (child: FakeChild, message: RpcMessage) => void;

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signals: NodeJS.Signals[] = [];
  exited = false;
  private buffer = "";

  constructor(
    private readonly behavior: ServerBehavior = () => {},
    private readonly exitOnTerm = true,
  ) {
    super();
    this.stdin.on("data", (chunk: Buffer | string) => {
      this.buffer += String(chunk);
      let idx = this.buffer.indexOf("\n");
      while (idx >= 0) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        this.behavior(this, JSON.parse(line) as RpcMessage);
        idx = this.buffer.indexOf("\n");
      }
    });
  }

  send(message: RpcMessage): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  kill(signal: NodeJS.Signals): boolean {
    this.signals.push(signal);
    if (signal === "SIGKILL" || (signal === "SIGTERM" && this.exitOnTerm)) this.finish(signal);
    return true;
  }

  finish(signal: NodeJS.Signals = "SIGTERM"): void {
    if (this.exited) return;
    this.exited = true;
    this.stdout.end();
    this.emit("exit", null, signal);
  }
}

const transports: JsonRpcTransport[] = [];

function make(behavior: ServerBehavior, options: { exitOnTerm?: boolean } = {}) {
  const child = new FakeChild(behavior, options.exitOnTerm ?? true);
  vi.mocked(spawn).mockReturnValue(child as never);
  const rpc = spawnJsonRpc("fake-jsonrpc-child", []);
  transports.push(rpc);
  return { rpc, child };
}

function forget(rpc: JsonRpcTransport): void {
  const index = transports.indexOf(rpc);
  if (index >= 0) transports.splice(index, 1);
}

async function waitForNotification(
  rpc: JsonRpcTransport,
  expectedMethod: string,
): Promise<{ method: string; params: unknown }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`notification ${expectedMethod} timed out`)), 1000);
    rpc.onNotification((method, params) => {
      if (method !== expectedMethod) return;
      clearTimeout(timer);
      resolve({ method, params });
    });
  });
}

beforeEach(() => vi.mocked(spawn).mockReset());

afterEach(async () => {
  const open = transports.splice(0);
  await Promise.all(open.map((rpc) => rpc.close().catch(() => undefined)));
  vi.useRealTimers();
});

describe("JSON-RPC stdio transport", () => {
  it("round-trips results and rejects JSON-RPC errors", async () => {
    const { rpc } = make((child, message) => {
      if (message.method === "fail") {
        child.send({ id: message.id, error: { code: -32001, message: "nope" } });
      } else {
        child.send({ id: message.id, result: { method: message.method, params: message.params } });
      }
    });

    await expect(rpc.request("echo", { value: 7 })).resolves.toEqual({ method: "echo", params: { value: 7 } });
    await expect(rpc.request("fail")).rejects.toThrow('{"code":-32001,"message":"nope"}');
  });

  it("times out a request, clears it, and ignores a late response", async () => {
    const { rpc } = make((child, message) => {
      const delay = message.method === "slow" ? 40 : 0;
      setTimeout(() => child.send({ id: message.id, result: message.method }), delay);
    });

    await expect(rpc.request("slow", {}, 10)).rejects.toThrow("slow timed out after 10ms");
    await new Promise((resolve) => setTimeout(resolve, 60));
    await expect(rpc.request("after-timeout")).resolves.toBe("after-timeout");
  });

  it("rejects every in-flight request when the child exits", async () => {
    const { rpc, child } = make((_child, message) => {
      if (message.method) queueMicrotask(() => child.finish("SIGTERM"));
    });

    const results = await Promise.allSettled([rpc.request("one"), rpc.request("two")]);
    expect(results).toHaveLength(2);
    expect(results.every((result) => result.status === "rejected")).toBe(true);
    expect(results.map((result) => result.status === "rejected" ? String(result.reason) : "").join(" "))
      .toContain("exited (code=signal)");
    forget(rpc);
  });

  it("rejects in-flight requests when child startup fails", async () => {
    const { rpc, child } = make(() => {});
    const error = Object.assign(new Error("spawn failed"), { code: "ENOENT" });
    queueMicrotask(() => child.emit("error", error));

    const results = await Promise.allSettled([rpc.request("one"), rpc.request("two")]);
    expect(results).toHaveLength(2);
    expect(results.every((result) => result.status === "rejected")).toBe(true);
    expect(results.map((result) => String(result.status === "rejected" ? result.reason : "")).join(" "))
      .toContain("spawn failed");
  });

  it.each([
    ["responds with handler result", async () => ({ approved: true }), { id: 91, result: { approved: true } }],
    ["rejects an unhandled request with -32601", undefined, { id: 91, error: { code: -32601, message: "unsupported server request: approval" } }],
    ["maps a thrown handler error to -32603", async () => { throw new Error("handler broke"); }, { id: 91, error: { code: -32603, message: "handler broke" } }],
  ] as const)("server request: %s", async (_label, handler, expected) => {
    let clientId: unknown;
    const { rpc } = make((child, message) => {
      if (message.method === "trigger") {
        clientId = message.id;
        child.send({ id: 91, method: "approval", params: { prompt: "continue?" } });
      } else if (message.id === 91) {
        child.send({ id: clientId, result: message });
      }
    });
    if (handler) rpc.onServerRequest(handler);

    await expect(rpc.request("trigger")).resolves.toEqual(expected);
  });

  it("delivers server notifications with their method and params", async () => {
    const { rpc } = make((child, message) => {
      if (message.method === "trigger") {
        child.send({ method: "progress", params: { step: 2 } });
        child.send({ id: message.id, result: true });
      }
    });
    const notification = waitForNotification(rpc, "progress");

    await expect(rpc.request("trigger")).resolves.toBe(true);
    await expect(notification).resolves.toEqual({ method: "progress", params: { step: 2 } });
  });

  it("discards non-JSON stdout lines and still handles the response", async () => {
    const { rpc, child } = make((_child, message) => {
      child.stdout.write(`log line accidentally written to stdout\n`);
      child.send({ id: message.id, result: "ok" });
    });

    await expect(rpc.request("test")).resolves.toBe("ok");
  });

  it("sends SIGTERM first, escalates after two seconds, and allows repeated close", async () => {
    vi.useFakeTimers();
    const { rpc, child } = make(() => {}, { exitOnTerm: false });

    const closing = Promise.all([rpc.close(), rpc.close()]);
    await vi.advanceTimersByTimeAsync(1999);
    expect(child.signals).toEqual(["SIGTERM", "SIGTERM"]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(closing).resolves.toEqual([undefined, undefined]);
    expect(child.signals).toEqual(["SIGTERM", "SIGTERM", "SIGKILL"]);
    expect(child.exited).toBe(true);
    forget(rpc);
  });
});
