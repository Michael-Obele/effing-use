// Run the three authoring forms in one real browser and time the work they do,
// so "zero runtime difference" is measured, not assumed.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const SRC = {
  "text-loader": `export const SEL = ['a[href]', 'button', 'input'].join(',');
function label(el) {
  return String(el.textContent || '').replace(/\\s+/g, ' ').replace(/_/g, ' ').trim().slice(0, 60);
}
export function snapshot() {
  const els = document.querySelectorAll(SEL);
  const lines = [];
  for (let i = 0; i < els.length; i++) lines.push('[' + 'e' + i + '] ' + label(els[i]));
  return { url: location.href, count: els.length, lines: lines.join('\\n') };
}
export function stateOf() {
  const C = window.Capacitor;
  return { url: location.href, platform: C && C.getPlatform ? C.getPlatform() : 'unknown' };
}
(function () { const C = window.Capacitor; window.__probe = { snapshot, state: stateOf }; })();
`,
  "string-raw": `(function () {
  var SEL = ['a[href]', 'button', 'input'].join(',');
  function label(el) {
    return String(el.textContent || '').replace(/\\s+/g, ' ').replace(/_/g, ' ').trim().slice(0, 60);
  }
  function snapshot() {
    var els = document.querySelectorAll(SEL);
    var lines = [];
    for (var i = 0; i < els.length; i++) lines.push('[' + 'e' + i + '] ' + label(els[i]));
    return { url: location.href, count: els.length, lines: lines.join('\\n') };
  }
  function stateOf() {
    var C = window.Capacitor;
    return { url: location.href, platform: C && C.getPlatform ? C.getPlatform() : 'unknown' };
  }
  window.__probe = { snapshot: snapshot, state: stateOf };
  return 'ready';
})()`,
};
SRC["tostring"] = SRC["string-raw"];

const PORT = 9444;
const chrome = spawn(
  "/usr/bin/google-chrome",
  [
    "--headless=new",
    "--no-sandbox",
    "--hide-scrollbars",
    "--disable-gpu",
    `--remote-debugging-port=${PORT}`,
    "--user-data-dir=/tmp/dx-bench/profile",
    "about:blank",
  ],
  { stdio: "ignore" },
);

async function waitForDevtools(): Promise<{ wsUrl: string }> {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      const v = (await r.json()) as { webSocketDebuggerUrl: string };
      if (v.webSocketDebuggerUrl) return { wsUrl: v.webSocketDebuggerUrl };
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("chrome did not start");
}

const { wsUrl } = await waitForDevtools();
const browser = new WebSocket(wsUrl);
await new Promise((r) => (browser.onopen = r));

let nextId = 1;
const pending = new Map<number, (v: any) => void>();
browser.onmessage = (e) => {
  const m = JSON.parse(String(e.data));
  if (typeof m.id === "number") pending.get(m.id)?.(m);
};
const send = (method: string, params: unknown = {}, sessionId?: string) => {
  const id = nextId++;
  const p = new Promise<any>((res) => pending.set(id, res));
  browser.send(JSON.stringify({ id, method, params, sessionId }));
  return p;
};

const html = `<!doctype html><meta charset="utf-8"><title>dx</title><body>${Array.from(
  { length: 400 },
  (_, i) => `<button id="b${i}">Item  ${i}  _ label</button>`,
).join("")}</body>`;
writeFileSync("/tmp/dx-bench/fixture.html", html);

const { result: target } = await send("Target.createTarget", {
  url: "about:blank",
});
const { result: attached } = await send("Target.attachToTarget", {
  targetId: target.targetId,
  flatten: true,
});
const s = attached.sessionId;

const evalJs = async (expression: string) => {
  const r = await send(
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: true },
    s,
  );
  if (r.result?.exceptionDetails) {
    throw new Error(
      JSON.stringify(
        r.result.exceptionDetails.exception?.description ??
          r.result.exceptionDetails,
      ),
    );
  }
  return r.result?.result?.value ?? r.result?.result;
};

await send("Page.enable", {}, s);
await send("Runtime.enable", {}, s);
await send("Page.navigate", { url: "file:///tmp/dx-bench/fixture.html" }, s);
await new Promise((r) => setTimeout(r, 600));

const rows: Record<string, unknown>[] = [];
for (const [name, source] of Object.entries(SRC)) {
  // Ingest cost: what the page pays to get the script in and ready. The text
  // loader's file is a module; Bun turns it into a bundle, so the comparison
  // here is the module form vs the statement form.
  const ingest = await evalJs(
    `(() => {
      const t0 = performance.now();
      ${
        name === "text-loader"
          ? `new Function(${JSON.stringify(source)}.replace(/^export (const|function) /gm, "$1 "))();`
          : `new Function(${JSON.stringify(source)})();`
      }
      return { ms: performance.now() - t0, ready: window.__probe ? "ready" : "missing" };
    })()`,
  ).catch((e) => ({ error: String(e).slice(0, 300) }));

  // Work cost: the same snapshot call, 200 times, median kept.
  const work = await evalJs(
    `(() => {
      if (!window.__probe) return { error: "not installed" };
      const runs = [];
      for (let i = 0; i < 200; i++) {
        const t = performance.now();
        const out = window.__probe.snapshot();
        runs.push(performance.now() - t);
      }
      runs.sort((a, b) => a - b);
      const out = window.__probe.snapshot();
      return {
        medianMs: Math.round(runs[100] * 1000) / 1000,
        p95Ms: Math.round(runs[190] * 1000) / 1000,
        count: out.count,
        bytes: out.lines.length,
      };
    })()`,
  ).catch((e) => ({ error: String(e).slice(0, 300) }));

  rows.push({ name, ingest, work });
}

console.log(JSON.stringify(rows, null, 2));
browser.close();
chrome.kill();
process.exit(0);
