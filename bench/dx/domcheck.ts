// Does @ts-check + a DOM-including tsconfig catch real DOM mistakes in a JS
// page runtime, and does it stay quiet about the framework globals the file
// actually uses (window.Capacitor, innerWidth, on a non-strict globals list)?
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MOBILE = "/home/node/Documents/GitHub/effing-use/mobile";
const OUT = "/tmp/tsdom";

// A faithful slice of the real runtime, including the two shadowing cases.
const good = `/** @ts-check */
// The one script that runs inside the WebView.
var SEL = ["a[href]", "button", "input"].join(",");

/** @param {Element} el */
function visible(el) {
  if (!el || !el.isConnected) return false;
  var r = /** @type {HTMLElement} */ (el).getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return false;
  var cs = getComputedStyle(/** @type {HTMLElement} */ (el));
  if (cs.display === "none" || cs.visibility === "hidden") return false;
  return true;
}

function sig() {
  var body = document.body;
  var vis = 0;
  var els = document.querySelectorAll(SEL);
  for (var i = 0; i < els.length; i++) if (visible(els[i])) vis++;
  var box = { w: innerWidth, h: innerHeight };
  return location.href + "|" + (body ? body.innerText.length : 0) + "|" + vis + "|" + box.w;
}

/**
 * @param {Element} el
 * @returns {{ scroller: string, maxLeft: number }}
 */
function scrollProbe(el) {
  var sc = /** @type {HTMLElement} */ (el).closest("div");
  var s = sc || document.scrollingElement || document.documentElement;
  return { scroller: "document", maxLeft: Math.max(0, s.scrollWidth - s.clientWidth) };
}

var probe = { sig: sig, scrollProbe: scrollProbe };
window.__probe = probe;
`;

// One deliberate DOM mistake: scrollWidht is not a property of Element.
const typo = good.replace("s.scrollWidth", "s.scrollWidht");

const config = (lib: string[], types: string[], checkJs: boolean) =>
  JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        allowJs: true,
        checkJs,
        lib,
        types,
      },
      include: ["runtime.js"],
    },
    null,
    2,
  );

const cases: Array<{
  name: string;
  src: string;
  cfg: ReturnType<typeof config>;
}> = [
  { name: "good/dom", src: good, cfg: config(["ES2022", "DOM"], [], true) },
  {
    name: "good/dom+bun",
    src: good,
    cfg: config(["ES2022", "DOM"], ["bun"], true),
  },
  { name: "typo/dom", src: typo, cfg: config(["ES2022", "DOM"], [], true) },
  {
    name: "typo/dom-but-checkJs-off",
    src: typo,
    cfg: config(["ES2022", "DOM"], [], false),
  },
];

const rows: Array<Record<string, unknown>> = [];
for (const c of cases) {
  const dir = join(OUT, c.name.replace(/[+/]/g, "_"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "runtime.js"), c.src);
  writeFileSync(join(dir, "tsconfig.json"), c.cfg);
  const p = Bun.spawnSync(["bunx", "tsc", "-p", dir, "--types", ""], {
    cwd: MOBILE,
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = p.stderr.toString() + p.stdout.toString();
  const errors = text
    .split("\n")
    .filter((l) => /error TS\d+/.test(l))
    .map((l) => l.replace(/^.*?error /, "error ").slice(0, 110));
  rows.push({ case: c.name, exit: p.exitCode, errors });
}
console.log(JSON.stringify(rows, null, 2));
