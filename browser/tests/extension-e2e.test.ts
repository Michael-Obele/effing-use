/**
 * Full stack: real MV3 extension -> relay -> Playwright -> effing-use engine.
 *
 * This is the test that answers "does it actually work in a real browser".
 * It is skipped unless the extension has been built (`bun run ext:build`),
 * because building WXT in beforeAll would make every test run pay for it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chromium, type BrowserContext, type Worker } from "playwright";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRelay, type RelayHandle } from "../src/relay/server.js";
import { doAct, doObserve } from "../src/browser/engine.js";
import { getPage, getContext, closeSession } from "../src/browser/session.js";
import { loadConfig, type Config } from "../src/config.js";

const DIST =
  process.env.EFFING_EXTENSION_DIST ??
  new URL("../extension/dist/chrome-mv3", import.meta.url).pathname;
const built = existsSync(join(DIST, "manifest.json"));

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, ms = 15_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value !== undefined) return value;
    if (Date.now() - started > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 150));
  }
}

describe.skipIf(!built)("extension end to end", () => {
  let context: BrowserContext;
  let relay: RelayHandle;
  let config: Config;
  let profile: string;
  let extensionId: string;
  let testServer: ReturnType<typeof Bun.serve>;

  beforeAll(async () => {
    testServer = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/") {
          return new Response(
            `<!doctype html><html><head><title>effing test page</title></head><body>
              <h1>E2E fixture</h1>
              <button id="go" onclick="this.textContent='Clicked'; document.getElementById('out').textContent='clicked'; document.title='after click'">Click me</button>
              <p id="out">ready</p>
            </body></html>`,
            { headers: { "content-type": "text/html" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    profile = await mkdtemp(join(tmpdir(), "effing-extension-e2e-"));
    context = await chromium.launchPersistentContext(profile, {
      headless: true,
      ignoreDefaultArgs: ["--disable-blink-features=AutomationControlled"],
      executablePath: chromium.executablePath(),
      args: [
        `--disable-extensions-except=${DIST}`,
        `--load-extension=${DIST}`,
        "--no-sandbox",
      ],
    });
    const worker: Worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent("serviceworker", { timeout: 20_000 }));
    extensionId = new URL(worker.url()).host;

    relay = startRelay({
      port: 0,
      allowedExtensionIds: [extensionId],
      log: process.env.EFFING_RELAY_DEBUG ? (line) => console.error(`[relay-e2e] ${line}`) : () => undefined,
    });

    // Point the extension at this test's relay through its own onboarding
    // page. (The default is 19988, which a real install owns.) Sending the
    // message from an extension page, rather than the worker itself, means
    // the background's onMessage listener really receives it.
    const extensionPage = await context.newPage();
    await extensionPage.goto(`chrome-extension://${extensionId}/onboarding.html`);
    await extensionPage.evaluate(
      (address: string) => chrome.runtime.sendMessage({ type: "relay.connect", address }),
      `127.0.0.1:${relay.port}`,
    );

    await waitFor(async () => {
      const status = relay.status() as { extension?: { connected?: boolean } };
      return status.extension?.connected === true ? true : undefined;
    }, 20_000);

    process.env.EFFING_ATTACH = "cdp";
    process.env.EFFING_CDP_URL = `http://127.0.0.1:${relay.port}`;
    process.env.EFFING_IDLE_TTL_MS = "0";
    config = loadConfig();
  }, 60_000);

  afterAll(async () => {
    await closeSession("e2e").catch(() => undefined);
    relay?.stop(true);
    await context?.close().catch(() => undefined);
    testServer?.stop(true);
    if (profile) await rm(profile, { recursive: true, force: true });
  });

  test("the engine drives a page in the real browser", async () => {
    const page = await getPage(config, "e2e");
    const context = await getContext(config, "e2e");
    // Navigate through the engine, not page.goto: about:blank -> http is a
    // cross-process navigation, which detaches chrome.debugger. This is the
    // regression guard for the relay's re-attach + Runtime reset.
    await doAct(page, config, "open", undefined, `http://127.0.0.1:${testServer.port}/`, {
      context,
      sessionId: "e2e",
    });

    const title = await doObserve(page, config, "title", undefined, undefined, {
      context,
      sessionId: "e2e",
    });
    expect((title as { title: string }).title).toBe("effing test page");

    const snap = await doObserve(page, config, "snapshot", undefined, undefined, {
      context,
      sessionId: "e2e",
      mode: "full",
    });
    expect(JSON.stringify(snap)).toContain("Click me");

    await doAct(page, config, "click", 'role=button[name="Click me"]', undefined, {
      context,
      sessionId: "e2e",
    });
    expect(await page.textContent("#out")).toBe("clicked");
    expect(await page.title()).toBe("after click");

    const delta = await doObserve(page, config, "snapshot", undefined, undefined, {
      context,
      sessionId: "e2e",
      mode: "delta",
    });
    expect(JSON.stringify(delta)).not.toContain("unchanged\":true");
  }, 60_000);

  test("tabs are grouped and tracked", async () => {
    const page = await getPage(config, "e2e");
    await doAct(page, config, "tab_new", undefined, `http://127.0.0.1:${testServer.port}/`, {
      context: await getContext(config, "e2e"),
      sessionId: "e2e",
    });
    const tabs = await doObserve(page, config, "tabs", undefined, undefined, {
      context: await getContext(config, "e2e"),
      sessionId: "e2e",
    });
    const details = (tabs as { details: Array<{ owner: string; current: boolean }> }).details;
    expect(details.length).toBeGreaterThanOrEqual(2);
    expect(details.every((t) => t.owner === "agent")).toBe(true);

    const worker = context.serviceWorkers()[0]!;
    const groups = (await worker.evaluate(() =>
      chrome.tabGroups.query({}),
    )) as Array<{ title?: string }>;
    expect(groups.length).toBeGreaterThan(0);
  }, 60_000);

  test("the handoff card renders in the real page", async () => {
    const page = await getPage(config, "e2e");
    await page.goto(`http://127.0.0.1:${testServer.port}/`);
    const worker = context.serviceWorkers()[0]!;
    const tabId = await worker.evaluate(async () => {
      const tabs = await chrome.tabs.query({ url: "http://127.0.0.1/*" });
      return tabs.find((t) => t.active)?.id ?? tabs[0]?.id;
    });
    expect(tabId).toBeNumber();
    await worker.evaluate(
      (id: number) =>
        chrome.tabs.sendMessage(id, {
          type: "effing.pageStatus.set",
          status: {
            state: "waiting",
            owner: "session",
            message: "Sign in, then continue",
            handoffId: "test-handoff",
          },
        }),
      tabId!,
    );
    await page.waitForSelector("[data-effing-use]", { timeout: 5000 });
    expect(await page.$("[data-effing-use]")).not.toBeNull();
    await worker.evaluate(
      (id: number) => chrome.tabs.sendMessage(id, { type: "effing.pageStatus.clear" }),
      tabId!,
    );
  }, 60_000);
});
