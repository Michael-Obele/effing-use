# AGENTS.md

Instructions for an agent (or a person) working **in this repo**. Two shipped
packages, one design: three MCP tools, a small handshake, deltas instead of
re-reading everything.

| Folder     | Package             | Drives                                     | Entry points                                                         |
| ---------- | ------------------- | ------------------------------------------ | -------------------------------------------------------------------- |
| `browser/` | `effing-use`        | headless Chromium via Playwright, or your real Chrome via the companion extension | `src/index.ts` stdio · `src/http.ts` HTTP `:3123` · `src/relay.ts` relay `:19988` · `src/cli.ts` CLI |
| `browser/extension/` | `effing-use-extension` (private) | MV3 extension: `chrome.debugger` → your tabs | WXT: `entrypoints/background.ts` · `entrypoints/content.ts` · `entrypoints/onboarding` · `entrypoints/settings` |
| `mobile/`  | `effing-use-mobile` | an Android/Capacitor WebView via adb + CDP | `src/index.ts` stdio · `src/http.ts` HTTP `:3130`                    |

Each folder is self-contained: own `package.json`, lockfile, tests, `Dockerfile`,
`compose.yaml`. **There is no root `package.json` on purpose.** Run every command
from inside the package it belongs to. The extension is its own WXT package
inside `browser/extension/`, with its own lockfile, because WXT needs its own
build config.

## The gates, and what each one is for

```bash
# browser/
bun install
bun run check     # tsc: the server, THEN tsconfig.dom.json (the page extractor)
bun test          # 99 pass / 3 skip
bun run start:http

# the companion extension (its own package)
cd extension && bun install && bun run check && bun run build
cd .. && bun run test:extension    # builds, then real-extension E2E

# the in-Docker lane (container up, extension connected on the host)
EFFING_RELAY_PORT=20988 docker compose up --build -d
bun scripts/docker-e2e.ts          # real Chrome -> published relay -> MCP in Docker -> :5173

# mobile/
bun install
bun run check     # tsc: the server, THEN tsconfig.runtime.json (the page runtime)
bun test          # 19 pass / 2 skip
MOBILE_LIVE_TEST=1 bun test tests/runtime-live.test.ts   # needs Chrome
```

Two type-check projects per package, and the split is load-bearing:

- The **server** project has no `"DOM"` in `lib`. Deliberate — it means server
  code cannot reference `document` without noticing.
- The **page** project (`tsconfig.dom.json`, `tsconfig.runtime.json`) has DOM
  types and `checkJs`, and includes exactly the one file that runs inside the
  browser/WebView.

Never add `"DOM"` to the server project to make an error go away. Add the file to
the page project instead. Both configs set `noEmit: true`; do not remove it —
without it, `tsc -p` writes `.js` siblings next to every `.ts` and pollutes `src/`.

## Page scripts are real files, not strings

`mobile/src/runtime.js` and `browser/src/browser/raw-fp.js` are ordinary
JavaScript with JSDoc types and `// @ts-check`. They are shipped as text:

- `mobile/src/runtime-source.ts` pulls the runtime in with Bun's text loader
  (`import … with { type: "text" }`).
- `browser/src/browser/raw-fp.js` also exports `RAW_FP_SCRIPT`, its own source
  serialized with `toString()`, which is what `page.evaluate` receives.

Two rules follow, and both are enforced by tests:

1. **No `import`/`export` in `mobile/src/runtime.js`.** It reaches the WebView as
   a statement; a module syntax error there is only discoverable on a device.
   `new Function(RUNTIME)` in `mobile/tests/mobile.test.ts` catches it.
2. **No closure over module scope** in either page script. Everything it needs
   must be inside.

Rationale and measurements: `docs/DX-runtime.md`.

## Where the classic shortcuts are forbidden

These are the shapes that hid defects before. If you reach for one, stop:

| Don't                                                            | Do                                                  | Why                                                                                        |
| ---------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `ok: true` after dispatching an action                           | read the effect back and report it                  | `scroll` reports `moved/delta/from/to`; a no-op returns `atEnd: true` + hint               |
| falling back to a fresh headless Chromium when attach is configured | fail with a clear message, or ask for a tab       | a controlled Chrome has no extension and none of the user's logins; it looks successful and answers the wrong question |
| closing a tab the user lent                                      | `E_TAB_LENT`; only agent-owned tabs close           | the tab is the user's, not ours                                                             |
| trusting any peer on a published relay port                      | keep the peer guard + Origin check, opt in explicitly | Docker NAT makes the host browser look like `172.17.0.1`; that is a reason to configure trust, not to remove the check |
| `catch {}` / `.catch(() => …)` around something the caller needs | let it throw, or return the failure in the envelope | a swallowed `adb` error becomes `E_NO_APP` — a wrong diagnosis with a fix that cannot work |
| a parameter accepted and never read                              | evaluate it or delete it from the schema            | `expect` was declared, schemad, and never read                                             |
| a whole file excluded to silence one finding                     | fix the finding, or suppress that one symbol        | see `fallow.toml`                                                                          |
| a page script as a string literal                                | a `.js` file + `// @ts-check`                       | see above                                                                                  |

`docs/REVIEW-2026-11-22.md` is the current list of open defects of this kind. Read
it before claiming a module is clean.

## fallow — static analysis for both packages

Installed globally (`npm i -g fallow`, `cargo install fallow-cli`, or
`npx fallow …`). Config: [`fallow.toml`](fallow.toml) at the repo root; run from
the root so both packages are analysed in one pass.

```bash
fallow                      # dead-code + dupes + health, one report
fallow dead-code            # unused files / exports / types / deps, cycles
fallow health --hotspots    # complexity: which function to refactor first
fallow health --coverage-gaps   # reachable but untested
fallow dupes                # clone groups with fingerprints
fallow security             # opt-in candidates for a human/agent to verify
fallow audit --base main    # only what a PR changed
fallow fix --dry-run        # then `fallow fix --yes` for the safe ones
```

Machine-readable, for an agent:

```bash
fallow dead-code --format json --quiet 2>/dev/null || true
```

Exit `1` means "findings exist" (normal), `2` means a real error. Always
`|| true` in scripts, and never merge stderr into stdout (`2>&1` corrupts JSON).

Before deleting anything it calls unused:

```bash
fallow dead-code --trace <file>:<export>          # or --type-aware --symbol-impact
```

That is not ceremony: in this repo the default report is _wrong_ about a dozen
exports that are used inside their own file (`ACT` → `v.picklist(ACT)`,
`runAdb` → six callers in `adb.ts`). `fallow.toml` sets
`ignoreExportsUsedInFile = true` for exactly that, which takes the report from 36
findings to the 13 that are real. Trace before deleting regardless.

### What the config silences, and why

Read [`fallow.toml`](fallow.toml) — every non-default key has a comment stating
the claim it encodes. Two entries are load-bearing:

- `ignoreExportsUsedInFile = true` — removes file-local noise (21 of 36
  findings). Narrow enough that a genuinely dead export still reports.
- `ignoreExports` for `computeDelta` in `browser/src/browser/delta.ts` and
  `mobile/src/diff.ts` — those two files are deliberate vendored copies (a
  package cannot import outside its own tarball), and
  `mobile/tests/parity.test.ts` fails the suite if they drift.

If you add an entry, say which finding it hides and why that finding is
intended. An unexplained suppression is the thing this file exists to prevent.

### Known baseline (2026-11-22)

| Metric                    | Value             | Read it as                                                             |
| ------------------------- | ----------------- | ---------------------------------------------------------------------- |
| dead-code findings        | 13 unused exports | real; trace before deleting                                            |
| duplication               | 16.1% of lines    | structural: the vendored pairs + the three tool modules per package    |
| functions above threshold | 52                | concentrated in `doAct` (619 L), `runAct` (491 L), `doObserve` (286 L) |

`threshold = 0.16` in `fallow.toml` is a baseline, not a target: it fails a run
that gets _worse_. Lower it when the vendored copies are next touched.

### The 13 open dead-code findings

Reproduce: `fallow dead-code --format json --quiet 2>/dev/null` from the repo
root. Each has zero references anywhere — trace before deleting, since several
are kept deliberately as internal-API surface:

| File                              | Export                   |
| --------------------------------- | ------------------------ |
| `browser/src/browser/bridge.ts`   | `closeBridges`           |
| `browser/src/browser/delta.ts`    | `clearDelta`             |
| `browser/src/browser/delta.ts`    | `isDirty`                |
| `browser/src/browser/delta.ts`    | `markClean`              |
| `browser/src/browser/delta.ts`    | `markDirty`              |
| `browser/src/browser/identity.ts` | `extractRawFingerprints` |
| `browser/src/browser/identity.ts` | `fingerprintEquals`      |
| `browser/src/browser/record.ts`   | `getActiveName`          |
| `browser/src/browser/state.ts`    | `clearState`             |
| `mobile/src/adb.ts`               | `appPid`                 |
| `mobile/src/journal.ts`           | `clearJournalState`      |
| `mobile/src/runtime-source.ts`    | `RUNTIME`                |
| `mobile/src/session.ts`           | `findSession`            |

`markDirty`/`markClean`/`isDirty`/`clearDelta` are the delta-state API the
browser engine never wired up; `fingerprintEquals` is the only consumer of
`fp.box` and is itself unused; `RUNTIME` is consumed through `page.ts`.

## House rules

- **Ask before anything slow, metered or irreversible**: builds, publishes,
  `docker compose up`, deploys, deletes. Publishing is tag-driven
  (`v*` → `browser/`, `mobile-v*` → `mobile/`); see `docs/RELEASING.md`.
- **Verify with evidence, never assumption.** A passing gate is a command and its
  exit code, not "should work now".
- **Measurements live in `bench/`.** `bun bench/mcp-size.ts <cmd>` produces the
  `tools/list` byte counts quoted in READMEs — rerun it rather than editing a
  number by hand. Byte counts have drifted before, into the agent-facing
  `SKILL.md` where an agent uses them to budget context.
- **Don't duplicate across packages with no guard.** If two files must stay
  identical, add a parity test like `mobile/tests/parity.test.ts`.
- **Docs claim only what was run.** If a README says "verified", the command or
  the session that verified it should be findable.
- Prettier is the only formatter; there is no linter. Don't write "linted" in a
  comment.
