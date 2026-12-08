/**
 * Runs INSIDE the effing-use container (docker exec). Prints a timestamped
 * trace with hard timeouts so a hang names its step instead of timing out the
 * whole MCP call.
 */
import { loadConfig } from "../src/config.js";
import { getPage, getContext } from "../src/browser/session.js";

const t0 = Date.now();
const log = (message: string) => console.error(`${Date.now() - t0}ms ${message}`);
const withTimeout = <T,>(promise: Promise<T>, ms: number, name: string): Promise<T> =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`TIMEOUT ${name}`)), ms)),
  ]);

const config = loadConfig();
log(`config attach=${config.attach} cdpUrl=${config.cdpUrl}`);
const page = await withTimeout(getPage(config, "probe"), 20_000, "getPage");
log(`getPage -> ${page.url()}`);
const context = await withTimeout(getContext(config, "probe"), 5_000, "getContext");
log(`getContext -> ${context.pages().length} pages`);
await withTimeout(page.goto("http://127.0.0.1:5173/", { waitUntil: "domcontentloaded", timeout: 15_000 }), 20_000, "goto");
log(`goto -> ${page.url()} title=${await page.title()}`);
const evaluated = await withTimeout(page.evaluate(() => document.body?.textContent?.slice(0, 40) ?? ""), 10_000, "evaluate");
log(`evaluate -> ${JSON.stringify(evaluated)}`);
process.exit(0);
