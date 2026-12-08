/**
 * Per-session tab ledger.
 *
 * Launch mode: every page in our own context is ours.
 * Attach mode: pages arrive through the relay already scoped to this session,
 * but we still distinguish the tabs we created (agent) from the ones the user
 * lent us (user). A lent tab can be read and driven, never closed by the agent.
 *
 * The engine's tab actions and `observe kind=tabs` read this ledger instead of
 * `context.pages()`, so both modes behave the same and attach mode can never
 * accidentally close a tab the user was using.
 */
import type { BrowserContext, Page } from "playwright";
import { EngineError } from "./refs.js";

export interface SessionTab {
  page: Page;
  owner: "agent" | "user";
  access: "control" | "read-only";
  keepOpen: boolean;
  createdAt: number;
}

interface TabState {
  tabs: SessionTab[];
  current: number;
  context?: BrowserContext;
  mode: "launch" | "attach";
  wired: WeakSet<BrowserContext>;
  /** Pages we are about to create; the next page events are ours. */
  pendingOwned: number;
}

const states = new Map<string, TabState>();

function state(sessionId: string): TabState {
  let st = states.get(sessionId);
  if (!st) {
    st = {
      tabs: [],
      current: 0,
      mode: "launch",
      wired: new WeakSet(),
      pendingOwned: 0,
    };
    states.set(sessionId, st);
  }
  return st;
}

function addTab(sessionId: string, page: Page, owner: "agent" | "user", access: "control" | "read-only" = "control"): SessionTab {
  const st = state(sessionId);
  const existing = st.tabs.find((t) => t.page === page);
  if (existing) return existing;
  const tab: SessionTab = { page, owner, access, keepOpen: false, createdAt: Date.now() };
  st.tabs.push(tab);
  if (st.tabs.length === 1) st.current = 0;
  page.on("close", () => removePage(sessionId, page));
  return tab;
}


function removePage(sessionId: string, page: Page): void {
  const st = state(sessionId);
  const index = st.tabs.findIndex((t) => t.page === page);
  if (index === -1) return;
  st.tabs.splice(index, 1);
  if (st.tabs.length === 0) st.current = 0;
  else if (index < st.current) st.current -= 1;
  else if (st.current >= st.tabs.length) st.current = st.tabs.length - 1;
}

/**
 * Start tracking a context. Safe to call repeatedly: listeners are wired once
 * per context. Call before creating a page so the page event sees the mode.
 */
export function watchContext(
  sessionId: string,
  context: BrowserContext,
  mode: "launch" | "attach",
): void {
  const st = state(sessionId);
  st.context = context;
  st.mode = mode;
  if (st.wired.has(context)) return;
  st.wired.add(context);
  for (const page of context.pages()) {
    addTab(sessionId, page, mode === "launch" ? "agent" : "user");
  }
  context.on("page", (page) => {
    const ours = st.pendingOwned > 0;
    if (ours) st.pendingOwned -= 1;
    addTab(sessionId, page, ours || st.mode === "launch" ? "agent" : "user");
  });
}

/** Create a page and make sure it is recorded as agent-owned. */
export async function newTab(
  sessionId: string,
  context: BrowserContext,
  url?: string,
): Promise<Page> {
  const st = state(sessionId);
  // Count first: the context's page event can run before newPage() resolves.
  st.pendingOwned += 1;
  const page = await context.newPage();
  addTab(sessionId, page, "agent");
  if (url) {
    await page.goto(url, { waitUntil: "domcontentloaded" }).catch(() => undefined);
  }
  return page;
}

/** Drop closed pages and adopt pages that appeared while we were disconnected. */
export function reconcileTabs(sessionId: string, context: BrowserContext): void {
  const st = state(sessionId);
  st.tabs = st.tabs.filter((tab) => !tab.page.isClosed());
  for (const page of context.pages()) {
    if (!st.tabs.some((tab) => tab.page === page)) {
      addTab(sessionId, page, st.mode === "launch" ? "agent" : "user");
    }
  }
  if (st.tabs.length === 0) st.current = 0;
  else st.current = Math.min(st.current, st.tabs.length - 1);
}

export function listTabs(sessionId: string): SessionTab[] {
  return [...state(sessionId).tabs];
}

export function currentIndex(sessionId: string): number {
  return state(sessionId).current;
}

export function currentTab(sessionId: string): SessionTab | undefined {
  const st = state(sessionId);
  return st.tabs[st.current];
}

export function currentPage(sessionId: string): Page | undefined {
  return currentTab(sessionId)?.page;
}

export function setCurrentTab(sessionId: string, index: number): SessionTab {
  const st = state(sessionId);
  const tab = st.tabs[index];
  if (!tab) {
    throw new EngineError(
      "E_BAD_INPUT",
      `No tab at index ${index}.`,
      "Call browser_observe kind=tabs for the tab list.",
    );
  }
  st.current = index;
  return tab;
}

/** Close one tab. Refuses user-lent tabs, and keeps keepOpen tabs. */
export async function closeTab(sessionId: string, index: number, force = false): Promise<void> {
  const st = state(sessionId);
  const tab = st.tabs[index];
  if (!tab) {
    throw new EngineError(
      "E_BAD_INPUT",
      `No tab at index ${index}.`,
      "Call browser_observe kind=tabs for the tab list.",
    );
  }
  if (tab.owner === "user" && !force) {
    throw new EngineError(
      "E_TAB_LENT",
      "That tab was lent by the user; the agent may drive it but not close it.",
      "Ask the user to close it, or click the toolbar button to take it back.",
    );
  }
  await tab.page.close().catch(() => undefined);
  removePage(sessionId, tab.page);
}

/** Close every agent-owned, non-keepOpen tab (session shutdown / idle reap). */
export async function closeAgentTabs(sessionId: string): Promise<void> {
  const st = state(sessionId);
  for (const tab of [...st.tabs]) {
    if (tab.owner !== "agent" || tab.keepOpen) continue;
    await tab.page.close().catch(() => undefined);
    removePage(sessionId, tab.page);
  }
}

export function setKeepOpen(sessionId: string, index: number, keepOpen: boolean): SessionTab {
  const st = state(sessionId);
  const tab = st.tabs[index];
  if (!tab) {
    throw new EngineError("E_BAD_INPUT", `No tab at index ${index}.`, "Observe the tab list first.");
  }
  tab.keepOpen = keepOpen;
  return tab;
}

export function clearSessionTabs(sessionId: string): void {
  const st = states.get(sessionId);
  if (st) {
    st.tabs = [];
    st.current = 0;
  }
}
