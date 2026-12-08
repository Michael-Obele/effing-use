import { describe, expect, test } from "bun:test";
import {
  COMMAND_METHODS,
  EVENT_METHODS,
  RELAY_PROTOCOL_VERSION,
  DEFAULT_SETTINGS,
  parseExtensionCommand,
  parseExtensionEvent,
  parseExtensionResponse,
} from "../src/relay/protocol.js";
import * as extensionProtocol from "../extension/shared/protocol";

describe("extension wire protocol", () => {
  test("accepts a valid command", () => {
    const parsed = parseExtensionCommand(
      JSON.stringify({ id: 1, method: "debugger.sendCommand", params: { tabId: 4, method: "Page.enable" } }),
    );
    expect(parsed.method).toBe("debugger.sendCommand");
  });

  test("rejects malformed commands", () => {
    for (const bad of [
      "[]",
      JSON.stringify({ id: "1", method: "ping" }),
      JSON.stringify({ id: 1, method: "not.a.method" }),
      JSON.stringify({ id: 1, method: "ping", params: [] }),
      "not json",
    ]) {
      expect(() => parseExtensionCommand(bad)).toThrow();
    }
  });

  test("rejects a response with both result and error, or neither", () => {
    expect(() => parseExtensionResponse(JSON.stringify({ id: 1 }))).toThrow();
    expect(() =>
      parseExtensionResponse(JSON.stringify({ id: 1, result: {}, error: "x" })),
    ).toThrow();
    expect(parseExtensionResponse(JSON.stringify({ id: 1, result: { ok: true } }))).toEqual({
      id: 1,
      result: { ok: true },
    });
  });

  test("rejects unknown events", () => {
    expect(() => parseExtensionEvent(JSON.stringify({ method: "made.up" }))).toThrow();
    expect(parseExtensionEvent(JSON.stringify({ method: "pong" })).method).toBe("pong");
  });

  test("the two copies (server and extension) do not drift", () => {
    expect(extensionProtocol.RELAY_PROTOCOL_VERSION).toBe(RELAY_PROTOCOL_VERSION);
    expect([...extensionProtocol.COMMAND_METHODS]).toEqual([...COMMAND_METHODS]);
    expect([...extensionProtocol.EVENT_METHODS]).toEqual([...EVENT_METHODS]);
    expect(extensionProtocol.DEFAULT_SETTINGS).toEqual(DEFAULT_SETTINGS);
  });
});
