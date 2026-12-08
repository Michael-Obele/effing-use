/**
 * One chrome.debugger attachment per tab, and the single place CDP commands
 * enter the browser.
 *
 * chrome.debugger can only be attached once per tab. The relay may attach in
 * several steps (create, auto-attach, an explicit command), so this hub is
 * idempotent and remembers the Chrome target id, which is also the page's main
 * frame id. Playwright assumes those two are equal.
 */
import type { JsonObject } from "../shared/protocol";

export interface AttachedTab {
  tabId: number;
  targetId: string;
  attachedAt: number;
}

const attached = new Map<number, AttachedTab>();
let eventSink:
  | ((event: { tabId: number; method: string; params: JsonObject }) => void)
  | undefined;
let detachSink: ((tabId: number, reason: string) => void) | undefined;

export function onDebuggerEvent(sink: typeof eventSink): void {
  eventSink = sink;
}

export function onDebuggerDetach(sink: typeof detachSink): void {
  detachSink = sink;
}

export function isAttached(tabId: number): boolean {
  return attached.has(tabId);
}

export function attachedTabs(): AttachedTab[] {
  return [...attached.values()];
}

export async function attachTab(tabId: number): Promise<AttachedTab> {
  const existing = attached.get(tabId);
  if (existing) return existing;
  let attachError: unknown;
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (error) {
    // The worker restarted after a successful attach, or the relay retried.
    // Probe the target: if it answers, we are still attached.
    attachError = error;
  }
  const info = (await chrome.debugger
    .sendCommand({ tabId }, "Target.getTargetInfo")
    .catch(() => undefined)) as
    | { targetInfo?: { targetId?: string } }
    | undefined;
  const targetId = info?.targetInfo?.targetId;
  if (!targetId) throw attachError ?? new Error(`Chrome did not report a target id for tab ${tabId}`);
  const record: AttachedTab = { tabId, targetId, attachedAt: Date.now() };
  attached.set(tabId, record);
  return record;
}

export async function detachTab(tabId: number): Promise<void> {
  attached.delete(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => undefined);
}

export async function sendCommand(
  tabId: number,
  method: string,
  params?: JsonObject,
): Promise<JsonObject> {
  await attachTab(tabId);
  const result = await chrome.debugger.sendCommand({ tabId }, method, params as object | undefined);
  return (result ?? {}) as JsonObject;
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined) return;
  eventSink?.({
    tabId: source.tabId,
    method,
    params: (params ?? {}) as JsonObject,
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  attached.delete(source.tabId);
  detachSink?.(source.tabId, reason ?? "detached");
});
