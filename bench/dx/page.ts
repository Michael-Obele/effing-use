// Measures what each authoring form costs the toolchain, not just the server.
//
// For every candidate, run the project's real type check twice — once without
// the DOM lib (fails to compile the page script at all) and once with it
// (compiles, but now `document` type-checks everywhere in the package) — then
// build the artifact the product would ship.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OUT = "/home/node/Documents/GitHub/effing-use/mobile/.dx-bench"; // inside the package so `bun` types resolve
const MOBILE = "/home/node/Documents/GitHub/effing-use/mobile";

type Candidate = { name: string; file: string; source: string; dts?: string };

// ── 1. Text loader: the file IS the script ───────────────────────────────
// A real .js file: regex, newline, backtick — nothing escaped.
const textLoaderJs = `// real file, no escaping: /\\s+/g, "\\n", \`tick\`
export const SEL = ['a[href]', 'button', 'input'].join(',');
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
`;

const dtsForTextLoader = `declare const SOURCE: string;
export default SOURCE;
`;

const consumerTs = `import RUNTIME from "./page.js" with { type: "text" };
export const RUNTIME_STRING: string = RUNTIME;
export const RUNTIME_BYTES: number = RUNTIME.length;
`;

// ── 2. String.raw: the script as mobile/src/runtime.ts has it today ──────
const stringRawTs = `export const RUNTIME = String.raw\`
(function () {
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
})()
\`;
`;

// ── 3. toString(): authored as a function, serialized at runtime ─────────
const toStringTs = `/** The page runtime. Must not close over module scope. */
function pageRuntime() {
  const SEL = ['a[href]', 'button', 'input'].join(',');
  function label(el: any) {
    return String(el.textContent || '').replace(/\\s+/g, ' ').replace(/_/g, ' ').trim().slice(0, 60);
  }
  function snapshot() {
    const els = document.querySelectorAll(SEL);
    const lines: string[] = [];
    for (let i = 0; i < els.length; i++) lines.push('[' + 'e' + i + '] ' + label(els[i]));
    return { url: location.href, count: els.length, lines: lines.join('\\n') };
  }
  function stateOf() {
    const C = (window as any).Capacitor;
    return { url: location.href, platform: C && C.getPlatform ? C.getPlatform() : 'unknown' };
  }
  (window as any).__probe = { snapshot: snapshot, state: stateOf };
  return 'ready';
}
export const RUNTIME = '(' + pageRuntime.toString() + ')()';
`;

const candidates: Candidate[] = [
  {
    name: "text-loader",
    file: "page.js",
    source: textLoaderJs,
    dts: dtsForTextLoader,
  },
  { name: "string-raw", file: "page.ts", source: stringRawTs },
  { name: "tostring", file: "page.ts", source: toStringTs },
];

const tsconfig = (lib: string) =>
  JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      allowJs: true,
      lib: lib === "dom" ? ["ES2022", "DOM"] : ["ES2022"],
      types: ["bun"],
    },
    include: ["*.ts", "*.js"],
  });

function tsc(dir: string) {
  const p = Bun.spawnSync(["bunx", "tsc", "-p", dir], {
    cwd: MOBILE,
    stderr: "pipe",
    stdout: "pipe",
  });
  const lines = (p.stderr.toString() + p.stdout.toString())
    .split("\n")
    .filter((l) => /error TS\d+/.test(l));
  const byCode: Record<string, number> = {};
  for (const l of lines) {
    const code = /error (TS\d+)/.exec(l)?.[1] ?? "?";
    byCode[code] = (byCode[code] ?? 0) + 1;
  }
  return { exit: p.exitCode, errors: lines.length, byCode };
}

const rows: Array<Record<string, unknown>> = [];
for (const c of candidates) {
  const row: Record<string, unknown> = {
    name: c.name,
    authoredBytes: c.source.length,
  };
  for (const [mode, lib] of [
    ["noDom", "es"],
    ["withDom", "dom"],
  ] as const) {
    const dir = join(OUT, "tsc-" + c.name + "-" + mode);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, c.file), c.source);
    if (c.dts) writeFileSync(join(dir, "page.d.ts"), c.dts);
    if (c.name === "text-loader")
      writeFileSync(join(dir, "consumer.ts"), consumerTs);
    writeFileSync(join(dir, "tsconfig.json"), tsconfig(lib));
    row[mode] = tsc(dir);
  }

  const src = join(OUT, "src", c.file);
  mkdirSync(join(OUT, "src"), { recursive: true });
  mkdirSync(join(OUT, "build"), { recursive: true });
  writeFileSync(src, c.source);
  const b = Bun.spawnSync(
    [
      "bun",
      "build",
      src,
      "--target=bun",
      "--outfile",
      join(OUT, "build", c.name + ".js"),
    ],
    { cwd: OUT },
  );
  row.buildExit = b.exitCode;
  row.bundleBytes =
    b.exitCode === 0
      ? (await Bun.file(join(OUT, "build", c.name + ".js")).text()).length
      : 0;
  rows.push(row);
}

console.log(JSON.stringify({ rows }, null, 2));
