/**
 * Close agent tabs that nobody used for a while.
 *
 * User-lent tabs and keepOpen tabs are never touched. The timer lives in the
 * service worker's alarm, not in memory, because the worker sleeps between
 * calls and a setTimeout would die with it.
 */
import { allMeta, deleteMeta } from "./tabs";

export const CLEANUP_ALARM = "effing-use-tab-cleanup";

export async function cleanupTabs(idleMinutes: number): Promise<number[]> {
  if (idleMinutes <= 0) return [];
  const cutoff = Date.now() - idleMinutes * 60_000;
  const closed: number[] = [];
  for (const meta of await allMeta()) {
    if (meta.owner !== "agent" || meta.keepOpen) continue;
    if (meta.lastUsedAt > cutoff) continue;
    await chrome.tabs.remove(meta.tabId).catch(() => undefined);
    await deleteMeta(meta.tabId);
    closed.push(meta.tabId);
  }
  return closed;
}

export function ensureCleanupAlarm(idleMinutes: number): void {
  if (idleMinutes <= 0) {
    void chrome.alarms.clear(CLEANUP_ALARM);
    return;
  }
  void chrome.alarms.create(CLEANUP_ALARM, { periodInMinutes: 1 });
}
