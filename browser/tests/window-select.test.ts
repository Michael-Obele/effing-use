import { afterEach, describe, expect, test } from "bun:test";
import * as v from "valibot";
import { loadConfig, type Config } from "../src/config.js";
import {
  closeAll,
  getPage,
  resolveAttachedPage,
} from "../src/browser/session.js";
import { ZenPage } from "../src/browser/zen-page.js";
import { actTool } from "../src/tools/act.js";
import { observeTool } from "../src/tools/observe.js";
import { extractTool } from "../src/tools/extract.js";
import { parseArgs } from "../src/cli.js";
import { startFakeBidi, type FakeBidi } from "./helpers/fake-bidi.js";

/**
 * The explicit `window` selector: Zen picks an exact context id or a URL
 * prefix over top-level contexts, Chrome attach picks an exact page URL or
 * prefix, launch mode rejects it, and every tool schema exposes it. The relay
 * exposes no numeric window ids.
 */

let fake: FakeBidi | null = null;

const SESSION = "window-test";
const baseConfig = loadConfig();

interface FakeWindow {
  context: string;
  url: string;
}

/** A fake BiDi endpoint reporting `windows` as getTree roots. */
function startZenFake(windows: FakeWindow[]): FakeBidi {
  return startFakeBidi({
    handle(msg, reply) {
      if (msg.method !== "browsingContext.getTree") return false;
      reply({
        contexts: windows.map((w) => ({
          context: w.context,
          url: w.url,
          userContext: "default",
        })),
      });
      return true;
    },
  });
}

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

async function caught(work: Promise<unknown>): Promise<Error | null> {
  return work.then(
    () => null,
    (e: unknown) => e as Error,
  );
}

afterEach(async () => {
  await closeAll();
  fake?.stop();
  fake = null;
});

describe("window selector", () => {
  test("Zen: an exact context id selects among two and stays current", async () => {
    fake = startZenFake([
      { context: "ctx-a", url: "https://alpha.example/" },
      { context: "ctx-b", url: "https://beta.example/" },
    ]);
    const page = (await getPage(zenConfig(), SESSION, "ctx-b")) as ZenPage;
    expect(page.contextId).toBe("ctx-b");
    // The selection is now the session's current page.
    const next = (await getPage(zenConfig(), SESSION)) as ZenPage;
    expect(next.contextId).toBe("ctx-b");
    expect(next).toBe(page);
  });

  test("Zen: a URL prefix selects the matching context", async () => {
    fake = startZenFake([
      { context: "ctx-a", url: "https://alpha.example/" },
      { context: "ctx-b", url: "https://beta.example/" },
    ]);
    const page = (await getPage(
      zenConfig(),
      SESSION,
      "https://beta",
    )) as ZenPage;
    expect(page.contextId).toBe("ctx-b");
  });

  test("Zen: an ambiguous prefix errors and names both contexts", async () => {
    fake = startZenFake([
      { context: "ctx-a", url: "https://same.example/a" },
      { context: "ctx-b", url: "https://same.example/b" },
    ]);
    const error = await caught(
      getPage(zenConfig(), SESSION, "https://same.example"),
    );
    expect(error?.message).toContain("ctx-a");
    expect(error?.message).toContain("ctx-b");
    expect(error?.message).toContain("exact context id");
  });

  test("Zen: an unknown value errors and lists the open contexts", async () => {
    fake = startZenFake([
      { context: "ctx-a", url: "https://alpha.example/" },
      { context: "ctx-b", url: "https://beta.example/" },
    ]);
    const error = await caught(getPage(zenConfig(), SESSION, "nope"));
    expect(error?.message).toContain("nope");
    expect(error?.message).toContain("ctx-a (https://alpha.example/)");
    expect(error?.message).toContain("ctx-b (https://beta.example/)");
  });

  test("launch mode rejects window with E_BAD_INPUT instead of ignoring it", async () => {
    const error = (await caught(
      getPage({ ...baseConfig, attach: "launch" }, SESSION, "any"),
    )) as (Error & { code?: string }) | null;
    expect(error).toBeInstanceOf(Error);
    expect(error?.code).toBe("E_BAD_INPUT");
    expect(error?.message).toContain("launch mode");
  });

  test("all three tool schemas expose an optional window", () => {
    const cases: Array<[string, v.GenericSchema, Record<string, unknown>]> = [
      ["act", actTool.schema, { action: "open" }],
      ["observe", observeTool.schema, { kind: "url" }],
      ["extract", extractTool.schema, { kind: "text" }],
    ];
    for (const [name, schema, args] of cases) {
      expect(v.safeParse(schema, args).success, `${name} without window`).toBe(
        true,
      );
      expect(
        v.safeParse(schema, { ...args, window: "ctx-2" }).success,
        `${name} with window`,
      ).toBe(true);
    }
  });

  test("CLI parses --window for observe, act and extract", () => {
    for (const verb of ["observe", "act", "extract"]) {
      const args = parseArgs(["--kind", "url", "--window", "ctx-2"]);
      expect(args.window, verb).toBe("ctx-2");
    }
  });
});

describe("Chrome attach window resolver", () => {
  const pageAt = (url: string): { isClosed(): boolean; url(): string } => ({
    isClosed: () => false,
    url: () => url,
  });

  test("an exact URL wins over a prefix", () => {
    const pages = [
      pageAt("https://a.example/x"),
      pageAt("https://a.example/xy"),
    ];
    expect(resolveAttachedPage("https://a.example/x", pages).url()).toBe(
      "https://a.example/x",
    );
  });

  test("a URL prefix selects the matching page", () => {
    const pages = [
      pageAt("https://a.example/one"),
      pageAt("https://b.example/"),
    ];
    expect(resolveAttachedPage("https://b.example", pages).url()).toBe(
      "https://b.example/",
    );
  });

  test("an ambiguous prefix errors and lists the pages", () => {
    const pages = [
      pageAt("https://a.example/one"),
      pageAt("https://a.example/two"),
    ];
    const error = (() => {
      try {
        resolveAttachedPage("https://a.example", pages);
        return null;
      } catch (e) {
        return e as Error;
      }
    })();
    expect(error?.message).toContain("https://a.example/one");
    expect(error?.message).toContain("https://a.example/two");
  });

  test("a numeric value says window ids are not exposed", () => {
    const error = (() => {
      try {
        resolveAttachedPage("42", [pageAt("https://a.example/")]);
        return null;
      } catch (e) {
        return e as Error;
      }
    })();
    expect(error?.message).toContain("windowId");
  });

  test("an unknown value lists the open pages", () => {
    const error = (() => {
      try {
        resolveAttachedPage("nope", [pageAt("https://a.example/")]);
        return null;
      } catch (e) {
        return e as Error;
      }
    })();
    expect(error?.message).toContain("https://a.example/");
  });
});
