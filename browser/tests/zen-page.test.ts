import { afterEach, describe, expect, test } from "bun:test";
import { BidiClient } from "../src/browser/bidi.js";
import { ZenContext, ZenPage } from "../src/browser/zen-page.js";
import { startFakeBidi, type FakeBidi } from "./helpers/fake-bidi.js";

/**
 * The Zen page adapter is tested against the shared fake BiDi transport with a
 * tiny in-test DOM model: elements are declared as data, and the fake answers
 * the page scripts the adapter sends by resolving the embedded query spec
 * against them. That keeps the tests fast and deterministic while still
 * exercising the adapter's own strictness checks and protocol calls.
 */

interface FakeElement {
  id: string;
  tag: string;
  classes?: string[];
  text?: string;
  role?: string;
  placeholder?: string;
  visible?: boolean;
  x?: number;
  y?: number;
}

interface FakeContext {
  context: string;
  url: string;
  userContext?: string;
}

interface TextPattern {
  text: string;
  regex: boolean;
  flags?: string;
  exact?: boolean;
}

type QuerySpec =
  | { kind: "css"; selector: string }
  | { kind: "text"; pattern: TextPattern }
  | { kind: "role"; role: string; name: TextPattern | null }
  | { kind: "placeholder"; pattern: TextPattern }
  | { kind: "or"; left: QuerySpec; right: QuerySpec }
  | { kind: "first"; base: QuerySpec }
  | { kind: "nth"; base: QuerySpec; index: number };

function startZenFake(
  options: {
    elements?: FakeElement[];
    contexts?: FakeContext[];
    /** Successive `document.readyState` values; the last one repeats. */
    readyState?: string[];
    /** Exact expression -> raw BiDi remote value to reply with. */
    remoteResults?: Record<string, unknown>;
    onEvaluate?: (
      op: string,
      spec: QuerySpec,
      arg: unknown,
      expression: string,
    ) => unknown;
  } = {},
): FakeBidi {
  const elements = options.elements ?? [];
  // Shared by identity on purpose: a test can mutate a context's url to
  // simulate a navigation the adapter did not perform.
  const contexts: FakeContext[] = options.contexts ?? [
    { context: "ctx-main", url: "https://example.com/index.html" },
  ];
  const readyStates = [...(options.readyState ?? ["complete"])];
  const nextReadyState = (): string => {
    if (readyStates.length > 1) return readyStates.shift() ?? "complete";
    return readyStates[0] ?? "complete";
  };

  const extractCallArgs = (expression: string): string[] => {
    const marker = "return zenLocator(";
    // The file's header comment also shows the call shape; the real call is
    // the last one in the expression.
    const start = expression.lastIndexOf(marker);
    if (start === -1) return [];
    const args: string[] = [];
    let depth = 0;
    let quote: string | null = null;
    let current = "";
    for (let i = start + marker.length; i < expression.length; i++) {
      const ch = expression[i];
      if (quote) {
        current += ch;
        if (ch === "\\") {
          current += expression[++i] ?? "";
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") {
        if (depth === 0 && ch === ")") {
          args.push(current.trim());
          return args;
        }
        depth--;
      } else if (ch === "," && depth === 0) {
        args.push(current.trim());
        current = "";
        continue;
      }
      current += ch;
    }
    return args;
  };

  return startFakeBidi({
    handle(msg, reply, fail) {
      const params = msg.params ?? {};
      const remote = (value: unknown): Record<string, unknown> => {
        if (value === null) return { type: "null" };
        if (value === undefined) return { type: "undefined" };
        if (typeof value === "string") return { type: "string", value };
        if (typeof value === "number") return { type: "number", value };
        if (typeof value === "boolean") return { type: "boolean", value };
        throw new Error(`fake BiDi cannot serialize ${typeof value}`);
      };
      const done = (value: unknown): void => reply({ result: remote(value) });
      const pageError = (message: string): void => {
        fail("javascript error", message);
      };

      switch (msg.method) {
        case "browsingContext.getTree": {
          // This fake's contexts are flat roots with no children, so a
          // maxDepth 0 request and a full-depth one return the same list.
          // The test proves ordering and ids, not depth filtering.
          reply({
            contexts: contexts.map((c) => ({
              context: c.context,
              url: c.url,
              userContext: c.userContext ?? "default",
            })),
          });
          return true;
        }
        case "browsingContext.create": {
          const id = `ctx-${contexts.length + 1}`;
          contexts.push({ context: id, url: "about:blank" });
          reply({ context: id });
          return true;
        }
        case "browsingContext.close": {
          const index = contexts.findIndex((c) => c.context === params.context);
          if (index === -1) {
            fail(
              "no such context",
              `no such context: ${String(params.context)}`,
            );
            return true;
          }
          contexts.splice(index, 1);
          reply({});
          return true;
        }
        case "browsingContext.navigate": {
          const url = String(params.url ?? "");
          const context = contexts.find((c) => c.context === params.context);
          if (context) context.url = url;
          reply({ navigation: "nav-1", url });
          return true;
        }
        case "browsingContext.print": {
          reply({ data: Buffer.from("%PDF-1.4").toString("base64") });
          return true;
        }
        case "browsingContext.activate":
        case "browsingContext.setViewport":
        case "browsingContext.traverseHistory":
        case "input.performActions":
        case "input.setFiles": {
          reply({});
          return true;
        }
        case "script.evaluate": {
          const expression = String(params.expression ?? "");
          const remoteResult = options.remoteResults?.[expression];
          if (remoteResult !== undefined) {
            reply({ result: remoteResult });
            return true;
          }
          const contextId = (params.target as { context?: string } | undefined)
            ?.context;
          const context = contexts.find((c) => c.context === contextId);
          const callArgs = extractCallArgs(expression);
          if (callArgs.length === 0) {
            const value =
              expression === "document.title"
                ? "Example title"
                : expression === "location.href"
                  ? (context?.url ?? "")
                  : expression === "document.documentElement.outerHTML"
                    ? "<html><body>fake page</body></html>"
                    : expression === "document.readyState"
                      ? nextReadyState()
                      : `unhandled expression: ${expression}`;
            done(value);
            return true;
          }
          const op = JSON.parse(callArgs[0]) as string;
          const spec = JSON.parse(callArgs[1]) as QuerySpec;
          const arg =
            callArgs[2] === "undefined" ? undefined : JSON.parse(callArgs[2]);
          const target =
            callArgs[3] === "null"
              ? null
              : (JSON.parse(callArgs[3]) as QuerySpec);
          const found = resolveSpec(spec, elements);
          switch (op) {
            case "count": {
              done(found.length);
              return true;
            }
            case "visible": {
              if (found.length > 1) {
                pageError("Strict mode violation");
                return true;
              }
              done(found.length === 1 && isVisible(found[0]));
              return true;
            }
            case "wait": {
              done(
                JSON.stringify({
                  count: found.length,
                  visible: found.length === 1 && isVisible(found[0]),
                }),
              );
              return true;
            }
            case "click":
            case "hover": {
              if (found.length !== 1) {
                pageError(
                  found.length === 0
                    ? "No element matches"
                    : "Strict mode violation",
                );
                return true;
              }
              done(JSON.stringify({ x: found[0].x ?? 0, y: found[0].y ?? 0 }));
              return true;
            }
            case "drag": {
              const targets = target ? resolveSpec(target, elements) : [];
              if (found.length !== 1 || targets.length !== 1) {
                pageError("Strict mode violation");
                return true;
              }
              done(
                JSON.stringify({
                  from: { x: found[0].x ?? 0, y: found[0].y ?? 0 },
                  to: { x: targets[0].x ?? 0, y: targets[0].y ?? 0 },
                }),
              );
              return true;
            }
            case "fill": {
              done(arg);
              return true;
            }
            case "select": {
              done(JSON.stringify([arg]));
              return true;
            }
            case "text": {
              done(found.length === 1 ? (found[0].text ?? "") : null);
              return true;
            }
            case "press":
            case "scroll":
            case "check":
            case "uncheck": {
              done(true);
              return true;
            }
            case "elementRef": {
              reply({ result: { type: "node", sharedId: "el-shared-1" } });
              return true;
            }
            case "evaluate":
            case "evaluateAll": {
              const value = options.onEvaluate?.(op, spec, arg, expression);
              // Mirror the page: a promise is only usable if the script awaits
              // the callback. Without the await, JSON.stringify sees {}.
              if (
                value instanceof Promise &&
                !expression.includes("await FN(")
              ) {
                done(JSON.stringify({ present: true, value: {} }));
                return true;
              }
              void Promise.resolve(value).then((resolved) => {
                done(
                  JSON.stringify({ present: true, value: resolved ?? null }),
                );
              });
              return true;
            }
            default: {
              pageError(`unhandled page script op: ${op}`);
              return true;
            }
          }
        }
        default:
          return false;
      }
    },
  });
}

function textOf(el: FakeElement): string {
  return (el.text ?? "").replace(/\s+/g, " ").trim();
}

function matchesPattern(value: string, pattern: TextPattern): boolean {
  if (pattern.regex) {
    return new RegExp(pattern.text, pattern.flags ?? "").test(value);
  }
  const normalized = value.replace(/\s+/g, " ").trim();
  return pattern.exact
    ? normalized === pattern.text
    : normalized.toLowerCase().includes(pattern.text.toLowerCase());
}

function roleOf(el: FakeElement): string {
  if (el.role) return el.role;
  if (el.tag === "button") return "button";
  if (el.tag === "a") return "link";
  if (el.tag === "input" || el.tag === "textarea") return "textbox";
  if (el.tag === "select") return "combobox";
  return "generic";
}

function matchesCss(el: FakeElement, selector: string): boolean {
  return selector.split(",").some((raw) => {
    let rest = raw.trim();
    if (rest === "") return false;
    const id = /#([\w-]+)/.exec(rest);
    if (id) {
      rest = rest.replace(id[0], "");
      if (el.id !== id[1]) return false;
    }
    for (const cls of rest.match(/\.[\w-]+/g) ?? []) {
      rest = rest.replace(cls, "");
      if (!(el.classes ?? []).includes(cls.slice(1))) return false;
    }
    const tag = rest.trim();
    return tag === "" || tag === "*" || el.tag === tag.toLowerCase();
  });
}

function isVisible(el: FakeElement): boolean {
  return el.visible !== false;
}

function resolveSpec(spec: QuerySpec, elements: FakeElement[]): FakeElement[] {
  switch (spec.kind) {
    case "css":
      return elements.filter((el) => matchesCss(el, spec.selector));
    case "text": {
      const all = elements.filter((el) =>
        matchesPattern(textOf(el), spec.pattern),
      );
      // Playwright's text engine prefers the innermost match; the model has no
      // children, so "every element whose text matches" is already innermost.
      return all;
    }
    case "role":
      return elements.filter(
        (el) =>
          roleOf(el) === spec.role &&
          (spec.name === null || matchesPattern(textOf(el), spec.name)),
      );
    case "placeholder":
      return elements.filter(
        (el) =>
          el.placeholder !== undefined &&
          matchesPattern(el.placeholder, spec.pattern),
      );
    case "or": {
      const out: FakeElement[] = [];
      for (const el of [
        ...resolveSpec(spec.left, elements),
        ...resolveSpec(spec.right, elements),
      ]) {
        if (!out.includes(el)) out.push(el);
      }
      return out;
    }
    case "first":
      return resolveSpec(spec.base, elements).slice(0, 1);
    case "nth": {
      const list = resolveSpec(spec.base, elements);
      const index = spec.index < 0 ? list.length + spec.index : spec.index;
      return index >= 0 && index < list.length ? [list[index]] : [];
    }
  }
}

let fake: FakeBidi | null = null;
let client: BidiClient | null = null;

afterEach(async () => {
  if (client) await client.close();
  fake?.stop();
  client = null;
  fake = null;
});

async function zenPage(
  options: Parameters<typeof startZenFake>[0] = {},
  pageOptions: { url?: string; contextId?: string } = {},
): Promise<ZenPage> {
  fake = startZenFake(options);
  client = await BidiClient.connect(fake.url);
  return new ZenPage({
    client,
    contextId: pageOptions.contextId ?? "ctx-main",
    ...(pageOptions.url === undefined ? {} : { url: pageOptions.url }),
  });
}

describe("ZenPage", () => {
  test("url is what the page was told, title and content evaluate in the context", async () => {
    const page = await zenPage({}, { url: "https://example.com/index.html" });
    expect(page.url()).toBe("https://example.com/index.html");
    expect(await page.title()).toBe("Example title");
    expect(await page.content()).toContain("fake page");
  });

  test("evaluate unwraps nested BiDi remote values", async () => {
    const page = await zenPage(
      {
        remoteResults: {
          "[['a', 1]]": {
            type: "array",
            value: [
              {
                type: "array",
                value: [
                  { type: "string", value: "a" },
                  { type: "number", value: 1 },
                ],
              },
            ],
          },
        },
      },
      { url: "https://example.com/index.html" },
    );
    const value = await page.evaluate<Array<[string, number]>>("[['a', 1]]");
    expect(value).toEqual([["a", 1]]);
  });

  test("url throws, naming itself, before a url is known", async () => {
    const page = await zenPage();
    expect(() => page.url()).toThrow(/url/);
  });

  test("url re-syncs from the page after an action and is refused after close", async () => {
    const contexts = [
      { context: "ctx-main", url: "https://example.com/index.html" },
    ];
    const page = await zenPage(
      { elements: [{ id: "b", tag: "button" }], contexts },
      { url: "https://example.com/index.html" },
    );
    // The page moved without the adapter doing it.
    contexts[0].url = "https://example.com/moved";
    await page.locator("button").click();
    expect(page.url()).toBe("https://example.com/moved");
    await page.close();
    expect(() => page.url()).toThrow(/closed/);
  });

  test("waitForLoadState waits for document.readyState and refuses networkidle", async () => {
    const page = await zenPage({
      readyState: ["loading", "interactive", "complete"],
    });
    await page.waitForLoadState("domcontentloaded");
    await page.waitForLoadState();
    await expect(page.waitForLoadState("networkidle")).rejects.toThrow(
      /networkidle/,
    );
  });

  test("waitForLoadState throws, naming itself, when the state never arrives", async () => {
    const page = await zenPage({ readyState: ["loading"] });
    await expect(page.waitForLoadState("load", { timeout: 0 })).rejects.toThrow(
      /waitForLoadState/,
    );
  });

  test("an invalid timeout is rejected before any work is sent", async () => {
    const page = await zenPage();
    const before = fake?.calls.length ?? 0;
    await expect(
      page.goto("https://example.com/x", { timeout: -1 }),
    ).rejects.toThrow(/invalid timeout/);
    expect(fake?.calls.length).toBe(before);
  });

  test("goto navigates the bound context and records the new url", async () => {
    const page = await zenPage();
    await page.goto("https://example.com/next");
    expect(
      fake?.calls.some(
        (c) =>
          c.method === "browsingContext.navigate" &&
          c.params?.context === "ctx-main" &&
          c.params?.url === "https://example.com/next",
      ),
    ).toBe(true);
    expect(page.url()).toBe("https://example.com/next");
  });

  test("screenshot returns the bytes from BiDi", async () => {
    const page = await zenPage();
    const shot = await page.screenshot();
    expect(Buffer.isBuffer(shot)).toBe(true);
    expect((shot as Buffer).length).toBeGreaterThan(0);
  });

  test("screenshot refuses fullPage instead of pretending", async () => {
    const page = await zenPage();
    await expect(page.screenshot({ fullPage: true })).rejects.toThrow(
      /fullPage/,
    );
  });

  test("locator click is strict: two matches throw, first narrows", async () => {
    const page = await zenPage({
      elements: [
        { id: "one", tag: "button", text: "one", x: 10, y: 20 },
        { id: "two", tag: "button", text: "two", x: 30, y: 40 },
      ],
    });
    const locator = page.locator("button");
    await expect(locator.click()).rejects.toThrow(/[Ss]trict/);
    await locator.first().click();
    const call = fake?.calls.find((c) => c.method === "input.performActions");
    expect(call).toBeDefined();
    const actions = (
      call?.params?.actions as Array<{
        actions: Array<{ type: string; x?: number; y?: number }>;
      }>
    )[0].actions;
    expect(actions.find((a) => a.type === "pointerMove")).toMatchObject({
      x: 10,
      y: 20,
    });
  });

  test("nth picks the second match", async () => {
    const page = await zenPage({
      elements: [
        { id: "one", tag: "button", x: 10 },
        { id: "two", tag: "button", x: 30 },
      ],
    });
    await page.locator("button").nth(1).click();
    const call = fake?.calls.find((c) => c.method === "input.performActions");
    const actions = (
      call?.params?.actions as Array<{
        actions: Array<{ type: string; x?: number }>;
      }>
    )[0].actions;
    expect(actions.find((a) => a.type === "pointerMove")?.x).toBe(30);
  });

  test("getByText picks the matching element, zero matches throws", async () => {
    const page = await zenPage({
      elements: [
        { id: "a", tag: "p", text: "hello world" },
        { id: "b", tag: "p", text: "something else" },
      ],
    });
    await page.getByText("hello").click();
    expect(
      fake?.calls.filter((c) => c.method === "input.performActions").length,
    ).toBe(1);
    await expect(page.getByText("missing").click()).rejects.toThrow(
      /No element matches/,
    );
  });

  test("getByRole matches role and accessible name", async () => {
    const page = await zenPage({
      elements: [
        { id: "a", tag: "button", text: "Save" },
        { id: "b", tag: "button", text: "Cancel" },
      ],
    });
    await expect(
      page.getByRole("button", { name: "Save" }).count(),
    ).resolves.toBe(1);
    await expect(page.getByRole("button").count()).resolves.toBe(2);
  });

  test("fill and press act on the resolved element", async () => {
    const page = await zenPage({
      elements: [
        { id: "q", tag: "input", placeholder: "Search" },
        { id: "b", tag: "button", text: "Go" },
      ],
    });
    await page.getByPlaceholder("Search").fill("zen");
    expect(
      fake?.calls.some(
        (c) =>
          c.method === "script.evaluate" &&
          String(c.params?.expression).includes('"fill"'),
      ),
    ).toBe(true);
    await page.locator("button").press("Enter");
    expect(
      fake?.calls.filter((c) => c.method === "input.performActions").length,
    ).toBe(1);
  });

  test("keyboard press sends the Enter codepoint down and up", async () => {
    const page = await zenPage();
    await page.keyboard.press("Enter");
    const call = fake?.calls.find((c) => c.method === "input.performActions");
    const keyActions = (
      call?.params?.actions as Array<{
        actions: Array<{ type: string; value?: string }>;
      }>
    )[0].actions;
    expect(keyActions.map((a) => a.value)).toEqual(["\uE007", "\uE007"]);
  });

  test("close sends browsingContext.close once, then reports closed", async () => {
    const page = await zenPage();
    expect(page.isClosed()).toBe(false);
    await page.close();
    const closes = (): number =>
      fake?.calls.filter((c) => c.method === "browsingContext.close").length ??
      0;
    expect(closes()).toBe(1);
    expect(page.isClosed()).toBe(true);
    await page.close();
    expect(closes()).toBe(1);
  });

  test("concurrent close calls send browsingContext.close once", async () => {
    const page = await zenPage();
    await Promise.all([page.close(), page.close()]);
    expect(
      fake?.calls.filter((c) => c.method === "browsingContext.close").length,
    ).toBe(1);
  });

  test("an unsupported member throws an error naming it", async () => {
    const page = await zenPage();
    expect(() => page.once("dialog", () => {})).toThrow(/once/);
    await expect(page.context().tracing.start()).rejects.toThrow(
      /tracing\.start/,
    );
  });

  test("setViewportSize and bringToFront use the context", async () => {
    const page = await zenPage();
    await page.setViewportSize({ width: 800, height: 600 });
    await page.bringToFront();
    expect(
      fake?.calls.find((c) => c.method === "browsingContext.setViewport")
        ?.params,
    ).toMatchObject({
      context: "ctx-main",
      viewport: { width: 800, height: 600 },
    });
    expect(
      fake?.calls.find((c) => c.method === "browsingContext.activate")?.params,
    ).toMatchObject({ context: "ctx-main" });
  });

  test("locator evaluate passes the argument and the function source", async () => {
    const seen: Array<{ op: string; arg: unknown; expression: string }> = [];
    const page = await zenPage({
      elements: [{ id: "one", tag: "button" }],
      onEvaluate: (op, _spec, arg, expression) => {
        seen.push({ op, arg, expression });
        return `ran ${op}`;
      },
    });
    const result = await page
      .locator("button")
      .evaluate((el, n) => `${el.tagName}:${n}`, 7);
    expect(result).toBe("ran evaluate");
    expect(seen[0]?.arg).toBe(7);
    expect(seen[0]?.expression).toContain("el.tagName");
  });

  test("locator evaluate awaits an async callback", async () => {
    const page = await zenPage({
      elements: [{ id: "one", tag: "button" }],
      onEvaluate: async () => "resolved value",
    });
    const result = await page
      .locator("button")
      .evaluate(async () => "resolved value");
    expect(result).toBe("resolved value");
  });

  test("isVisible is false for no match and strict for several", async () => {
    const page = await zenPage({
      elements: [
        { id: "a", tag: "button" },
        { id: "b", tag: "button", visible: false },
      ],
    });
    await expect(page.locator("button").isVisible()).rejects.toThrow(
      /[Ss]trict/,
    );
    await expect(page.locator("button").first().isVisible()).resolves.toBe(
      true,
    );
    await expect(page.locator(".missing").isVisible()).resolves.toBe(false);
  });
});

describe("ZenContext", () => {
  test("pages come from the client's contexts, newPage creates one", async () => {
    fake = startZenFake({
      contexts: [
        { context: "ctx-main", url: "https://example.com/index.html" },
        { context: "ctx-private", url: "https://example.com/secret.html" },
      ],
    });
    client = await BidiClient.connect(fake.url);
    const context = new ZenContext(client);
    const pages = await context.pages();
    expect(pages.map((p) => p.contextId)).toEqual(["ctx-main", "ctx-private"]);
    // Roots only: maxDepth 0 keeps iframes from looking like extra pages.
    expect(
      fake.calls.find((c) => c.method === "browsingContext.getTree")?.params
        ?.maxDepth,
    ).toBe(0);
    const created = await context.newPage();
    expect(created.contextId).toBe("ctx-3");
    expect(created.url()).toBe("about:blank");
  });

  test("close closes every top-level context and marks its pages closed", async () => {
    fake = startZenFake({
      contexts: [
        { context: "ctx-main", url: "https://example.com/index.html" },
        { context: "ctx-private", url: "https://example.com/secret.html" },
      ],
    });
    client = await BidiClient.connect(fake.url);
    const context = new ZenContext(client);
    const pages = await context.pages();
    await context.close();
    expect(
      fake.calls.filter((c) => c.method === "browsingContext.close").length,
    ).toBe(2);
    expect(pages.every((p) => p.isClosed())).toBe(true);
  });
});
