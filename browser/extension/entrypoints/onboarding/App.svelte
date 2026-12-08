<script lang="ts">
  import { onMount } from "svelte";

  interface Tab {
    tabId: number;
    url: string;
    title?: string;
    owner: "agent" | "user";
    readOnly?: boolean;
  }
  interface Status {
    connected: boolean;
    state: string;
    address: string;
    extensionVersion: string;
    browserName: string;
    tabs: Tab[];
    lastError?: string;
  }

  const AGENT_PROMPT =
    "Set up effing-use so it can use my Chrome: start the effing-use relay and connect the effing-use browser extension.";
  const TRY_PROMPT = "Open news.ycombinator.com and tell me the top story";
  const RELAY_COMMAND = "bunx --package effing-use effing-use-relay";
  const MCP_CONFIG = `{
  "servers": {
    "effing-use": {
      "type": "http",
      "url": "http://localhost:3123/mcp",
      "env": { "EFFING_ATTACH": "cdp" }
    }
  }
}`;

  let status = $state<Status | null>(null);
  let tab = $state<"agent" | "manual">("agent");
  let copied = $state<string | null>(null);
  let remote = $state(false);
  let address = $state("127.0.0.1:19988");
  let code = $state("");
  let connecting = $state(false);
  let error = $state<string | null>(null);

  async function refresh(): Promise<void> {
    status = (await chrome.runtime.sendMessage({ type: "status.get" })) as Status;
  }

  onMount(() => {
    void refresh();
    const timer = setInterval(refresh, 1500);
    return () => clearInterval(timer);
  });

  async function copy(text: string, key: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      copied = key;
      setTimeout(() => (copied = null), 1500);
    } catch {
      copied = null;
    }
  }

  async function connectRemote(): Promise<void> {
    connecting = true;
    error = null;
    try {
      await chrome.runtime.sendMessage({
        type: "relay.connect",
        address,
        token: code.trim() ? code.replace(/-/g, "").toUpperCase() : undefined,
      });
      setTimeout(refresh, 500);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      connecting = false;
    }
  }

  const connected = $derived(status?.connected === true);
  const tabs = $derived(status?.tabs ?? []);
  const tryDone = $derived(tabs.length > 0);
</script>

<svelte:head>
  <title>Connect your agent · effing-use</title>
</svelte:head>

<main class="page">
  <section class="guide" aria-labelledby="guide-title">
    <header class="guide-head">
      <h1 id="guide-title" class="guide-title"><span class="mark">▣</span> effing-use</h1>
      <p class="guide-sub">
        Connect your agent
        {#if connected}<span class="connected"><span aria-hidden="true">·</span> <span class="ok">Connected</span></span>{/if}
      </p>
      <p class="guide-sub muted">
        {remote
          ? "For an agent on a server, a dev box or another laptop."
          : "This page checks each step as it happens."}
        {#if remote}
          <button class="link" type="button" onclick={() => (remote = false)}>Agent on this computer?</button>
        {/if}
      </p>
    </header>

    <div class="tabs" role="tablist" aria-label="How to set it up">
      <button class="tab" class:active={tab === "agent"} role="tab" aria-selected={tab === "agent"} onclick={() => (tab = "agent")}>Ask your agent</button>
      <button class="tab" class:active={tab === "manual"} role="tab" aria-selected={tab === "manual"} onclick={() => (tab = "manual")}>Do it yourself</button>
    </div>

    {#if !remote}
      <ol class="steps">
        <li class="step" class:done={connected}>
          <div class="rail" aria-hidden="true"><span class="num">{#if connected}✓{:else}1{/if}</span></div>
          <div class="step-body">
            <h2 class="step-title">{tab === "agent" ? "Paste this into your agent" : "Run the relay"}</h2>
            <p class="step-desc">
              {#if tab === "agent"}
                Any agent that can run commands: it starts the relay, adds effing-use to itself and connects to this browser.
              {:else}
                On this computer, then add the MCP server to your editor.
              {/if}
            </p>
            {#if tab === "agent"}
              <div class="cmd">
                <code>{AGENT_PROMPT}</code>
                <button class="copy" type="button" aria-label="Copy prompt" onclick={() => copy(AGENT_PROMPT, "agent")}>{copied === "agent" ? "✓" : "⧉"}</button>
              </div>
            {:else}
              <div class="cmd">
                <code>{RELAY_COMMAND}</code>
                <button class="copy" type="button" aria-label="Copy command" onclick={() => copy(RELAY_COMMAND, "relay")}>{copied === "relay" ? "✓" : "⧉"}</button>
              </div>
              <pre class="config">{MCP_CONFIG}</pre>
              <div class="cmd">
                <code>effing-use-extension folder: browser/extension/dist/chrome-mv3</code>
              </div>
            {/if}
            {#if connected}
              <p class="step-desc ok-line">Connected. This browser is <strong>{status?.browserName}</strong>.</p>
            {/if}
          </div>
        </li>

        <li class="step" class:done={tryDone}>
          <div class="rail" aria-hidden="true"><span class="num">{#if tryDone}✓{:else}2{/if}</span></div>
          <div class="step-body">
            <h2 class="step-title">Try it</h2>
            <p class="step-desc">{tryDone ? "Your agent opened a tab. effing-use works." : "Ask your agent something like:"}</p>
            {#if !tryDone}
              <div class="cmd">
                <code>{TRY_PROMPT}</code>
                <button class="copy" type="button" aria-label="Copy prompt" onclick={() => copy(TRY_PROMPT, "try")}>{copied === "try" ? "✓" : "⧉"}</button>
              </div>
              {#if connected}
                <p class="waiting" aria-live="polite"><span class="pulse" aria-hidden="true"></span> Watching for your agent's first tab…</p>
              {/if}
            {/if}
          </div>
        </li>
      </ol>
    {:else}
      <ol class="steps">
        <li class="step" class:done={connected}>
          <div class="rail" aria-hidden="true"><span class="num">1</span></div>
          <div class="step-body">
            <h2 class="step-title">On that computer, run</h2>
            <p class="step-desc">Start the relay there with a pairing code, then keep it running.</p>
            <div class="cmd">
              <code>EFFING_PAIRING=1 {RELAY_COMMAND}</code>
              <button class="copy" type="button" aria-label="Copy command" onclick={() => copy(`EFFING_PAIRING=1 ${RELAY_COMMAND}`, "remote")}>{copied === "remote" ? "✓" : "⧉"}</button>
            </div>
          </div>
        </li>
        <li class="step" class:done={connected}>
          <div class="rail" aria-hidden="true"><span class="num">2</span></div>
          <div class="step-body">
            <h2 class="step-title">Enter its address and code</h2>
            <p class="step-desc">The code works once, within 10 minutes.</p>
            <form class="inline-form" onsubmit={(e) => { e.preventDefault(); void connectRemote(); }}>
              <input bind:value={address} placeholder="192.168.1.20:19988" aria-label="Relay address" />
              <input bind:value={code} placeholder="XXXX-XXXX" aria-label="Pairing code" />
              <button class="primary" type="submit" disabled={connecting}>{connecting ? "Connecting…" : "Connect"}</button>
            </form>
            {#if error}<p class="error">{error}</p>{/if}
          </div>
        </li>
      </ol>
    {/if}

    {#if status?.lastError}
      <p class="notice">{status.lastError}</p>
    {/if}

    {#if !remote && !tryDone}
      <footer class="guide-foot">
        <span class="muted">Agent on another computer?</span>
        <button class="link" type="button" onclick={() => (remote = true)}>Connect to it</button>
      </footer>
    {:else if !remote}
      <footer class="guide-foot">
        <span class="muted">You're set. If an agent needs you to sign in, it stops and shows a Your turn card on that tab.</span>
      </footer>
    {/if}
  </section>
</main>

<style>
  :global(:root) { color-scheme: dark; }
  :global(body) {
    margin: 0;
    background: #0d0d0d;
    color: #ededed;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  }
  .page { min-height: 100vh; padding: 40px 16px 60px; display: flex; justify-content: center; }
  .guide { width: 100%; max-width: 720px; }
  .guide-head { margin-bottom: 22px; }
  .guide-title { margin: 0 0 6px; font-size: 18px; font-weight: 600; letter-spacing: -0.02em; }
  .mark { display: inline-block; margin-right: 8px; color: #ededed; }
  .guide-sub { margin: 0; font-size: 14px; color: #a0a0a0; }
  .guide-sub.muted { color: #7a7a7a; font-size: 13px; }
  .connected .ok { color: #4ade80; }
  .steps { border: 1px solid rgba(255, 255, 255, 0.09); border-radius: 12px; padding: 8px 24px; background: #111; }
  .tabs { display: flex; gap: 24px; border-bottom: 1px solid rgba(255, 255, 255, 0.09); margin-bottom: 8px; padding: 0 4px; }
  .tab { all: unset; cursor: pointer; padding: 10px 0; font-size: 14px; color: #8a8a8a; border-bottom: 2px solid transparent; margin-bottom: -1px; }
  .tab.active { color: #ededed; border-bottom-color: #ededed; }
  .tab:focus-visible { outline: 2px solid #4c8dff; outline-offset: 2px; }
  .steps { list-style: none; margin: 8px 0 0; padding: 20px 24px 8px; }
  .step { display: flex; gap: 16px; padding-bottom: 22px; }
  .rail { width: 20px; flex: none; display: flex; justify-content: center; }
  .num { width: 20px; height: 20px; border-radius: 999px; border: 1px solid rgba(255,255,255,.18); color: #a0a0a0; font-size: 11px; display: grid; place-items: center; }
  .step.done .num { background: #ededed; color: #111; border-color: #ededed; }
  .step-body { min-width: 0; flex: 1; }
  .step-title { margin: 0 0 4px; font-size: 14px; font-weight: 600; }
  .step-desc { margin: 0 0 10px; font-size: 13px; line-height: 19px; color: #a0a0a0; }
  .ok-line { color: #4ade80; }
  .cmd { display: flex; align-items: center; gap: 8px; background: #1a1a1a; border: 1px solid rgba(255,255,255,.08); border-radius: 8px; padding: 8px 10px; margin-bottom: 10px; }
  .cmd code { flex: 1; font-size: 12.5px; color: #ededed; overflow-wrap: anywhere; }
  .copy { all: unset; cursor: pointer; color: #8a8a8a; padding: 2px 4px; border-radius: 4px; }
  .copy:hover { color: #ededed; }
  .config { margin: 0 0 10px; padding: 10px; background: #1a1a1a; border: 1px solid rgba(255,255,255,.08); border-radius: 8px; font-size: 12px; overflow: auto; color: #cfcfcf; }
  .waiting { display: flex; align-items: center; gap: 8px; margin: 4px 0 0; font-size: 12.5px; color: #a0a0a0; }
  .pulse { width: 7px; height: 7px; border-radius: 999px; background: #4c8dff; animation: pulse 1.6s ease-in-out infinite; }
  @keyframes pulse { 50% { opacity: .25; } }
  .inline-form { display: flex; gap: 8px; flex-wrap: wrap; }
  .inline-form input { flex: 1 1 160px; min-width: 0; padding: 8px 10px; border-radius: 8px; border: 1px solid rgba(255,255,255,.12); background: #1a1a1a; color: #ededed; font-size: 13px; }
  .inline-form input:focus-visible { outline: 2px solid #4c8dff; outline-offset: 1px; }
  .primary { all: unset; cursor: pointer; padding: 8px 14px; border-radius: 8px; background: #ededed; color: #111; font-size: 13px; font-weight: 500; }
  .primary:disabled { opacity: .5; cursor: default; }
  .error { margin: 8px 0 0; color: #f87171; font-size: 12.5px; }
  .notice { margin: 14px 0 0; padding: 10px 12px; border: 1px solid rgba(245, 165, 36, .35); border-radius: 8px; color: #f5a524; font-size: 13px; }
  .guide-foot { margin-top: 18px; padding-top: 16px; border-top: 1px solid rgba(255,255,255,.09); font-size: 13px; }
  .muted { color: #7a7a7a; }
  .link { all: unset; cursor: pointer; color: #ededed; text-decoration: underline; text-underline-offset: 2px; }
  .link:focus-visible { outline: 2px solid #4c8dff; outline-offset: 2px; }
  @media (max-width: 560px) { .steps { padding: 16px; } .tabs { gap: 16px; } }
</style>
