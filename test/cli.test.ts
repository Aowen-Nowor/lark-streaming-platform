import { describe, expect, it, vi } from "vitest";
import {
  credentialExitCode,
  dispatchControl,
  parsePanelDefaultExpanded,
  selectDefaultRuntime,
} from "../src/cli.js";

describe("CLI configuration helpers", () => {
  it("uses a registered runtime without warning", () => {
    const warn = vi.fn();
    expect(selectDefaultRuntime("dsh", new Set(["codex", "dsh"]), warn)).toBe("dsh");
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["missing-runtime", "hermes"])("falls back to codex and warns when %s is unavailable", (wanted) => {
    const warn = vi.fn();
    expect(selectDefaultRuntime(wanted, new Set(["codex", "dsh"]), warn)).toBe("codex");
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`LSP_AGENT=${wanted}`));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("using codex"));
  });

  it.each([
    [undefined, false],
    ["0", false],
    ["1", true],
    ["true", false],
  ] as const)("parses LSP_PANEL_DEFAULT_EXPANDED=%s as %s", (value, expected) => {
    expect(parsePanelDefaultExpanded(value)).toBe(expected);
  });

  it.each([
    ["app-id", "app-secret", 0],
    ["", "app-secret", 2],
    ["app-id", "", 2],
    ["", "", 2],
  ] as const)("returns the credential exit code for supplied values", (appId, appSecret, expected) => {
    expect(credentialExitCode(appId, appSecret)).toBe(expected);
  });
});

describe("CLI control dispatch", () => {
  it("dispatches stop as user.interrupt and records success", async () => {
    const handleInbound = vi.fn(async () => {});
    const logger = { info: vi.fn(), error: vi.fn() };

    await dispatchControl("stop", "oc_chat", "ou_operator", handleInbound, logger);

    expect(handleInbound).toHaveBeenCalledOnce();
    expect(handleInbound).toHaveBeenCalledWith(expect.objectContaining({
      v: 2,
      intent: "user.interrupt",
      chat_id: "oc_chat",
      frame_id: expect.stringMatching(/^ctl_\d+$/),
    }));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("interrupt result=success"));
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("records and rethrows a stop dispatch failure", async () => {
    const failure = new Error("router failed");
    const handleInbound = vi.fn(async () => { throw failure; });
    const logger = { info: vi.fn(), error: vi.fn() };

    await expect(dispatchControl("stop", "oc_chat", undefined, handleInbound, logger)).rejects.toBe(failure);
    expect(handleInbound).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("interrupt result=error"));
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("router failed"));
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining("interrupt result=success"));
  });

  it("does not call the router for other controls", async () => {
    const handleInbound = vi.fn(async () => {});
    const logger = { info: vi.fn(), error: vi.fn() };

    await expect(dispatchControl("resume", "oc_chat", undefined, handleInbound, logger)).resolves.toBeUndefined();
    expect(handleInbound).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });
});
