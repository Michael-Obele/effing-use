/**
 * Metadata for every tab the extension is driving.
 *
 * Lives in chrome.storage.session because an MV3 service worker is evicted
 * constantly: an in-memory map would forget that tab 41 is the agent's and
 * turn it into a "user lent" tab after the next sleep. Session storage is
 * shared across worker restarts and cleared when the browser closes.
 */
export interface TabMeta {
  tabId: number;
  owner: "agent" | "user";
  access: "control" | "read-only";
  sessionId?: string;
  keepOpen: boolean;
  attached: boolean;
  createdAt: number;
  lastUsedAt: number;
  groupTitle?: string;
}

const KEY = "tabMeta";

type MetaMap = Record<string, TabMeta>;

async function readAll(): Promise<MetaMap> {
  const stored = (await chrome.storage.session.get(KEY))[KEY];
  return (stored as MetaMap | undefined) ?? {};
}

async function writeAll(map: MetaMap): Promise<void> {
  await chrome.storage.session.set({ [KEY]: map });
}

export async function allMeta(): Promise<TabMeta[]> {
  return Object.values(await readAll());
}

export async function getMeta(tabId: number): Promise<TabMeta | undefined> {
  return (await readAll())[String(tabId)];
}

export async function setMeta(tabId: number, patch: Partial<TabMeta>): Promise<TabMeta> {
  const map = await readAll();
  const current: TabMeta = map[String(tabId)] ?? {
    tabId,
    owner: "agent",
    access: "control",
    keepOpen: false,
    attached: false,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
  };
  const next = { ...current, ...patch, tabId, lastUsedAt: patch.lastUsedAt ?? Date.now() };
  map[String(tabId)] = next;
  await writeAll(map);
  return next;
}

export async function touchMeta(tabId: number): Promise<void> {
  const meta = await getMeta(tabId);
  if (meta) await setMeta(tabId, { lastUsedAt: Date.now() });
}

export async function deleteMeta(tabId: number): Promise<void> {
  const map = await readAll();
  delete map[String(tabId)];
  await writeAll(map);
}
