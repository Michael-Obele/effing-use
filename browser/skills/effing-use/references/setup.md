# Setup — effing-use

## Prerequisites

- [Bun](https://bun.sh) 1.4+ (`bun --version`)
- Docker 29+ with Compose v2 (only for the container route)
- Chromium system deps — handled by `bunx playwright install chromium`
  locally, or baked into the `mcr.microsoft.com/playwright:v1.63.0-noble`
  base image in Docker.

## Option A — local Bun (single VS Code instance)

```bash
bun install
bunx playwright install chromium --only-shell
bun src/index.ts          # STDIO transport
bun src/http.ts           # Streamable HTTP on $PORT (default 3123), MCP at /mcp
```

VS Code `.vscode/mcp.json`:

```json
{
  "servers": {
    "effing-use (stdio)": {
      "type": "stdio",
      "command": "bun",
      "args": ["/path/to/effing-use/src/index.ts"],
      "cwd": "/path/to/effing-use",
      "env": {
        "BROWSER_HEADLESS": "true",
        "OUTPUT_DIR": "/path/to/effing-use/.browser-use"
      }
    },
    "effing-use (http)": { "type": "http", "url": "http://localhost:3123/mcp" }
  }
}
```

## Option B — Docker (shared across VS Code instances)

```bash
EFFING_PORT=3123 docker compose up --build -d
curl http://localhost:3123/healthz   # {"ok":true,"name":"effing-use"}
```

Then point any local client at `http://localhost:<EFFING_PORT>/mcp`.
The container listens on 3123 internally; only the host-side port moves.

- `restart: unless-stopped` — survives daemon restarts and host reboots
  once started with `up -d`.
- `init: true` + `ipc: host` — Playwright's recommended flags (no PID-1
  zombies, no Chromium `/dev/shm` crashes).
- `.browser-use/` is bind-mounted so snapshots/screenshots land on the host.
- Plain HTTP on loopback is intentional. For remote use, terminate TLS at
  the edge (reverse proxy, Cloudflare Tunnel, Tailscale) — never bake certs
  into the image.

## Option C — your real browser (companion extension)

This is the lane for "use my Chrome": your logins, your 2FA, your open tabs.

```bash
# 1. build the extension once
cd browser/extension && bun install && bun run build
# -> dist/chrome-mv3   (load it at chrome://extensions, Developer mode, Load unpacked)

# 2. start the relay (or let the MCP server embed it: EFFING_RELAY_EMBEDDED=1)
cd browser && bun src/relay.ts          # ws://127.0.0.1:19988/extension

# 3. run the server in attach mode
EFFING_ATTACH=cdp EFFING_CDP_URL=http://127.0.0.1:19988 bun src/http.ts
```

The extension's Options / onboarding page shows the relay address and the
connection state. Click the toolbar button on a tab to lend it to the agent;
click again to take it back.

Incognito: extensions do not run there by default. Untested guidance (there is
no Incognito E2E yet): to let the agent work in an Incognito tab, enable
**Allow in Incognito** for effing-use in `chrome://extensions`, then lend the
tab with the toolbar button as usual.

Docker: `docker compose up` publishes the relay on 19988 and runs the server
with `EFFING_ATTACH=cdp` already. If 19988 is taken, use
`EFFING_RELAY_PORT=20988 docker compose up` and set the same address in the
extension. The relay inside the container sees the host browser as a private
peer, which is why compose sets `EFFING_ALLOW_PRIVATE_PEERS=1`; it still checks
that the connection comes from a `chrome-extension://` origin.

Remote relay (another computer): start it with `EFFING_PAIRING=1`, copy the
printed `XXXX-XXXX` code into the extension's "Agent on another computer" form,
and remember plain `ws://` is not encrypted — use an SSH tunnel or TLS.

## Option D — Zen (WebDriver BiDi)

Zen is Firefox-based: no CDP and no `chrome.debugger`, so the extension lane
above does not apply. Start Zen with the debug port (restart it if it is
already open without the flag):

```bash
/opt/zen-browser/zen --remote-debugging-port=9222
```

Then run the server in the Zen lane:

```bash
EFFING_ATTACH=zen bun src/http.ts
# or the installed bin:
EFFING_ATTACH=zen effing-use-http
# non-default endpoint:
EFFING_ZEN_URL=ws://127.0.0.1:9222/session EFFING_ATTACH=zen bun src/http.ts
```

Window choice: `EFFING_ZEN_CONTEXT=<context id>` sets the default; a tool call
can also pass `window` (CLI: `--window`) with an exact context id or a URL
prefix. With no id and more than one open context the call errors and lists
them; it never takes the first. Private windows are ordinary contexts (Zen does
not label them), and a window the server did not create is never closed.

Zen allows one BiDi client at a time. "Maximum number of active sessions" means
a previous session was never ended; restart Zen to clear it.

## Option E — put the bins on your PATH

```bash
cd browser && bun link
# ~/.bun/bin: effing-use, effing-use-http, effing-use-stdio, effing-use-relay
```

Then an MCP client can use `{"command": "effing-use-stdio"}` (stdio) or point at
`http://localhost:3123/mcp` when `effing-use-http` is running.

## Environment

All optional; defaults shown (see `.env.example`):

| Var                    | Default        | Notes                                          |
| ---------------------- | -------------- | ---------------------------------------------- |
| `PORT`                 | `3123`         | `src/http.ts` listen port (container-internal) |
| `EFFING_PORT`          | `3123`         | compose host-side port override                |
| `BROWSER_HEADLESS`     | `true`         | Docker supports headless Chromium only         |
| `BROWSER_VIEWPORT_W/H` | `1280/800`     |                                                |
| `BROWSER_TIMEOUT_MS`   | `15000`        | per-action Playwright timeout                  |
| `OUTPUT_DIR`           | `.browser-use` | all file outputs land here                     |
| `OUTPUT_MAX_CHARS`     | `4000`         | inline cap; full text goes to the file         |
| `ALLOW_EVAL`           | `false`        | no raw JS eval path unless explicitly enabled  |
| `EFFING_ATTACH`        | `launch`       | `cdp` drives your Chrome via the extension; `zen` drives Zen over WebDriver BiDi |
| `EFFING_CDP_URL`       | `http://127.0.0.1:19988` | relay the agent attaches to           |
| `EFFING_ZEN_URL`       | `ws://127.0.0.1:9222/session` | BiDi endpoint of a Zen started with `--remote-debugging-port` |
| `EFFING_ZEN_CONTEXT`   | unset          | default Zen context id; otherwise the only open context |
| `EFFING_RELAY_PORT`    | `19988`        | relay listen / compose host port              |
| `EFFING_RELAY_HOST`    | `127.0.0.1`    | `0.0.0.0` in Docker (published port needs it)  |
| `EFFING_RELAY_EMBEDDED` | unset         | `1` runs the relay in the server process       |
| `EFFING_ALLOW_PRIVATE_PEERS` | `0`      | trust Docker-published / LAN peers (Origin still checked) |
| `EFFING_ALLOW_ANY_EXTENSION` | `0`      | accept any `chrome-extension://` origin        |
| `EFFING_EXTENSION_IDS`  | empty         | comma-separated extension ids when narrowing  |
| `EFFING_PAIRING`       | unset          | `1` prints a pairing code for a remote relay   |
| `EFFING_RELAY_TOKEN`   | unset          | fixed pairing code instead of a random one     |
| `EFFING_HANDOFF_TIMEOUT_MS` | `600000`  | how long `handoff` waits for the human         |

## Gitignore contract

`.browser-use/`, `*.png`, `*.pdf`, `node_modules/` stay out of git.
Any local planning/scratch folder (e.g. `docs/plan/`) should also be gitignored —
it holds the build spec, not shippable code.

## Verify

```bash
bunx tsc --noEmit   # 0 errors
bun test            # unit green
curl -s -X POST http://localhost:3123/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | head -c 300
```
