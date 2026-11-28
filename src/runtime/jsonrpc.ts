/**
 * 极简 JSON-RPC 2.0 over stdio（codex app-server / dsh SDK 共用）。
 *
 * 两条纪律：
 * 1. 子进程崩溃必须让在途请求以错误收敛，不能让调用方永久挂起（NS 级超时）。
 * 2. 服务端发来的请求（审批/提问）默认 fail-closed：没有处理器就回拒绝，
 *    绝不静默忽略——静默会让 agent 侧永久等待。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface JsonRpcTransport {
  notify(method: string, params?: unknown): void;
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
  /** 服务端 → 客户端请求处理器；返回 undefined 时按 fail-closed 拒绝 */
  onServerRequest(handler: (method: string, params: unknown) => Promise<unknown | undefined>): void;
  onNotification(handler: (method: string, params: unknown) => void): void;
  close(): Promise<void>;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function spawnJsonRpc(
  command: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): JsonRpcTransport {
  const child: ChildProcessWithoutNullStreams = spawn(command, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let nextId = 1;
  const pending = new Map<number, Pending>();
  let notifyHandler: ((method: string, params: unknown) => void) | undefined;
  let requestHandler: ((method: string, params: unknown) => Promise<unknown | undefined>) | undefined;
  let buffer = "";

  const failAll = (err: Error): void => {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
  };

  const send = (msg: Record<string, unknown>): void => {
    child.stdin.write(`${JSON.stringify(msg)}\n`);
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue; // 非协议噪声（日志混进 stdout）：丢弃而不是崩
      }
      handleMessage(msg);
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    for (const line of chunk.split("\n")) {
      if (line.trim()) console.warn(`[jsonrpc:${command}] ${line.trim()}`);
    }
  });

  child.on("exit", (code) => failAll(new Error(`${command} exited (code=${code ?? "signal"})`)));
  child.on("error", (err) => failAll(err instanceof Error ? err : new Error(String(err))));

  function handleMessage(msg: Record<string, unknown>): void {
    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : "";
    const params = msg.params;

    // 响应
    if (typeof id === "number" && !method) {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
      else p.resolve(msg.result);
      return;
    }
    // 服务端请求（有 id + method）
    if (typeof id === "number" && method) {
      void (async () => {
        const handled = requestHandler ? await requestHandler(method, params) : undefined;
        if (handled === undefined) {
          send({ id, error: { code: -32601, message: `unsupported server request: ${method}` } });
        } else {
          send({ id, result: handled });
        }
      })().catch((err: unknown) => {
        send({ id, error: { code: -32603, message: err instanceof Error ? err.message : "handler failed" } });
      });
      return;
    }
    // 通知
    if (method) notifyHandler?.(method, params);
  }

  return {
    notify(method, params) {
      send({ method, params: params ?? {} });
    },
    request(method, params, timeoutMs = 30_000) {
      const id = nextId++;
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, { resolve, reject, timer });
        send({ id, method, params: params ?? {} });
      });
    },
    onServerRequest(handler) {
      requestHandler = handler;
    },
    onNotification(handler) {
      notifyHandler = handler;
    },
    async close() {
      try {
        child.stdin.end();
      } catch {
        /* 已关闭 */
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 2000);
        timer.unref?.();
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill("SIGTERM");
      });
    },
  };
}
