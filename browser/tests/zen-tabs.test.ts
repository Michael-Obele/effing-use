import { afterEach, describe, expect, test } from "bun:test";
import { loadConfig, type Config } from "../src/config.js";
import {
  closeAll,
  getPage,
  zenTabClose,
  zenTabList,
  zenTabNew,
  zenTabSelect,
} from "../src/browser/session.js";
import { listTabs } from "../src/browser/tabs.js";
import { ZenPage } from "../src/browser/zen-page.js";
import { startFakeBidi, type FakeBidi } from "./helpers/fake-bidi.js";

/**
 * Zen tab operations over BiDi contexts. The fake is the browser: it owns the
 * top-level context list, creates and closes contexts, and records every
 * command, so a test can prove which context was closed (and that tabs.ts was
 * never involved).
 */

let fake: FakeBidi | null = null;
let windows: Array<{ context: string; url: string }> = [];

const SESSION = "zen-tabs";
const baseConfig = loadConfig();

function startZenTabsFake(
  options: {
    windows?: Array<{ context: string; url: string }>;
    refuseTab?: boolean;
  } = {},
): FakeBidi {
  windows = options.windows ?? [
    { context: "ctx-main", url: "https://example.com/" },
  ];
  let next = windows.length + 1;
  return startFakeBidi({
    handle(msg, reply, fail) {
      const params = msg.params ?? {};
      switch (msg.method) {
        case "browsingContext.getTree": {
          reply({
            contexts: windows.map((w) => ({
              context: w.context,
              url: w.url,
              userContext: "default",
              clientWindow: "win-1",
            })),
          });
          return true;
        }
        case "browsingContext.create": {
          if (params.type === "tab" && options.refuseTab) {
            fail("unsupported operation", "cannot create a tab here");
            return true;
          }
          const id = `ctx-${next++}`;
          windows.push({ context: id, url: "about:blank" });
          reply({ context: id });
          return true;
        }
        case "browsingContext.close": {
          const index = windows.findIndex((w) => w.context === params.context);
          if (index === -1) {
            fail(
              "no such context",
              `no such context: ${String(params.context)}`,
            );
            return true;
          }
          windows.splice(index, 1);
          reply({});
          return true;
        }
        case "browsingContext.navigate": {
          const w = windows.find((x) => x.context === params.context);
          if (w) w.url = String(params.url);
          reply({ navigation: "nav-1", url: params.url });
          return true;
        }
        default:
          return false;
      }
    },
  });
}

function config(): Config {
  if (!fake) throw new Error("start a fake first");
  return {
    ...baseConfig,
    attach: "zen",
    zenUrl: fake.url,
    zenContext: undefined,
    idleTtlMs: 0,
  };
}

async function attached(window?: string): Promise<Config> {
  const c = config();
  await getPage(c, SESSION, window);
  return c;
}

function closeCalls(): unknown[] {
  return (fake?.calls ?? [])
    .filter((c) => c.method === "browsingContext.close")
    .map((c) => c.params?.context);
}

afterEach(async () => {
  await closeAll();
  fake?.stop();
  fake = null;
});

describe("Zen tabs", () => {
  test("list marks the current context and its owner", async () => {
    fake = startZenTabsFake();
    await attached();
    const state = await zenTabList(SESSION);
    expect(state.tabs).toEqual(["https://example.com/"]);
    expect(state.current).toBe(0);
    expect(state.details[0]?.contextId).toBe("ctx-main");
    expect(state.details[0]?.current).toBe(true);
    expect(state.details[0]?.owner).toBe("user");
  });

  test("new creates a referenced tab, switches to it and records it as agent-owned", async () => {
    fake = startZenTabsFake();
    await attached();
    const result = await zenTabNew(SESSION);
    expect(result.opened).toBe("tab");
    expect(result.created).toBe("ctx-2");
    expect(windows.map((w) => w.context)).toEqual(["ctx-main", "ctx-2"]);
    const created = result.details.find((d) => d.contextId === "ctx-2");
    expect(created?.owner).toBe("agent");
    expect(created?.current).toBe(true);
    const create = fake.calls.find(
      (c) => c.method === "browsingContext.create",
    );
    expect(create?.params).toEqual({
      type: "tab",
      referenceContext: "ctx-main",
    });
  });

  test("new falls back to a window when the browser refuses a tab", async () => {
    fake = startZenTabsFake({ refuseTab: true });
    await attached();
    const result = await zenTabNew(SESSION);
    expect(result.opened).toBe("window");
    const types = fake.calls
      .filter((c) => c.method === "browsingContext.create")
      .map((c) => c.params?.type);
    expect(types).toEqual(["tab", "window"]);
  });

  test("select works by index from the last list and by context id", async () => {
    fake = startZenTabsFake({
      windows: [
        { context: "ctx-a", url: "https://a.example/" },
        { context: "ctx-b", url: "https://b.example/" },
      ],
    });
    await attached("ctx-a");
    await zenTabList(SESSION);
    const byIndex = await zenTabSelect(SESSION, 1);
    expect(byIndex.contextId).toBe("ctx-b");
    expect(byIndex.url).toBe("https://b.example/");
    const byId = await zenTabSelect(SESSION, "ctx-a");
    expect(byId.contextId).toBe("ctx-a");
    // The selection is the session's current page for later calls.
    const page = (await getPage(config(), SESSION)) as ZenPage;
    expect(page.contextId).toBe("ctx-a");
  });

  test("an out-of-range index errors and lists the contexts", async () => {
    fake = startZenTabsFake();
    await attached();
    await zenTabList(SESSION);
    const error = await zenTabSelect(SESSION, 99).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toContain("99");
    expect(error?.message).toContain("ctx-main");
    expect(error?.message).toContain("https://example.com/");
  });

  test("close closes a created context and falls back to an open one", async () => {
    fake = startZenTabsFake();
    await attached();
    const created = await zenTabNew(SESSION);
    const result = await zenTabClose(SESSION, created.created);
    expect(result.closed).toBe("ctx-2");
    expect(closeCalls()).toEqual(["ctx-2"]);
    expect(windows.map((w) => w.context)).toEqual(["ctx-main"]);
    const current = result.details.find((d) => d.current);
    expect(current?.contextId).toBe("ctx-main");
    // The session now drives the fallback, not the closed page.
    const page = (await getPage(config(), SESSION)) as ZenPage;
    expect(page.contextId).toBe("ctx-main");
  });

  test("close refuses a lent context and sends no browsingContext.close", async () => {
    fake = startZenTabsFake();
    await attached();
    await zenTabList(SESSION);
    const error = await zenTabClose(SESSION, 0).then(
      () => null,
      (e: unknown) => e as Error & { code?: string },
    );
    expect(error?.code).toBe("E_TAB_LENT");
    expect(error?.message).toContain("ctx-main");
    expect(closeCalls()).toEqual([]);
  });

  test("closing the last context ends the session instead of keeping a dead page", async () => {
    fake = startZenTabsFake();
    await attached();
    const created = await zenTabNew(SESSION);
    // The user's window vanished behind our back.
    windows.splice(0, 1);
    const result = await zenTabClose(SESSION, created.created);
    expect(result.tabs).toEqual([]);
    expect(result.current).toBe(-1);
    expect(fake.state.ended).toBe(1);
  });

  test("no Zen tab operation touches the Playwright tab registry", async () => {
    fake = startZenTabsFake();
    await attached();
    const created = await zenTabNew(SESSION);
    await zenTabList(SESSION);
    await zenTabSelect(SESSION, 0);
    await zenTabClose(SESSION, created.created);
    expect(listTabs(SESSION)).toEqual([]);
  });
});
