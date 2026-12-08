/**
 * The load-bearing test: Playwright connects to OUR relay as if it were Chrome,
 * while a fake extension executes the relay's commands against a real Chrome.
 *
 * This separates the two risks. The extension is just chrome.debugger plumbing
 * (tested separately, against a real extension); the relay's CDP illusion is
 * tested here, deterministically, without needing an extension to load.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chromium } from "playwright";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { startRelay, type RelayHandle } from "../src/relay/server.js";
import type { ExtensionCommand, JsonObject } from "../src/relay/protocol.js";

const EXTENSION_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

type ChromeCdp = {
  send(method: string, params?: JsonObject, sessionId?: string): Promise<JsonObject>;
  onEvent(handler: (method: string, params: JsonObject, sessionId?: string) => void): void;
  close(): void;
};

async function connectChrome(wsUrl: string): Promise<ChromeCdp> {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("chrome ws failed"));
  });
  let seq = 0;
  const pending = new Map<number, (msg: JsonObject) => void>();
  const handlers: Array<(method: string, params: JsonObject, sessionId?: string) => void> = [];
  ws.onmessage = (event) => {
    const msg = JSON.parse(String(event.data)) as JsonObject;
    if (typeof msg.id === "number") {
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
      return;
    }
    if (typeof msg.method === "string") {
      for (const h of handlers) h(msg.method, (msg.params ?? {}) as JsonObject, msg.sessionId as string | undefined);
    }
  };
  return {
    send(method, params = {}, sessionId) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, (msg) => {
          if (msg.error) reject(new Error(JSON.stringify(msg.error)));
          else resolve((msg.result ?? {}) as JsonObject);
        });
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    },
    onEvent(handler) {
      handlers.push(handler);
    },
    close() {
      ws.close();
    },
  };
}

class FakeExtension {
  ws!: WebSocket;
  chrome!: ChromeCdp;
  tabSessions = new Map<number, string>();
  tabTargets = new Map<number, string>();
  pendingBySession = new Map<string, Array<{ method: string; params: JsonObject }>>();
  nextTabId = 1;
  lastPageStatus: { tabId: number; handoffId?: string } | undefined;
  events: Array<{ method: string; params: JsonObject }> = [];

  async start(relayPort: number, chromeWs: string): Promise<void> {
    this.chrome = await connectChrome(chromeWs);
    this.chrome.onEvent((method, params, sessionId) => {
      const tabId = [...this.tabSessions.entries()].find(([, s]) => s === sessionId)?.[0];
      if (method.startsWith("Target.")) return;
      if (tabId === undefined) {
        // Events can arrive between attachToTarget resolving and the tab map
        // being written. A real extension gets chrome.debugger events tagged
        // with tabId, so this buffering is only needed by this test double.
        const list = this.pendingBySession.get(sessionId ?? "") ?? [];
        list.push({ method, params });
        this.pendingBySession.set(sessionId ?? "", list);
        return;
      }
      this.send({ method: "debugger.event", params: { tabId, method, params } as never });
    });
    const targets = await this.chrome.send("Target.getTargets");
    const page = (targets.targetInfos as Array<JsonObject>).find((t) => t.type === "page");
    if (!page) throw new Error("no page target in chrome");
    const tabId = this.nextTabId++;
    const attached = await this.chrome.send("Target.attachToTarget", {
      targetId: page.targetId as string,
      flatten: true,
    });
    this.tabSessions.set(tabId, attached.sessionId as string);
    this.tabTargets.set(tabId, page.targetId as string);

    this.ws = new WebSocket(`ws://127.0.0.1:${relayPort}/extension`, {
      headers: { origin: `chrome-extension://${EXTENSION_ID}` },
    } as never);
    await new Promise<void>((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(new Error("extension ws failed"));
    });
    this.ws.onmessage = (event) => void this.onCommand(JSON.parse(String(event.data)) as ExtensionCommand);
    this.send({
      method: "hello",
      params: {
        protocolVersion: 1,
        extensionVersion: "0.0.0-test",
        browserName: "Fake Chrome",
        pairing: "paired",
      },
    });
    this.send({
      method: "ready",
      params: {
        tabs: [
          {
            tabId,
            targetId: page.targetId as string,
            url: page.url as string,
            title: page.title as string,
            owner: "user",
            access: "control",
          },
        ],
      },
    });
    for (const [t, s] of this.tabSessions) this.flushPending(s, t);
  }

  send(message: JsonObject): void {
    this.ws.send(JSON.stringify(message));
  }

  flushPending(sessionId: string, tabId: number): void {
    const list = this.pendingBySession.get(sessionId) ?? [];
    this.pendingBySession.delete(sessionId);
    for (const event of list) {
      this.send({ method: "debugger.event", params: { tabId, method: event.method, params: event.params } as never });
    }
  }

  async onCommand(command: ExtensionCommand): Promise<void> {
    const reply = (result: JsonObject) => this.send({ id: command.id, result });
    const fail = (error: unknown) => this.send({ id: command.id, error: String(error) });
    try {
      switch (command.method) {
        case "ping":
          return reply({});
        case "debugger.attach": {
          const tabId = command.params.tabId;
          const targetId = this.tabTargets.get(tabId);
          if (!this.tabSessions.has(tabId) || !targetId) throw new Error(`no session for tab ${tabId}`);
          return reply({ targetId });
        }
        case "debugger.detach":
          return reply({});
        case "debugger.sendCommand": {
          const { tabId, method, params } = command.params;
          const sessionId = this.tabSessions.get(tabId);
          if (!sessionId) throw new Error(`no session for tab ${tabId}`);
          const result = await this.chrome.send(method, params ?? {}, sessionId);
          return reply(result);
        }
        case "tabs.create": {
          const created = await this.chrome.send("Target.createTarget", {
            url: command.params.url ?? "about:blank",
          });
          const targetId = created.targetId as string;
          const attached = await this.chrome.send("Target.attachToTarget", { targetId, flatten: true });
          const tabId = this.nextTabId++;
          this.tabSessions.set(tabId, attached.sessionId as string);
          this.tabTargets.set(tabId, targetId);
          this.flushPending(attached.sessionId as string, tabId);
          return reply({ tabId, targetId, url: command.params.url ?? "about:blank" });
        }
        case "tabs.remove": {
          const targetId = this.tabTargets.get(command.params.tabId);
          if (targetId) await this.chrome.send("Target.closeTarget", { targetId });
          return reply({});
        }
        case "tabs.activate":
          return reply({});
        case "tabs.group":
        case "tabs.ungroup":
        case "tabs.keepOpen":
        case "tabs.cleanup":
        case "action.setBadge":
        case "action.setAttached":
        case "pageStatus.set": {
          const status = (command.params as { status?: { handoffId?: string } }).status;
          const tabId = (command.params as { tabId: number }).tabId;
          this.lastPageStatus = { tabId, ...(status?.handoffId ? { handoffId: status.handoffId } : {}) };
          reply({});
          if (status?.handoffId) {
            const handoffId = status.handoffId;
            setTimeout(() => {
              this.send({ method: "handoff.completed", params: { tabId, handoffId } });
            }, 500);
          }
          return;
        }
        case "pageStatus.clear":
          return reply({});
        case "settings.get":
          return reply({});
        case "settings.set":
          return reply({});
        default:
          throw new Error(`unhandled command ${(command as { method: string }).method}`);
      }
    } catch (error) {
      fail(error);
    }
  }
}

let chromeProcess: ChildProcess;
let chromeCdp: ChromeCdp;
let relay: RelayHandle;
let extension: FakeExtension;
let profile: string;

beforeAll(async () => {
  profile = await mkdtemp(join(tmpdir(), "effing-relay-test-"));
  chromeProcess = spawn(
    chromium.executablePath(),
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  let raw = "";
  for (let i = 0; i < 150; i++) {
    try {
      raw = await readFile(join(profile, "DevToolsActivePort"), "utf8");
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const chromePort = raw.split("\n")[0];
  const version = (await (await fetch(`http://127.0.0.1:${chromePort}/json/version`)).json()) as {
    webSocketDebuggerUrl: string;
  };
  relay = startRelay({
    port: 0,
    allowedExtensionIds: [EXTENSION_ID],
    log: process.env.EFFING_RELAY_DEBUG ? (line) => console.error(`[relay-test] ${line}`) : () => undefined,
  });
  extension = new FakeExtension();
  await extension.start(relay.port, version.webSocketDebuggerUrl);
});

afterAll(async () => {
  chromeCdp?.close();
  relay?.stop(true);
  chromeProcess?.kill();
  await rm(profile, { recursive: true, force: true });
});

describe("relay as a CDP endpoint", () => {
  test("Playwright connects through the relay and drives a real page", async () => {
    const step = async <T,>(name: string, fn: () => Promise<T>, ms = 15_000): Promise<T> => {
      const started = Date.now();
      const result = await Promise.race([
        fn(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`step timed out: ${name}`)), ms)),
      ]);
      console.error(`[step] ${name} ${Date.now() - started}ms`);
      return result;
    };
    const browser = await step("connect", () =>
      chromium.connectOverCDP(`http://127.0.0.1:${relay.port}?session=test-session`),
    );
    try {
      const context = browser.contexts()[0];
      expect(context).toBeDefined();
      const page = await step("newPage", () => context.newPage());
      await step("goto", () => page.goto("data:text/html,<button id=b>hi</button><p id=out>ready</p>"));
      await step("click", () => page.click("#b"));
      await step("evaluate", () =>
        page.evaluate(() => {
          document.getElementById("out")!.textContent = "clicked";
        }),
      );
      expect(await page.textContent("#out")).toBe("clicked");
      const shot = await step("screenshot", () => page.screenshot());
      expect(shot.length).toBeGreaterThan(100);
      const title = await page.title();
      expect(title).toBe("");
    } finally {
      await step("close", () => browser.close());
    }
  }, 60_000);

  test("handoff locks input, then resumes when the user continues", async () => {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${relay.port}?session=test-session`);
    try {
      const context = browser.contexts()[0];
      const page = await context.newPage();
      await page.goto("data:text/html,<button id=b>hi</button>");

      const pending = fetch(`http://127.0.0.1:${relay.port}/v1/handoff`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "test-session", message: "Sign in, then continue", timeoutMs: 5000 }),
      }).then((r) => r.json());

      // While waiting, input is refused but reads are not. Wait until the
      // handoff actually reached the extension instead of racing the fetch.
      for (let i = 0; i < 50 && !extension.lastPageStatus; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(extension.lastPageStatus).toBeDefined();
      // Use a raw CDP command: page.click() retries actionability and would
      // simply succeed once the handoff ends, hiding the refusal.
      const cdp = await context.newCDPSession(page);
      const refused = await cdp
        .send("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1, button: "left", clickCount: 1 })
        .then(() => "")
        .catch((e) => String(e));
      expect(refused).toContain("Waiting for the user");
      // Reads stay allowed while the human has input.
      const read = (await cdp.send("Runtime.evaluate", { expression: "1+1", returnByValue: true })) as {
        result: { value: number };
      };
      expect(read.result.value).toBe(2);
      expect(await page.title()).toBe("");

      const outcome = (await pending) as { ok: boolean; outcome: string };
      expect(outcome.ok).toBe(true);
      expect(outcome.outcome).toBe("continued");

      // After Continue, input works again.
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1, button: "left", clickCount: 1 });
    } finally {
      await browser.close();
    }
  }, 60_000);
});
