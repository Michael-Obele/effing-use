# Two ways to author the page runtime

The script that runs inside the WebView lives in `mobile/src/runtime.ts` as a
`String.raw` literal. This compares that against two alternatives on the things
that actually decide it: what the toolchain can see, what the browser pays, and
what a bug costs you.

Reproduce with:

```bash
cd mobile && bun ../bench/dx/page.ts      # type check + bundle per form
cd ../ && bun bench/dx/runtime.ts         # ingest + per-call cost in Chrome
```

## The three forms

| Form          | How it is authored                                 | What the product ships       |
| ------------- | -------------------------------------------------- | ---------------------------- |
| `string-raw`  | `export const RUNTIME = String.raw\`…\``           | the literal, byte for byte   |
| `text-loader` | `src/runtime.js`, imported `with { type: "text" }` | the file contents, unchanged |
| `tostring`    | a normal function, serialized with `fn.toString()` | the transpiled function body |

## 1. Toolchain: can a bug be caught before the device?

The decisive test is not "does it compile" — all three compile. It is whether a
typo inside the page script produces an error. Each form carries the same
deliberate bug (`lines.pus(...)`, which throws at runtime), checked under the
three configs a TypeScript user could plausibly pick:

| Form                           | `lib: ES2022` only | `types: ["bun"]` (this repo) | `lib: ES2022,DOM` |
| ------------------------------ | ------------------ | ---------------------------- | ----------------- |
| `string-raw`                   | **not caught**     | **not caught**               | **not caught**    |
| `text-loader` + `// @ts-check` | caught (`TS2551`)  | caught (`TS2551`)            | caught (`TS2551`) |
| `tostring` (a real function)   | caught (`TS2551`)  | caught (`TS2551`)            | caught (`TS2551`) |

`TS2551` is "property `pus` does not exist on type `string[]`… did you mean `push`?".

Two things fall out of that table:

- **`String.raw` is the only form the type checker cannot see.** No config
  rescues it, because to `tsc` the program is one string literal. The hazard is
  not theoretical: `mobile/src/runtime.ts` currently has `var visible = 0`
  shadowing `function visible`, and `var box = el.getBoundingClientRect()`
  shadowing `function box`. Neither is a bug; neither has ever been _looked at_
  by a parser.
- **`types: ["bun"]` does not disable DOM checking, as I expected it would.**
  Bun's types pull in `@types/node`, and `@types/node` keeps `document` only in
  its _global_ augmentation — not in `globals.d.ts` — so a plain
  `"types": ["bun"]` build does not get it. A `text-loader` file therefore needs
  `// @ts-check` and one `lib` line to be checked, and gets it without touching
  the server's own `document` shadowing risk.

### With DOM checking on, does it catch real mistakes?

A faithful slice of the runtime (`visible`, `sig`, `scrollProbe`, the two
shadowing locals) as `runtime.js`, checked with `lib: ["ES2022","DOM"]`,
`allowJs`, and `checkJs`:

| Case                           | Result                                                                                                                                   |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| clean file, `checkJs: true`    | **1 error, and it is a real one**: `window.__probe` is not on `Window` (`TS2551`). Fix is one `Object.assign(window, …)` or a JSDoc cast |
| same file + `scrollWidht` typo | `TS2551: Property 'scrollWidht' does not exist on type 'Element'. Did you mean 'scrollWidth'?`                                           |
| same file, `checkJs: false`    | **0 errors** — nothing checked                                                                                                           |

So the win is real and specific: with DOM types and `checkJs` on, a misspelled
DOM property is caught at review time instead of on a device. Without the flag,
a `.js` file is checked exactly as thoroughly as the `String.raw` literal (not at
all). The flag is the whole difference.

## 2. Bundle size

Same logic in all three; the numbers are `bun build --target=bun` output.

| Form          | Authored | Bundled   |
| ------------- | -------- | --------- |
| `text-loader` | 647 B    | **642 B** |
| `string-raw`  | 733 B    | 769 B     |
| `tostring`    | 863 B    | 801 B     |

The text loader's bundle is the file verbatim. `String.raw` is slightly larger
because the surrounding `export const RUNTIME = "…"` wrapper survives into the
output, and `tostring` keeps the transpiled function plus the call that
serializes it. All three are noise next to `tools/list` (~3.9 KB) — this is not
a reason to pick one.

## 3. Browser: what the page pays

Measured in real Chrome (CDP, `--headless=new`), 400-element fixture, same
DOM work in every case (`snapshot()` over 400 elements, 200 iterations, median
and p95), three runs:

| Form          | Ingest (ms) | `snapshot()` median (ms) | p95 (ms)  |
| ------------- | ----------- | ------------------------ | --------- |
| `text-loader` | 0.4 – 0.8   | 0.6 – 0.7                | 1.2 – 1.3 |
| `string-raw`  | 0.1 – 0.3   | 0.6                      | 1.0 – 1.1 |
| `tostring`    | 0 – 0.1     | 0.5 – 0.6                | 0.9 – 1.1 |

Every difference is under a millisecond and overlaps between runs. Ingest is a
one-off `new Function` per document; the per-call work is identical because it
is the same code doing the same DOM reads. **Performance does not decide this.**

## 4. What changes in the repo

A `text-loader` conversion is three files and one deleted test group:

```
mobile/src/runtime.js      the IIFE, verbatim, plus // @ts-check
mobile/src/runtime.d.ts    declare const SOURCE: string; export default SOURCE;
mobile/src/runtime.ts      export { default as RUNTIME } from "./runtime.js" with { type: "text" };
```

- `mobile/tests/mobile.test.ts`: the "contains no template interpolation" test
  and any backtick guard become meaningless (that failure mode cannot occur in a
  file). Keep `new Function(RUNTIME)` — it is what catches a stray `import`
  (measured: `new Function` rejects `import`/`export` with a syntax error), which
  is the one new hazard a real file introduces.
- `mobile/tsconfig.json`: add `"allowJs": true`, and check the runtime with
  `// @ts-check` in the file. Do **not** add `"DOM"` to the package's `lib` —
  that would let server code reference `document` unnoticed.
- `mobile/Dockerfile` (`COPY src ./src`) and `package.json` (`files: ["src"]`)
  already cover a new file under `src/`.

## The same question for the browser package

`browser/src/browser/identity.ts` exports `RAW_FP_SCRIPT` as a template literal
(not `String.raw`) — the same shape, ~55 lines, evaluated with
`page.evaluate(RAW_FP_SCRIPT)`. It is a genuine `String.raw` candidate for the
same reasons, but it is a third of the size and Playwright's `page.evaluate(fn)`
already accepts a real function, so the browser package has a cheaper option
than the mobile one: author the extractor as a function and pass the function
itself, letting Playwright serialize it.

No other `String.raw` exists in either package (`grep -rn "String.raw"` over
both `src/` trees returns only `mobile/src/runtime.ts`).

## Verdict

Runtime is a wash, bundle size is a wash, and the only durable difference is
that one form can be type-checked and the others cannot. That argues for
`text-loader` on DX grounds and against keeping `String.raw` — with the caveat
that the win is _availability_ of checking, not checking by default: it needs
`// @ts-check` and a separate `tsconfig` that includes `"DOM"` to actually
catch DOM mistakes inside the script.
