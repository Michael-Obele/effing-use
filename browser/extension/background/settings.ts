import { DEFAULT_SETTINGS, type ExtensionSettings } from "../shared/protocol";

const SETTINGS_KEY = "effingSettings";
const ADDRESS_KEY = "relayAddress";
const TOKEN_KEY = "relayToken";

export const DEFAULT_RELAY_ADDRESS = "127.0.0.1:19988";

export async function getSettings(): Promise<ExtensionSettings> {
  const stored = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] as
    | Partial<ExtensionSettings>
    | undefined;
  return { ...DEFAULT_SETTINGS, ...(stored ?? {}) };
}

export async function setSettings(
  patch: Partial<ExtensionSettings>,
): Promise<ExtensionSettings> {
  const next = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

export async function getRelayAddress(): Promise<string> {
  const value = (await chrome.storage.local.get(ADDRESS_KEY))[ADDRESS_KEY];
  return typeof value === "string" && value.trim() ? value.trim() : DEFAULT_RELAY_ADDRESS;
}

export async function setRelayAddress(address: string): Promise<void> {
  await chrome.storage.local.set({ [ADDRESS_KEY]: address.trim() });
}

export async function getRelayToken(): Promise<string | undefined> {
  const value = (await chrome.storage.local.get(TOKEN_KEY))[TOKEN_KEY];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export async function setRelayToken(token: string | undefined): Promise<void> {
  if (token) await chrome.storage.local.set({ [TOKEN_KEY]: token.trim() });
  else await chrome.storage.local.remove(TOKEN_KEY);
}

/** `127.0.0.1:19988` / `ws://host:port` / `host` -> a ws:// URL. */
export function relayUrl(address: string, token?: string): string {
  let raw = address.trim();
  if (!raw) raw = DEFAULT_RELAY_ADDRESS;
  if (!/^wss?:\/\//i.test(raw)) raw = `ws://${raw}`;
  const url = new URL(raw);
  if (!url.pathname || url.pathname === "/") url.pathname = "/extension";
  if (token) url.searchParams.set("token", token);
  return url.toString();
}
