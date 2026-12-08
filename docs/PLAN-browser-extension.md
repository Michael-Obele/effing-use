# Real-browser control via a companion extension

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or `executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let an agent drive the user's real, already-signed-in Chrome through a companion MV3 extension and a loopback relay, while the existing three tools and the Playwright engine stay unchanged above the transport.

**Architecture:** The extension dials out to a loopback relay and executes CDP commands through `chrome.debugger`. The relay presents a Chrome-compatible CDP endpoint, so the MCP server only changes from `chromium.launch()` to `chromium.connectOverCDP()`. Tab ownership, lending, handoff and pairing are enforced by the relay and the extension, not by the prompt.

**Tech Stack:** Bun 1.4+, TypeScript 5.x, Playwright 1.63 (already a dependency), `tmcp` + Valibot (already), Chrome MV3 APIs (`debugger`, `tabs`, `tabGroups`, `storage`, `alarms`, `scripting`, `notifications`). No new runtime dependencies.

## Status (2026-12-06)

Built and verified on this machine. The plan below is the design; this block is
what actually shipped, including where reality disagreed with it.

**Shipped**

- **Relay** (`browser/src/relay/`, `browser/src/relay.ts`): loopback/private-peer
  guard, Origin allowlist, optional bearer pairing code, Chrome-shaped CDP
  endpoint (`/json/version`, `/devtools/browser/:id`), Target/Browser shims,
  per-session target registry, tab lending, read-only enforcement, handoff
  input lock, `/v1/status`, `/v1/handoff`, `/v1/settings`.
- **Attach mode** (`EFFING_ATTACH=cdp`, `EFFING_CDP_URL`): the Playwright engine
  runs unchanged over `chromium.connectOverCDP`; a per-session tab ledger
  distinguishes agent-owned from user-lent tabs.
- **Extension** (`browser/extension/`, WXT + Svelte): MV3 service worker,
  `chrome.debugger` hub, tab groups/cleanup/badges, toolbar lending, in-page
  "Your turn" card, onboarding and settings pages.
- **Docker**: the relay runs embedded in the server process, port 19988 is
  published, private peers are trusted explicitly, and `EFFING_ATTACH=cdp` is
  the compose default.
- **Skills**: `browser/skills/effing-use/SKILL.md` now has a "Which browser am I
  driving?" section that forbids launching a controlled browser or falling back
  to headless when the extension lane is configured.

**Deviations from the plan**

- D10 said plain HTML/TS, no framework. The user asked for **WXT + Svelte**, so
  the extension is a WXT package with Svelte pages. The relay and server are
  still dependency-free.
- Pairing shipped as a **bearer code** (`EFFING_PAIRING=1` prints one,
  `EFFING_RELAY_TOKEN` fixes it), not the mutual-HMAC handshake. Plain `ws://`
  is not private either way; use an SSH tunnel or TLS.
- The CDP target id had to be **Chrome's real target id** (the main frame id),
  not a synthetic one: Playwright asserts they match and detaches the frame
  otherwise.
- Playwright requests **`/json/version/` with a trailing slash**; the relay
  matches both.
- The toolbar lends a tab with **control** access; the relay enforces read-only
  when a lend is marked so, but there is no UI to choose read-only yet.
- Chrome detaches `chrome.debugger` on a cross-process navigation
  (`target_closed`) even though the tab survives. The relay re-attaches and
  resets the Runtime domain (`Runtime.disable` then `Runtime.enable`) so Chrome
  replays execution contexts; Playwright replaces the frame's destroyed context
  and the same tab keeps working. Covered by the real-extension E2E, which
  navigates `about:blank` → `http://…` through the engine.

**Verified**

```bash
cd browser && bun run check            # server + page tsc projects
cd browser && bun test                # 98 pass, 3 skip, 0 fail
cd browser/extension && bun run check && bun run build   # 91 KB dist
cd browser && bun run test:extension   # real extension E2E
# Docker, extension connected on the host:
EFFING_RELAY_PORT=20988 docker compose -f browser/compose.yaml up --build -d
cd browser && bun scripts/docker-e2e.ts  # drives http://127.0.0.1:5173 through Docker
```

**Not shipped:** Chrome Web Store listing; mutual-HMAC pairing; a read-only lend
toggle in the UI; recording/network-HAR parity with the reference; Firefox.

## Global Constraints

- **Bun-first.** Every script, test and build runs under Bun. No Node-only APIs in the server packages.
- **No new runtime dependencies.** The relay uses `Bun.serve`; the extension uses plain TypeScript and the DOM. `@types/chrome` is the only new dev dependency.
- **Three type-check projects in `browser/`, not two.** `tsconfig.json` (server, no `DOM`), `tsconfig.dom.json` (the page extractor), and the new `tsconfig.extension.json` (extension sources: `DOM` + `chrome`). Never add `DOM` to the server project.
- **No page script as a string.** `extension/src/content/page-status.js` is a real `.js` file with `// @ts-check`, bundled as an IIFE, and unit-tested with `new Function(source)` like `mobile/src/runtime.js`.
- **Loopback only by default.** The relay binds `127.0.0.1`, rejects non-loopback peers and any `X-Forwarded-For` / `X-Real-IP`, and requires an allowlisted `chrome-extension://` Origin on the extension socket.
- **The user's browser is not ours to kill.** In attach mode never call `browser.close()` on the user's browser, never resize the user's window, and never close a tab the user lent.
- **A passing gate is a command and its exit code.** Each task ends with a run, not a claim.
- **Docs claim only what was run.** The reference facts below are marked with where they came from.

---

## 1. The feature in one picture

```
┌─────────────┐   MCP/stdio or HTTP   ┌──────────────────────────────┐
│    agent    │ ───────────────────▶ │ effing-use MCP server        │
│ (OpenCode,  │  3 tools             │  act · observe · extract     │
│  Codex, …)  │ ◀─────────────────── │  Playwright engine (unchanged)│
└─────────────┘                      └──────────────┬───────────────┘
                                                    │ chromium.connectOverCDP
                                                    │ http://127.0.0.1:19988
                                     ┌──────────────▼───────────────┐
                                     │ effing-use-relay            │
                                     │  127.0.0.1:19988             │
                                     │  /devtools/browser/:id  ◀── CDP client
                                     │  /extension             ◀── WS from extension
                                     │  /v1/*  control plane         │
                                     └──────────────┬───────────────┘
                                                    │ JSON commands
                                     ┌──────────────▼───────────────┐
                                     │ companion MV3 extension      │
                                     │  chrome.debugger ▸ tabs      │
                                     │  tab groups · badges         │
                                     │  in-page handoff card        │
                                     └──────────────┬───────────────┘
                                                    │
                                     ┌──────────────▼───────────────┐
                                     │ the user's real Chrome       │
                                     │  logins · 2FA · open tabs    │
                                     └──────────────────────────────┘
```

The agent-facing surface does not change: still three tools, still the same
schemas. What changes is who owns the browser underneath.

---

## 2. What the reference product does (evidence)

Inspected: **OpenCode Browse 0.3.1**, installed at
`~/.config/google-chrome/Default/Extensions/mfnicocicmmlkpjnaffgihfjhdgjkdjg/0.3.1_0`
on this machine, plus its MIT-licensed source at
`github.com/anomalyco/opencode`, branch `opencode-browser`,
`packages/browser-extension/`.

### 2.1 Shipped artifact facts

| Fact | Value | Source |
| --- | --- | --- |
| Manifest | MV3, module service worker, Chrome ≥ 125 | shipped `manifest.json` |
| Permissions | `debugger`, `tabs`, `tabGroups`, `storage`, `alarms`, `webNavigation`, `scripting`, `notifications` | shipped `manifest.json` |
| Host permissions | `<all_urls>` | shipped `manifest.json` |
| Relay URL | `ws://<host>:<port>/extension` | pretty-printed `background.js` |
| Default port | `19988`, discovery across `19988, 19990–19997` | shipped `assets/protocol-*.js` |
| Protocol version | `3` in the shipped 0.3.1 build (the public branch says `2`; version skew is real and handled) | `background.js` + upstream `cli/src/protocol.ts` |
| Extension IDs | store `mfnicocicmmlkpjnaffgihfjhdgjkdjg`, unpacked `afeafocngkodbmaipcngoamamfmekgfo` | upstream `README.md` |
| Size | 156 KiB in the store | Chrome Web Store listing |
| Users / rating | 200,000 users, 4.7 (48 ratings) | Chrome Web Store listing |
| License | MIT, © 2025 opencode | upstream `LICENSE` |

### 2.2 Extension ↔ relay protocol

Commands (relay → extension), from the shipped protocol module:

```
ping
debugger.attach · debugger.detach · debugger.sendCommand
tabs.create · tabs.remove · tabs.keepOpen · tabs.windows
tabs.group · tabs.ungroup · tabs.cleanup
action.setAttached · action.setBadge
pageStatus.set · pageStatus.clear
runtime.reload · update.notice · relay.settings
settings.get · settings.set
```

Events (extension → relay), from upstream `cli/src/protocol.ts`:

```
hello · ready · pong · log
toolbar.clicked · handoff.completed
debugger.event · debugger.attached · debugger.detached
tabs.removed · recording.cancelled · pageStatus.requested
```

Each command carries a numeric `id`; the extension answers
`{ id, result? , error? }`. CDP traffic rides inside
`debugger.sendCommand { tabId, method, params }` and comes back as
`debugger.event { tabId, method, params }`. That is the whole bridge.

The relay then re-exposes that traffic to the agent as CDP. Upstream implements
this with `cdp-router.ts`, `cdp-client-pool.ts`, `cdp-runtime.ts`,
`cdp-shims.ts`, `target-registry.ts` and `root-target-lifecycle.ts`. It is the
hard part, and it is why the reference is ~20 modules and not one file.

### 2.2.1 Why the relay does not just forward to one tab

Playwright connects to a *browser*, not a page. It expects `Browser.getVersion`,
`Target.getTargets`, `Target.attachToTarget`, flattened sessions, and lifecycle
events. The relay has to synthesize that browser-shaped view on top of a set of
tabs that can appear and disappear (the user lends one, an agent opens one, a
tab crashes). Upstream's `target-registry.ts` and `cdp-router.ts` exist for
exactly this.

### 2.3 Extension-side responsibilities

- One `chrome.debugger` attachment per tab, restored after an MV3 worker restart
  (`debugger-hub.ts`).
- Agent tabs grouped at the start of the strip, collapsed unless the user is
  looking at one (`agent-groups.ts`).
- Idle tabs closed after 10 minutes by default (`tab-cleanup.ts`).
- Toolbar button toggles whether agents may use the current tab; badge
  `ON` / `RUN` / `WAIT`.
- In-page pill and "Your turn" card while an agent waits for a human
  (`content/page-status.ts`, shipped as `content.js`).
- Settings stored in `chrome.storage`: `agentTabsWindow`, `agentTabsGrouping`,
  `agentTabsGroupCollapse`, `tabCleanupIdleMinutes`, `humanInput`, `muteTabs`,
  `handoffNotifications`, `labsPdf`, `labsProfileNames`.
- Relay address stored as `agentRelayAddress`; browser name as `browserName`.

### 2.4 Onboarding UX (the screenshot)

The page at `chrome-extension://…/onboarding.html?first-run` is a single guide
page with a live connection line ("Connect your agent · Connected") and two
tabs: **Ask your agent** and **Do it yourself**.

State machine (derived from the onboarding bundle):

```
checking → connected
         → install        (relay not running, nothing paired)
         → waiting        (paired but relay offline)
         → pair           (unpaired / refused / code rejected)
         → connecting
         → conflict       (another browser/profile holds the relay)
         → incompatible    (update-cli | update-extension | mismatch)
```

- Step 1: paste a prompt into the agent (or copy the manual install command).
  The prompt installs the CLI, registers the MCP server and connects this
  browser.
- Step 2: try it. A copyable prompt ("Open news.ycombinator.com and tell me the
  top story") plus the live line "Watching for your agent's first tab…", which
  turns into "Your agent opened a tab. browse works." when a tab appears.
- Footer: "Agent on another computer? Connect to it" swaps the page into a
  remote flow: run a command on that computer, it prints address + pairing code,
  enter both. "The code works once, within 10 minutes."
- Pairing codes are 8 characters formatted `XXXX-XXXX`; the page also accepts a
  pairing link (`#code=…&port=…`).
- Errors are explicit: code mistyped/used/expired, relay refused the pairing,
  another browser holds the connection.

### 2.5 What the reference proves (and what it does not)

Proven: a Chrome extension + loopback relay is a viable Playwright transport;
tab lending, handoff and grouped agent tabs are good UX; the store accepts it.

Not settled for us: their relay is coupled to Effect and a patched Playwright
(`patchright-core`), and their client is the browse CLI, not an MCP server with
our session/reaper/journal model. We should copy the shape and none of the
coupling.

---

## 3. What effing-use already has

| Piece | File | What it gives us |
| --- | --- | --- |
| Playwright engine | `browser/src/browser/engine.ts` (1553 L) | every action and observation already goes through `Page` / `BrowserContext` |
| Session lifecycle | `browser/src/browser/session.ts` (477 L) | one `Browser`, a `sessions` map, idle reaper, journal, telemetry |
| Loopback precedent | `browser/src/browser/bridge.ts` | container→host TCP forwarding; proves the Docker loopback problem is understood |
| Raw CDP precedent | `mobile/src/cdp.ts` (214 L) | a dependency-free CDP client over a WebSocket, used by the WebView package |
| Attach prior art | `docs/PLAN-zen-attach.md` | already scopes "Chrome attach" via `connectOverCDP`, and says the extension lane would be a temporary `about:debugging` load |
| Tests | `browser/tests/` | 64 pass / 3 skip, `bun test`, two tsc projects |

The engine's Playwright surface is modest and known (a `grep` over the package):
`url`, `locator`, `evaluate`, `title`, `on`, `waitForTimeout`, `keyboard`,
`getByRole`, `isClosed`, `context`, `pdf`, `goto`, `getByText`, `setViewportSize`,
`setInputFiles`, `screenshot`, `reload`, `mainFrame`, `content`, `mouse`,
`context.pages/newPage/close`, `browser.close/isConnected`.

---

## 4. Decisions

### D1 — Attach over CDP; do not build a second engine

Reuse the Playwright engine in attach mode via `chromium.connectOverCDP`. The
alternative (a raw-CDP engine like `mobile/`) duplicates snapshot, refs, delta,
evidence and every action, and the two engines would drift. The mobile package
is a different platform, not a precedent for duplicating the Chromium lane.

### D2 — The extension is the transport; no debug-port hacks

`--remote-debugging-port` on the user's everyday profile is ignored by Chrome
136+, and `chrome://inspect` remote debugging is a standing remote-control port.
The extension attaches per tab, shows what it is doing, can be revoked with one
click, and has no open port on the browser itself.

### D3 — The relay is a standalone host daemon

`effing-use-relay` runs on the machine with the browser (usually the host), not
inside the MCP server container. Reasons: the extension can only reach host
loopback; Docker's port publishing rewrites the peer address (already documented
in this repo's `bridge.ts` and in the user's Tomoshibi bridge notes); and one
relay can serve several editors/servers. The MCP server reaches it at
`EFFING_CDP_URL` (default `http://127.0.0.1:19988`; in Docker use
`host.docker.internal` with `extra_hosts: host.docker.internal:host-gateway`).

### D4 — The relay speaks Chrome-compatible CDP

Playwright's public contract is `connectOverCDP(url)`. Emulating the CDP browser
surface is more stable than patching Playwright internals (what the reference
does with Patchright). The relay serves `GET /json/version`, `GET /json/list` and
`WS /devtools/browser/:id`, then routes flattened session commands to the
extension.

### D5 — Extension ↔ relay is a small JSON command protocol

Mirror the reference's proven shape: `{ id, method, params }` commands,
`{ id, result | error }` responses, `{ method, params }` events. Version it
explicitly (`RELAY_PROTOCOL_VERSION = 1`) and answer skew with an actionable
message ("Reload the extension" / "Update effing-use").

### D6 — Ownership and visibility live in the relay

A CDP client sees only tabs it owns or the user lent. This is what keeps
`context.pages()` scoped without wrapping Playwright, and it is the privacy
boundary. The registry is per client session, not global.

### D7 — Lending is opt-in; a lend can be read-only

Agent-created tabs are owned. A user tab is invisible until the user clicks the
toolbar button. A read-only lend refuses `Input.*` and navigation but still allows
reads (`Runtime.evaluate` included, since the snapshot needs it). This matches
the reference and is honest: read-only is a guardrail, not a security boundary
against page JavaScript.

### D8 — Handoff is a content-script card plus a relay HTTP control plane

The agent needs to ask the human to log in, then continue. Page-injected overlays
die on the navigation that a login causes, so the card lives in a content script
that survives it. The MCP server triggers it through `POST /v1/handoff` on the
relay, which blocks until the user clicks Continue, the tab closes, or the
timeout expires. The relay refuses input commands for that tab while waiting.

### D9 — Pairing: ID allowlist locally, code + token remotely

On loopback, the relay accepts only allowlisted extension IDs (store ID, the
stable unpacked ID from the manifest key, plus `EFFING_EXTENSION_IDS`). For a
relay on another computer, an 8-character one-use code (10-minute TTL, attempt
limit) exchanges for a token, with a mutual HMAC proof so a squatter on the port
cannot harvest a token. Plain `ws://` over a LAN is not private: document SSH
tunnels or a TLS terminator, and warn in the UI.

### D10 — Build with Bun, no framework, no new dependencies

`Bun.build` produces the extension bundles; plain HTML/CSS/TS produce the
onboarding and settings pages. A React app for two forms would add a build tree,
a dependency tree and a supply-chain surface for no user-visible gain. The
reference ships a framework because it is a large product; we are not.

### D11 — The extension lives in `browser/extension/` and ships in the tarball

Same release tag as the browser package, same Docker build context, and
`effing-use extension` can print/open the unpacked folder. `files` in
`package.json` gains `extension/dist`.

### D12 — One new action, no new tools

`browser_act` gains `handoff` (value = message, optional timeout). Tool count
stays three; schema growth is one enum member and one path in the handler.

---

## 5. File map

```
browser/
  extension/
    manifest.json                 MV3 source (key for a stable unpacked ID)
    build.ts                      Bun.build → dist/ (background ESM, content IIFE, static pages)
    icons/…
    src/
      background/
        index.ts                  install, toolbar, alarms, status port
        relay.ts                  WS connect/reconnect, hello, command dispatch
        debugger-hub.ts           one chrome.debugger attachment per tab
        tabs.ts                   create/remove/keep-open/group/ungroup
        groups.ts                 session groups, collapse policy
        cleanup.ts               idle agent-tab reaper
        settings.ts              chrome.storage schema + defaults
        handoff.ts               pageStatus.set/clear, handoff.completed
      content/
        page-status.js            IIFE, shadow DOM pill + "Your turn" card
      shared/
        protocol.ts              command/event types + parsers (mirrors relay)
        version.ts
      onboarding/
        onboarding.html · onboarding.css · onboarding.ts
        onboarding-state.ts      pure state machine (unit-tested)
      settings/
        settings.html · settings.css · settings.ts
  src/
    relay/
      protocol.ts                 wire types, version, validation
      server.ts                   Bun.serve: /extension, /json/version, /json/list, /devtools/browser/:id, /v1/*
      extension-rpc.ts            request/response correlation, liveness, timeouts
      target-registry.ts          tab ↔ target ↔ owner ↔ visibility
      cdp-router.ts               session id ↔ tab, method routing, browser aliases
      cdp-shims.ts                Browser.* and Target.* synthesis
      handoff.ts                  waiting state, HTTP promise, input lock
      pairing.ts                  codes, HMAC proofs, tokens
      security.ts                 loopback checks, Origin allowlist, forwarded headers
      settings.ts                 relay settings + persistence
      log.ts                      rotating relay log
    relay.ts                      bin: start the relay (+ pairing code command)
    setup.ts                      bin: print config, open extension folder, start relay
    browser/
      attach.ts                   connectOverCDP, context selection, disconnect rules
      tabs.ts                     session tab registry (agent-owned / lent / read-only)
      session.ts                  MODIFY: launch vs attach, per-session browser
    config.ts                     MODIFY: EFFING_ATTACH, EFFING_CDP_URL, EFFING_RELAY_PORT…
  tests/
    relay-protocol.test.ts
    relay-security.test.ts
    relay-cdp.test.ts             relay in front of a real Chrome, fake extension upstream
    relay-control.test.ts         /v1/handoff, settings, pairing
    extension-state.test.ts       onboarding reducer + settings
    extension-e2e.test.ts         real Chromium + real extension + relay + Playwright
    attach-live.test.ts           EFFING_LIVE_TEST=1 against a real browser
  tsconfig.extension.json
  package.json                    MODIFY: scripts, bin, files, @types/chrome
```

---

## 6. Interfaces

### 6.1 Wire protocol (`browser/src/relay/protocol.ts` and `extension/src/shared/protocol.ts`)

These two files are a deliberate vendored pair. A parity test compares their
exported constants, exactly like `mobile/tests/parity.test.ts` does for the delta
copies.

```ts
export const RELAY_PROTOCOL_VERSION = 1;

export type JsonValue =
  | string | number | boolean | null
  | JsonValue[]
  | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export type ExtensionCommand =
  | { id: number; method: "ping" }
  | { id: number; method: "debugger.attach"; params: { tabId: number } }
  | { id: number; method: "debugger.detach"; params: { tabId: number } }
  | { id: number; method: "debugger.sendCommand"; params: { tabId: number; method: string; params?: JsonObject } }
  | { id: number; method: "tabs.create"; params: { url?: string; group?: string; active?: boolean } }
  | { id: number; method: "tabs.remove"; params: { tabId: number } }
  | { id: number; method: "tabs.keepOpen"; params: { tabId: number; keepOpen: boolean } }
  | { id: number; method: "tabs.group"; params: { tabIds: number[]; title?: string } }
  | { id: number; method: "tabs.ungroup"; params: { tabIds: number[] } }
  | { id: number; method: "tabs.cleanup"; params?: { idleMinutes?: number } }
  | { id: number; method: "action.setBadge"; params: { tabId: number; text: string; color?: string } }
  | { id: number; method: "action.setAttached"; params: { tabId: number; attached: boolean } }
  | { id: number; method: "pageStatus.set"; params: { tabId: number; status: PageStatus } }
  | { id: number; method: "pageStatus.clear"; params: { tabId: number } }
  | { id: number; method: "settings.get" }
  | { id: number; method: "settings.set"; params: Partial<ExtensionSettings> };

export type ExtensionResponse =
  | { id: number; result: JsonObject }
  | { id: number; error: string };

export type ExtensionEvent =
  | { method: "hello"; params: HelloParams }
  | { method: "ready" }
  | { method: "pong" }
  | { method: "log"; params: { level: "info" | "warn" | "error"; message: string } }
  | { method: "toolbar.clicked"; params: { tabId: number; attached: boolean } }
  | { method: "handoff.completed"; params: { tabId: number; handoffId: string } }
  | { method: "debugger.event"; params: { tabId: number; method: string; params: JsonObject } }
  | { method: "debugger.attached"; params: { tabId: number } }
  | { method: "debugger.detached"; params: { tabId: number; reason?: string } }
  | { method: "tabs.created"; params: { tabId: number; url: string; title?: string; windowId: number } }
  | { method: "tabs.removed"; params: { tabId: number } }
  | { method: "tabs.updated"; params: { tabId: number; url?: string; title?: string; status?: string } }
  | { method: "pageStatus.requested"; params: { tabId: number } };

export interface HelloParams {
  protocolVersion: number;
  extensionVersion: string;
  browserName: string;
  pairing: "paired" | "unpaired" | "untrusted";
}

export interface PageStatus {
  state: "attached" | "running" | "waiting";
  owner: "session" | "user";
  sessionId?: string;
  readOnly?: boolean;
  message?: string;
  handoffId?: string;
}
```

### 6.2 Target ownership (`browser/src/relay/target-registry.ts`)

```ts
export type TargetOwner =
  | { kind: "agent"; sessionId: string }
  | { kind: "user"; access: "read-only" | "control" };

export interface TargetRecord {
  targetId: string;          // CDP target id (stable for a tab while attached)
  tabId: number;             // chrome tab id
  info: TargetInfo;          // url, title, type "page"
  owner: TargetOwner;
  attached: boolean;
}

export class TargetRegistry {
  add(record: TargetRecord): void;
  remove(tabId: number): TargetRecord | undefined;
  setOwner(tabId: number, owner: TargetOwner): void;
  visible(clientSessionId: string | undefined, record: TargetRecord): boolean;
  listVisible(clientSessionId: string | undefined): TargetRecord[];
}
```

Visibility rule: a client sees agent targets whose `sessionId` equals its own,
plus user-lent targets. A client with no session id (a bare CLI connection) sees
only user-lent targets unless `EFFING_RELAY_TRUST_LOCAL=1`.

### 6.3 CDP routing (`browser/src/relay/cdp-router.ts`)

```ts
export interface CdpClient {
  id: string;
  sessionId?: string;      // MCP sessionId, passed as ?session=… or a header
}

export interface Route {
  tabId: number;
  chromeSessionId?: string;
}

export class CdpRouter {
  resolve(client: CdpClient, message: CdpRequest): Route;   // throws with a CDP error
  targetForAttach(client: CdpClient, targetId: string): TargetRecord | undefined;
  reconcile(client: CdpClient): void;                        // prune invisible sessions
}
```

### 6.4 Attach driver (`browser/src/browser/attach.ts`)

```ts
export interface AttachOptions {
  cdpUrl: string;              // http://127.0.0.1:19988
  sessionId: string;
  timeoutMs: number;
}

export interface AttachedBrowser {
  browser: Browser;            // Playwright Browser over CDP
  context: BrowserContext;     // the user's default context
  owned: boolean;              // true when this server created the tab
  disconnect(): Promise<void>; // never closes the user's browser
}

export async function attach(opts: AttachOptions): Promise<AttachedBrowser>;
```

### 6.5 Relay control plane

```
GET    /v1/status
       → { ok, extension: { connected, version, protocol, pairing, browserName },
           relay: { port, uptimeSec }, sessions: [{ id, targets: [{ tabId, url, owner, attached }] }] }

POST   /v1/handoff
       { sessionId, message, timeoutMs? } → { outcome: "continued" | "timeout" | "closed" | "cancelled" }

GET    /v1/settings                → ExtensionSettings
PATCH  /v1/settings                { …partial } → ExtensionSettings

POST   /v1/tabs/:tabId/keep-open    { keepOpen: boolean }
POST   /v1/pair/code               (loopback only) → { code: "ABCD-EFGH", expiresAt }
POST   /v1/pair                    { code } → { token, relayKey }   (used by the extension)
```

All `/v1/*` routes share the loopback + forwarded-header guard. `/v1/pair` is the
only one reachable from an extension Origin, and only after the Origin allowlist.

---

## 7. Implementation plan

The work is split into four executable plans. Each ends with working, testable
software. Do them in order; Plan A proves the risky transport before any UI.

- **Plan A (Phases 0–3):** attach mode, relay skeleton, extension skeleton,
  Playwright end-to-end.
- **Plan B (Phases 4–5):** ownership, lending, groups, cleanup, handoff.
- **Plan C (Phases 6–7):** onboarding, settings, pairing, remote relay.
- **Plan D (Phase 8):** packaging, docs, release.

---

### Plan A — make Playwright drive a real browser through the relay

#### Phase 0: spikes (do not skip; they decide the design)

- [ ] **Task 0.1: Attach to a real Chrome CDP port**

  **Files:** create `browser/scripts/spike-attach.ts` (temporary, deleted after).

  **Steps:**
  1. Launch Chromium with a temp profile and `--remote-debugging-port=0`, read
     the port from `<profile>/DevToolsActivePort`.
  2. `chromium.connectOverCDP("http://127.0.0.1:<port>")`.
  3. `contexts()[0].newPage()`, `goto("data:text/html,<button>hi</button>")`,
     `getByRole("button").click()`, `screenshot()`.
  4. Run it. Record the exact Playwright version and the result in this doc.
  5. Delete the script, or keep it as `tests/attach-cdp.test.ts` if it is stable.

  **Acceptance:** the script prints a PNG path and exits 0.

  **VERIFIED 2026-12-06 on this machine:** Chromium 159.0.8154.6, Playwright
  1.63.0, `connectOverCDP` → `contexts().length === 1` → new page → click →
  `Runtime.evaluate` → 3,182-byte PNG at `/tmp/opencode/attach-spike.png`,
  exit 0. The public API works; the risk is in the relay, not in attach.

  **If it fails on another Chromium:** stop. The engine depends on this public
  API; fix the attach design before building a relay.

- [ ] **Task 0.2: Prove the relay's CDP surface as a proxy in front of real Chrome**

  **Files:** create `browser/scripts/spike-relay-shim.ts` (temporary).

  **Steps:**
  1. Start a real Chrome CDP endpoint (as in 0.1).
  2. Start a Bun WebSocket server that serves `/json/version`, accepts a
     Playwright connection, forwards every message to Chrome, and forwards
     Chrome's messages back.
  3. Point `chromium.connectOverCDP` at the shim instead of Chrome.
  4. Run the same click/screenshot script.

  **Acceptance:** it passes through the shim. This proves the client-facing CDP
  surface can be decoupled from the upstream, which is exactly the swap we make
  when the upstream becomes the extension.

  **VERIFIED 2026-12-06:** a ~70-line Bun shim (`Bun.serve` + `WebSocket`)
  advertises `/json/version`, upgrades `/devtools/browser/spike`, and forwards
  frames verbatim to a real Chrome CDP socket. Playwright connected, opened a
  page, clicked a button, read the result back (`"clicked"`), and wrote
  `/tmp/opencode/shim-spike.png`, exit 0.

  **Gotcha the spike found:** Playwright requests **`/json/version/` with a
  trailing slash**. The relay must match both spellings or the connect dies
  with "Unexpected status 404 … does not look like a DevTools server".

  **Why it matters:** if this had failed, the relay could not pretend to be a
  browser and we would need a patched Playwright connection instead (re-plan
  before Phase 2). It passed, so D4 stands.

#### Phase 1: attach mode against a CDP endpoint (no extension)

- [ ] **Task 1.1: Config**

  **Files:** modify `browser/src/config.ts`, `browser/tests/unit.test.ts`.

  Add to the schema with these exact defaults:

  ```ts
  attach: v.optional(v.picklist(["launch", "cdp"]), "launch"),
  cdpUrl: v.optional(v.string(), "http://127.0.0.1:19988"),
  ```

  Env: `EFFING_ATTACH=launch|cdp`, `EFFING_CDP_URL`.

  **Test:** `loadConfig()` with `EFFING_ATTACH=cdp` returns `attach: "cdp"`;
  an invalid value is rejected by Valibot.

  **Run:** `cd browser && bun test tests/unit.test.ts && bun run check`.

- [ ] **Task 1.2: Attach driver**

  **Files:** create `browser/src/browser/attach.ts`,
  `browser/tests/attach.test.ts`.

  ```ts
  export async function attach(opts: AttachOptions): Promise<AttachedBrowser> {
    const browser = await chromium.connectOverCDP(opts.cdpUrl, { timeout: opts.timeoutMs });
    const context = browser.contexts()[0] ?? (await browser.newContext());
    return {
      browser, context, owned: false,
      disconnect: async () => { await browser.close(); }, // disconnects, never kills Chrome
    };
  }
  ```

  **Tests (unit, with a fake `connectOverCDP`):**
  - reuses `contexts()[0]` when it exists;
  - creates a context only when there is none;
  - `disconnect()` calls `browser.close()` and never touches the process;
  - a second `attach()` for the same session returns the cached browser.

  **Run:** `cd browser && bun test tests/attach.test.ts && bun run check`.

- [ ] **Task 1.3: Session driver split**

  **Files:** modify `browser/src/browser/session.ts`,
  `browser/tests/unit.test.ts`.

  Replace the single `browser` variable with a per-session driver:

  ```ts
  type Driver =
    | { kind: "launch"; browser: Browser }
    | { kind: "attach"; browser: Browser; context: BrowserContext };
  const drivers = new Map<string, Driver>(); // key: sessionId
  ```

  `getPage(config, sid)`:
  - launch: unchanged behaviour.
  - cdp: `attach()` once per sid; `pid = context.newPage()` for a fresh session.
  - the reaper in attach mode closes idle *agent tabs*, never the browser.

  `closeAll()` in attach mode only disconnects.

  **Tests:** a fake driver asserts `browser.close` is not called on reap; a
  session with an open page is reused; two sessions get two pages.

  **Run:** `cd browser && bun run check && bun test`.

- [ ] **Task 1.4: Tab registry (the piece the engine needs next)**

  **Files:** create `browser/src/browser/tabs.ts`,
  `browser/tests/tabs.test.ts`; modify `engine.ts` tab actions.

  ```ts
  export interface SessionTab {
    page: Page;
    owner: "agent" | "user";
    access: "control" | "read-only";
    keepOpen: boolean;
    createdAt: number;
  }
  export function listTabs(sessionId: string): SessionTab[];
  export function currentTab(sessionId: string): SessionTab | undefined;
  export function setCurrentTab(sessionId: string, index: number): SessionTab;
  export function addTab(sessionId: string, page: Page, owner?: "agent" | "user"): SessionTab;
  export function removeTab(sessionId: string, page: Page): void;
  ```

  Wire `context.on("page")` / `page.on("close")`. In launch mode the list is
  simply `context.pages()`; in attach mode it is the relay-visible set.

  **Tests:** indices match `observe kind=tabs`; a closed page disappears;
  `tab_select` changes the current page; `tab_close` on a user-lent tab returns
  `E_TAB_LENT` instead of closing it.

  **Run:** `cd browser && bun test tests/tabs.test.ts`.

- [ ] **Task 1.5: Live gate**

  **Files:** create `browser/tests/attach-live.test.ts`, gated by
  `EFFING_LIVE_TEST=1` like `journal-live.test.ts`.

  **Run:** `cd browser && EFFING_LIVE_TEST=1 bun test tests/attach-live.test.ts`.

  **Acceptance:** open → snapshot → click → observe delta against a real Chrome
  started with a debug port.

#### Phase 2: relay + extension skeleton

- [ ] **Task 2.1: Wire protocol (pair + parity)**

  **Files:** create `browser/src/relay/protocol.ts`,
  `browser/extension/src/shared/protocol.ts`,
  `browser/tests/relay-protocol.test.ts`,
  `browser/tests/protocol-parity.test.ts`.

  The parity test imports both modules and asserts the exported constants and
  the command/event method lists are equal. Parsers reject:
  - a non-object;
  - a missing/negative `id`;
  - an unknown method;
  - `params` that is an array;
  - a command with both `result` and `error`.

  **Run:** `cd browser && bun test tests/relay-protocol.test.ts tests/protocol-parity.test.ts`.

- [ ] **Task 2.2: Security guard**

  **Files:** create `browser/src/relay/security.ts`,
  `browser/tests/relay-security.test.ts`.

  ```ts
  export function isLoopbackPeer(address: string | undefined): boolean;
  export function hasForwardedHeaders(headers: Headers): boolean;
  export function isAllowedExtensionOrigin(origin: string | null, allowedIds: string[]): boolean;
  ```

  Tests: `127.0.0.1` and `::1` pass; `172.17.0.1` fails; any
  `x-forwarded-for`/`x-real-ip` fails even with a loopback peer; `http://…`
  Origin fails; `chrome-extension://badid` fails; an allowlisted ID passes.

  **Run:** `cd browser && bun test tests/relay-security.test.ts`.

- [ ] **Task 2.3: Extension RPC correlator**

  **Files:** create `browser/src/relay/extension-rpc.ts`,
  `browser/tests/relay-rpc.test.ts`.

  Behaviour: monotonic ids; one pending map; a per-command timeout (15 s
  default, 60 s for `debugger.sendCommand`); a timed-out command fails alone; a
  liveness `ping` closes the socket only if the WebSocket itself is unresponsive;
  responses with an unknown id are ignored and logged.

  **Tests:** resolve one, reject one, timeout one while another stays pending,
  late response after timeout is ignored, `rejectPending` on disconnect.

- [ ] **Task 2.4: Target registry**

  **Files:** create `browser/src/relay/target-registry.ts`,
  `browser/tests/target-registry.test.ts`.

  **Tests:**
  - two sessions, two targets → each client sees only its own;
  - a user-lent target is visible to the session that lent it (and only it);
  - revoking a lend removes it from `listVisible` immediately;
  - a read-only lend is marked read-only in the info;
  - removing a tab clears its target and any attached session.

- [ ] **Task 2.5: CDP shims + router**

  **Files:** create `browser/src/relay/cdp-shims.ts`,
  `browser/src/relay/cdp-router.ts`,
  `browser/tests/cdp-shims.test.ts`.

  Minimum method set for Playwright 1.63 (grow it from the spike's message log,
  do not guess):

  | Domain | Methods |
  | --- | --- |
  | `Browser` | `getVersion`, `getBrowserCommandLine` (stub) |
  | `Target` | `getTargets`, `getTargetInfo`, `attachToTarget`, `detachFromTarget`, `setDiscoverTargets`, `setAutoAttach`, `createTarget`, `closeTarget`, `activateTarget`, `getBrowserContexts`, `attachToBrowserTarget` |
  | everything else | routed to `debugger.sendCommand` when a `sessionId` resolves to a tab |

  Events synthesized: `Target.targetCreated`, `Target.targetInfoChanged`,
  `Target.targetDestroyed`, `Target.attachedToTarget`,
  `Target.detachedFromTarget`, `Target.receivedMessageFromTarget` (only when the
  client did not ask for a flattened session).

  **Tests:** attach returns a session id; a `Page.navigate` on that session
  becomes one `debugger.sendCommand` with the right tab id; detach emits
  `detachedFromTarget`; an unknown session id returns a CDP error, not a throw
  that kills the socket.

- [ ] **Task 2.6: Relay server + bin**

  **Files:** create `browser/src/relay/server.ts`, `browser/src/relay.ts`,
  `browser/tests/relay-cdp.test.ts`; modify `browser/package.json` (`bin`,
  scripts).

  `Bun.serve` with routes:
  - `/extension` upgrade (Origin allowlist + loopback);
  - `/json/version` **and `/json/version/`**, `/json/list` (loopback only; the
    trailing slash is what Playwright 1.63 actually requests);
  - `/devtools/browser/:id` upgrade (loopback only);
  - `/v1/status` (loopback only);
  - everything else 404.

  The integration test starts a real headless Chrome with a debug port, a fake
  extension that proxies relay `debugger.*` commands to that Chrome over CDP,
  then connects Playwright to the relay and drives a page. This is Phase 0's
  spike as a permanent test.

  **Run:** `cd browser && bun test tests/relay-cdp.test.ts`.

- [ ] **Task 2.7: Extension background skeleton**

  **Files:** create `browser/extension/manifest.json`,
  `browser/extension/src/background/index.ts`,
  `browser/extension/src/background/relay.ts`,
  `browser/extension/src/background/debugger-hub.ts`,
  `browser/extension/src/shared/settings.ts`,
  `browser/extension/build.ts`; modify `browser/package.json`
  (`ext:build`), `browser/tsconfig.extension.json`.

  Manifest (source of truth; every permission has a one-line reason in a
  comment or in the README):

  ```json
  {
    "manifest_version": 3,
    "name": "effing-use",
    "minimum_chrome_version": "125",
    "permissions": ["debugger", "tabs", "tabGroups", "storage", "alarms", "scripting", "notifications"],
    "host_permissions": ["<all_urls>"],
    "background": { "service_worker": "background.js", "type": "module" },
    "action": { "default_title": "effing-use · Click to let agents use this tab" },
    "options_ui": { "page": "settings.html", "open_in_tab": true }
  }
  ```

  Behaviour:
  - Connect to `ws://127.0.0.1:19988/extension`, exponential backoff
    (500 ms → 30 s), a `chrome.alarms` wake-up every 30 s (MV3 minimum).
  - Send `hello` with the protocol version and browser name.
  - Dispatch `ping`, `debugger.attach`, `debugger.detach`,
    `debugger.sendCommand`, `tabs.create`, `tabs.remove`.
  - Forward `chrome.debugger.onEvent` as `debugger.event`; forward detach as
    `debugger.detached`.

  **Build:** `bun extension/build.ts` emits `extension/dist/` with
  `background.js` (ESM), `manifest.json` (version stamped from
  `package.json`), and icons.

  **Run:** `cd browser && bun run ext:build && bun run check`.

#### Phase 3: Playwright end-to-end over the relay

- [ ] **Task 3.1: Real extension E2E**

  **Files:** create `browser/tests/extension-e2e.test.ts`.

  Launch Playwright Chromium in a persistent context with
  `--disable-extensions-except=<dist>` and `--load-extension=<dist>`, start the
  relay, connect the MCP session to `http://127.0.0.1:<relay>`, then:
  1. `act open` → the extension creates one tab, grouped;
  2. `observe snapshot` → refs come back;
  3. `act click eN` → the click lands;
  4. `observe snapshot mode=delta` → changed lines;
  5. `observe screenshot` → a PNG path;
  6. `tab_new`, `tab_select`, `tab_close`.

  **Acceptance:** all six pass headlessly on this machine.
  **Known trap:** `/usr/bin/google-chrome` 158 ignores `--load-extension`;
  Playwright's own Chromium works (recorded in the user's Tomoshibi notes). If
  extensions do not load in headless mode on this Playwright, run this test with
  `xvfb-run` or `headless: false` and note it in the test file.

- [ ] **Task 3.2: Failure paths**

  **Files:** extend `browser/tests/extension-e2e.test.ts`.

  Cases: relay stopped mid-call (`E_RELAY_DOWN`, hint to start it); extension
  reloaded (protocol mismatch message); tab closed by the user during an action
  (`E_TAB_CLOSED`, no retry); CDP command timeout (one command fails, the
  connection survives).

---

### Plan B — ownership, lending, groups, cleanup, handoff

#### Phase 4: tab ownership and lending

- [ ] **Task 4.1: Toolbar lending**

  Files: `extension/src/background/index.ts`, `tabs.ts`, relay
  `target-registry.ts`. Clicking the action toggles the active tab between
  unattached and lent (`action.setAttached`). Badge: `ON` (lent), `RUN` (agent
  working), `WAIT` (handoff). The relay emits `Target.targetCreated` on lend and
  `Target.detachedFromTarget` + `Target.targetDestroyed` on revoke. Tests:
  lend → visible; revoke mid-command → the in-flight command fails with a
  "lent tab was taken back" error; a non-lent tab is never visible.

- [ ] **Task 4.2: Tab groups and cleanup**

  Files: `groups.ts`, `cleanup.ts`, relay settings. Group per session, title
  from the session label, collapsed by default (settings: `shared | session |
  none`, collapse `auto | off`). An alarm every minute closes agent tabs idle
  for `idleMinutes` (default 10) unless `keepOpen`. Tests: a fake clock closes
  the right tab and leaves lent/keepOpen tabs alone.

- [ ] **Task 4.3: Read-only lends**

  Files: relay `cdp-router.ts`, extension `page-status.js`. A read-only lend
  rejects `Input.*`, `Page.navigate`, `Page.reload` with a CDP error carrying
  "This tab was lent read-only." Reads and `Runtime.evaluate` stay allowed.
  Tests: click rejected, snapshot allowed.

#### Phase 5: handoff and in-page status

- [ ] **Task 5.1: Content-script card**

  Files: `extension/src/content/page-status.js`, `build.ts`,
  `browser/tests/extension-page-status.test.ts`.

  Rules (from the reference and the repo's page-script rules): no
  import/export, no closure over module scope, closed shadow root, popover
  `manual`, `Continue` only fires on a trusted click, re-render on navigation,
  no layout shift, `prefers-reduced-motion` respected. Unit test: load the
  source with `new Function(source)` and assert it defines the expected global
  without throwing.

- [ ] **Task 5.2: Handoff control plane**

  Files: relay `handoff.ts`, `server.ts` (`POST /v1/handoff`), extension
  `handoff.ts`, MCP `engine.ts` + `tools/act.ts`.

  Flow: `act handoff --value "Sign in, then continue"` → relay sets page status
  on the current tab → card renders → input commands for that tab are refused
  while waiting → user clicks Continue → `handoff.completed` → HTTP resolves
  `{ outcome: "continued" }` → status clears. Timeout (default 600 s) →
  `timeout`; tab closed → `closed`. Tests: `relay-control.test.ts` with a fake
  extension; E2E: a page with a login form, hand off, type in the form, click
  Continue, assert the agent's next command works.

---

### Plan C — onboarding, settings, pairing

#### Phase 6: onboarding and settings UI

- [ ] **Task 6.1: Onboarding state reducer**

  Files: `extension/src/onboarding/onboarding-state.ts`,
  `browser/tests/extension-state.test.ts`. Pure function
  `deriveOnboardingState(relayState, wasConnected)` returning the union in
  §2.4. Test the full transition table, including `conflict`, `incompatible`
  and `code-rejected`.

- [ ] **Task 6.2: Onboarding page**

  Files: `onboarding.html`, `onboarding.css`, `onboarding.ts`.
  Reproduce the screenshot's structure: header with connection line, tabs
  **Ask your agent** / **Do it yourself**, step 1 with a copyable prompt,
  step 2 with the try-it prompt and "Watching for your agent's first tab…",
  footer "Agent on another computer? Connect to it". The prompt is
  `Set up effing-use so it can use my Chrome: run ${command}` with the command
  supplied by the relay's `/v1/status` (fallback:
  `bunx --package effing-use effing-use setup`).
  E2E: connected state renders "Connected", lending a tab flips step 2 to done.

- [ ] **Task 6.3: Settings page**

  Files: `settings.html`, `settings.ts`, `settings.css`. Controls for
  `window`, `grouping`, `groupCollapse`, `idleMinutes`, `muteTabs`,
  `handoffNotifications`; a relay address field; a pairing panel; a
  "Copy diagnostics" button. Persist through `chrome.storage.local` and the
  relay `settings.get/set` round-trip. Test: set → read back → extension
  receives the new value.

#### Phase 7: pairing and remote relay

- [ ] **Task 7.1: Pairing primitive**

  Files: `browser/src/relay/pairing.ts`, `browser/tests/pairing.test.ts`.

  ```ts
  export function newPairingCode(): string;              // 8 chars, Crockford, formatted XXXX-XXXX
  export function normalizePairingCode(input: string): string | null;
  export function pairProof(code: string, nonce: string, token: string, relayKey: string): string; // HMAC-SHA256
  export function verifyPairProof(...): boolean;         // timing-safe
  ```

  Tests: ambiguous characters rejected (`O`, `I`, `L`), case/format normalized,
  wrong code fails, proof is stable for the same inputs and changes for each
  input, verification is timing-safe (constant-time compare).

- [ ] **Task 7.2: Pairing flow**

  Files: relay `pairing.ts` + routes, extension `relay.ts` + onboarding.
  `POST /v1/pair/code` (loopback) → code, 10 min, one use, 5 attempts.
  Extension sends `pair { code, nonce }`; relay answers a challenge; extension
  proves with the code; relay returns `{ token, relayKey, proof }`; the
  extension verifies the proof and stores the token in `chrome.storage.local`.
  Tests: correct code pairs; reused code fails; expired fails; six wrong
  attempts burn it; a squatter that answers without the proof is rejected.

- [ ] **Task 7.3: Remote address UI**

  Files: onboarding `relay-form` section, settings address field. Validate the
  address (`ws://host:port`, no path/credentials), warn that plain `ws://` on a
  LAN is unencrypted, recommend an SSH tunnel, and show the same explicit
  errors as the reference. Test the address parser and the error mapping.

---

### Plan D — packaging and docs

#### Phase 8: ship it

- [ ] **Task 8.1: Build and ship the extension**

  Files: `browser/extension/build.ts`, `browser/package.json` (`files`),
  `.github/workflows` release if needed. `bun run ext:build` stamps the version
  from `package.json`; `effing-use extension` prints the dist path and can open
  it. Test: a packed tarball (`bun pm pack`) contains
  `extension/dist/manifest.json` and the version matches.

- [ ] **Task 8.2: Docs**

  Files: `browser/README.md`, `docs/COMPARISON.md`, `AGENTS.md`,
  `browser/CHANGELOG.md`, `docs/RELEASING.md`. Document: attach mode, the relay
  on the host, Docker `host.docker.internal`, the permissions and why, load
  unpacked, pairing, lending, handoff, and the honest limitations (no Firefox,
  no store listing yet, `ws://` remote is unencrypted).

- [ ] **Task 8.3: Final gates**

  ```bash
  cd browser && bun run check && bun test
  cd browser && bun run ext:build
  cd browser && EFFING_LIVE_TEST=1 bun test tests/attach-live.test.ts
  fallow dead-code            # from the repo root; no new findings
  ```

  Acceptance: 0 type errors in three projects, all tests pass or are explicitly
  skipped with a reason, the extension builds, and the live attach gate passes.

---

## 8. Test matrix

| Layer | Test | What it proves |
| --- | --- | --- |
| Unit | `relay-protocol`, `protocol-parity` | both sides agree on the wire |
| Unit | `relay-security` | loopback/Origin/forwarded-header guards |
| Unit | `target-registry` | per-session visibility and lending |
| Unit | `pairing` | code format, HMAC, timing-safe compare |
| Integration | `relay-rpc` | timeouts and late responses |
| Integration | `cdp-shims` | Target/Browser synthesis and session routing |
| Integration | `relay-cdp` | Playwright drives real Chrome through the relay |
| Integration | `relay-control` | handoff promise, settings, pairing routes |
| E2E | `extension-e2e` | real MV3 extension + real Chromium + relay |
| E2E | `extension-state` | onboarding reducer and settings round-trip |
| Live | `attach-live` | `EFFING_LIVE_TEST=1` against a real browser |

## 9. Risks and unknowns

| Risk | Likelihood | Mitigation |
| --- | --- | --- |
| Playwright 1.63 rejects a synthesized CDP browser | medium | Phase 0.2 spike; fall back to a patched connection (reference approach) only with evidence |
| `chrome.debugger` detaches on navigation or worker restart | high | `debugger-hub.ts` re-attach; E2E covers a reload |
| Extension does not load in headless Chromium | medium | Playwright's Chromium + `xvfb-run` fallback; test notes it |
| MV3 service worker sleeps mid-command | high | alarms + reconnect + per-command timeout; the relay never assumes liveness |
| Lending is abused by a local process | medium | loopback trust is explicit; the extension shows what is attached; read-only mode; revoke kills in-flight commands |
| Docker loopback breaks the extension → relay link | high | relay on the host; `host.docker.internal:host-gateway`; documented |
| Playwright `context.pages()` leaks user tabs | high if unfiltered | relay visibility is the only source; test with two sessions |
| Scope creep into a full browser manager | medium | non-goals below; three tools stay three |

Unknowns to measure in Phase 0: exact CDP methods Playwright 1.63 sends on
connect, whether `Target.setAutoAttach` with `flatten: true` is enough, and
whether `page.screenshot` works through `chrome.debugger` for very tall pages
(the reference caps oversized command results at 256 MiB; we should cap earlier).

## 10. Non-goals

- Firefox or a Firefox extension. The reference is Chromium-only here too.
- A Chrome Web Store listing in the first release. Load unpacked; the store is a
  later decision (it costs a developer account and a review cycle).
- Remote relay over the open internet without a tunnel. `ws://` is not private.
- Persistent browser profiles, cookie export, or credential handling. The whole
  point is that the user's own browser keeps the session.
- A fourth tool, a new tool name, or a second engine.
- Mobile: the Android WebView lane is unchanged.
- Recording/video/network HAR parity in v1. The relay can grow them; they are
  not in the first plan.

## 11. Sources

- Shipped extension 0.3.1 on this machine: `~/.config/google-chrome/Default/Extensions/mfnicocicmmlkpjnaffgihfjhdgjkdjg/0.3.1_0` (`manifest.json`, `background.js`, `content.js`, `assets/protocol-*.js`).
- Upstream source (MIT): <https://github.com/anomalyco/opencode/tree/opencode-browser/packages/browser-extension>
- Chrome Web Store listing: <https://chromewebstore.google.com/detail/opencode-browse/mfnicocicmmlkpjnaffgihfjhdgjkdjg>
- This repo's attach prior art: [`docs/PLAN-zen-attach.md`](PLAN-zen-attach.md)
- This repo's raw-CDP precedent: `mobile/src/cdp.ts`
- Playwright `connectOverCDP`: <https://playwright.dev/docs/api/class-browsertype#browser-type-connect-over-cdp>
- Chrome extension `debugger` API: <https://developer.chrome.com/docs/extensions/reference/api/debugger>
- CDP Target domain: <https://chromedevtools.github.io/devtools-protocol/tot/Target/>
