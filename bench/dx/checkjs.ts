// What tsc actually says about the page script when it is authored three ways.
//
// The key question is not "does it compile" — with `types: ["bun"]` the bun
// types pull in @types/node, which declares its own `document` as `any`, so
// everything compiles and nothing is checked. The question is whether an error
// *in the page logic* is caught before the device finds it.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OUT = "/tmp/tscheck";
const MOBILE = "/home/node/Documents/GitHub/effing-use/mobile";

// Each candidate has the SAME deliberate bug: `lines.pus(...)` — a typo that
// throws at runtime and compiles in every mode where the variable is `any`.
const snippets = {
  "js-checkjs": `/** @type {string[]} */
const lines = [];
export function snapshot() {
  lines.pus('x');
  return lines;
}
`,
  "ts-no-dom": `const lines: string[] = [];
export function snapshot() {
  lines.pus('x');
  return lines;
}
`,
  "string-raw": `export const RUNTIME = String.raw\`
(function () {
  var lines = [];
  lines.pus('x');
  return lines;
})()
\`;
`,
};

const configs = {
  "es-only": {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      allowJs: true,
      checkJs: true,
      lib: ["ES2022"],
      types: [],
    },
    include: ["*.ts", "*.js"],
  },
  "es-plus-bun-types": {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      allowJs: true,
      checkJs: true,
      lib: ["ES2022"],
      types: ["bun"],
    },
    include: ["*.ts", "*.js"],
  },
  "es-plus-dom": {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      allowJs: true,
      checkJs: true,
      lib: ["ES2022", "DOM"],
      types: [],
    },
    include: ["*.ts", "*.js"],
  },
};

const rows: Array<Record<string, unknown>> = [];
for (const [snipName, source] of Object.entries(snippets)) {
  for (const [cfgName, cfg] of Object.entries(configs)) {
    const dir = join(OUT, `${snipName}-${cfgName}`);
    mkdirSync(dir, { recursive: true });
    const isJs = snipName === "js-checkjs";
    writeFileSync(join(dir, isJs ? "page.js" : "page.ts"), source);
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(cfg, null, 2));
    const p = Bun.spawnSync(["bunx", "tsc", "-p", dir, "--types", ""], {
      cwd: MOBILE,
      stdout: "pipe",
      stderr: "pipe",
    });
    const text = p.stderr.toString() + p.stdout.toString();
    const codes = [
      ...new Set([...text.matchAll(/error (TS\d+)/g)].map((m) => m[1])),
    ];
    rows.push({
      snippet: snipName,
      config: cfgName,
      exit: p.exitCode,
      caught: codes.length > 0,
      codes,
    });
  }
}
console.log(JSON.stringify(rows, null, 2));
