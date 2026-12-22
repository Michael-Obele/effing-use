import { defineConfig } from "wxt";

// WXT owns the extension build; the relay and the MCP server stay in the
// parent `browser` package. The manifest here is the source of truth for the
// unpacked extension, and every permission has a reason.
export default defineConfig({
  modules: ["@wxt-dev/module-svelte"],
  outDir: "dist",
  manifest: {
    name: "effing-use",
    description:
      "Lets your coding agent use your real browser: drive tabs, keep your logins, hand control back to you.",
    minimum_chrome_version: "125",
    permissions: [
      // CDP through chrome.debugger: the only way to drive a tab we did not launch.
      "debugger",
      // Creating, listing, grouping and closing agent tabs.
      "tabs",
      "tabGroups",
      // Relay address, pairing token, tab ownership across service-worker restarts.
      "storage",
      // MV3 workers sleep; an alarm is the only reliable wake-up.
      "alarms",
      // Inject the handoff card on demand instead of shipping it to every page.
      "scripting",
      // "Your turn" notifications when an agent waits on the user.
      "notifications",
    ],
    // The extension drives whatever site the agent is working on. Reads are
    // scoped by the relay; the content script is only injected into attached tabs.
    host_permissions: ["<all_urls>"],
    icons: {
      "128": "icon/128.png",
    },
    action: {
      default_title: "effing-use · Click to let agents use this tab",
      default_icon: "icon/128.png",
    },
  },
});
