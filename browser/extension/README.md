# effing-use extension

The MV3 companion for the `effing-use` browser package: it lets an agent drive
**your** Chrome instead of a fresh headless browser. Built with
[WXT](https://wxt.dev) + Svelte 5.

```
agent ── MCP ── effing-use server (Playwright engine)
                     │ connectOverCDP
                effing-use relay  ws://127.0.0.1:19988
                     │ /extension
                this extension ── chrome.debugger ── your tabs
```

## Build and load

```bash
bun install
bun run build          # -> dist/chrome-mv3
bun run check          # wxt prepare + tsc
```

Then `chrome://extensions` → Developer mode → **Load unpacked** →
`dist/chrome-mv3`. The unpacked extension id is derived from the folder path, so
it is stable on one machine.

### Install from the zip

`bun run zip` writes `dist/effing-use-extension-<version>-chrome.zip` (manifest at
the archive root). Chrome cannot install a zip directly — unzip it first:

```bash
unzip dist/effing-use-extension-0.1.0-chrome.zip -d ~/effing-use-extension
```

then `chrome://extensions` → Developer mode → **Load unpacked** →
`~/effing-use-extension`.

This manual step is required on branded Chrome: since Chrome 137,
`--load-extension` is ignored outside Chromium and Chrome for Testing. Verified
on Chrome 158 here: a temp profile launched with `--load-extension` showed no
effing-use service worker. The same built folder loads and passes the E2E suite
in Playwright's Chromium.

## Use

1. Start the relay: `cd .. && bun src/relay.ts`
   (or run the MCP server with `EFFING_RELAY_EMBEDDED=1`).
2. Open the extension's **Options** (or the onboarding page that opens on
   install) and check that it says Connected.
3. Run effing-use with `EFFING_ATTACH=cdp`.
4. Agents open their own grouped tabs. Click the toolbar button on any tab to
   lend it to the agent; click again to take it back.
5. When an agent needs you to sign in, the tab shows a **Your turn** card.
   Agent input is locked until you press **Continue**.

Docker: `docker compose up` publishes the relay on 19988 and runs attach mode.

### The yellow "unsupported command-line flag" bar

Some automation launchers (e.g. the Playwright MCP server's headed Chrome) pass
`--disable-blink-features=AutomationControlled`. Current Chrome calls that flag
unsupported and shows a persistent yellow infobar; `--disable-infobars` no
longer suppresses it, and the flag no longer hides `navigator.webdriver`.
effing-use strips it at every launch site (`ignoreDefaultArgs`). The bar is
cosmetic for the extension lane: your own Chrome was never launched with it,
and the extension attaches regardless.

## Permissions, and why

| Permission | Used for |
| --- | --- |
| `debugger` | CDP on the tabs we drive — the only way to control a tab we did not launch |
| `tabs`, `tabGroups` | create/group/close agent tabs; toolbar lending |
| `storage` | relay address, pairing code, tab ownership across worker restarts |
| `alarms` | MV3 workers sleep; alarms wake the relay link and the idle cleanup |
| `scripting` | inject the handoff card on demand |
| `notifications` | "Your turn" notifications |
| `host_permissions: <all_urls>` | the agent may be asked to work on any site; the relay scopes which tabs are visible |

The relay is the boundary: it only exposes agent-owned tabs and tabs you lend,
and it only accepts loopback or explicitly trusted private peers with a
`chrome-extension://` origin.
