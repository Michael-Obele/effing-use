# Changelog

Notable changes per release. Format loosely follows [Keep a Changelog](https://keepachangelog.com/); this project uses [Semantic Versioning](https://semver.org/).

## Unreleased

- **Zen browser lane, and an explicit window selector.** `EFFING_ATTACH=zen`
  drives a running Zen over WebDriver BiDi instead of launching Chromium:
  sessions recover from a zombie BiDi client, Zen tabs are browsing contexts,
  and a window you lend is never closed. All three tools and the CLI now accept
  a `window` selector (Zen context id or URL prefix; Chrome attach URL prefix;
  rejected in launch mode) so a call names its target instead of taking
  whatever is current. Chrome extensions still need "Allow in Incognito" to see
  Incognito tabs. `tools/list` grows from 5,235 to 5,805 bytes.

- **Extension no longer errors on tab close.** Badge writes raced tab close ("No tab
  with id" uncaught in the service worker, shown under chrome://extensions >
  Errors); every `chrome.action.setBadge*` call now goes through one caught
  helper, the toolbar-click handler reports failures to the relay log, and the
  extension ships a real `icon/128.png` (notifications before had no icon to
  load). Launches also strip `--disable-blink-features=AutomationControlled`:
  current Chrome flags it unsupported (yellow infobar) and it no longer hides
  `navigator.webdriver`.

- **Your real browser, through a companion extension and a loopback relay.**
  New `EFFING_ATTACH=cdp` lane: instead of launching Chromium, effing-use
  attaches over CDP to a relay (`src/relay.ts`, default `127.0.0.1:19988`) that
  the MV3 extension (`extension/`, WXT + Svelte) dials into. The extension
  executes `chrome.debugger` commands on tabs, and the relay presents a
  Chrome-shaped CDP endpoint so the existing Playwright engine runs unchanged.
  Agent tabs are grouped and closed when idle; the toolbar button lends a tab
  (and takes it back); `browser_act action=handoff` shows a "Your turn" card and
  locks agent input until the user presses Continue. The relay only accepts
  loopback or explicitly trusted private peers (Docker's published port makes
  the host browser look like `172.17.0.1`), checks the `chrome-extension://`
  Origin, and can require a pairing code on remote relays. Docker publishes
  `19988` and runs attach mode by default; `bun scripts/docker-e2e.ts` drives
  `http://127.0.0.1:5173` through the real extension from a container.
  Tests: relay protocol/security/registry/pairing units, a CDP-shim integration
  suite that puts Playwright in front of the relay, a real-extension E2E, and
  the Docker cross-boundary run.
- **Artifact paths you choose, and a way to find them again.**
  `browser_observe kind=screenshot` (and `kind=pdf` / `trace_start` on
  `browser_extract`) now accept `path`, `dir` and `filename`. A relative path or
  dir resolves against `OUTPUT_DIR`, never against the server's working
  directory — which under Docker was a path inside the container, so the file the
  caller was told about could not be opened. Every artifact reply now carries an
  **absolute** path. New `browser_observe kind=artifacts` lists what is already
  under `OUTPUT_DIR`, newest first, with byte counts; it answers from the
  filesystem and never launches a browser. The CLI forwards the same flags, e.g.
  `effing-use observe --kind screenshot --path thrift-and-credit/reports-746.png`.
  13 new tests in `tests/artifacts.test.ts`; `tools/list` measured at 5215 bytes.
- **`RAW_FP_SCRIPT` is authored in `src/browser/raw-fp.js`.** A real JavaScript
  file with JSDoc and `// @ts-check`, exported both as a function (for
  `page.evaluate`) and as `RAW_FP_SCRIPT` (its serialized source). The
  fingerprint semantics — implicit ARIA role, accessible name, contextual text —
  are documented where the code is. `tsconfig.dom.json` type-checks it with DOM
  types, and `bun run check` now runs both projects.

## [0.4.0] — 2026-11-19

Long-session debugging: evidence now survives the in-memory rings, context
compaction, and idle reaping.

### Added

- **Persistent session journal** — append-only per-session JSONL at
  `${OUTPUT_DIR}/sessions/<session-id>/journal.jsonl`, with `journal.1.jsonl`
  rotation. Enabled by default; redacted by default; each string field clipped to
  4,000 chars. Config: `EFFING_JOURNAL` (default on), `EFFING_JOURNAL_MAX_BYTES`
  (default 2,000,000).
- **Browser event capture** — console, page errors, failed requests, responses,
  main-frame navigation, and crashes, all journaled.
- `browser_observe kind=errors` — deduplicated page errors, console errors, and
  network failures with first/last seen and counts.
- `browser_observe kind=console` / `kind=network` — journal-backed reads with
  `since`, `filter`, `level`, `offset`, and `limit` (default 20, cap 200). Keys
  `logs` / `requests` are unchanged; when the journal is disabled these fall back
  to the in-memory rings.
- `browser_extract kind=timeline` — one compact line per call/event
  (default 100, cap 500).
- **Call journaling** — every tool call is recorded (tool, key, duration, ok,
  code, url, path). Every error envelope now carries a `journal` path so evidence
  can be read without re-running the flow.
- **CPU telemetry** — `GET /metrics` (Prometheus text) and `GET /debug` (JSON)
  on the HTTP server: per-tool timings, slow-call list, session idle age.

### Changed

- DOM change detection and `text`-expect use `textContent` (layout-free) instead
  of `innerText`, and the element fingerprint no longer calls
  `getBoundingClientRect` in the hot path — cheaper snapshots under software GL.
- `compose.yaml` caps the container at 2 CPUs / 2 GB and ships idle-lifecycle,
  asset-blocking, and settle defaults.

### Notes

- The MCP surface stays at 3 tools; `tools/list` is 10,620 bytes.
- No request/response bodies, snapshot history, eval, frames, or HAR in this
  release. See `docs/PLAN-debug-sessions.md` for the deferred map.

## [0.3.1] — 2026-09-30

- Live multi-site benchmark, scoped-ref, slow-load, and `looksEmpty` fixes. See
  `docs/FINDINGS.md`.

## [0.3.0] — 2026-09-29

- Loopback bridge, delta/macro/replay fixes, `host.docker.internal` support.
