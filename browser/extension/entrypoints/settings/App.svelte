<script lang="ts">
  import { onMount } from "svelte";

  interface Settings {
    agentTabsWindow: "current" | "separate";
    agentTabsGrouping: "shared" | "session" | "none";
    agentTabsGroupCollapse: "auto" | "off";
    tabCleanupIdleMinutes: number;
    muteTabs: "on" | "off";
    handoffNotifications: "always" | "recording" | "off";
  }
  interface Tab {
    tabId: number;
    url: string;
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

  let settings = $state<Settings | null>(null);
  let status = $state<Status | null>(null);
  let address = $state("");
  let token = $state("");
  let saved = $state<string | null>(null);
  let diagnostics = $state("");
  let showToken = $state(false);

  async function refresh(): Promise<void> {
    status = (await chrome.runtime.sendMessage({ type: "status.get" })) as Status;
    if (!address) address = status?.address ?? "";
  }

  onMount(() => {
    void (async () => {
      const reply = (await chrome.runtime.sendMessage({ type: "settings.get" })) as { settings: Settings };
      settings = reply.settings;
      await refresh();
    })();
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  });

  async function update(patch: Partial<Settings>): Promise<void> {
    if (!settings) return;
    const reply = (await chrome.runtime.sendMessage({ type: "settings.set", settings: patch })) as { settings: Settings };
    settings = reply.settings;
    saved = "Saved";
    setTimeout(() => (saved = null), 1200);
  }

  async function reconnect(): Promise<void> {
    await chrome.runtime.sendMessage({
      type: "relay.connect",
      address,
      token: token.trim() ? token.replace(/-/g, "").toUpperCase() : undefined,
    });
    token = "";
    setTimeout(refresh, 600);
  }

  async function copyDiagnostics(): Promise<void> {
    const reply = (await chrome.runtime.sendMessage({ type: "diagnostics" })) as { text: string };
    diagnostics = reply.text;
    await navigator.clipboard.writeText(reply.text).catch(() => undefined);
  }
</script>

<svelte:head>
  <title>effing-use settings</title>
</svelte:head>

<main class="page">
  <h1>effing-use</h1>
  <p class="sub">
    {#if status?.connected}
      <span class="ok">Connected</span> to the relay at {status?.address}
    {:else}
      <span class="bad">{status?.state ?? "offline"}</span> · relay {status?.address ?? "…"}
    {/if}
  </p>

  <section class="card">
    <h2>Relay</h2>
    <p class="hint">The relay runs on the computer with your Chrome. Change it only for a relay on another machine.</p>
    <div class="row">
      <input bind:value={address} placeholder="127.0.0.1:19988" aria-label="Relay address" />
      <button class="primary" type="button" onclick={reconnect}>Reconnect</button>
    </div>
    <div class="row">
      <input bind:value={token} type={showToken ? "text" : "password"} placeholder="Pairing code (optional)" aria-label="Pairing code" />
      <button class="ghost" type="button" onclick={() => (showToken = !showToken)}>{showToken ? "Hide" : "Show"}</button>
    </div>
    {#if status?.lastError}<p class="error">{status.lastError}</p>{/if}
  </section>

  {#if settings}
    <section class="card">
      <h2>Agent tabs</h2>
      <label class="field">
        <span>Where agents open tabs</span>
        <select value={settings.agentTabsWindow} onchange={(e) => update({ agentTabsWindow: e.currentTarget.value as Settings["agentTabsWindow"] })}>
          <option value="current">In my window</option>
          <option value="separate">In a separate window</option>
        </select>
      </label>
      <label class="field">
        <span>Grouping</span>
        <select value={settings.agentTabsGrouping} onchange={(e) => update({ agentTabsGrouping: e.currentTarget.value as Settings["agentTabsGrouping"] })}>
          <option value="session">One group per agent session</option>
          <option value="shared">One shared group</option>
          <option value="none">No groups</option>
        </select>
      </label>
      <label class="field">
        <span>Collapse groups</span>
        <select value={settings.agentTabsGroupCollapse} onchange={(e) => update({ agentTabsGroupCollapse: e.currentTarget.value as Settings["agentTabsGroupCollapse"] })}>
          <option value="auto">Automatically</option>
          <option value="off">Leave them open</option>
        </select>
      </label>
      <label class="field">
        <span>Close idle agent tabs</span>
        <select value={String(settings.tabCleanupIdleMinutes)} onchange={(e) => update({ tabCleanupIdleMinutes: Number(e.currentTarget.value) })}>
          <option value="10">After 10 minutes</option>
          <option value="30">After 30 minutes</option>
          <option value="60">After 60 minutes</option>
          <option value="0">Never</option>
        </select>
      </label>
      <label class="field">
        <span>Mute tabs agents open</span>
        <select value={settings.muteTabs} onchange={(e) => update({ muteTabs: e.currentTarget.value as Settings["muteTabs"] })}>
          <option value="on">Muted</option>
          <option value="off">Let them play audio</option>
        </select>
      </label>
      <label class="field">
        <span>Handoff notification</span>
        <select value={settings.handoffNotifications} onchange={(e) => update({ handoffNotifications: e.currentTarget.value as Settings["handoffNotifications"] })}>
          <option value="always">Always</option>
          <option value="recording">Only while recording</option>
          <option value="off">Off</option>
        </select>
      </label>
      {#if saved}<p class="ok">{saved}</p>{/if}
    </section>
  {/if}

  <section class="card">
    <h2>Tabs</h2>
    {#if status?.tabs.length}
      <ul class="tabs">
        {#each status.tabs as tab (tab.tabId)}
          <li><span class="badge">{tab.owner}{tab.readOnly ? " · read-only" : ""}</span> <span class="url">{tab.url}</span></li>
        {/each}
      </ul>
    {:else}
      <p class="hint">No tabs are attached. Agents create their own; click the toolbar button to lend one.</p>
    {/if}
    <div class="row">
      <button class="ghost" type="button" onclick={copyDiagnostics}>Copy diagnostics</button>
      <button class="ghost" type="button" onclick={() => chrome.runtime.sendMessage({ type: "tabs.cleanup" })}>Clean up idle tabs</button>
    </div>
    {#if diagnostics}<pre class="diag">{diagnostics}</pre>{/if}
  </section>

  <p class="foot">effing-use extension {status?.extensionVersion ?? ""} · {status?.browserName ?? ""}</p>
</main>

<style>
  :global(:root) { color-scheme: dark; }
  :global(body) { margin: 0; background: #0d0d0d; color: #ededed; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
  .page { max-width: 640px; margin: 0 auto; padding: 40px 16px 60px; }
  h1 { margin: 0 0 4px; font-size: 18px; letter-spacing: -0.02em; }
  .sub { margin: 0 0 24px; color: #a0a0a0; font-size: 13px; }
  .ok { color: #4ade80; }
  .bad { color: #f5a524; }
  .card { border: 1px solid rgba(255,255,255,.09); border-radius: 12px; padding: 18px 20px; margin-bottom: 14px; background: #111; }
  h2 { margin: 0 0 12px; font-size: 14px; font-weight: 600; }
  .hint { margin: 0 0 12px; color: #8a8a8a; font-size: 12.5px; line-height: 18px; }
  .row { display: flex; gap: 8px; margin-bottom: 8px; }
  input, select { flex: 1; min-width: 0; padding: 8px 10px; border-radius: 8px; border: 1px solid rgba(255,255,255,.12); background: #1a1a1a; color: #ededed; font-size: 13px; }
  input:focus-visible, select:focus-visible { outline: 2px solid #4c8dff; outline-offset: 1px; }
  .primary { all: unset; cursor: pointer; padding: 8px 14px; border-radius: 8px; background: #ededed; color: #111; font-size: 13px; font-weight: 500; }
  .ghost { all: unset; cursor: pointer; padding: 8px 12px; border-radius: 8px; border: 1px solid rgba(255,255,255,.12); color: #ededed; font-size: 13px; }
  .ghost:hover { border-color: rgba(255,255,255,.25); }
  .field { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 7px 0; font-size: 13px; }
  .field select { flex: 0 1 220px; }
  .tabs { list-style: none; margin: 0 0 12px; padding: 0; font-size: 12.5px; }
  .tabs li { padding: 6px 0; border-bottom: 1px solid rgba(255,255,255,.05); overflow-wrap: anywhere; }
  .badge { display: inline-block; padding: 1px 6px; border-radius: 999px; background: #222; color: #a0a0a0; font-size: 11px; }
  .url { color: #cfcfcf; }
  .error { margin: 6px 0 0; color: #f87171; font-size: 12.5px; }
  .diag { margin: 10px 0 0; padding: 10px; background: #1a1a1a; border-radius: 8px; font-size: 12px; white-space: pre-wrap; color: #cfcfcf; }
  .foot { margin-top: 20px; color: #6a6a6a; font-size: 12px; }
</style>
