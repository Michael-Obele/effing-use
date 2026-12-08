/**
 * The extension end of the relay link.
 *
 * The extension dials OUT to the relay. That is what makes it work without
 * opening a port inside the browser: no inbound socket, nothing to firewall,
 * and the relay decides who it talks to. Commands arrive as JSON; this file
 * executes them with chrome.* and replies. Everything the relay sees is what
 * this file chooses to report.
 */
import {
  RELAY_PROTOCOL_VERSION,
  parseExtensionCommand,
  type ExtensionCommand,
  type JsonObject,
  type PageStatus,
  type TabInfo,
} from "../shared/protocol";
import {
  attachTab,
  attachedTabs,
  detachTab,
  onDebuggerDetach,
  onDebuggerEvent,
  sendCommand,
} from "./debugger-hub";
import { allMeta, deleteMeta, getMeta, setMeta, touchMeta } from "./tabs";
import {
  getRelayAddress,
  getRelayToken,
  getSettings,
  relayUrl,
  setRelayAddress,
  setRelayToken,
  setSettings,
} from "./settings";
import { groupTab, ungroupTabs } from "./groups";
import { CLEANUP_ALARM, cleanupTabs, ensureCleanupAlarm } from "./cleanup";

export type RelayState = "offline" | "connecting" | "connected" | "conflict" | "incompatible";

export interface RelayStatus {
  connected: boolean;
  state: RelayState;
  address: string;
  extensionVersion: string;
  browserName: string;
  tabs: TabInfo[];
  lastError?: string;
}

const RELAY_ALARM = "effing-relay-keepalive";

let socket: WebSocket | undefined;
let state: RelayState = "offline";
let lastError: string | undefined;
let address = "127.0.0.1:19988";
let reconnectDelay = 500;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;

function browserLabel(): string {
  const ua = navigator.userAgent;
  const match = /(Chrome|Chromium|Edg|Brave|Vivaldi|OPR)\/[\d.]+/.exec(ua);
  return match?.[0] ?? "Chromium";
}

function send(message: JsonObject): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

async function tabInfo(tabId: number): Promise<TabInfo | undefined> {
  const meta = await getMeta(tabId);
  if (!meta) return undefined;
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab) return undefined;
  let targetId = attachedTabs().find((a) => a.tabId === tabId)?.targetId;
  if (!targetId && meta.attached) {
    targetId = await attachTab(tabId)
      .then((a) => a.targetId)
      .catch(() => undefined);
  }
  return {
    tabId,
    ...(targetId ? { targetId } : {}),
    url: tab.url ?? "",
    title: tab.title ?? "",
    windowId: tab.windowId,
    owner: meta.owner,
    access: meta.access,
    readOnly: meta.access === "read-only",
    keepOpen: meta.keepOpen,
    ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
    createdAt: meta.createdAt,
  };
}

async function allTabInfos(): Promise<TabInfo[]> {
  const out: TabInfo[] = [];
  for (const meta of await allMeta()) {
    const info = await tabInfo(meta.tabId);
    if (info?.targetId) out.push(info);
  }
  return out;
}

export async function relayStatus(): Promise<RelayStatus> {
  return {
    connected: state === "connected",
    state,
    address,
    extensionVersion: chrome.runtime.getManifest().version,
    browserName: browserLabel(),
    tabs: await allTabInfos(),
    ...(lastError ? { lastError } : {}),
  };
}

export function connectRelay(): void {
  const mine = ++generation;
  void (async () => {
    address = await getRelayAddress();
    const token = await getRelayToken();
    const url = relayUrl(address, token);
    state = "connecting";
    try {
      socket?.close();
    } catch {
      /* ignore */
    }
    const ws = new WebSocket(url);
    socket = ws;
    ws.onopen = () => {
      if (mine !== generation) return;
      state = "connected";
      lastError = undefined;
      reconnectDelay = 500;
      send({
        method: "hello",
        params: {
          protocolVersion: RELAY_PROTOCOL_VERSION,
          extensionVersion: chrome.runtime.getManifest().version,
          browserName: browserLabel(),
          pairing: token ? "paired" : "unpaired",
        },
      });
      void allTabInfos().then((tabs) =>
        send({ method: "ready", params: { tabs } as unknown as JsonObject }),
      );
    };
    ws.onmessage = (event) => {
      void handleMessage(String(event.data));
    };
    ws.onclose = (event) => {
      if (mine !== generation) return;
      socket = undefined;
      state = event.code === 4001 ? "conflict" : "offline";
      scheduleReconnect();
    };
    ws.onerror = () => {
      lastError = "Cannot reach the relay. Is effing-use-relay running?";
    };
  })();
}

function scheduleReconnect(): void {
  if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    if (!socket) connectRelay();
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
}

async function handleMessage(raw: string): Promise<void> {
  let command: ExtensionCommand;
  try {
    command = parseExtensionCommand(raw);
  } catch (error) {
    send({ method: "log", params: { level: "warn", message: `Bad relay command: ${String(error)}` } } as never);
    return;
  }
  try {
    const result = await runCommand(command);
    send({ id: command.id, result });
  } catch (error) {
    send({ id: command.id, error: error instanceof Error ? error.message : String(error) });
  }
}

async function runCommand(command: ExtensionCommand): Promise<JsonObject> {
  switch (command.method) {
    case "ping":
      return {};
    case "debugger.attach": {
      const attached = await attachTab(command.params.tabId);
      await touchMeta(command.params.tabId);
      return { targetId: attached.targetId };
    }
    case "debugger.detach":
      await detachTab(command.params.tabId);
      return {};
    case "debugger.sendCommand": {
      const result = await sendCommand(
        command.params.tabId,
        command.params.method,
        command.params.params,
      );
      await touchMeta(command.params.tabId);
      return result;
    }
    case "tabs.create":
      return createTab(command.params);
    case "tabs.remove": {
      await detachTab(command.params.tabId).catch(() => undefined);
      await chrome.tabs.remove(command.params.tabId).catch(() => undefined);
      await deleteMeta(command.params.tabId);
      return {};
    }
    case "tabs.activate": {
      const tab = await chrome.tabs.get(command.params.tabId);
      await chrome.tabs.update(command.params.tabId, { active: true });
      if (tab.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
      return {};
    }
    case "tabs.keepOpen": {
      await setMeta(command.params.tabId, { keepOpen: command.params.keepOpen });
      return {};
    }
    case "tabs.group": {
      for (const tabId of command.params.tabIds) {
        await groupTab(tabId, command.params.title ?? command.params.sessionId ?? "effing-use");
      }
      return {};
    }
    case "tabs.ungroup":
      await ungroupTabs(command.params.tabIds);
      return {};
    case "tabs.cleanup": {
      const settings = await getSettings();
      const closed = await cleanupTabs(
        command.params?.idleMinutes ?? settings.tabCleanupIdleMinutes,
      );
      return { closed };
    }
    case "action.setBadge": {
      await chrome.action.setBadgeText({ tabId: command.params.tabId, text: command.params.text });
      if (command.params.color) {
        await chrome.action.setBadgeBackgroundColor({
          tabId: command.params.tabId,
          color: command.params.color,
        });
      }
      return {};
    }
    case "action.setAttached": {
      await chrome.action.setBadgeText({
        tabId: command.params.tabId,
        text: command.params.attached ? "ON" : "",
      });
      if (command.params.attached) {
        await chrome.action.setBadgeBackgroundColor({
          tabId: command.params.tabId,
          color: "#22c55e",
        });
      }
      return {};
    }
    case "pageStatus.set":
      await setPageStatus(command.params.tabId, command.params.status);
      return {};
    case "pageStatus.clear":
      await clearPageStatus(command.params.tabId);
      return {};
    case "settings.get":
      return { settings: (await getSettings()) as unknown as JsonObject };
    case "settings.set": {
      const settings = await setSettings(command.params.settings);
      ensureCleanupAlarm(settings.tabCleanupIdleMinutes);
      return { settings: settings as unknown as JsonObject };
    }
    default:
      throw new Error(`Unsupported command ${(command as { method: string }).method}`);
  }
}

async function createTab(params: {
  url?: string;
  group?: string;
  active?: boolean;
  sessionId?: string;
  windowId?: number;
}): Promise<JsonObject> {
  const settings = await getSettings();
  const windowId =
    params.windowId ??
    (await chrome.windows.getLastFocused().then((w) => w.id).catch(() => undefined));
  const tab = await chrome.tabs.create({
    url: params.url ?? "about:blank",
    active: params.active ?? false,
    ...(windowId !== undefined ? { windowId } : {}),
  });
  const tabId = tab.id;
  if (tabId === undefined) throw new Error("Chrome did not return a tab id");
  const attached = await attachTab(tabId);
  await setMeta(tabId, {
    owner: "agent",
    access: "control",
    attached: true,
    keepOpen: false,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    ...(params.group ? { groupTitle: params.group } : {}),
  });
  await groupTab(tabId, params.group ?? params.sessionId ?? "effing-use");
  if (settings.muteTabs === "on") await chrome.tabs.update(tabId, { muted: true }).catch(() => undefined);
  await chrome.action.setBadgeText({ tabId, text: "RUN" });
  await chrome.action.setBadgeBackgroundColor({ tabId, color: "#f59e0b" });
  return {
    tabId,
    targetId: attached.targetId,
    url: tab.url ?? params.url ?? "about:blank",
    title: tab.title ?? "",
    windowId: tab.windowId,
  };
}

async function sendToTab(tabId: number, message: JsonObject): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, message);
    return;
  } catch {
    // Content script not there yet (page loaded before the extension, or a
    // chrome:// page): inject it once, then retry.
  }
  await chrome.scripting
    .executeScript({ target: { tabId }, files: ["content-scripts/content.js"] })
    .catch(() => undefined);
  await chrome.tabs.sendMessage(tabId, message).catch(() => undefined);
}

async function setPageStatus(tabId: number, status: PageStatus): Promise<void> {
  const settings = await getSettings();
  await setMeta(tabId, { lastUsedAt: Date.now() });
  await chrome.action.setBadgeText({ tabId, text: status.state === "waiting" ? "WAIT" : "RUN" });
  await chrome.action.setBadgeBackgroundColor({
    tabId,
    color: status.state === "waiting" ? "#3b82f6" : "#f59e0b",
  });
  await sendToTab(tabId, { type: "effing.pageStatus.set", status } as unknown as JsonObject);
  if (status.state === "waiting" && settings.handoffNotifications !== "off") {
    await chrome.notifications
      .create({
        type: "basic",
        iconUrl: "icon/128.png",
        title: "Your turn",
        message: status.message ?? "An agent needs you in this tab.",
      })
      .catch(() => undefined);
  }
}

async function clearPageStatus(tabId: number): Promise<void> {
  await sendToTab(tabId, { type: "effing.pageStatus.clear" } as unknown as JsonObject);
  await chrome.action.setBadgeText({ tabId, text: "RUN" });
  await chrome.action.setBadgeBackgroundColor({ tabId, color: "#f59e0b" });
}

/** Wire all listeners. Called once from the background entrypoint. */
export function initRelay(): void {
  onDebuggerEvent((event) => {
    send({ method: "debugger.event", params: event as unknown as JsonObject } as never);
  });
  onDebuggerDetach((tabId, reason) => {
    send({ method: "debugger.detached", params: { tabId, reason } } as never);
    // Keep ownership metadata: Chrome detaches on cross-process navigation and
    // the relay re-attaches. Deleting it here would turn an agent tab into a
    // stranger after the first redirect. chrome.tabs.onRemoved deletes it.
    void setMeta(tabId, { attached: false });
    void chrome.action.setBadgeText({ tabId, text: "" });
  });

  chrome.action.onClicked.addListener((tab) => {
    void (async () => {
      const tabId = tab.id;
      if (tabId === undefined) return;
      const meta = await getMeta(tabId);
      if (meta?.owner === "user") {
        await detachTab(tabId);
        await deleteMeta(tabId);
        await chrome.action.setBadgeText({ tabId, text: "" });
        send({ method: "toolbar.clicked", params: { tabId, attached: false } } as never);
        return;
      }
      const attached = await attachTab(tabId);
      await setMeta(tabId, {
        owner: "user",
        access: "control",
        attached: true,
        lastUsedAt: Date.now(),
      });
      await chrome.action.setBadgeText({ tabId, text: "ON" });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: "#22c55e" });
      const info = await tabInfo(tabId);
      send({
        method: "toolbar.clicked",
        params: { tabId, attached: true, ...(info ? { info } : {}) },
      } as never);
      void attached;
    })();
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    void deleteMeta(tabId);
    send({ method: "tabs.removed", params: { tabId } } as never);
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (!changeInfo.url && !changeInfo.title && changeInfo.status !== "complete") return;
    void (async () => {
      const meta = await getMeta(tabId);
      if (!meta) return;
      const info = await tabInfo(tabId);
      if (info) send({ method: "tabs.updated", params: info } as never);
    })();
  });

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    const type = (message as { type?: string } | undefined)?.type;
    if (type === "effing.handoff.complete" && sender.tab?.id !== undefined) {
      const handoffId = String((message as { handoffId?: string }).handoffId ?? "");
      send({ method: "handoff.completed", params: { tabId: sender.tab.id, handoffId } } as never);
      void clearPageStatus(sender.tab.id);
      respond({ ok: true });
      return false;
    }
    if (type === "status.get") {
      void relayStatus().then(respond);
      return true;
    }
    if (type === "relay.connect") {
      void (async () => {
        const nextAddress = (message as { address?: string }).address;
        if (typeof nextAddress === "string" && nextAddress.trim()) await setRelayAddress(nextAddress);
        const nextToken = (message as { token?: string | undefined }).token;
        if (nextToken !== undefined) await setRelayToken(nextToken);
        connectRelay();
        respond({ ok: true });
      })();
      return true;
    }
    if (type === "settings.get") {
      void getSettings().then((settings) => respond({ settings }));
      return true;
    }
    if (type === "settings.set") {
      void (async () => {
        const settings = await setSettings((message as { settings: Record<string, never> }).settings);
        ensureCleanupAlarm(settings.tabCleanupIdleMinutes);
        respond({ settings });
      })();
      return true;
    }
    if (type === "tabs.cleanup") {
      void (async () => {
        const settings = await getSettings();
        respond({ closed: await cleanupTabs(settings.tabCleanupIdleMinutes) });
      })();
      return true;
    }
    if (type === "diagnostics") {
      void (async () => {
        const status = await relayStatus();
        respond({
          text: [
            `effing-use extension ${status.extensionVersion}`,
            `relay: ${status.address} (${status.state})`,
            `browser: ${status.browserName}`,
            `tabs: ${status.tabs.length}`,
            ...status.tabs.map((t) => `  ${t.tabId} ${t.owner}${t.readOnly ? " read-only" : ""} ${t.url}`),
          ].join("\n"),
        });
      })();
      return true;
    }
    return false;
  });

  chrome.alarms.create(RELAY_ALARM, { periodInMinutes: 1 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === RELAY_ALARM && !socket) connectRelay();
    if (alarm.name === CLEANUP_ALARM) {
      void getSettings().then((settings) => cleanupTabs(settings.tabCleanupIdleMinutes));
    }
  });

  void getSettings().then((settings) => ensureCleanupAlarm(settings.tabCleanupIdleMinutes));
  connectRelay();
}
