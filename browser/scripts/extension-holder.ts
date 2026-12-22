/**
 * Keep a Chromium + effing-use extension alive and connected to the Docker
 * relay, so a probe inside the container can drive it. Runs for HOLD_SECONDS
 * (default 120) then exits.
 */
import { chromium } from "playwright";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIST = new URL("../extension/dist/chrome-mv3", import.meta.url).pathname;
const RELAY = (process.env.EFFING_RELAY_URL ?? "http://127.0.0.1:20988").replace(/^https?:\/\//, "");
const HOLD = Number(process.env.HOLD_SECONDS ?? 120);
const profile = await mkdtemp(join(tmpdir(), "effing-holder-"));
const context = await chromium.launchPersistentContext(profile, {
  headless: true,
  ignoreDefaultArgs: ["--disable-blink-features=AutomationControlled"],
  executablePath: chromium.executablePath(),
  args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, "--no-sandbox"],
});
const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
const id = new URL(worker.url()).host;
const page = await context.newPage();
await page.goto(`chrome-extension://${id}/onboarding.html`);
await page.evaluate((address: string) => chrome.runtime.sendMessage({ type: "relay.connect", address }), RELAY);
for (let i = 0; i < 80; i++) {
  const status = (await (await fetch(`http://${RELAY}/v1/status`)).json()) as {
    extension?: { connected?: boolean };
  };
  if (status.extension?.connected) break;
  await new Promise((r) => setTimeout(r, 250));
}
console.log("HOLDER READY");
await new Promise((r) => setTimeout(r, HOLD * 1000));
await context.close();
await rm(profile, { recursive: true, force: true });
