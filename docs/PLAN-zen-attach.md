# The browser package, and the three things we want to add

This is for me, to decide what to build next. It covers how the browser package
works today, where a screenshot lands, and the three features on the table:
saving screenshots where the work lives, attaching to a browser that is already
open, and driving Zen.

Most of the detail is in the diagrams. The text is short on purpose.

---

## 1. What the package is today

One MCP server, three tools, one Chromium that stays alive between calls.

```mermaid
flowchart LR
    subgraph client["MCP client"]
        A["agent<br/>Claude / Codex / Copilot"]
    end

    subgraph pkg["effing-use (browser/)"]
        B["tmcp + valibot<br/>src/index.ts stdio<br/>src/http.ts :3123"]
        C["tools/<br/>act · observe · extract"]
        D["browser/engine.ts<br/>one switch per action"]
        E["browser/session.ts<br/>sessions Map<br/>idle reaper"]
        J["journal.jsonl<br/>console · network · calls"]
    end

    subgraph browser["Playwright"]
        F["Chromium<br/>headless · own profile"]
        G["page"]
    end

    A -->|"JSON-RPC"| B
    B --> C
    C --> D
    D --> E
    E --> F
    F --> G
    D -. drops / silent errors .-> J
```

Three tools, twenty actions. That is the whole surface.

| Tool | Actions |
| --- | --- |
| `browser_act` | open, goto, click, fill, type, press, select, check, hover, drag, upload, scroll, back, forward, reload, wait, dialogs, tabs, resize, goal, batch |
| `browser_observe` | snapshot, screenshot, url, title, errors, console, network, tabs, focused |
| `browser_extract` | text, html, table, query, pdf, trace, state, har |

Two type-check projects, and the split matters. The server project has no `DOM`
in `lib`, so server code cannot touch `document` by accident. Page code lives in
its own project with `checkJs` on.

---

## 2. Where a screenshot lands today

The observation tool takes no path. That is the whole bug.

```mermaid
sequenceDiagram
    participant A as agent
    participant O as browser_observe
    participant E as engine.ts
    participant P as Playwright
    participant D as disk

    A->>O: kind=screenshot, target=full?
    Note over O: schema has no path, dir or name
    O->>E: doObserve(screenshot)
    E->>E: filename = stamp of "shot" and "png"
    E->>E: mkdir of OUTPUT_DIR, default .browser-use
    E->>P: page.screenshot with path and fullPage
    P->>D: writes shot-<stamp>.png
    E-->>A: { path, url }
    Note over A,D: path is relative to the server process CWD.<br/>In Docker that is inside the container.
```

What Playwright says about that path, verbatim: *"If path is a relative path,
then it is resolved relative to the current working directory."*

So the agent gets back a string it cannot read, cannot choose, and cannot find
again. The fix is a schema field and a resolve step. It is not new machinery.

The other half is the read-back. Writing a file is no use if the next call cannot
list what was written. One reference implementation got this right and we should
copy the shape: a single controlled directory, plus a tool that lists and returns
files from it.

### Landed (2026-12-01)

`resolveArtifactPath()` in `src/browser/output.ts` resolves `path` / `dir` /
`filename` against `OUTPUT_DIR` and returns an absolute path. `listArtifacts()`
backs a new `browser_observe kind=artifacts`. Verified against a real browser, not
just unit tests: a screenshot requested at `thrift-and-credit/reports-746.png`
returned `/tmp/effing-smoke-*/thrift-and-credit/reports-746.png`, 10,080 bytes,
PNG magic bytes correct, the subdirectory created, and the listing found it by
name. 13 tests in `tests/artifacts.test.ts`; 77 pass, 3 skip, 0 fail.
    T["browser_act · observe · extract"] --> R{"which engine?"}

    R -->|"default"| L1["Playwright Chromium<br/>bundled, headless<br/>already works"]
    R -->|"chrome attach"| L2["Chromium over CDP<br/>ws/http to a live browser<br/>connectOverCDP"]
    R -->|"zen attach"| L3["Zen over WebDriver BiDi<br/>ws://127.0.0.1:PORT/session<br/>new client, no Playwright"]

    L1 --> S["shared layer<br/>screenshot paths · refs · journal · envelope"]
    L2 --> S
    L3 --> S
```

The shared layer is the cheap win. Screenshot paths, the effect envelope, refs
and the journal do not care which protocol is underneath.

---

## 4. Attaching to a Chrome that is already open

Two contexts exist after you connect, and they mean different things.

```mermaid
flowchart LR
    B["chromium.connectOverCDP<br/>http://127.0.0.1:9222"] --> C["browser.contexts()"]

    C --> C0["contexts[0]<br/>your real profile<br/>your cookies, your logins<br/>tabs you already had open"]
    C --> C1["any incognito window<br/>also a context"]
    C --> C2["browser.newContext()<br/>always incognito<br/>empty, no logins"]

    style C0 fill:#083344,stroke:#22d3ee
    style C1 fill:#083344,stroke:#22d3ee
    style C2 fill:#4c1d95,stroke:#a78bfa
```

That answers the incognito question. An incognito window shows up as another
entry in `contexts()`. You get incognito for free; your own profile is the one you
have to ask for on purpose.

The catch is getting Chrome to open the port at all. Chrome 136 and later ignore
`--remote-debugging-port` when `--user-data-dir` points at your everyday profile.
The flag-free way around it is a checkbox: `chrome://inspect/#remote-debugging`,
then "Allow remote debugging for this browser instance". Sources disagree about
the minimum version, so this needs one measurement on my machine before I trust
it.

---

## 5. Why Playwright cannot drive Zen

This is not a bug in our code. The protocol is gone.

```mermaid
flowchart TD
    Q["I want to drive MY browser,<br/>with my logins, my open tabs"] --> Q2{"does Firefox<br/>speak CDP?"}
    Q2 -->|"no. deprecated FF129,<br/>retired end of 2024"| Q3{"does Playwright<br/>support branded Firefox?"}
    Q3 -->|"no. patched build, Juggler,<br/>own profile only"| Q4{"can firefox.connect()<br/>attach to a running one?"}
    Q4 -->|"no. only launchServer()<br/>exposes an endpoint"| Q5{"so what is left?"}

    Q5 --> B["WebDriver BiDi<br/>standard, ws /session<br/>experimental in Playwright,<br/>shipped in Puppeteer"]
    Q5 --> M["Marionette :2828<br/>Mozilla's own, used by<br/>firefox-devtools-mcp"]
    Q5 --> X["WebExtension + bridge<br/>runs inside the browser,<br/>sees everything"]
```

Three lanes exist because none of them is the obvious winner.

---

## 6. The one we will read first: sh6drack/zen-mcp

1107 lines, two dependencies, no Playwright. Small enough to read in one sitting.

```mermaid
sequenceDiagram
    participant M as MCP client
    participant Z as server.mjs
    participant W as ws :9222/session
    participant ZB as Zen

    M->>Z: zen_list_pages
    Z->>Z: ensureConnected()
    Z->>W: open WebSocket
    W->>ZB: session.new, empty capabilities
    ZB-->>Z: sessionId
    Z->>W: browsingContext.getTree
    W-->>Z: list of contexts
    Note over Z: currentContext = contexts[0]
    Z->>W: browsingContext.captureScreenshot with context
    W-->>Z: base64 data
    Z-->>M: inline image block
```

The failure path is the valuable part.

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> Opening: connect()
    Opening --> Live: session.new ok
    Opening --> Zombie: "Maximum number of active sessions"
    Zombie --> Opening: close socket, wait 500ms, reopen
    Zombie --> Dead: retry failed
    Dead --> [*]: tell the user to restart Zen
    Live --> Closed: socket close
    Closed --> Opening: backoff 1s, 2s, 4s, max 3 tries
    Live --> Closed: session.end on SIGINT / SIGTERM / SIGHUP
```

`session.end` is connection scoped. A client that dies badly leaves a session
nobody can end, and the only fix is restarting the browser. That is why the
graceful-shutdown handlers exist, and why a killed daemon needs `--marionette` to
be cleanable.

What to take: the zombie recovery, the shutdown handlers, the three reconnect
guards, the native value setter for `fill`, and the `RemoteValue` decoder.

What not to take: `contexts[0]` as the active tab, tab identity by array index,
`el.click()` for clicking, a selector that falls back to a bare tag name, inline
base64 screenshots, and a bare `catch {}` in the wait loop.

---

## 7. What is verified, and what is not

House rule: docs claim only what was run.

| Claim | How it was checked |
| --- | --- |
| Screenshot has no path argument | read `tools/observe.ts` schema |
| Path resolves against server CWD | Playwright page.screenshot docs, quoted |
| `connectOverCDP` is Chromium only | Playwright docs, issue #10725 |
| `newContext` is always incognito | issue #10725, maintainer reply |
| Firefox CDP removed | Mozilla fxdx.dev CDP retirement post |
| Zen runs on this box as a tarball | `/opt/zen-browser/zen`, PID 6089, version 1.24.3b |
| Profile root is `~/.zen` | `profiles.ini`, four profiles, default `tbfa9pru.node` |
| Port 9222 was already in use | `ss -ltnp` on 2026-11-29, headless Chrome 159 answered `/json/version`. Free again on 2026-12-01. |
| Firefox here is a snap | `snap list`, 157.0.1 |
| Zen cannot open a new window | zen-browser/desktop#16446, Windows only |
| sh6drack is 1107 lines, 2 deps | `wc -l`, `package.json` |
| Step 1 landed: paths resolve against `OUTPUT_DIR` | `tests/artifacts.test.ts`, 7 cases |
| Step 1 landed: a real PNG at the requested path | live smoke run, 10,080 B, PNG magic |
| Step 1 landed: listing finds it | same run, `listArtifacts({filter})` total 1 |
| `tools/list` is 5215 bytes | `bun bench/mcp-size.ts bun browser/src/index.ts` |
| **Chrome "Allow remote debugging" works here** | **not tested yet** |
| BiDi `session.new` works against this Zen | 2026-12-22, Zen 1.27.1b, isolated profile, `ws://127.0.0.1:9222/session`, session id returned |
| `--remote-debugging-port` gives a live `/session` | 2026-12-22: port 9222 listens on loopback; `/json/version` is 404 (no CDP), so `/session` is the only entry |
| BiDi can navigate and screenshot | same run: `browsingContext.navigate` to example.com, `captureScreenshot` returned an 81,567-byte PNG |
| A private window is visible over BiDi | same run with `-private-window`: `getTree` returned 2 contexts; both report `userContext: "default"`, so a private context is not labelled |
| One BiDi client at a time | observed: closing a socket without `session.end` made the next `session.new` fail with "Maximum number of active sessions"; only a Zen restart cleared it |

The remaining untested one is Chrome's "Allow remote debugging" checkbox. The
rest are proven, with two consequences for the lane: reconnect/zombie recovery
is mandatory, and contexts must be chosen by URL/title or by what the user
lends, never by array index (a private window looks identical to a normal one).

### Landed (2026-12-22)

The Zen lane is built and live-tested:

- `src/browser/bidi.ts` - BiDi client: session handshake, per-call timeouts,
  zombie-session recovery, `session.end` on close, context tree, navigate,
  screenshot, evaluate. 19 fake-server tests.
- `src/browser/engine-page.ts` - the engine's structural page interface, with a
  compile-time proof that Playwright's `Page` still satisfies it.
- `src/browser/zen-page.ts` + `zen-locator.js` - `ZenPage`, `ZenContext`,
  `ZenLocator` implementing that interface over BiDi. The locator script is a
  real `@ts-check` JS file, not a string literal. 24 tests.
- `session.ts` - `EFFING_ATTACH=zen`, plus Zen tab operations over browsing
  contexts (list/new/select/close; a lent window is never closed). 9 tab tests.
- `window` on all three tools and `--window` on the CLI: Zen by exact context id
  or URL prefix, Chrome attach by URL prefix, rejected in the managed lane.
  7 tests.
- Environment: `EFFING_ATTACH=zen`, `EFFING_ZEN_URL`
  (default `ws://127.0.0.1:9222/session`), `EFFING_ZEN_CONTEXT`.

Live evidence on Zen 1.27.1b (isolated profile): `open` example.com, `snapshot`,
`click`, `fill`, `extract text`, `tab_new`, `tab_select 1`, `tab_close 1`
(a created context), and `tab_close 0` on a lent context returning `E_TAB_LENT`
with no close sent.

Limits kept on purpose: private contexts are not labelled by Zen, so selection
is explicit; one BiDi client at a time; Chrome numeric `windowId` is not
exposed through the relay; Chrome Incognito has no E2E yet.

---

## 8. Order of work

```mermaid
flowchart LR
    S1["1. screenshot path + artifact listing<br/>DONE 2026-12-01"] --> S2["2. BiDi spike<br/>DONE 2026-12-22: session.new, getTree,<br/>navigate, screenshot, private window"]
    S2 --> S3["3. Zen lane<br/>DONE 2026-12-22: BiDi client, ZenPage,<br/>tabs, window selector on MCP + CLI"]
    S1 --> S4["4. Chrome attach<br/>connectOverCDP, own-context rules"]
    S4 --> S5["5. decide on Marionette<br/>only if BiDi blocks us"]

    style S1 fill:#064e3b,stroke:#34d399
    style S2 fill:#083344,stroke:#22d3ee
```

Step one landed before any protocol work, because it is the ask I actually care
about and it does not depend on the browser underneath. Step two is next, and it
costs a Zen restart rather than a code change, so it needs a yes first.

---

## 9. Diagram tooling, and the gap in it

I looked at three ways to draw this stuff. Each one is for a different moment.

| Tool | What it gives | What it costs |
| --- | --- | --- |
| Mermaid in markdown | text, diffs in git, renders on GitHub and in chat, no install | ugly, no free placement, no hand editing |
| `excalidraw/excalidraw-mcp` (5.7k stars, MIT) | interactive hand-drawn canvas streamed into chat, remote at `mcp.excalidraw.com` | it is an MCP App; the drawing lives in the chat, not in the repo |
| `baoyu-diagram` skill (local, v1.117.3) | one standalone dark SVG, fixed palette, nine diagram types | a file to keep, not a canvas |

```mermaid
flowchart TD
    N["I need to explain a system"] --> N1{"will it change<br/>with the code?"}
    N1 -->|"yes"| MM["Mermaid<br/>keep it in the doc,<br/>let it go stale loudly"]
    N1 -->|"no, it is a one-off"| N2{"do I want<br/>to move things?"}
    N2 -->|"yes"| EX["Excalidraw MCP<br/>poke at it in chat,<br/>screenshot the result"]
    N2 -->|"no"| SV["SVG skill<br/>keep the file,<br/>paste it anywhere"]
```

The gap all three share: none of them checks whether the picture is true. A
pretty diagram that quietly disagrees with the code is the same defect as the
admin header that escaped its box. Vision worked, the check did not exist.

That is the only diagram tool worth building here, and it is not really a
drawing tool. It is a gate: render the diagram, diff it against the claim it
makes, fail loudly when they disagree. If the plan docs ever start lying, that is
the thing that would have caught it.

I am not building that now. It goes on the list below step five, and only if the
docs start drifting.

---

## 10. Not doing

- Uploading or shipping a signed extension. If the extension lane ever happens,
  it is a temporary load from `about:debugging`.
- Multi-user or hardened defaults. This is one machine, one person, my own
  browser.
- Generalising the Zen lane to Firefox. The box has snap Firefox 157, and a snap
  cannot read the profile paths needed to attach anyway.
- A new tool name for Zen. Three tools stay three tools.

---

## Sources

- Playwright browsers and channels: <https://playwright.dev/docs/browsers>
- Playwright attach and detach: <https://playwright.dev/agent-cli/commands/attach>
- Playwright `connectOverCDP` incognito behaviour: <https://github.com/microsoft/playwright/issues/10725>
- Playwright cannot attach to a running Firefox: <https://github.com/microsoft/playwright/issues/12044>
- Firefox CDP retirement: <https://fxdx.dev/cdp-retirement-in-firefox/>
- Attaching over CDP to a real profile: <https://donutbrowser.com/playwright-connect-over-cdp/>
- Zen remote automation limits: <https://github.com/zen-browser/desktop/issues/16446>
- BiDi client, 1107 lines: <https://github.com/sh6drack/zen-mcp>
- Marionette wrapper: <https://mcpservers.org/servers/sushruth/zen-devtools-mcp>
- Extension plus bridge: <https://github.com/DoubleBobCat/zen-mcp>
- Low-token BiDi snippets for Zen: <https://github.com/Astatine-213-Tian/zen-harness>
- Excalidraw MCP App: <https://github.com/excalidraw/excalidraw-mcp>
