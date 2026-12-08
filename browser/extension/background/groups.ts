/** Tab groups: one place that knows how agent tabs are labelled and folded. */
import { getSettings } from "./settings";

const COLORS = ["blue", "green", "purple", "orange", "cyan", "pink"] as const;

function colorFor(title: string): (typeof COLORS)[number] {
  let hash = 0;
  for (let i = 0; i < title.length; i++) hash = (hash * 31 + title.charCodeAt(i)) | 0;
  return COLORS[Math.abs(hash) % COLORS.length]!;
}

export async function groupTab(tabId: number, title: string): Promise<number | undefined> {
  try {
    const settings = await getSettings();
    if (settings.agentTabsGrouping === "none") return undefined;
    const groupId = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(groupId, {
      title,
      color: colorFor(title),
      collapsed: settings.agentTabsGroupCollapse === "auto",
    });
    return groupId;
  } catch {
    return undefined;
  }
}

export async function ungroupTabs(tabIds: number[]): Promise<void> {
  if (tabIds.length === 0) return;
  await chrome.tabs.ungroup(tabIds as [number, ...number[]]).catch(() => undefined);
}

export async function setGroupTitle(groupId: number, title: string): Promise<void> {
  await chrome.tabGroups.update(groupId, { title }).catch(() => undefined);
}
