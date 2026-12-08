/**
 * Wire protocol between the effing-use relay and the companion browser
 * extension. This file is mirrored at `extension/shared/protocol.ts`; the
 * extension cannot import from the server package, so the two copies are kept
 * in step by `tests/protocol-parity.test.ts`.
 *
 * Shape (the same one OpenCode Browse proved out):
 *
 *   relay  --{ id, method, params }-->  extension
 *   relay  <--{ id, result | error }--  extension
 *   relay  <--{ method, params }------  extension events
 *
 * CDP traffic rides inside `debugger.sendCommand` and comes back as
 * `debugger.event`; the relay is what turns that into a browser-shaped CDP
 * endpoint for Playwright.
 */

export const RELAY_PROTOCOL_VERSION = 1;

/** Sidebar name shown in the browser; stamped into the build. */
export const EXTENSION_NAME = "effing-use";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

export interface PageStatus {
  state: "attached" | "running" | "waiting";
  owner: "session" | "user";
  sessionId?: string;
  readOnly?: boolean;
  message?: string;
  handoffId?: string;
}

export interface ExtensionSettings {
  /** Where agent tabs open: the user's window, or a separate one. */
  agentTabsWindow: "current" | "separate";
  /** `shared` = one group, `session` = one group per agent session, `none`. */
  agentTabsGrouping: "shared" | "session" | "none";
  /** Fold agent groups away unless the user is looking at one. */
  agentTabsGroupCollapse: "auto" | "off";
  /** Close agent tabs untouched for this many minutes; 0 = never. */
  tabCleanupIdleMinutes: number;
  /** Mute tabs agents open. */
  muteTabs: "on" | "off";
  /** System notification for a handoff. */
  handoffNotifications: "always" | "recording" | "off";
}

export const DEFAULT_SETTINGS: ExtensionSettings = {
  agentTabsWindow: "current",
  agentTabsGrouping: "session",
  agentTabsGroupCollapse: "auto",
  tabCleanupIdleMinutes: 10,
  muteTabs: "on",
  handoffNotifications: "always",
};

export interface HelloParams {
  protocolVersion: number;
  extensionVersion: string;
  browserName: string;
  pairing: "paired" | "unpaired" | "untrusted";
}

export interface TabInfo {
  tabId: number;
  /** The Chrome CDP target id. For a page target this is also the main frame id. */
  targetId?: string;
  url: string;
  title?: string;
  windowId?: number;
  /** Who may drive it. Agent tabs are created by the relay; user tabs are lent. */
  owner: "agent" | "user";
  /** Only meaningful for lent tabs. */
  access?: "control" | "read-only";
  readOnly?: boolean;
  keepOpen?: boolean;
  sessionId?: string;
  createdAt?: number;
}

export type ExtensionCommand =
  | { id: number; method: "ping" }
  | { id: number; method: "debugger.attach"; params: { tabId: number } }
  | { id: number; method: "debugger.detach"; params: { tabId: number } }
  | {
      id: number;
      method: "debugger.sendCommand";
      params: { tabId: number; method: string; params?: JsonObject };
    }
  | {
      id: number;
      method: "tabs.create";
      params: {
        url?: string;
        group?: string;
        active?: boolean;
        sessionId?: string;
        windowId?: number;
      };
    }
  | { id: number; method: "tabs.remove"; params: { tabId: number } }
  | { id: number; method: "tabs.activate"; params: { tabId: number } }
  | {
      id: number;
      method: "tabs.keepOpen";
      params: { tabId: number; keepOpen: boolean };
    }
  | {
      id: number;
      method: "tabs.group";
      params: { tabIds: number[]; title?: string; sessionId?: string };
    }
  | { id: number; method: "tabs.ungroup"; params: { tabIds: number[] } }
  | { id: number; method: "tabs.cleanup"; params?: { idleMinutes?: number } }
  | {
      id: number;
      method: "action.setBadge";
      params: { tabId: number; text: string; color?: string };
    }
  | {
      id: number;
      method: "action.setAttached";
      params: { tabId: number; attached: boolean };
    }
  | {
      id: number;
      method: "pageStatus.set";
      params: { tabId: number; status: PageStatus };
    }
  | { id: number; method: "pageStatus.clear"; params: { tabId: number } }
  | { id: number; method: "settings.get" }
  | {
      id: number;
      method: "settings.set";
      params: { settings: Partial<ExtensionSettings> };
    };

export type ExtensionResponse =
  | { id: number; result: JsonObject }
  | { id: number; error: string };

export type ExtensionEvent =
  | { method: "hello"; params: HelloParams }
  | { method: "ready"; params?: { tabs?: TabInfo[] } }
  | { method: "pong" }
  | { method: "log"; params: { level: "info" | "warn" | "error"; message: string } }
  | {
      method: "toolbar.clicked";
      params: { tabId: number; attached: boolean; info?: TabInfo };
    }
  | {
      method: "handoff.completed";
      params: { tabId: number; handoffId: string };
    }
  | {
      method: "debugger.event";
      params: { tabId: number; method: string; params: JsonObject };
    }
  | { method: "debugger.attached"; params: { tabId: number } }
  | {
      method: "debugger.detached";
      params: { tabId: number; reason?: string };
    }
  | { method: "tabs.created"; params: TabInfo }
  | { method: "tabs.removed"; params: { tabId: number } }
  | { method: "tabs.updated"; params: TabInfo }
  | { method: "tabs.snapshot"; params: { tabs: TabInfo[] } }
  | { method: "pageStatus.requested"; params: { tabId: number } };

export const COMMAND_METHODS = [
  "ping",
  "debugger.attach",
  "debugger.detach",
  "debugger.sendCommand",
  "tabs.create",
  "tabs.remove",
  "tabs.activate",
  "tabs.keepOpen",
  "tabs.group",
  "tabs.ungroup",
  "tabs.cleanup",
  "action.setBadge",
  "action.setAttached",
  "pageStatus.set",
  "pageStatus.clear",
  "settings.get",
  "settings.set",
] as const;

export const EVENT_METHODS = [
  "hello",
  "ready",
  "pong",
  "log",
  "toolbar.clicked",
  "handoff.completed",
  "debugger.event",
  "debugger.attached",
  "debugger.detached",
  "tabs.created",
  "tabs.removed",
  "tabs.updated",
  "tabs.snapshot",
  "pageStatus.requested",
] as const;

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseExtensionCommand(input: string): ExtensionCommand {
  const parsed: unknown = JSON.parse(input);
  if (
    !isJsonObject(parsed) ||
    typeof parsed.id !== "number" ||
    typeof parsed.method !== "string" ||
    !(COMMAND_METHODS as readonly string[]).includes(parsed.method) ||
    (parsed.params !== undefined && !isJsonObject(parsed.params))
  ) {
    throw new Error("Invalid extension command");
  }
  return parsed as ExtensionCommand;
}

export function parseExtensionResponse(input: string): ExtensionResponse {
  const parsed: unknown = JSON.parse(input);
  if (!isJsonObject(parsed) || typeof parsed.id !== "number") {
    throw new Error("Invalid extension response");
  }
  const hasResult = parsed.result !== undefined;
  const hasError = parsed.error !== undefined;
  if (hasResult === hasError) throw new Error("Invalid extension response");
  if (hasResult && !isJsonObject(parsed.result)) {
    throw new Error("Invalid extension response result");
  }
  if (hasError && typeof parsed.error !== "string") {
    throw new Error("Invalid extension response error");
  }
  return parsed as ExtensionResponse;
}

export function parseExtensionEvent(input: string): ExtensionEvent {
  const parsed: unknown = JSON.parse(input);
  if (
    !isJsonObject(parsed) ||
    typeof parsed.method !== "string" ||
    !(EVENT_METHODS as readonly string[]).includes(parsed.method) ||
    (parsed.params !== undefined && !isJsonObject(parsed.params))
  ) {
    throw new Error("Invalid extension event");
  }
  return parsed as ExtensionEvent;
}

/** Normalise the browser's pairing state into the three values we accept. */
export function pageStatusFromJson(value: unknown): PageStatus | undefined {
  if (!isJsonObject(value)) return undefined;
  const state = value.state;
  const owner = value.owner;
  if (
    (state !== "attached" && state !== "running" && state !== "waiting") ||
    (owner !== "session" && owner !== "user")
  ) {
    return undefined;
  }
  const message = value.message;
  const handoffId = value.handoffId;
  if (state === "waiting" && (typeof message !== "string" || typeof handoffId !== "string")) {
    return undefined;
  }
  return {
    state,
    owner,
    ...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}),
    ...(value.readOnly === true ? { readOnly: true } : {}),
    ...(typeof message === "string" ? { message } : {}),
    ...(typeof handoffId === "string" ? { handoffId } : {}),
  };
}
