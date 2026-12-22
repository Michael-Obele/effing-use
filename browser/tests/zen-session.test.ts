import { afterEach, describe, expect, test } from "bun:test";
import { loadConfig, type Config } from "../src/config.js";
import {
  closeAll,
  closeSession,
  getContext,
  getPage,
} from "../src/browser/session.js";
import { ZenPage } from "../src/browser/zen-page.js";
import { startFakeBidi, type FakeBidi } from "./helpers/fake-bidi.js";

/**
 * The Zen lane in the session layer: one explicit context, one BiDi client per
 * session, and a lent window that is never closed. The fake BiDi transport
 * stands in for Zen; the context tree is the test's, so a test can present one
 * window, several, or none.
 */

let fake: FakeBidi | null = null;
/** Lets a test make the next getTree fail, as an unreadable session would. */
let getTreeFailures = 0;

const SESSION = "zen-test";
const baseConfig = loadConfig();

/** A fake window: a top-level context, optionally with child (iframe) contexts. */
interface FakeWindow {
  context: string;
  url: string;
  children?: Array<{ context: string; url: string }>;
}

/**
 * A fake BiDi endpoint that reports `windows` from getTree. With `maxDepth: 0`
 * it answers the roots only, like a real browser; otherwise children are
 * nested, so a test can prove a child is not mistaken for a window.
 */
function startZenFake(windows: FakeWindow[]): FakeBidi {
  const render = (w: {
    context: string;
    url: string;
    children?: Array<{ context: string; url: string }>;
  }): Record<string, unknown> => ({
    context: w.context,
    url: w.url,
    userContext: "default",
    ...(w.children
      ? {
          children: w.children.map((c) => ({
            context: c.context,
            url: c.url,
            userContext: "default",
          })),
        }
      : {}),
  });
  return startFakeBidi({
    handle(msg, reply, fail) {
      if (msg.method === "script.evaluate") {
        if (msg.params?.expression === "location.href") {
          reply({
            result: { type: "string", value: windows[0]?.url ?? "" },
          });
          return true;
        }
        return false;
      }
      if (msg.method !== "browsingContext.getTree") return false;
      if (getTreeFailures > 0) {
        getTreeFailures--;
        fail("unknown error", "transient getTree failure");
        return true;
      }
      const contexts = windows.map(render);
      if (msg.params?.maxDepth === 0) {
        reply({
          contexts: contexts.map((root) => {
            const { children: _children, ...top } = root;
            return top;
          }),
        });
        return true;
      }
      reply({ contexts });
      return true;
    },
  });
}

/** A Config for the Zen lane pointed at the current fake, reaper disabled. */
function zenConfig(overrides: Partial<Config> = {}): Config {
  if (!fake) throw new Error("start a fake BiDi server first");
  return {
    ...baseConfig,
    attach: "zen",
    zenUrl: fake.url,
    zenContext: undefined,
    idleTtlMs: 0,
    ...overrides,
  };
}

afterEach(async () => {
  await closeAll();
  fake?.stop();
  fake = null;
  getTreeFailures = 0;
});

describe("Zen session", () => {
  test("one context: getPage returns a ZenPage bound to it", async () => {
    fake = startZenFake([
      { context: "ctx-one", url: "https://example.com/one" },
    ]);
    const page = await getPage(zenConfig(), SESSION);
    expect(page).toBeInstanceOf(ZenPage);
    const zen = page as ZenPage;
    expect(zen.contextId).toBe("ctx-one");
    expect(zen.url()).toBe("https://example.com/one");
  });

  test("the page and BiDi client are reused across calls in a session", async () => {
    fake = startZenFake([
      { context: "ctx-one", url: "https://example.com/one" },
    ]);
    const first = await getPage(zenConfig(), SESSION);
    const second = await getPage(zenConfig(), SESSION);
    expect(second).toBe(first);
    // One handshake: a second client would be refused by the browser.
    expect(fake.calls.filter((c) => c.method === "session.new")).toHaveLength(
      1,
    );
  });

  test("an iframe is not a second window: top-level contexts only", async () => {
    fake = startZenFake([
      {
        context: "ctx-main",
        url: "https://example.com/",
        children: [{ context: "ctx-frame", url: "https://example.com/embed" }],
      },
    ]);
    const page = await getPage(zenConfig(), SESSION);
    expect((page as ZenPage).contextId).toBe("ctx-main");
  });

  test("EFFING_ZEN_CONTEXT cannot bind to a child context", async () => {
    fake = startZenFake([
      {
        context: "ctx-main",
        url: "https://example.com/",
        children: [{ context: "ctx-frame", url: "https://example.com/embed" }],
      },
    ]);
    const error = await getPage(
      zenConfig({ zenContext: "ctx-frame" }),
      SESSION,
    ).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toContain("ctx-frame");
    expect(error?.message).toContain("top-level");
    expect(error?.message).toContain("ctx-main");
  });

  test("a window closed outside the server is reconnected, not returned", async () => {
    const windows: FakeWindow[] = [
      { context: "ctx-one", url: "https://example.com/one" },
    ];
    fake = startZenFake(windows);
    const first = await getPage(zenConfig(), SESSION);
    // The user replaced the window behind our back: same profile, new context.
    windows[0] = { context: "ctx-two", url: "https://example.com/two" };
    const second = await getPage(zenConfig(), SESSION);
    expect(second).not.toBe(first);
    expect((second as ZenPage).contextId).toBe("ctx-two");
    expect(fake.calls.filter((c) => c.method === "session.new")).toHaveLength(
      2,
    );
    // The old client ended its session before the new one connected.
    expect(fake.calls.some((c) => c.method === "session.end")).toBe(true);
  });

  test("a discarded closed page ends its BiDi client before reconnecting", async () => {
    fake = startZenFake([
      { context: "ctx-one", url: "https://example.com/one" },
    ]);
    const first = (await getPage(zenConfig(), SESSION)) as ZenPage;
    first.markClosed();
    const second = await getPage(zenConfig(), SESSION);
    expect(second).not.toBe(first);
    expect(fake.calls.filter((c) => c.method === "session.new")).toHaveLength(
      2,
    );
    expect(fake.calls.filter((c) => c.method === "session.end")).toHaveLength(
      1,
    );
  });

  test("a reconnect after an unreadable getTree never reuses the old page", async () => {
    fake = startZenFake([
      { context: "ctx-one", url: "https://example.com/one" },
    ]);
    const first = (await getPage(zenConfig(), SESSION)) as ZenPage;
    // The liveness check cannot read the tree, so the entry is discarded and a
    // new client connects to the same context id.
    getTreeFailures = 1;
    const second = (await getPage(zenConfig(), SESSION)) as ZenPage;
    expect(second).not.toBe(first);
    expect(fake.calls.filter((c) => c.method === "session.new")).toHaveLength(
      2,
    );
    // The page really speaks over the new client, not the closed one.
    expect(await second.evaluate("1")).toBe(42);
  });

  test("two contexts and no EFFING_ZEN_CONTEXT: throws naming both", async () => {
    fake = startZenFake([
      { context: "ctx-a", url: "https://a.example/" },
      { context: "ctx-b", url: "https://b.example/" },
    ]);
    const error = await getPage(zenConfig(), SESSION).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toContain("ctx-a");
    expect(error?.message).toContain("https://a.example/");
    expect(error?.message).toContain("ctx-b");
    expect(error?.message).toContain("https://b.example/");
    expect(error?.message).toContain("EFFING_ZEN_CONTEXT");
    // The unusable connection ended its session instead of leaving a zombie.
    expect(fake.calls.some((c) => c.method === "session.end")).toBe(true);
  });

  test("EFFING_ZEN_CONTEXT picks that context even with two open", async () => {
    fake = startZenFake([
      { context: "ctx-a", url: "https://a.example/" },
      { context: "ctx-b", url: "https://b.example/" },
    ]);
    const page = await getPage(zenConfig({ zenContext: "ctx-b" }), SESSION);
    const zen = page as ZenPage;
    expect(zen.contextId).toBe("ctx-b");
    expect(zen.url()).toBe("https://b.example/");
  });

  test("closeSession ends the session and does not close a lent window", async () => {
    fake = startZenFake([
      { context: "ctx-lent", url: "https://example.com/lent" },
    ]);
    await getPage(zenConfig(), SESSION);
    await closeSession(SESSION);
    expect(fake.state.ended).toBe(1);
    expect(fake.calls.some((c) => c.method === "browsingContext.close")).toBe(
      false,
    );
  });

  test("getContext under Zen throws a named error, not a fake", async () => {
    fake = startZenFake([
      { context: "ctx-one", url: "https://example.com/one" },
    ]);
    const error = await getContext(zenConfig(), SESSION).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error?.name).toBe("ZenUnsupportedError");
    expect(error?.message).toContain("BrowserContext");
  });
});
