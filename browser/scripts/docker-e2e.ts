/**
 * Cross-boundary smoke test, run on the HOST while the Docker container runs:
 *
 *   Chrome + our extension  ->  published relay port  ->  MCP server in Docker
 *                                                        -> Playwright engine
 *                                                        -> the extension's tab
 *                                                        -> http://127.0.0.1:5173
 *
 * The browser is on the host, so it reaches the dev server directly; the MCP
 * server only sends CDP through the relay. Run:
 *
 *   cd browser && bun scripts/docker-e2e.ts
 *
 * Env: EFFING_RELAY_URL (default http://127.0.0.1:20988)
 *      EFFING_MCP_URL   (default http://127.0.0.1:3123/mcp)
 *      EFFING_DEV_URL   (default http://127.0.0.1:5173/)
 */
import { chromium, type BrowserContext } from "playwright";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIST = new URL("../extension/dist/chrome-mv3", import.meta.url).pathname;
const RELAY = process.env.EFFING_RELAY_URL ?? "http://127.0.0.1:20988";
const MCP = process.env.EFFING_MCP_URL ?? "http://127.0.0.1:3123/mcp";
const DEV = process.env.EFFING_DEV_URL ?? "http://127.0.0.1:5173/";
const SESSION = "docker-e2e";

async function mcp(tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(MCP, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool, arguments: { ...args, sessionId: SESSION } },
    }),
  });
  const text = await res.text();
  const last = text.split("\n").filter((l) => l.startsWith("data:")).at(-1)?.slice(5).trim() ?? text;
  const json = JSON.parse(last) as { result?: { content?: Array<{ text?: string }> }; error?: unknown };
  if (json.error) throw new Error(JSON.stringify(json.error));
  const inner = json.result?.content?.[0]?.text ?? "{}";
  return JSON.parse(inner) as Record<string, unknown>;
}

async function waitFor(fn: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const profile = await mkdtemp(join(tmpdir(), "effing-docker-e2e-"));
let context: BrowserContext | undefined;
try {
  context = await chromium.launchPersistentContext(profile, {
    headless: true,
    ignoreDefaultArgs: ["--disable-blink-features=AutomationControlled"],
    executablePath: chromium.executablePath(),
    args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, "--no-sandbox"],
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const extensionId = new URL(worker.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/onboarding.html`);
  await page.evaluate(
    (address: string) => chrome.runtime.sendMessage({ type: "relay.connect", address }),
    RELAY.replace(/^https?:\/\//, ""),
  );

  await waitFor(async () => {
    const status = (await (await fetch(`${RELAY}/v1/status`)).json()) as {
      extension?: { connected?: boolean };
    };
    return status.extension?.connected === true;
  }, 20_000, "the extension to connect to the container relay");
  console.log("extension connected to", RELAY);

  const opened = await mcp("browser_act", { action: "open", value: DEV });
  console.log("open:", JSON.stringify(opened).slice(0, 300));
  if (opened.ok !== true) throw new Error(`open failed: ${JSON.stringify(opened)}`);

  const snapshot = await mcp("browser_observe", { kind: "snapshot" });
  console.log("snapshot:", JSON.stringify(snapshot).slice(0, 500));
  if (snapshot.ok !== true) throw new Error(`snapshot failed: ${JSON.stringify(snapshot)}`);

  const text = await mcp("browser_extract", { kind: "text" });
  console.log("text:", JSON.stringify(text).slice(0, 400));
  if (text.ok !== true) throw new Error(`extract failed: ${JSON.stringify(text)}`);

  const tabs = await mcp("browser_observe", { kind: "tabs" });
  console.log("tabs:", JSON.stringify(tabs).slice(0, 400));

  console.log("DOCKER E2E OK");
} finally {
  await context?.close().catch(() => undefined);
  await rm(profile, { recursive: true, force: true });
}
