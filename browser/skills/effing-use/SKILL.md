---
name: effing-use
description: Drive a headless Chromium browser through 3 token-efficient MCP tools (browser_act, browser_observe, browser_extract). Use when automating web pages, scraping structured data, screenshotting UIs, filling forms, or testing web flows.
license: MIT
compatibility: Requires the effing-use MCP server (Bun + Playwright Chromium). Works over stdio or Streamable HTTP at /mcp.
metadata:
  repo: Michael-Obele/effing-use
  tools: browser_act,browser_observe,browser_extract
---

# effing-use — token-efficient browser control

Three tools cover 100% of the interaction surface at ~4–10x lower token
cost than 21-tool browser servers. `tools/list` is ~5.2KB (measured with
`bun bench/mcp-size.ts bun browser/src/index.ts`).

## The loop (always follow this order)

1. `browser_observe` with `kind: "snapshot"` → get `[eN]` refs. Default is `mode: "delta"` (`[changed]`/`[removed]` lines since last observe; `unchanged:true` when the page is quiet — navigation automatically forces a fresh `mode: "full"`). Use `mode: "full"` for a complete dump, `scope: "<css>"` to observe a subtree.
2. `browser_act` to interact (`open`, `click`, `fill`, `type`, `press`, `select`, `check`, `wait`, …). Add `expect: "url~/dashboard"` or `text~/Saved/` for deterministic post-conditions.
3. `browser_observe` with `kind: "snapshot"` again — delta returns `unchanged:true` if nothing changed, or `[changed]`/`[removed]` lines.
4. `browser_extract` with `kind: "text" | "table" | "query" | "state"` → scrape or read task state.

Rules:

- Never guess refs. Re-snapshot after every navigation (refs are page-keyed — a cross-page stale ref returns `E_NOT_FOUND`). On a same-page re-render the engine rebinds only an UNAMBIGUOUS identity match (result carries `rebound:true`); if the fingerprint matches several elements it fails with `E_STALE` instead of guessing — re-observe.
- Prefer `batch`: one `browser_act` with `steps[]` for fill+press flows (max 20 steps, stops on first error).
- Large outputs are files under `.browser-use/` (gitignored). Read the path, not the preview.
- Snapshots are capped at `OUTPUT_MAX_CHARS` (default 4000) with `…[truncated N chars, see file]`.
- After an uncertain mutation the engine sets `mustObserve:true` — next mutation fails with `E_MUST_OBSERVE` until you observe.

## Tool cheat sheet

**browser_act** — `action` + optional `target` (e-ref, `role=` selector, or CSS) + `value` + `expect` + `approve`:
`open`/`goto` (URL in `value`), `click`, `dblclick`, `fill`, `type`,
`press` (key like `Enter`), `select`, `check`/`uncheck`, `hover`,
`drag` (start in `target`, end in `value`), `upload` (comma-separated paths in `value`),
`scroll` (`up`/`down`/`top`/`bottom` or a target), `back`/`forward`/`reload`,
`wait` (`ms:500`, `text:Saved`, or a ref), `dialog_accept`/`dialog_dismiss` (arm before the triggering step),
`resize` (`1280x800` in `value`), `tab_new`/`tab_select`/`tab_close`, `close`,
`goal` (deterministic add-todo/search planner, else `E_GOAL_UNCLEAR` + `suggestedSteps`; counts as a mutation — subject to the `mustObserve` guard, evidence, and recording),
`batch` (needs `steps[]`), `note` (append to task state), `record_start`/`record_stop` (capture flow), `compile` (standalone `.ts` + SKILL.md; selectors resolved id → name → ARIA → data-\* → placeholder → text), `replay` (deterministic replay; runs benign steps, halts AT approval-gated steps).
`expect` mini-language: `url~<regex>` | `text~<regex>` | `visible=<css>` | `gone=<css>` — evaluated in code, returns `E_EXPECT` or `E_BAD_EXPECT`.

**browser_observe** — read-only: `snapshot` (e-refs, `mode: full|delta` default delta, `scope: <css>`), `screenshot` (file path,
`full` page by default), `url`, `title`, `console` (last N, `limit`),
`network` (method/url/status ring), `tabs`, `focused` (activeElement HTML).

**browser_extract** — `text`, `html`, `table` (≤100 rows as JSON),
`query` (`selector` + `mode: text|href|json`), `pdf` (headless Chromium only),
`trace_start`/`trace_stop` (Playwright trace zip), `state` (task notes + lastActions ring).

Errors always come back as `{ ok: false, code, message, hint }` with codes
`E_NOT_FOUND | E_TIMEOUT | E_NO_PAGE | E_BAD_INPUT | E_GOAL_UNCLEAR | E_STALE | E_EXPECT | E_BAD_EXPECT | E_MUST_OBSERVE | E_APPROVAL_REQUIRED` — never a stack trace.

## CLI face (same engine, no MCP client needed)

```bash
effing-use observe --kind snapshot --mode delta --session dev
effing-use act --action click --target e5 --expect 'url~/dashboard' --session dev
effing-use extract --kind state --session dev
```

Set `EFFING_USE_URL` (default `http://localhost:3123/mcp`). Requires a running `bun src/http.ts` server.

## Debugging a long session

Every session writes an append-only JSONL journal
(`${OUTPUT_DIR}/sessions/<id>/journal.jsonl`, redacted, enabled by default). Tool
calls, console, page errors, responses, failed requests, navigation, and crashes
all land there, so evidence survives the 50-entry in-memory rings, context
compaction, and idle reaping.

```bash
browser_observe kind=errors                            # deduped page/console/network failures
browser_observe kind=console level=error since=10m     # filtered console (logs key kept)
browser_observe kind=network filter=/api/ since=10m    # responses + failures (requests key kept)
browser_extract kind=timeline since=1h limit=100       # one compact line per call/event
```

- `since` is ISO or relative (`30s`/`5m`/`2h`/`1d`); `filter` is a case-insensitive
  substring over type + url + record; `offset`/`limit` paginate (console/network
  cap 200, timeline cap 500); results carry `total` and `truncated`.
- Every error envelope includes `journal: <path>` — read it instead of re-running
  the flow.
- `EFFING_JOURNAL=0` disables the journal (console/network then fall back to the
  in-memory rings). `EFFING_JOURNAL_MAX_BYTES` caps disk use (default 2 MB, one
  rotated `journal.1.jsonl`).
- For long manual sessions, disable the idle reaper so the page survives:
  `EFFING_IDLE_TTL_MS=0 EFFING_BROWSER_TTL_MS=0`.

## Record → replay

```bash
# via MCP
browser_act action=record_start value=my-flow
# ... do the flow ...
browser_act action=record_stop
browser_act action=compile value=my-flow   # -> .browser-use/macros/my-flow.{ts,md}
browser_act action=replay value=my-flow    # runs benign steps, halts AT the first
                                           # approval-gated step → E_APPROVAL_REQUIRED
                                           # { step: N (1-indexed), completed: C }
browser_act action=replay value=my-flow approve=true   # resumes at the gate; the
                                           # benign prefix is NOT re-run (cursor)
```

## Setup

See [references/setup.md](references/setup.md) for install (local Bun,
Docker, VS Code `mcp.json` entries), port config (`EFFING_PORT`), and the
`.browser-use/` gitignore contract. See [references/troubleshooting.md](references/troubleshooting.md)
for port conflicts, Chromium sandbox notes, and the `doQuery` arity lesson.
