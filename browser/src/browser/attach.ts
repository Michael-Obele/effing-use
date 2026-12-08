/**
 * Attach mode: drive a browser we did not launch.
 *
 * The relay (src/relay/server.ts) presents the user's real Chrome as a CDP
 * endpoint. Playwright's public `connectOverCDP` does the rest, which is the
 * whole point: the engine above this file never learns whether the browser is
 * our headless Chromium or the user's signed-in Chrome.
 *
 * One connection per MCP session, so two sessions do not share target
 * ownership. Closing a connection disconnects; it never closes the browser.
 */
import { chromium, type Browser, type BrowserContext } from "playwright";

export interface AttachedBrowser {
  browser: Browser;
  context: BrowserContext;
  cdpUrl: string;
}

const attached = new Map<string, Promise<AttachedBrowser>>();

function withSession(cdpUrl: string, sessionId: string): string {
  const url = new URL(cdpUrl);
  url.searchParams.set("session", sessionId);
  return url.toString();
}

export async function attach(
  cdpUrl: string,
  sessionId: string,
  timeoutMs = 15_000,
): Promise<AttachedBrowser> {
  const existing = attached.get(sessionId);
  if (existing) {
    const value = await existing;
    if (value.browser.isConnected()) return value;
    attached.delete(sessionId);
  }
  const work = (async () => {
    const browser = await chromium.connectOverCDP(withSession(cdpUrl, sessionId), {
      timeout: timeoutMs,
    });
    const context = browser.contexts()[0] ?? (await browser.newContext());
    return { browser, context, cdpUrl };
  })();
  attached.set(sessionId, work);
  try {
    return await work;
  } catch (error) {
    attached.delete(sessionId);
    throw error;
  }
}

/** Disconnect one session's CDP link. The browser and its tabs stay open. */
export async function detach(sessionId: string): Promise<void> {
  const existing = attached.get(sessionId);
  if (!existing) return;
  attached.delete(sessionId);
  const value = await existing.catch(() => undefined);
  await value?.browser.close().catch(() => undefined);
}

export function isAttached(sessionId: string): boolean {
  return attached.has(sessionId);
}

export async function detachAll(): Promise<void> {
  for (const id of [...attached.keys()]) await detach(id);
}
