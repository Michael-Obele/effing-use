/**
 * Zen page adapter over the WebDriver BiDi client.
 *
 * `ZenPage` satisfies the engine's structural `EnginePage` interface (see
 * `engine-page.ts`) without a cast, so the engine can drive a Firefox-based
 * Zen window the same way it drives a Playwright page. `ZenContext` wraps the
 * BiDi session's browsing contexts, and `ZenLocator` resolves elements by
 * evaluating a self-contained query script inside the page.
 *
 * WHY THE LOCATOR LOOKS LIKE THIS
 * ------------------------------
 * BiDi cannot hand back a live DOM node across calls: `script.evaluate` replies
 * with a serialized remote value, not something a later call can act on. So
 * every locator operation is one page script that resolves the query and does
 * the work inside the page, returning only JSON-safe data (coordinates, text,
 * a JSON string for structured values). Strictness is checked by the adapter
 * before an action: one `count` round trip, then the action script, which also
 * re-checks so a page that changed in between cannot be acted on ambiguously.
 *
 * Every member the engine can call is implemented or throws an `Error` that
 * names it and says why. There is no silent no-op and no empty `catch`.
 */

import type { BidiClient } from "./bidi.js";
import type { EngineLocator, EnginePage } from "./engine-page.js";
// @ts-ignore -- text loader: the imported value is the file contents
import ZEN_LOCATOR_SCRIPT from "./zen-locator.js" with { type: "text" };

/** How a string or RegExp is matched against an element's text. */
interface TextPattern {
  text: string;
  regex: boolean;
  flags?: string;
  exact?: boolean;
}

/** The query a `ZenLocator` stands for. Narrowing is baked into the tree. */
type QuerySpec =
  | { kind: "css"; selector: string }
  | { kind: "text"; pattern: TextPattern }
  | { kind: "role"; role: string; name: TextPattern | null }
  | { kind: "placeholder"; pattern: TextPattern }
  | { kind: "or"; left: QuerySpec; right: QuerySpec }
  | { kind: "first"; base: QuerySpec }
  | { kind: "nth"; base: QuerySpec; index: number };

/** A point in viewport coordinates, as returned by click/hover scripts. */
interface Point {
  x: number;
  y: number;
}

/** Source and destination of a drag, in viewport coordinates. */
interface DragPoints {
  from: Point;
  to: Point;
}

/** One BiDi input action (key or pointer). */
interface InputAction {
  type: string;
  value?: string;
  x?: number;
  y?: number;
  button?: number;
  deltaX?: number;
  deltaY?: number;
  origin?: string;
}

/** A page script's optional extra inputs. */
interface ScriptOptions {
  arg?: unknown;
  fn?: string;
  target?: QuerySpec;
}

/** BiDi key values for named keys (WebDriver key codepoints). */
const SPECIAL_KEYS: Record<string, string> = {
  Enter: "\uE007",
  Tab: "\uE004",
  Escape: "\uE00C",
  Backspace: "\uE003",
  Delete: "\uE017",
  Insert: "\uE016",
  ArrowLeft: "\uE012",
  ArrowUp: "\uE013",
  ArrowRight: "\uE014",
  ArrowDown: "\uE015",
  Home: "\uE011",
  End: "\uE010",
  PageUp: "\uE00E",
  PageDown: "\uE00F",
  Shift: "\uE008",
  Control: "\uE009",
  Alt: "\uE00A",
  Meta: "\uE03D",
  Space: " ",
  F1: "\uE031",
  F2: "\uE032",
  F3: "\uE033",
  F4: "\uE034",
  F5: "\uE035",
  F6: "\uE036",
  F7: "\uE037",
  F8: "\uE038",
  F9: "\uE039",
  F10: "\uE03A",
  F11: "\uE03B",
  F12: "\uE03C",
};

/** Default `waitFor` timeout, ms (Playwright's default). */
const DEFAULT_WAIT_MS = 30_000;

/** Poll interval for `waitFor`, ms. */
const POLL_MS = 100;

/**
 * Locator scripts after which the page may have navigated. Their URL is
 * re-read so `url()` cannot serve a stale cache.
 */
const NAVIGATING_OPS = new Set([
  "fill",
  "select",
  "check",
  "uncheck",
  "evaluate",
  "evaluateAll",
]);

/** Turn a string/RegExp and an optional `exact` flag into a match pattern. */
function toPattern(value: string | RegExp, exact?: boolean): TextPattern {
  if (typeof value === "string") {
    return exact === undefined
      ? { text: value, regex: false }
      : { text: value, regex: false, exact };
  }
  return { text: value.source, regex: true, flags: value.flags };
}

/** Serialize a value into the page script. Throws when it cannot be embedded. */
function serialize(value: unknown): string {
  if (value === undefined) return "undefined";
  const json = JSON.stringify(value);
  if (json === undefined) {
    throw new Error(
      `ZenPage: cannot pass a ${typeof value} into the page; only JSON values and undefined are supported`,
    );
  }
  return json;
}

/** Parse a JSON string the page sent back, with a named failure. */
function parsePageJson<T>(value: unknown, what: string): T {
  if (typeof value !== "string") {
    throw new Error(
      `${what}: expected a JSON string from the page, got ${typeof value}`,
    );
  }
  return JSON.parse(value) as T;
}

/**
 * Race a lazily-started call against a timeout. The timeout is validated before
 * `work` runs, so an invalid timeout cannot leave a started promise unobserved.
 */
async function withTimeout<T>(
  work: () => Promise<T>,
  timeout: number | undefined,
  what: string,
): Promise<T> {
  if (timeout === undefined) return work();
  if (!Number.isFinite(timeout) || timeout < 0) {
    throw new Error(`${what}: invalid timeout ${timeout}`);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} timed out after ${timeout} ms`)),
      timeout,
    );
  });
  try {
    return await Promise.race([work(), expired]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Build the one page script an operation evaluates. */
function buildPageScript(
  op: string,
  spec: QuerySpec,
  options: ScriptOptions = {},
): string {
  const fn = options.fn === undefined ? "null" : `(${options.fn})`;
  const target =
    options.target === undefined ? "null" : JSON.stringify(options.target);
  // The script itself lives in zen-locator.js, which tsconfig.dom.json checks
  // with DOM types. This only passes the operation's values as JSON arguments.
  return `(async () => { ${ZEN_LOCATOR_SCRIPT}; return zenLocator(${JSON.stringify(op)}, ${JSON.stringify(spec)}, ${serialize(options.arg)}, ${target}, ${fn}); })()`;
}

/** Split a Playwright-style key ("Control+a", "Enter") into BiDi key values. */
function keySequence(key: string): { modifiers: string[]; key: string } {
  if (key === "+") return { modifiers: [], key: "+" };
  const parts = key.split("+");
  if (parts.length === 1) return { modifiers: [], key: namedKey(parts[0]) };
  const last = parts.pop() ?? "";
  return { modifiers: parts.map(namedKey), key: namedKey(last) };
}

/** The BiDi key value for a named key or single character. */
function namedKey(name: string): string {
  const direct = SPECIAL_KEYS[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(SPECIAL_KEYS)) {
    if (key.toLowerCase() === lower) return value;
  }
  if (name.length === 1) return name;
  throw new Error(`ZenPage.keyboard: unknown key "${name}"`);
}

/** A pointer sequence at a point: move, then the requested button presses. */
function pointerActions(
  from: Point,
  presses: number,
  button: number,
): InputAction[] {
  const actions: InputAction[] = [
    { type: "pointerMove", x: from.x, y: from.y, origin: "viewport" },
  ];
  for (let i = 0; i < presses; i++) {
    actions.push({ type: "pointerDown", button });
    actions.push({ type: "pointerUp", button });
  }
  return actions;
}

/** The button code BiDi expects for a Playwright button name. */
function buttonCode(button: "left" | "middle" | "right"): number {
  if (button === "middle") return 1;
  if (button === "right") return 2;
  return 0;
}

/** A browsing context node from `browsingContext.getTree`. */
interface BidiTreeNode {
  context: string;
  url?: string;
  children?: BidiTreeNode[];
}

/** The owning BiDi context, listing and creating pages over the session. */
export class ZenContext {
  readonly #client: BidiClient;
  readonly #pages = new Set<ZenPage>();

  /** Playwright tracing has no BiDi equivalent yet; both calls throw. */
  readonly tracing = {
    start: async (): Promise<void> => {
      throw new Error(
        "ZenContext.tracing.start(): tracing is not supported over BiDi",
      );
    },
    stop: async (): Promise<void> => {
      throw new Error(
        "ZenContext.tracing.stop(): tracing is not supported over BiDi",
      );
    },
  };

  constructor(client: BidiClient) {
    this.#client = client;
  }

  /** Every open top-level browsing context as a page, in tree order. */
  async pages(): Promise<ZenPage[]> {
    // maxDepth 0 asks for the roots only: child frames are not pages, and a
    // single window with an iframe must not look like several contexts.
    const tree = await this.#client.call<{ contexts?: BidiTreeNode[] }>(
      "browsingContext.getTree",
      { maxDepth: 0 },
    );
    return (tree.contexts ?? []).map((node) =>
      this.#adopt(node.context, node.url ?? ""),
    );
  }

  /** Open a new tab and return the page bound to it. */
  async newPage(): Promise<ZenPage> {
    const created = await this.#client.call<{ context?: unknown }>(
      "browsingContext.create",
      { type: "tab" },
    );
    if (typeof created.context !== "string" || created.context === "") {
      throw new Error(
        `ZenContext.newPage(): browsingContext.create returned no context id (${JSON.stringify(created)})`,
      );
    }
    const context = await this.#client.selectContext({
      context: created.context,
    });
    return this.#adopt(context.context, context.url);
  }

  /**
   * Close every top-level browsing context. Children close with their parent.
   * Failures are collected and rethrown, never swallowed; a page is marked
   * closed only when its context is really gone.
   */
  async close(): Promise<void> {
    const tree = await this.#client.call<{
      contexts?: Array<{ context: string }>;
    }>("browsingContext.getTree", { maxDepth: 0 });
    const top = tree.contexts ?? [];
    const failures: Error[] = [];
    for (const node of top) {
      try {
        await this.#client.call("browsingContext.close", {
          context: node.context,
        });
      } catch (error) {
        failures.push(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    }
    const remaining = await this.#client.call<{
      contexts?: BidiTreeNode[];
    }>("browsingContext.getTree");
    const alive = new Set<string>();
    const walk = (nodes: BidiTreeNode[]): void => {
      for (const node of nodes) {
        alive.add(node.context);
        if (node.children) walk(node.children);
      }
    };
    walk(remaining.contexts ?? []);
    for (const page of this.#pages) {
      if (!alive.has(page.contextId)) page.markClosed();
    }
    this.#pages.clear();
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `ZenContext.close(): ${failures.length} of ${top.length} browsing contexts failed to close`,
      );
    }
  }

  #adopt(contextId: string, url: string): ZenPage {
    const page = new ZenPage({
      client: this.#client,
      contextId,
      context: this,
      url,
    });
    this.#pages.add(page);
    return page;
  }
}

/** A locator that resolves its query inside the BiDi page. */
export class ZenLocator implements EngineLocator {
  readonly #page: ZenPage;
  readonly #spec: QuerySpec;

  constructor(page: ZenPage, spec: QuerySpec) {
    this.#page = page;
    this.#spec = spec;
  }

  /** The query behind this locator, for error messages and `or`. */
  get spec(): QuerySpec {
    return this.#spec;
  }

  async click(options?: {
    button?: "left" | "middle" | "right";
    timeout?: number;
  }): Promise<void> {
    const point = await this.#actPoint("click");
    await this.#page.mouse.click(point.x, point.y, {
      button: options?.button ?? "left",
      timeout: options?.timeout,
    });
  }

  async dblclick(options?: { timeout?: number }): Promise<void> {
    const point = await this.#actPoint("click");
    await this.#page.mouse.click(point.x, point.y, {
      clickCount: 2,
      timeout: options?.timeout,
    });
  }

  async fill(value: string, options?: { timeout?: number }): Promise<void> {
    await withTimeout(
      () => this.#page.runPageScript("fill", this.#spec, { arg: value }),
      options?.timeout,
      "ZenLocator.fill",
    );
  }

  /** Not part of `EngineLocator`: focus the element, then press the key. */
  async press(key: string, options?: { timeout?: number }): Promise<void> {
    await withTimeout(
      () => this.#page.runPageScript("press", this.#spec),
      options?.timeout,
      "ZenLocator.press",
    );
    await this.#page.keyboard.press(key);
  }

  async selectOption(
    value: string,
    options?: { timeout?: number },
  ): Promise<unknown> {
    await this.#strictCount();
    const raw = await withTimeout(
      () => this.#page.runPageScript("select", this.#spec, { arg: value }),
      options?.timeout,
      "ZenLocator.selectOption",
    );
    return parsePageJson<string[]>(raw, "ZenLocator.selectOption");
  }

  async check(options?: { timeout?: number }): Promise<void> {
    await withTimeout(
      () => this.#page.runPageScript("check", this.#spec),
      options?.timeout,
      "ZenLocator.check",
    );
  }

  async uncheck(options?: { timeout?: number }): Promise<void> {
    await withTimeout(
      () => this.#page.runPageScript("uncheck", this.#spec),
      options?.timeout,
      "ZenLocator.uncheck",
    );
  }

  async hover(options?: { timeout?: number }): Promise<void> {
    const point = await this.#actPoint("hover");
    await this.#page.mouse.move(point.x, point.y, options?.timeout);
  }

  async dragTo(
    target: EngineLocator,
    options?: { timeout?: number },
  ): Promise<void> {
    if (!(target instanceof ZenLocator)) {
      throw new Error(
        "ZenLocator.dragTo(): the target must be a ZenLocator from the same page",
      );
    }
    if (target.#page !== this.#page) {
      throw new Error(
        "ZenLocator.dragTo(): both locators must belong to the same ZenPage",
      );
    }
    await this.#strictCount();
    const raw = await withTimeout(
      () =>
        this.#page.runPageScript("drag", this.#spec, {
          target: target.#spec,
        }),
      options?.timeout,
      "ZenLocator.dragTo",
    );
    const points = parsePageJson<DragPoints>(raw, "ZenLocator.dragTo");
    await this.#page.mouse.drag(points.from, points.to, options?.timeout);
  }

  async scrollIntoViewIfNeeded(options?: { timeout?: number }): Promise<void> {
    await withTimeout(
      () => this.#page.runPageScript("scroll", this.#spec),
      options?.timeout,
      "ZenLocator.scrollIntoViewIfNeeded",
    );
  }

  async waitFor(options?: { timeout?: number }): Promise<void> {
    const timeout = options?.timeout ?? DEFAULT_WAIT_MS;
    const deadline = Date.now() + timeout;
    for (;;) {
      const state = parsePageJson<{ count: number; visible: boolean }>(
        await this.#page.runPageScript("wait", this.#spec),
        "ZenLocator.waitFor",
      );
      if (state.count > 1) {
        throw new Error(
          `ZenLocator.waitFor(): strict mode violation: ${JSON.stringify(this.#spec)} resolved to ${state.count} elements`,
        );
      }
      if (state.count === 1 && state.visible) return;
      if (Date.now() >= deadline) {
        throw new Error(
          `ZenLocator.waitFor(): ${JSON.stringify(this.#spec)} did not become visible within ${timeout} ms`,
        );
      }
      await this.#page.waitForTimeout(POLL_MS);
    }
  }

  nth(index: number): EngineLocator {
    if (!Number.isInteger(index)) {
      throw new Error(
        `ZenLocator.nth(): index must be an integer, got ${index}`,
      );
    }
    return new ZenLocator(this.#page, {
      kind: "nth",
      base: this.#spec,
      index,
    });
  }

  first(): EngineLocator {
    return new ZenLocator(this.#page, { kind: "first", base: this.#spec });
  }

  or(other: EngineLocator): EngineLocator {
    if (!(other instanceof ZenLocator)) {
      throw new Error(
        "ZenLocator.or(): cannot combine with a locator from another implementation",
      );
    }
    if (other.#page !== this.#page) {
      throw new Error(
        "ZenLocator.or(): both locators must belong to the same ZenPage",
      );
    }
    return new ZenLocator(this.#page, {
      kind: "or",
      left: this.#spec,
      right: other.#spec,
    });
  }

  async count(): Promise<number> {
    return this.#page.runPageScript<number>("count", this.#spec);
  }

  async isVisible(): Promise<boolean> {
    const value = await this.#page.runPageScript<boolean>(
      "visible",
      this.#spec,
    );
    return value === true;
  }

  /** Not part of `EngineLocator`; the engine reads text through evaluate. */
  async textContent(): Promise<string> {
    const value = await this.#page.runPageScript("text", this.#spec);
    if (typeof value !== "string") {
      throw new Error(
        `ZenLocator.textContent(): expected a string, got ${typeof value}`,
      );
    }
    return value;
  }

  evaluate<R>(fn: (el: Element) => R): Promise<R>;
  evaluate<R, A>(fn: (el: Element, arg: A) => R, arg: A): Promise<R>;
  async evaluate<R, A>(fn: (el: Element, arg?: A) => R, arg?: A): Promise<R> {
    await this.#strictCount();
    const raw = await this.#page.runPageScript("evaluate", this.#spec, {
      fn: fn.toString(),
      arg,
    });
    const result = parsePageJson<{ present: boolean; value?: R }>(
      raw,
      "ZenLocator.evaluate",
    );
    return result.present ? (result.value as R) : (undefined as R);
  }

  async evaluateAll<R>(
    fn: (els: Element[], arg: string) => R,
    arg: string,
  ): Promise<R> {
    const raw = await this.#page.runPageScript("evaluateAll", this.#spec, {
      fn: fn.toString(),
      arg,
    });
    const result = parsePageJson<{ present: boolean; value?: R }>(
      raw,
      "ZenLocator.evaluateAll",
    );
    return result.present ? (result.value as R) : (undefined as R);
  }

  /** Resolve strictly, then read the element's viewport centre. */
  async #actPoint(op: "click" | "hover"): Promise<Point> {
    await this.#strictCount();
    const value = await this.#page.runPageScript(op, this.#spec);
    return parsePageJson<Point>(value, `ZenLocator.${op}`);
  }

  async #strictCount(): Promise<void> {
    const count = await this.count();
    if (count === 0) {
      throw new Error(
        `ZenLocator: No element matches ${JSON.stringify(this.#spec)}`,
      );
    }
    if (count > 1) {
      throw new Error(
        `ZenLocator: strict mode violation: ${JSON.stringify(this.#spec)} resolved to ${count} elements; use first() or nth() to narrow`,
      );
    }
  }
}

/** A BiDi remote value, as `script.evaluate` serializes a result. */
interface RemoteValue {
  type?: string;
  value?: unknown;
}

/**
 * Turn a BiDi remote value into a plain JS value.
 *
 * BiDi serializes every nested value with its type: an array of pairs arrives
 * as `{type:"array", value:[{type:"array", value:[…]}, …]}`, not the array the
 * page returned. The engine expects what Playwright's `evaluate` would give it,
 * so the adapter has to unwrap the tree. Unsupported types fall back to the
 * payload the protocol sent rather than inventing a shape.
 */
function fromRemote(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  const remote = value as RemoteValue;
  switch (remote.type) {
    case "undefined":
      return undefined;
    case "null":
      return null;
    case "array":
      return ((remote.value ?? []) as unknown[]).map(fromRemote);
    case "object":
      return Object.fromEntries(
        ((remote.value ?? []) as Array<[string, unknown]>).map(
          ([key, item]) => [key, fromRemote(item)],
        ),
      );
    case "map":
      return new Map(
        ((remote.value ?? []) as Array<[unknown, unknown]>).map(
          ([key, item]) => [fromRemote(key), fromRemote(item)],
        ),
      );
    case "set":
      return new Set(((remote.value ?? []) as unknown[]).map(fromRemote));
    case "date":
      return new Date(String(remote.value));
    default:
      return remote.value !== undefined ? remote.value : remote;
  }
}

/** The Zen page: one browsing context, driven over BiDi. */
export class ZenPage implements EnginePage {
  readonly #client: BidiClient;
  readonly #contextId: string;
  readonly #context: ZenContext;
  #url: string | null;
  #closed = false;
  #closePromise: Promise<void> | null = null;

  /**
   * `url` primes the synchronous `url()` cache: BiDi can only read the URL
   * asynchronously, and `EnginePage.url()` is synchronous. `context` is the
   * owning `ZenContext`; a page constructed alone gets its own wrapper.
   */
  constructor(options: {
    client: BidiClient;
    contextId: string;
    context?: ZenContext;
    url?: string;
  }) {
    this.#client = options.client;
    this.#contextId = options.contextId;
    this.#context = options.context ?? new ZenContext(options.client);
    this.#url = options.url ?? null;
  }

  /** The browsing context this page is bound to. */
  get contextId(): string {
    return this.#contextId;
  }

  readonly keyboard = {
    type: (text: string, options?: { delay?: number }): Promise<void> =>
      this.#type(text, options),
    press: (key: string): Promise<void> => this.#press(key),
  };

  readonly mouse = {
    wheel: (deltaX: number, deltaY: number): Promise<void> =>
      this.#wheel(deltaX, deltaY),
    click: (
      x: number,
      y: number,
      options?: {
        button?: "left" | "middle" | "right";
        clickCount?: number;
        timeout?: number;
      },
    ): Promise<void> => this.#click(x, y, options),
    move: (x: number, y: number, timeout?: number): Promise<void> =>
      this.#move(x, y, timeout),
    drag: (from: Point, to: Point, timeout?: number): Promise<void> =>
      this.#drag(from, to, timeout),
  };

  /**
   * The current URL, from a cache that is refreshed after every operation that
   * could navigate. `EnginePage.url()` is synchronous while BiDi reads are
   * not, so the value cannot be re-read here; it is primed at construction
   * (from `ZenContext`), updated by navigation, and re-synced after actions.
   * Throws, naming itself, when the URL is unknown or the page is closed. The
   * value can still be stale between an external navigation and the next
   * operation that re-syncs it; it is never returned as an unknown value.
   */
  url(): string {
    if (this.#closed) {
      throw new Error("ZenPage.url(): the page is closed");
    }
    if (this.#url === null) {
      throw new Error(
        "ZenPage.url(): the URL is not known yet. BiDi has no synchronous URL read; construct the page with a url or navigate first.",
      );
    }
    return this.#url;
  }

  async title(): Promise<string> {
    this.#ensureOpen("title");
    const value = await this.#client.evaluate(
      this.#contextId,
      "document.title",
    );
    if (typeof value !== "string") {
      throw new Error(
        `ZenPage.title(): document.title returned ${typeof value}, expected a string`,
      );
    }
    return value;
  }

  async goto(
    url: string,
    options?: { waitUntil?: "domcontentloaded"; timeout?: number },
  ): Promise<unknown> {
    this.#ensureOpen("goto");
    // BiDi's navigate waits for "complete", which is stronger than the only
    // waitUntil the engine asks for ("domcontentloaded").
    if (
      options?.waitUntil !== undefined &&
      options.waitUntil !== "domcontentloaded"
    ) {
      throw new Error(
        `ZenPage.goto(): unsupported waitUntil "${options.waitUntil}"`,
      );
    }
    const result = await withTimeout(
      () => this.#client.navigate(this.#contextId, url),
      options?.timeout,
      `ZenPage.goto(${url})`,
    );
    this.#setUrl(result.url);
    return result;
  }

  async goBack(options?: {
    waitUntil?: "domcontentloaded";
    timeout?: number;
  }): Promise<unknown> {
    return this.#traverse(-1, options);
  }

  async goForward(options?: {
    waitUntil?: "domcontentloaded";
    timeout?: number;
  }): Promise<unknown> {
    return this.#traverse(1, options);
  }

  async reload(options?: {
    waitUntil?: "domcontentloaded";
    timeout?: number;
  }): Promise<unknown> {
    this.#ensureOpen("reload");
    const current = await this.#syncUrl();
    return this.goto(current, options);
  }

  async waitForTimeout(ms: number): Promise<void> {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new Error(`ZenPage.waitForTimeout(): invalid delay ${ms}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Wait until `document.readyState` reaches the requested state. No argument
   * means "load" (Playwright's default): `complete`. `domcontentloaded` is
   * satisfied by `interactive` or later. `networkidle` has no BiDi signal and
   * throws, naming the member.
   */
  async waitForLoadState(
    state?: "load" | "domcontentloaded" | "networkidle",
    options?: { timeout?: number },
  ): Promise<void> {
    this.#ensureOpen("waitForLoadState");
    if (state === "networkidle") {
      throw new Error(
        `ZenPage.waitForLoadState("networkidle"): BiDi has no network-idle signal`,
      );
    }
    const target = state === "domcontentloaded" ? "interactive" : "complete";
    const timeout = options?.timeout ?? DEFAULT_WAIT_MS;
    if (!Number.isFinite(timeout) || timeout < 0) {
      throw new Error(`ZenPage.waitForLoadState(): invalid timeout ${timeout}`);
    }
    const deadline = Date.now() + timeout;
    for (;;) {
      const ready = await this.#client.evaluate(
        this.#contextId,
        "document.readyState",
      );
      if (typeof ready !== "string") {
        throw new Error(
          `ZenPage.waitForLoadState(): document.readyState returned ${typeof ready}, expected a string`,
        );
      }
      if (
        ready === target ||
        (target === "interactive" && ready === "complete")
      ) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `ZenPage.waitForLoadState("${state ?? "load"}"): document.readyState was "${ready}" after ${timeout} ms`,
        );
      }
      await this.waitForTimeout(POLL_MS);
    }
  }

  evaluate<R>(fn: () => R): Promise<R>;
  evaluate<R, A>(fn: (arg: A) => R, arg: A): Promise<R>;
  evaluate<R>(expression: string, arg?: unknown): Promise<R>;
  async evaluate<R, A>(
    fnOrExpression: (() => R) | ((arg: A) => R) | string,
    arg?: A,
  ): Promise<R> {
    this.#ensureOpen("evaluate");
    let expression: string;
    if (typeof fnOrExpression === "function") {
      const callArg = arguments.length > 1 ? serialize(arg) : "";
      expression = `(${fnOrExpression.toString()})(${callArg})`;
    } else {
      if (arg !== undefined) {
        throw new Error(
          "ZenPage.evaluate(): an argument with a string expression is not supported; pass a function instead",
        );
      }
      expression = fnOrExpression;
    }
    const reply = await this.#client.call<{ result?: unknown }>(
      "script.evaluate",
      {
        expression,
        target: { context: this.#contextId },
        awaitPromise: true,
      },
    );
    const value = fromRemote(reply.result);
    // Arbitrary code can navigate; re-read so url() is not stale afterwards.
    await this.#syncUrl();
    // BiDi values are untyped by nature; the caller's R is the only type
    // information available and the interface promises it.
    return value as R;
  }

  locator(selector: string): ZenLocator {
    return new ZenLocator(this, { kind: "css", selector });
  }

  getByText(text: string | RegExp): ZenLocator {
    return new ZenLocator(this, { kind: "text", pattern: toPattern(text) });
  }

  getByRole(
    role: string,
    options?: { name?: string | RegExp; exact?: boolean },
  ): ZenLocator {
    return new ZenLocator(this, {
      kind: "role",
      role,
      name:
        options?.name === undefined
          ? null
          : toPattern(options.name, options.exact),
    });
  }

  getByPlaceholder(text: string | RegExp): ZenLocator {
    return new ZenLocator(this, {
      kind: "placeholder",
      pattern: toPattern(text),
    });
  }

  async content(): Promise<string> {
    this.#ensureOpen("content");
    const value = await this.#client.evaluate(
      this.#contextId,
      "document.documentElement.outerHTML",
    );
    if (typeof value !== "string") {
      throw new Error(
        `ZenPage.content(): expected a string of HTML, got ${typeof value}`,
      );
    }
    return value;
  }

  once(
    event: "dialog",
    listener: (dialog: {
      accept(promptText?: string): Promise<void>;
      dismiss(): Promise<void>;
    }) => void,
  ): void {
    if (typeof listener !== "function") {
      throw new TypeError("ZenPage.once(): listener must be a function");
    }
    throw new Error(
      `ZenPage.once("${event}"): dialog events are not supported yet; BidiClient does not subscribe to BiDi events, so the listener could never fire.`,
    );
  }

  async pdf(options?: { path?: string }): Promise<unknown> {
    this.#ensureOpen("pdf");
    const reply = await this.#client.call<{ data?: unknown }>(
      "browsingContext.print",
      { context: this.#contextId },
    );
    if (typeof reply.data !== "string") {
      throw new Error(
        "ZenPage.pdf(): browsingContext.print returned no base64 data",
      );
    }
    const bytes = Buffer.from(reply.data, "base64");
    if (options?.path !== undefined) {
      await Bun.write(options.path, bytes);
      return { path: options.path };
    }
    return bytes;
  }

  async screenshot(options?: {
    path?: string;
    fullPage?: boolean;
  }): Promise<unknown> {
    this.#ensureOpen("screenshot");
    if (options?.fullPage) {
      throw new Error(
        "ZenPage.screenshot(): fullPage is not supported over BiDi; captureScreenshot returns the viewport only",
      );
    }
    const bytes = await this.#client.screenshot(this.#contextId);
    if (options?.path !== undefined) {
      await Bun.write(options.path, bytes);
    }
    return bytes;
  }

  async setViewportSize(size: {
    width: number;
    height: number;
  }): Promise<void> {
    this.#ensureOpen("setViewportSize");
    if (
      !Number.isFinite(size.width) ||
      !Number.isFinite(size.height) ||
      size.width <= 0 ||
      size.height <= 0
    ) {
      throw new Error(
        `ZenPage.setViewportSize(): invalid size ${size.width}x${size.height}`,
      );
    }
    await this.#client.call("browsingContext.setViewport", {
      context: this.#contextId,
      viewport: { width: size.width, height: size.height },
    });
  }

  async setInputFiles(
    selector: string,
    files: string[],
    options?: { timeout?: number },
  ): Promise<void> {
    this.#ensureOpen("setInputFiles");
    if (files.length === 0) {
      throw new Error("ZenPage.setInputFiles(): no files were given");
    }
    await withTimeout(
      async () => {
        const reply = await this.#client.call<{
          result?: { sharedId?: unknown };
        }>("script.evaluate", {
          expression: buildPageScript("elementRef", {
            kind: "css",
            selector,
          }),
          target: { context: this.#contextId },
          awaitPromise: true,
        });
        const sharedId = reply.result?.sharedId;
        if (typeof sharedId !== "string" || sharedId === "") {
          throw new Error(
            "ZenPage.setInputFiles(): script.evaluate returned no element reference",
          );
        }
        await this.#client.call("input.setFiles", {
          context: this.#contextId,
          element: { sharedId },
          files: [...files],
        });
        await this.#syncUrl();
      },
      options?.timeout,
      "ZenPage.setInputFiles",
    );
  }

  async bringToFront(): Promise<void> {
    this.#ensureOpen("bringToFront");
    await this.#client.call("browsingContext.activate", {
      context: this.#contextId,
    });
  }

  context(): ZenContext {
    return this.#context;
  }

  /** BiDi has no per-page close in `EnginePage`; the engine checks this. */
  isClosed(): boolean {
    return this.#closed;
  }

  /**
   * Close this browsing context once. Concurrent and repeated calls share the
   * in-flight promise, so exactly one `browsingContext.close` is sent. A
   * failed close propagates and clears the cache so a retry can send again.
   */
  close(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#closePromise === null) {
      this.#closePromise = this.#client
        .call("browsingContext.close", { context: this.#contextId })
        .then(() => {
          this.#closed = true;
        })
        .catch((error: unknown) => {
          this.#closePromise = null;
          throw error;
        });
    }
    return this.#closePromise;
  }

  /** @internal ZenContext marks its pages closed when it closes contexts. */
  markClosed(): void {
    this.#closed = true;
  }

  /**
   * @internal Evaluate one locator script. Public because `ZenLocator` is a
   * separate class; not part of `EnginePage`.
   */
  async runPageScript<T>(
    op: string,
    spec: QuerySpec,
    options: ScriptOptions = {},
  ): Promise<T> {
    this.#ensureOpen(`locator.${op}`);
    const value = await this.#client.evaluate(
      this.#contextId,
      buildPageScript(op, spec, options),
    );
    if (NAVIGATING_OPS.has(op)) await this.#syncUrl();
    return value as T;
  }

  #ensureOpen(member: string): void {
    if (this.#closed) {
      throw new Error(`ZenPage.${member}(): the page is closed`);
    }
  }

  #setUrl(url: string): void {
    this.#url = url;
  }

  /** Re-read the URL from the page, so `url()` cannot serve a stale cache. */
  async #syncUrl(): Promise<string> {
    const value = await this.#client.evaluate(this.#contextId, "location.href");
    if (typeof value !== "string") {
      throw new Error(
        `ZenPage: location.href returned ${typeof value}, expected a string`,
      );
    }
    this.#setUrl(value);
    return value;
  }

  async #traverse(
    delta: number,
    options?: { waitUntil?: "domcontentloaded"; timeout?: number },
  ): Promise<unknown> {
    this.#ensureOpen(delta < 0 ? "goBack" : "goForward");
    if (
      options?.waitUntil !== undefined &&
      options.waitUntil !== "domcontentloaded"
    ) {
      throw new Error(
        `ZenPage.${delta < 0 ? "goBack" : "goForward"}(): unsupported waitUntil "${options.waitUntil}"`,
      );
    }
    const result = await withTimeout(
      () =>
        this.#client.call("browsingContext.traverseHistory", {
          context: this.#contextId,
          delta,
        }),
      options?.timeout,
      delta < 0 ? "ZenPage.goBack" : "ZenPage.goForward",
    );
    await this.#syncUrl();
    return result;
  }

  async #press(key: string): Promise<void> {
    this.#ensureOpen("keyboard.press");
    const sequence = keySequence(key);
    const actions: InputAction[] = [];
    for (const modifier of sequence.modifiers) {
      actions.push({ type: "keyDown", value: modifier });
    }
    actions.push({ type: "keyDown", value: sequence.key });
    actions.push({ type: "keyUp", value: sequence.key });
    for (const modifier of [...sequence.modifiers].reverse()) {
      actions.push({ type: "keyUp", value: modifier });
    }
    await this.#performKeyActions(actions);
  }

  async #type(text: string, options?: { delay?: number }): Promise<void> {
    this.#ensureOpen("keyboard.type");
    const delay = options?.delay ?? 0;
    if (!Number.isFinite(delay) || delay < 0) {
      throw new Error(`ZenPage.keyboard.type(): invalid delay ${delay}`);
    }
    if (delay > 0) {
      for (const char of text) {
        await this.#press(char === "\n" ? "Enter" : char);
        await this.waitForTimeout(delay);
      }
      return;
    }
    const actions: InputAction[] = [];
    for (const char of text) {
      const value = char === "\n" ? SPECIAL_KEYS.Enter : char;
      actions.push({ type: "keyDown", value });
      actions.push({ type: "keyUp", value });
    }
    if (actions.length > 0) await this.#performKeyActions(actions);
  }

  async #performKeyActions(actions: InputAction[]): Promise<void> {
    await this.#client.call("input.performActions", {
      context: this.#contextId,
      actions: [{ type: "key", id: "keyboard", actions }],
    });
    await this.#syncUrl();
  }

  async #wheel(deltaX: number, deltaY: number): Promise<void> {
    this.#ensureOpen("mouse.wheel");
    await this.#client.call("input.performActions", {
      context: this.#contextId,
      actions: [
        {
          type: "wheel",
          id: "wheel",
          actions: [
            {
              type: "scroll",
              x: 0,
              y: 0,
              deltaX,
              deltaY,
              origin: "viewport",
            },
          ],
        },
      ],
    });
  }

  async #click(
    x: number,
    y: number,
    options?: {
      button?: "left" | "middle" | "right";
      clickCount?: number;
      timeout?: number;
    },
  ): Promise<void> {
    this.#ensureOpen("mouse.click");
    const clickCount = options?.clickCount ?? 1;
    if (!Number.isInteger(clickCount) || clickCount < 1) {
      throw new Error(
        `ZenPage.mouse.click(): invalid clickCount ${clickCount}`,
      );
    }
    await this.#performPointer(
      pointerActions(
        { x, y },
        clickCount,
        buttonCode(options?.button ?? "left"),
      ),
      options?.timeout,
      "ZenPage.mouse.click",
    );
    await this.#syncUrl();
  }

  async #move(x: number, y: number, timeout?: number): Promise<void> {
    this.#ensureOpen("mouse.move");
    await this.#performPointer(
      [{ type: "pointerMove", x, y, origin: "viewport" }],
      timeout,
      "ZenPage.mouse.move",
    );
  }

  async #drag(from: Point, to: Point, timeout?: number): Promise<void> {
    this.#ensureOpen("mouse.drag");
    await this.#performPointer(
      [
        { type: "pointerMove", x: from.x, y: from.y, origin: "viewport" },
        { type: "pointerDown", button: 0 },
        { type: "pointerMove", x: to.x, y: to.y, origin: "viewport" },
        { type: "pointerUp", button: 0 },
      ],
      timeout,
      "ZenPage.mouse.drag",
    );
    await this.#syncUrl();
  }

  async #performPointer(
    actions: InputAction[],
    timeout: number | undefined,
    what: string,
  ): Promise<void> {
    await withTimeout(
      () =>
        this.#client.call("input.performActions", {
          context: this.#contextId,
          actions: [
            {
              type: "pointer",
              id: "mouse",
              parameters: { pointerType: "mouse" },
              actions,
            },
          ],
        }),
      timeout,
      what,
    );
  }
}
