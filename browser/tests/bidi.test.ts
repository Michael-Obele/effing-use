import { afterEach, describe, expect, test } from "bun:test";
import { BidiClient } from "../src/browser/bidi.js";
import {
  SCREENSHOT_BYTES,
  startFakeBidi,
  type FakeBidi,
} from "./helpers/fake-bidi.js";

let fake: FakeBidi | null = null;
let client: BidiClient | null = null;

afterEach(async () => {
  if (client) await client.close();
  fake?.stop();
  client = null;
  fake = null;
});

describe("BidiClient", () => {
  test("connect performs session.new and exposes the server session id", async () => {
    fake = startFakeBidi();
    client = await BidiClient.connect(fake.url);
    expect(client.sessionId).toBe("fake-session-42");
    const echoed = await client.call<{ contexts: unknown[] }>(
      "browsingContext.getTree",
    );
    expect(Array.isArray(echoed.contexts)).toBe(true);
  });

  test("an error reply rejects with both the error code and the message", async () => {
    fake = startFakeBidi();
    client = await BidiClient.connect(fake.url);
    const err = await client.call("nope.method").then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    // The prefix proves the BiDi error code survived, not just the server's message.
    expect(err?.message.startsWith("BiDi unknown command:")).toBe(true);
    expect(err?.message).toContain("unknown command: nope.method");
  });

  test("connect recovers from a zombie session with one retry", async () => {
    fake = startFakeBidi({ sessionNewFailures: 1 });
    client = await BidiClient.connect(fake.url, { retries: 3 });
    expect(client.sessionId).toBe("fake-session-42");
    expect(fake.state.sessionNewAttempts).toBe(2);
    // The zombie socket was really closed, not left dangling.
    expect(fake.state.liveConnections).toBe(1);
  });

  test("connect rejects when session.new omits sessionId", async () => {
    fake = startFakeBidi({ omitSessionId: true });
    const err = await BidiClient.connect(fake.url).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toContain("sessionId");
  });

  test("a non-retryable session.new error propagates", async () => {
    fake = startFakeBidi({ sessionNewFailures: 99 });
    const err = await BidiClient.connect(fake.url, { retries: 1 }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toContain("Maximum number of active sessions");
  });

  test("selectContext picks an exact context id", async () => {
    fake = startFakeBidi();
    client = await BidiClient.connect(fake.url);
    const ctx = await client.selectContext({ context: "ctx-private" });
    expect(ctx.context).toBe("ctx-private");
    expect(ctx.url).toBe("https://example.com/secret.html");
    expect(ctx.userContext).toBe("default");
  });

  test("selectContext matches a url prefix and includes child contexts", async () => {
    fake = startFakeBidi();
    client = await BidiClient.connect(fake.url);
    const ctx = await client.selectContext({
      url: "https://example.com/secret",
    });
    expect(ctx.context).toBe("ctx-private");

    const all = await client.contexts();
    expect(all.map((c) => c.context)).toEqual(["ctx-main", "ctx-private"]);
  });

  test("selectContext with zero matches throws", async () => {
    fake = startFakeBidi();
    client = await BidiClient.connect(fake.url);
    const err = await client
      .selectContext({ url: "https://nowhere.test" })
      .then(
        () => null,
        (e: unknown) => e as Error,
      );
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toContain("https://nowhere.test");
  });

  test("selectContext with two matches names the candidates", async () => {
    fake = startFakeBidi();
    client = await BidiClient.connect(fake.url);
    const err = await client.selectContext({ url: "https://example.com" }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toContain("ctx-main");
    expect(err?.message).toContain("ctx-private");
    expect(err?.message).toContain("narrower");
  });

  test("navigate waits for completion and returns the navigation", async () => {
    fake = startFakeBidi();
    client = await BidiClient.connect(fake.url);
    const nav = await client.navigate("ctx-main", "https://example.com/next");
    expect(nav).toEqual({
      navigation: "nav-1",
      url: "https://example.com/next",
    });
  });

  test("screenshot decodes the base64 payload to bytes", async () => {
    fake = startFakeBidi();
    client = await BidiClient.connect(fake.url);
    const shot = await client.screenshot("ctx-main");
    expect(Buffer.isBuffer(shot)).toBe(true);
    expect(shot.equals(SCREENSHOT_BYTES)).toBe(true);
  });

  test("evaluate returns the result value, or the whole result when there is none", async () => {
    fake = startFakeBidi();
    client = await BidiClient.connect(fake.url);
    expect(await client.evaluate("ctx-main", "1 + 1")).toBe(42);
    expect(await client.evaluate("ctx-main", "void 0")).toEqual({
      type: "undefined",
    });
    expect(await client.evaluate("ctx-main", "null result")).toBeNull();
  });

  test("close sends session.end once and is idempotent", async () => {
    fake = startFakeBidi();
    client = await BidiClient.connect(fake.url);
    await client.close();
    await client.close();
    expect(fake.state.ended).toBe(1);
  });

  test("close tolerates a session.end protocol error but still closes", async () => {
    fake = startFakeBidi({ endError: true });
    client = await BidiClient.connect(fake.url);
    await expect(client.close()).resolves.toBeUndefined();
    expect(fake.state.ended).toBe(1);
  });

  test("a rejected close is not cached forever", async () => {
    fake = startFakeBidi({ endNoReply: true });
    client = await BidiClient.connect(fake.url, { timeoutMs: 50 });
    await expect(client.close()).rejects.toThrow(/timed out/);
    // The socket is closed by now, so the next close finishes cleanly.
    await expect(client.close()).resolves.toBeUndefined();
  });

  test("a pending call rejects when the client closes instead of hanging", async () => {
    fake = startFakeBidi();
    client = await BidiClient.connect(fake.url);
    const hanging = client.call("test.noReply").then(
      () => null,
      (e: unknown) => e as Error,
    );
    await client.close();
    const err = await hanging;
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toContain("closed");
  });

  test("a call rejects on its per-call timeout", async () => {
    fake = startFakeBidi();
    client = await BidiClient.connect(fake.url, { timeoutMs: 50 });
    const started = Date.now();
    const err = await client.call("test.noReply").then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toContain("timed out");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("an invalid frame rejects pending calls and closes the client", async () => {
    fake = startFakeBidi();
    client = await BidiClient.connect(fake.url);
    const bad = client.call("test.badFrame").then(
      () => null,
      (e: unknown) => e as Error,
    );
    const err = await bad;
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toContain("invalid frame");
    expect(err?.message).toContain("not a JSON frame");
    // The client is unusable now, and says so rather than hanging.
    const after = await client.call("browsingContext.getTree").then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(after?.message).toContain("not open");
  });

  test("a call after close rejects instead of hanging", async () => {
    fake = startFakeBidi();
    client = await BidiClient.connect(fake.url);
    await client.close();
    const err = await client.call("browsingContext.getTree").then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
  });
});
