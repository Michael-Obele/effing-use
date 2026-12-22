import {
  chromium,
  type Browser,
  type BrowserContext,
  type ConsoleMessage,
  type Page,
  type Request,
  type Response,
} from "playwright";
import type { Config } from "../config.js";
import type { EnginePage } from "./engine-page.js";
import { BidiClient, type BidiContext } from "./bidi.js";
import { ZenPage } from "./zen-page.js";
import { appendEvent, clearJournalState, flushJournal } from "./journal.js";
import { attach, detach, detachAll } from "./attach.js";
import { EngineError } from "./refs.js";
import {
  clearSessionTabs,
  closeAgentTabs,
  currentPage,
  listTabs,
  newTab,
  reconcileTabs,
  setCurrentTab,
  watchContext,
} from "./tabs.js";

/**
 * Schema text shared by the three tools' `window` parameter, so the lanes'
 * semantics cannot drift between act, observe and extract.
 */
export const WINDOW_PARAM_DESCRIPTION =
  "Window/tab: Zen exact context id or URL prefix; Chrome attach exact page URL or prefix (no numeric ids); rejected in launch mode; becomes current.";

type ConsoleEntry = {
  type: string;
  text: string;
  at: string;
  url?: string;
  line?: number;
  column?: number;
};

type NetworkEntry = {
  method: string;
  url: string;
  status: number;
  at: string;
  requestId?: string;
  resourceType?: string;
  ok?: boolean;
  durationMs?: number;
};

// Playwright 1.63 has no public request id. A per-process WeakMap gives the
// response and requestfailed listeners the same stable id for one Request
// object, so the journal can correlate them without fabricating a protocol id.
const requestIds = new WeakMap<Request, string>();
let requestCounter = 0;

function requestIdFor(req: Request): string {
  let id = requestIds.get(req);
  if (!id) {
    requestCounter += 1;
    id = `req-${requestCounter}`;
    requestIds.set(req, id);
  }
  return id;
}

let browser: Browser | null = null;
let browserLastUsed = Date.now();
let browserStartedAt: number | null = null;
let reaperStarted = false;
/** Last use per attached session (attach mode keeps no SessionEntry). */
const attachLastUsed = new Map<string, number>();

interface SessionEntry {
  context: BrowserContext;
  page: Page;
  consoleLogs: ConsoleEntry[];
  networkLogs: NetworkEntry[];
  mustObserve: boolean;
  lastUsed: number;
  createdAt: number;
  calls: number;
}

const sessions = new Map<string, SessionEntry>();

/**
 * Zen sessions are tracked apart from `sessions`: a Zen window is a BiDi
 * browsing context, not a Playwright `BrowserContext` + `Page`, and pretending
 * otherwise would mean faking objects the rest of the code calls methods on.
 */
interface ZenSessionEntry {
  client: BidiClient;
  /** The page the session currently drives. */
  page: ZenPage;
  /** The BiDi context id behind `page`. */
  currentContextId: string;
  /** Context ids this server created; only these may ever be closed. */
  createdContexts: Set<string>;
  /**
   * Context ids from the most recent list call, in order. A numeric tab target
   * indexes this list, never a fresh getTree order.
   */
  lastListedContextIds: string[];
  lastUsed: number;
}

const zenSessions = new Map<string, ZenSessionEntry>();

/** A named error for engine members the Zen lane cannot provide. */
function zenUnsupported(member: string, why: string): Error {
  const error = new Error(`${member}(): ${why}`);
  error.name = "ZenUnsupportedError";
  return error;
}

/**
 * The context to drive. `BidiClient.contexts()` flattens the tree, so it would
 * count an iframe as another window and could bind to a child context; this
 * asks for the `getTree` roots (`maxDepth: 0`) only.
 */
async function topLevelContexts(client: BidiClient): Promise<BidiContext[]> {
  const tree = await client.call<{ contexts?: BidiContext[] }>(
    "browsingContext.getTree",
    { maxDepth: 0 },
  );
  return tree.contexts ?? [];
}

/** Render contexts for an error message. */
function describeContexts(contexts: BidiContext[]): string {
  if (contexts.length === 0) return "no top-level browsing contexts are open";
  return contexts.map((c) => `${c.context} (${c.url})`).join(", ");
}

/**
 * Pick the one top-level context to drive. An explicit id must name a root, so
 * a child/iframe id is refused. Without one, a private window looks like any
 * other context, so several matches are an error that lists them; the first is
 * never assumed.
 */
async function selectZenContext(
  client: BidiClient,
  wanted?: string,
): Promise<BidiContext> {
  const contexts = await topLevelContexts(client);
  if (wanted !== undefined) {
    const hit = contexts.find((c) => c.context === wanted);
    if (!hit) {
      throw new Error(
        `EFFING_ATTACH=zen: no top-level browsing context with id "${wanted}". Open: ${describeContexts(contexts)}.`,
      );
    }
    return hit;
  }
  if (contexts.length === 1) return contexts[0];
  if (contexts.length === 0) {
    throw new Error(
      "EFFING_ATTACH=zen: no top-level browsing contexts are open. Open a Zen window, or set EFFING_ZEN_CONTEXT to the id to drive.",
    );
  }
  throw new Error(
    `EFFING_ATTACH=zen: ${contexts.length} top-level browsing contexts are open: ${describeContexts(contexts)}. Set EFFING_ZEN_CONTEXT to the id of the one to drive; refusing to guess.`,
  );
}

/**
 * Whether a tracked context is still a root of the BiDi tree. A window the
 * user closed outside the server must not be handed back as a live page. An
 * unreadable session is treated as gone for the same reason: reconnecting is
 * the only way to drive it.
 */
async function zenContextStillOpen(
  client: BidiClient,
  contextId: string,
): Promise<boolean> {
  try {
    const contexts = await topLevelContexts(client);
    return contexts.some((c) => c.context === contextId);
  } catch {
    return false;
  }
}

/**
 * Resolve an explicit `window` on the Zen lane: an exact BiDi context id
 * first, then a URL prefix over top-level contexts. Zero and several matches
 * are errors that list what is open; an index is never chosen.
 */
function resolveZenWindow(
  contexts: BidiContext[],
  window: string,
): BidiContext {
  const exact = contexts.find((c) => c.context === window);
  if (exact) return exact;
  const hits = contexts.filter((c) => c.url.startsWith(window));
  if (hits.length === 1) return hits[0];
  if (hits.length === 0) {
    throw new EngineError(
      "E_BAD_INPUT",
      `EFFING_ATTACH=zen: no top-level browsing context matches window "${window}". Open: ${describeContexts(contexts)}.`,
      "Pass an exact BiDi context id or a URL prefix. Observe kind=tabs lists the open contexts.",
    );
  }
  throw new EngineError(
    "E_BAD_INPUT",
    `EFFING_ATTACH=zen: ${hits.length} top-level browsing contexts match window "${window}": ${describeContexts(hits)}. Pass the exact context id.`,
    "Pass the exact context id.",
  );
}

/**
 * Resolve an explicit `window` on the Chrome attach lane: exact page URL
 * first, then a URL prefix over the attached context's pages. A numeric value
 * is not a window id (the relay does not expose `windowId`), and the error
 * says so instead of pretending.
 */
export function resolveAttachedPage<
  T extends { isClosed(): boolean; url(): string },
>(window: string, pages: T[]): T {
  const open = pages.filter((p) => !p.isClosed());
  const urls = open.map((p) => p.url());
  const numericNote = /^\d+$/.test(window)
    ? " Numeric values are not window ids: windowId is not exposed on this side of the relay yet; pass a URL or URL prefix."
    : "";
  const exact = open.filter((p) => p.url() === window);
  const hits =
    exact.length > 0 ? exact : open.filter((p) => p.url().startsWith(window));
  if (hits.length === 0) {
    throw new EngineError(
      "E_BAD_INPUT",
      `No attached page matches window "${window}". Open pages: ${urls.join(", ") || "(none)"}.${numericNote}`,
      "Pass a URL or URL prefix of a page in the attached browser, or omit window.",
    );
  }
  if (hits.length > 1) {
    throw new EngineError(
      "E_BAD_INPUT",
      `${hits.length} attached pages match window "${window}": ${hits
        .map((p) => p.url())
        .join(", ")}.${numericNote}`,
      "Pass a longer URL prefix or the exact URL.",
    );
  }
  return hits[0];
}

// ---------------------------------------------------------------- Zen tabs

export type ZenTabDetail = {
  index: number;
  contextId: string;
  url: string;
  owner: "agent" | "user";
  access: "control";
  keepOpen: boolean;
  current: boolean;
};

export type ZenTabState = {
  tabs: string[];
  /** Index of the current context in `tabs`, or -1 if it is not open. */
  current: number;
  details: ZenTabDetail[];
};

/** The tracked Zen session, or a named error when nothing is attached yet. */
function zenEntry(sessionId: string): ZenSessionEntry {
  const entry = zenSessions.get(sessionId);
  if (!entry) {
    throw new EngineError(
      "E_NO_PAGE",
      `No Zen session "${sessionId}".`,
      "Call browser_observe kind=tabs first; the session attaches on the first call.",
    );
  }
  return entry;
}

/** Render the top-level contexts, marking the current and agent-created ones. */
function zenTabState(
  contexts: BidiContext[],
  entry: ZenSessionEntry,
): ZenTabState {
  const details: ZenTabDetail[] = contexts.map((c, index) => ({
    index,
    contextId: c.context,
    url: c.url,
    owner: entry.createdContexts.has(c.context) ? "agent" : "user",
    access: "control",
    keepOpen: false,
    current: c.context === entry.currentContextId,
  }));
  return {
    tabs: contexts.map((c) => c.url),
    current: details.findIndex((d) => d.current),
    details,
  };
}

/** Bind the session to `context`, reusing the page when it is already current. */
function zenSwitch(entry: ZenSessionEntry, context: BidiContext): ZenPage {
  const page =
    entry.currentContextId === context.context && !entry.page.isClosed()
      ? entry.page
      : new ZenPage({
          client: entry.client,
          contextId: context.context,
          url: context.url,
        });
  entry.page = page;
  entry.currentContextId = context.context;
  return page;
}

/**
 * Resolve a tab target. A numeric value (or numeric string) indexes the most
 * recent list call, never a fresh getTree order; any other string is an exact
 * context id. Missing, stale and out-of-range targets all list what is open.
 */
function zenResolveTarget(
  entry: ZenSessionEntry,
  contexts: BidiContext[],
  target: string | number | undefined,
  what: string,
): BidiContext {
  if (target === undefined || target === "") {
    throw new EngineError(
      "E_BAD_INPUT",
      `${what} needs a tab index or context id on the Zen lane.`,
      "Call browser_observe kind=tabs, then pass an index from that list or a context id.",
    );
  }
  const asIndex =
    typeof target === "number"
      ? target
      : /^\d+$/.test(target)
        ? Number(target)
        : null;
  if (asIndex !== null) {
    if (entry.lastListedContextIds.length === 0) {
      throw new EngineError(
        "E_BAD_INPUT",
        `No tab list yet for index ${asIndex}.`,
        "Call browser_observe kind=tabs first; an index maps to that most recent list.",
      );
    }
    const id = entry.lastListedContextIds[asIndex];
    if (id === undefined) {
      throw new EngineError(
        "E_BAD_INPUT",
        `Tab index ${asIndex} is out of range (${entry.lastListedContextIds.length} listed). Open: ${describeContexts(contexts)}.`,
        "Call browser_observe kind=tabs for the current indices.",
      );
    }
    const hit = contexts.find((c) => c.context === id);
    if (!hit) {
      throw new EngineError(
        "E_BAD_INPUT",
        `Tab index ${asIndex} pointed at ${id}, which is no longer open. Open: ${describeContexts(contexts)}.`,
        "Call browser_observe kind=tabs to refresh the list.",
      );
    }
    return hit;
  }
  const hit = contexts.find((c) => c.context === target);
  if (!hit) {
    throw new EngineError(
      "E_BAD_INPUT",
      `No top-level Zen context with id "${target}". Open: ${describeContexts(contexts)}.`,
      "Call browser_observe kind=tabs for the context ids.",
    );
  }
  return hit;
}

/** Every top-level Zen context, marking the current one. */
export async function zenTabList(sessionId = "default"): Promise<ZenTabState> {
  const entry = zenEntry(sessionId);
  const contexts = await topLevelContexts(entry.client);
  entry.lastListedContextIds = contexts.map((c) => c.context);
  return zenTabState(contexts, entry);
}

/**
 * Open a tab (or a window, when the browser refuses a tab) referenced to the
 * current context, then switch to it and record it as agent-created.
 */
export async function zenTabNew(
  sessionId = "default",
  url?: string,
): Promise<ZenTabState & { created: string; opened: "tab" | "window" }> {
  const entry = zenEntry(sessionId);
  let reply: { context?: unknown } | null = null;
  let opened: "tab" | "window" = "tab";
  try {
    reply = await entry.client.call<{ context?: unknown }>(
      "browsingContext.create",
      { type: "tab", referenceContext: entry.currentContextId },
    );
  } catch (tabError) {
    // A BiDi protocol error means the browser answered and refused the tab;
    // only then is a window the honest fallback. A timeout or socket failure
    // says nothing about tabs, so it is rethrown instead of attempting again.
    if (!(tabError instanceof Error && tabError.name === "BidiProtocolError")) {
      throw tabError;
    }
    try {
      reply = await entry.client.call<{ context?: unknown }>(
        "browsingContext.create",
        { type: "window" },
      );
      opened = "window";
    } catch (windowError) {
      const detail = (error: unknown): string =>
        error instanceof Error ? error.message : String(error);
      throw new EngineError(
        "E_BAD_INPUT",
        `Zen refused both a tab and a window: ${detail(tabError)}; ${detail(windowError)}.`,
        "Check that the Zen window is still open, then retry.",
      );
    }
  }
  const created = reply?.context;
  if (typeof created !== "string" || created === "") {
    throw new EngineError(
      "E_BAD_INPUT",
      `browsingContext.create returned no context id (${JSON.stringify(reply)}).`,
      "Retry the call; if it persists, the browser does not support creating contexts.",
    );
  }
  entry.createdContexts.add(created);
  const contexts = await topLevelContexts(entry.client);
  const chosen = contexts.find((c) => c.context === created);
  if (!chosen) {
    throw new EngineError(
      "E_BAD_INPUT",
      `Zen created context ${created} but getTree does not list it. Open: ${describeContexts(contexts)}.`,
      "Call browser_observe kind=tabs to see the contexts the browser reports.",
    );
  }
  const page = zenSwitch(entry, chosen);
  if (url) await page.goto(url);
  const state = await zenTabList(sessionId);
  return { ...state, created, opened };
}

/** Switch the session's current page/context to an index or context id. */
export async function zenTabSelect(
  sessionId = "default",
  target?: string | number,
): Promise<ZenTabState & { contextId: string; url: string }> {
  const entry = zenEntry(sessionId);
  const contexts = await topLevelContexts(entry.client);
  const chosen = zenResolveTarget(entry, contexts, target, "tab_select");
  const page = zenSwitch(entry, chosen);
  const state = await zenTabList(sessionId);
  return { ...state, contextId: chosen.context, url: page.url() };
}

/**
 * Close an agent-created context. A lent context is refused by name and no
 * `browsingContext.close` is sent for it. When the closed context was current,
 * the session falls back to another open context rather than a dead page.
 */
export async function zenTabClose(
  sessionId = "default",
  target?: string | number,
): Promise<ZenTabState & { closed: string }> {
  const entry = zenEntry(sessionId);
  const contexts = await topLevelContexts(entry.client);
  const chosen = zenResolveTarget(entry, contexts, target, "tab_close");
  if (!entry.createdContexts.has(chosen.context)) {
    throw new EngineError(
      "E_TAB_LENT",
      `Zen context ${chosen.context} (${chosen.url}) was lent by the user; the agent may drive it but not close it.`,
      "Ask the user to close it, or open your own tab with tab_new.",
    );
  }
  await entry.client.call("browsingContext.close", {
    context: chosen.context,
  });
  entry.createdContexts.delete(chosen.context);
  const remaining = await topLevelContexts(entry.client);
  if (!remaining.some((c) => c.context === entry.currentContextId)) {
    if (remaining.length === 0) {
      // Nothing left to drive: end the session instead of returning a page
      // whose context is gone.
      zenSessions.delete(sessionId);
      await entry.client.close().catch(() => undefined);
      return { tabs: [], current: -1, details: [], closed: chosen.context };
    }
    // Deterministic, documented fallback: the first context the browser
    // reports. The result lists them all so another can be selected.
    zenSwitch(entry, remaining[0]);
  }
  const state = await zenTabList(sessionId);
  return { ...state, closed: chosen.context };
}

// --- lightweight telemetry (no deps, no sampling overhead) ---
type CallStat = {
  count: number;
  totalMs: number;
  maxMs: number;
  lastAt: string;
};
const callStats = new Map<string, CallStat>();
let slowCalls: Array<{
  at: string;
  tool: string;
  key: string;
  ms: number;
  sessionId: string;
  url?: string;
}> = [];

export function recordCall(
  tool: string,
  key: string,
  ms: number,
  sessionId = "default",
  url?: string,
): void {
  const k = `${tool}:${key}`;
  let s = callStats.get(k);
  if (!s) {
    s = { count: 0, totalMs: 0, maxMs: 0, lastAt: "" };
    callStats.set(k, s);
  }
  s.count += 1;
  s.totalMs += ms;
  if (ms > s.maxMs) s.maxMs = Math.round(ms);
  s.lastAt = new Date().toISOString();
  if (ms > 1500) {
    slowCalls.push({
      at: new Date().toISOString(),
      tool,
      key,
      ms: Math.round(ms),
      sessionId,
      url,
    });
    if (slowCalls.length > 50) slowCalls = slowCalls.slice(-50);
  }
}

export function getTelemetry(): Record<string, unknown> {
  const calls: Record<string, unknown> = {};
  for (const [k, s] of callStats) {
    calls[k] = {
      count: s.count,
      avgMs: s.count ? Math.round(s.totalMs / s.count) : 0,
      maxMs: s.maxMs,
      lastAt: s.lastAt,
    };
  }
  const now = Date.now();
  const sess: Record<string, unknown> = {};
  for (const [id, e] of sessions) {
    sess[id] = {
      url: safeUrl(e.page),
      idleSec: Math.round((now - e.lastUsed) / 1000),
      ageSec: Math.round((now - e.createdAt) / 1000),
      calls: e.calls,
      tabs: safeTabCount(e.context),
    };
  }
  return {
    uptimeSec: browserStartedAt
      ? Math.round((now - browserStartedAt) / 1000)
      : 0,
    browserIdleSec: Math.round((now - browserLastUsed) / 1000),
    sessions: sess,
    calls,
    slowCalls: slowCalls.slice(-20),
  };
}

function safeUrl(page: Page): string {
  try {
    return page.isClosed() ? "(closed)" : page.url();
  } catch {
    return "(unknown)";
  }
}

function safeTabCount(ctx: BrowserContext): number {
  try {
    return ctx.pages().length;
  } catch {
    return -1;
  }
}

export function touchSession(sessionId = "default"): void {
  const s = sessions.get(sessionId);
  const now = Date.now();
  if (s) {
    s.lastUsed = now;
    s.calls += 1;
  }
  const zen = zenSessions.get(sessionId);
  if (zen) {
    zen.lastUsed = now;
  }
  browserLastUsed = now;
  if (attachLastUsed.has(sessionId)) attachLastUsed.set(sessionId, now);
}

function ensureReaper(config: Config): void {
  if (reaperStarted) return;
  reaperStarted = true;
  const timer = setInterval(() => {
    void reapIdle(config).catch(() => undefined);
  }, 60_000);
  // Don't hold the process open for the reaper alone.
  (timer as unknown as { unref?: () => void }).unref?.();
}

async function reapIdle(config: Config): Promise<void> {
  const now = Date.now();
  const idleTtl = config.idleTtlMs ?? 300000;
  const browserTtl = config.browserTtlMs ?? 600000;
  if (idleTtl > 0) {
    for (const [id, e] of [...sessions]) {
      if (now - e.lastUsed > idleTtl) {
        if (config.attach === "cdp") {
          await closeSession(id);
          continue;
        }
        await e.context.close().catch(() => undefined);
        await flushJournal(id).catch(() => undefined);
        clearJournalState(id);
        sessions.delete(id);
        clearSessionTabs(id);
        if (process.env.EFFING_DEBUG) {
          console.error(
            `[effing-use] reaped idle session "${id}" after ${Math.round((now - e.lastUsed) / 1000)}s`,
          );
        }
      }
    }
  }
  if (config.attach === "cdp" && idleTtl > 0) {
    for (const [id, last] of [...attachLastUsed]) {
      if (now - last > idleTtl) await closeSession(id);
    }
  }
  if (idleTtl > 0) {
    // Zen entries live in their own map, so the loop above never sees them.
    for (const [id, entry] of [...zenSessions]) {
      if (now - entry.lastUsed > idleTtl) await closeSession(id);
    }
  }
  if (browser && sessions.size === 0 && browserTtl > 0) {
    if (now - browserLastUsed > browserTtl) {
      await browser.close().catch(() => undefined);
      browser = null;
      browserStartedAt = null;
      if (process.env.EFFING_DEBUG) {
        console.error("[effing-use] closed idle browser");
      }
    }
  }
}

async function getBrowser(config: Config): Promise<Browser> {
  ensureReaper(config);
  if (browser && !browser.isConnected()) {
    sessions.clear();
    browser = null;
    browserStartedAt = null;
  }
  if (!browser) {
    browser = await chromium.launch({
      headless: config.headless,
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        // Idle + render cost. Software GL (SwiftShader) burns host CPU for
        // every canvas/WebGL/composite; headless screenshots don't need it.
        "--disable-gpu",
        // Never autoplay video/audio without a user gesture — a background
        // tab left on a media page otherwise decodes forever.
        "--autoplay-policy=user-gesture-required",
        // Tell pages to skip animations; paired with reducedMotion below.
        "--force-prefers-reduced-motion",
      ],
      // Playwright disables background throttling by default so background
      // tabs run at full speed. For an agent browser that sits idle between
      // calls, that means a left-open SPA (Vite HMR, dashboards, ads) spins
      // rAF/timers forever. Re-enable throttling.
      ignoreDefaultArgs: [
        // Chrome 158+ calls this flag unsupported (yellow infobar); it no
        // longer hides navigator.webdriver, so never pass it.
        "--disable-blink-features=AutomationControlled",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
      ],
    });
    browserLastUsed = Date.now();
    browserStartedAt = Date.now();
  }
  return browser;
}

async function applyAssetBlocking(
  context: BrowserContext,
  config: Config,
): Promise<void> {
  const blocked = new Set(
    (config.blockAssets ?? []).map((s) => s.toLowerCase()),
  );
  if (blocked.size === 0) return;
  await context
    .route("**/*", (route) => {
      const type = route.request().resourceType();
      if (blocked.has(type)) return route.abort().catch(() => undefined);
      return route.continue().catch(() => undefined);
    })
    .catch(() => undefined);
}

function safeLocation(msg: ConsoleMessage): {
  url?: string;
  line?: number;
  column?: number;
} {
  try {
    const loc = msg.location();
    return {
      ...(loc.url ? { url: loc.url } : {}),
      ...(typeof loc.lineNumber === "number" ? { line: loc.lineNumber } : {}),
      ...(typeof loc.columnNumber === "number"
        ? { column: loc.columnNumber }
        : {}),
    };
  } catch {
    return {};
  }
}

function computeDurationMs(res: Response): number | undefined {
  try {
    const t = res.request().timing();
    const start = t?.startTime ?? -1;
    const end = t?.responseEnd ?? -1;
    return start >= 0 && end >= 0 ? Math.round(end - start) : undefined;
  } catch {
    return undefined;
  }
}

export async function getPage(
  config: Config,
  sessionId = "default",
  window?: string,
): Promise<EnginePage> {
  ensureReaper(config);
  if (window !== undefined && config.attach === "launch") {
    throw new EngineError(
      "E_BAD_INPUT",
      `window "${window}" cannot be selected in launch mode: the sandbox has one page.`,
      "The window selector needs a real browser: set EFFING_ATTACH=cdp (Chrome extension) or EFFING_ATTACH=zen.",
    );
  }
  if (config.attach === "zen") {
    const existing = zenSessions.get(sessionId);
    let client: BidiClient | null = null;
    let openedHere = false;
    if (existing) {
      // Reuse only a page whose context is still a root of the BiDi tree. The
      // user may have closed the window outside the server, and ZenPage is not
      // notified of that.
      const usable =
        !existing.page.isClosed() &&
        (await zenContextStillOpen(existing.client, existing.page.contextId));
      if (usable) {
        if (window === undefined) {
          touchSession(sessionId);
          return existing.page;
        }
        // Same BiDi session, possibly another context: reuse the client.
        client = existing.client;
      } else {
        // One cleanup path: closeSession closes this server's created
        // contexts first, then ends the BiDi session. Zen allows one client,
        // so a leaked one would block the reconnect below.
        await closeSession(sessionId);
      }
    }
    if (!client) {
      // One BiDi client per session: a second client is refused by the
      // browser, so connect once and reuse it until the session is closed.
      client = await BidiClient.connect(config.zenUrl, {
        timeoutMs: config.timeoutMs,
      });
      openedHere = true;
    }
    let selected: BidiContext;
    try {
      selected =
        window !== undefined
          ? resolveZenWindow(await topLevelContexts(client), window)
          : await selectZenContext(client, config.zenContext);
    } catch (error) {
      // A connection we opened and cannot use must still end its session, or
      // the next connect hits "Maximum number of active sessions". A client
      // already driving a valid page is left alone.
      if (openedHere) await client.close().catch(() => undefined);
      throw error;
    }
    // Reusing a page is only safe with the client it was built on. After a
    // stale entry is discarded below, `existing` points at a page whose client
    // is gone, and pairing it with the new client fails later with "BiDi
    // socket is not open".
    const sameClient = existing !== undefined && client === existing.client;
    const page =
      existing &&
      sameClient &&
      !existing.page.isClosed() &&
      existing.page.contextId === selected.context
        ? existing.page
        : new ZenPage({
            client,
            contextId: selected.context,
            url: selected.url,
          });
    zenSessions.set(sessionId, {
      client,
      page,
      currentContextId: selected.context,
      // Created contexts belong to the old client's session; when it was
      // ended they are gone, so start a fresh set. Switching windows over the
      // same client must not forget them.
      createdContexts: sameClient
        ? (existing?.createdContexts ?? new Set())
        : new Set(),
      lastListedContextIds: sameClient
        ? (existing?.lastListedContextIds ?? [])
        : [],
      lastUsed: Date.now(),
    });
    touchSession(sessionId);
    return page;
  }
  if (config.attach === "cdp") {
    const dbg = (m: string) => process.env.EFFING_DEBUG && console.error(`[effing-use] attach ${m}`);
    dbg(`getPage(${sessionId}) start`);
    const { context } = await attach(config.cdpUrl, sessionId, config.timeoutMs);
    dbg(`connected, context pages=${context.pages().length}`);
    watchContext(sessionId, context, "attach");
    reconcileTabs(sessionId, context);
    attachLastUsed.set(sessionId, Date.now());
    if (window !== undefined) {
      const chosen = resolveAttachedPage(window, context.pages());
      const index = listTabs(sessionId).findIndex((t) => t.page === chosen);
      if (index === -1) {
        throw new EngineError(
          "E_BAD_INPUT",
          `The page for window "${window}" is not tracked in this session.`,
          "Retry the call; the attached context is reconciled on every getPage.",
        );
      }
      setCurrentTab(sessionId, index);
      touchSession(sessionId);
      return chosen;
    }
    let page = currentPage(sessionId);
    if (!page || page.isClosed()) {
      dbg("creating tab");
      page = await newTab(sessionId, context);
      dbg(`tab created ${page.url()}`);
    }
    touchSession(sessionId);
    return page;
  }
  const existing = sessions.get(sessionId);
  if (existing && !existing.page.isClosed()) {
    touchSession(sessionId);
    return existing.page;
  }
  if (existing) sessions.delete(sessionId);
  const b = await getBrowser(config);
  const context = await b.newContext({
    viewport: { width: config.viewportW, height: config.viewportH },
    // Kills CSS animations/transitions + rAF-driven motion on cooperating
    // sites. Zero behavior cost for form/doc scraping, big CPU win on
    // animated dashboards and ad-heavy pages.
    reducedMotion: config.reducedMotion ? "reduce" : undefined,
  });
  await applyAssetBlocking(context, config);
  watchContext(sessionId, context, "launch");
  const page = await newTab(sessionId, context);
  const now = Date.now();
  const entry: SessionEntry = {
    context,
    page,
    consoleLogs: [],
    networkLogs: [],
    mustObserve: false,
    lastUsed: now,
    createdAt: now,
    calls: 0,
  };
  page.on("console", (msg) => {
    const at = new Date().toISOString();
    const loc = safeLocation(msg);
    entry.consoleLogs.push({
      type: msg.type(),
      text: msg.text(),
      at,
      ...loc,
    });
    if (entry.consoleLogs.length > 50) entry.consoleLogs.shift();
    void appendEvent(config, sessionId, {
      type: "console",
      level: msg.type(),
      text: msg.text(),
      at,
      ...loc,
    }).catch(() => undefined);
  });
  page.on("pageerror", (error) => {
    void appendEvent(config, sessionId, {
      type: "pageerror",
      message: error.message,
      name: error.name,
      stack: error.stack,
    }).catch(() => undefined);
  });
  page.on("requestfailed", (req) => {
    void appendEvent(config, sessionId, {
      type: "requestfailed",
      requestId: requestIdFor(req),
      method: req.method(),
      url: req.url(),
      resourceType: req.resourceType(),
      failure: req.failure()?.errorText,
    }).catch(() => undefined);
  });
  page.on("response", (res) => {
    const at = new Date().toISOString();
    const req = res.request();
    const method = req.method();
    const status = res.status();
    const resourceType = req.resourceType();
    const ok = res.ok();
    const durationMs = computeDurationMs(res);
    const requestId = requestIdFor(req);
    entry.networkLogs.push({
      method,
      url: res.url(),
      status,
      at,
      requestId,
      resourceType,
      ok,
      ...(durationMs !== undefined ? { durationMs } : {}),
    });
    if (entry.networkLogs.length > 50) entry.networkLogs.shift();
    void appendEvent(config, sessionId, {
      type: "response",
      requestId,
      method,
      url: res.url(),
      status,
      ok,
      resourceType,
      ...(durationMs !== undefined ? { durationMs } : {}),
    }).catch(() => undefined);
  });
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      void appendEvent(config, sessionId, {
        type: "navigation",
        url: page.url(),
        frameUrl: frame.url(),
      }).catch(() => undefined);
    }
  });
  page.on("crash", () => {
    void appendEvent(config, sessionId, {
      type: "crash",
      url: page.url(),
    }).catch(() => undefined);
  });
  sessions.set(sessionId, entry);
  touchSession(sessionId);
  return page;
}

export async function getContext(
  config: Config,
  sessionId = "default",
): Promise<BrowserContext> {
  if (config.attach === "zen") {
    throw zenUnsupported(
      "getContext",
      "the Zen lane has no Playwright BrowserContext; use getPage(), which returns a ZenPage over BiDi",
    );
  }
  if (config.attach === "cdp") {
    const { context } = await attach(config.cdpUrl, sessionId, config.timeoutMs);
    watchContext(sessionId, context, "attach");
    return context;
  }
  const existing = sessions.get(sessionId);
  if (existing && !existing.page.isClosed()) {
    touchSession(sessionId);
    return existing.context;
  }
  await getPage(config, sessionId);
  return sessions.get(sessionId)!.context;
}

export function getConsoleLogs(
  sessionId = "default",
): SessionEntry["consoleLogs"] {
  return sessions.get(sessionId)?.consoleLogs ?? [];
}

export function getNetworkLogs(
  sessionId = "default",
): SessionEntry["networkLogs"] {
  return sessions.get(sessionId)?.networkLogs ?? [];
}

export function getMustObserve(sessionId = "default"): boolean {
  return sessions.get(sessionId)?.mustObserve ?? false;
}

export function setMustObserve(sessionId = "default", v: boolean): void {
  const s = sessions.get(sessionId);
  if (s) s.mustObserve = v;
}

export function clearMustObserve(sessionId = "default"): void {
  const s = sessions.get(sessionId);
  if (s) s.mustObserve = false;
}

export async function closeSession(sessionId = "default"): Promise<void> {
  const zen = zenSessions.get(sessionId);
  if (zen) {
    zenSessions.delete(sessionId);
    // Contexts this server created are closed BEFORE session.end: after it the
    // BiDi socket is closed and browsingContext.close cannot be sent. A lent
    // window is never in the set, so it is never closed. A failing session.end
    // is not fatal to cleanup (same stance as the Playwright context close).
    for (const contextId of [...zen.createdContexts]) {
      await zen.client
        .call("browsingContext.close", { context: contextId })
        .catch(() => undefined);
    }
    await zen.client.close().catch(() => undefined);
  }
  const s = sessions.get(sessionId);
  if (s) {
    // Close first: unload handlers can still emit console/network events.
    // Draining after close catches them; clearing before close would let the
    // late writes repopulate the maps we just removed.
    await s.context.close().catch(() => undefined);
    await flushJournal(sessionId).catch(() => undefined);
    clearJournalState(sessionId);
    sessions.delete(sessionId);
  }
  // The Playwright tab ledger belongs to the Chrome lanes only. On Zen the
  // contexts are managed above, so tabs.ts is never reached.
  if (!zen) {
    await closeAgentTabs(sessionId).catch(() => undefined);
    clearSessionTabs(sessionId);
  }
  await detach(sessionId).catch(() => undefined);
  attachLastUsed.delete(sessionId);
  browserLastUsed = Date.now();
}

export async function closeAll(): Promise<void> {
  for (const id of [...zenSessions.keys()]) await closeSession(id);
  for (const id of [...sessions.keys()]) await closeSession(id);
  for (const id of [...attachLastUsed.keys()]) await closeSession(id);
  await detachAll();
  if (browser) {
    await browser.close().catch(() => undefined);
    browser = null;
    browserStartedAt = null;
  }
}
