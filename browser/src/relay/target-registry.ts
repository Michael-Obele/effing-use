/**
 * Who may see and drive which tab.
 *
 * The registry is the privacy boundary: a CDP client only ever sees targets it
 * owns (tabs it created) or tabs the user explicitly lent through the toolbar.
 * Because Playwright's `context.pages()` is just the set of targets we expose,
 * scoping happens here once instead of in every engine action.
 */
import type { TabInfo } from "./protocol.js";

export type TargetOwner =
  | { kind: "agent"; sessionId: string }
  | { kind: "user"; access: "read-only" | "control" };

export interface TargetRecord {
  targetId: string;
  tabId: number;
  url: string;
  title: string;
  owner: TargetOwner;
  keepOpen: boolean;
  /** CDP sessions currently attached to this target, by client id. */
  attachedTo: Set<string>;
  createdAt: number;
  lastUsedAt: number;
}

export interface TargetInfo {
  targetId: string;
  type: "page";
  title: string;
  url: string;
  attached: boolean;
  canAccessOpener: false;
  browserContextId?: string;
}

let counter = 0;
function newTargetId(): string {
  counter += 1;
  return `effing-target-${Date.now().toString(36)}-${counter}`;
}

/**
 * Playwright asserts every attached target carries a browserContextId. Chrome's
 * default context reports one over CDP, so the relay invents a stable id for
 * the user's real profile rather than omitting the field.
 */
export const DEFAULT_BROWSER_CONTEXT_ID = "effing-use-default-context";

export class TargetRegistry {
  private byTab = new Map<number, TargetRecord>();
  private byTarget = new Map<string, TargetRecord>();

  add(
    input: Omit<TabInfo, "owner"> & {
      owner?: TargetOwner;
      access?: "read-only" | "control";
    },
  ): TargetRecord {
    const existing = this.byTab.get(input.tabId);
    if (existing) {
      existing.url = input.url;
      existing.title = input.title ?? existing.title;
      existing.keepOpen = input.keepOpen ?? existing.keepOpen;
      if (input.owner) existing.owner = input.owner;
      this.byTarget.set(existing.targetId, existing);
      this.touch(input.tabId);
      return existing;
    }
    const record: TargetRecord = {
      targetId: input.targetId ?? newTargetId(),
      tabId: input.tabId,
      url: input.url,
      title: input.title ?? "",
      owner:
        input.owner ??
        (input.sessionId
          ? { kind: "agent", sessionId: input.sessionId }
          : { kind: "user", access: input.access ?? "control" }),
      keepOpen: input.keepOpen ?? false,
      attachedTo: new Set(),
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    };
    this.byTab.set(record.tabId, record);
    this.byTarget.set(record.targetId, record);
    return record;
  }

  get(tabId: number): TargetRecord | undefined {
    return this.byTab.get(tabId);
  }

  getByTargetId(targetId: string): TargetRecord | undefined {
    return this.byTarget.get(targetId);
  }

  all(): TargetRecord[] {
    return [...this.byTab.values()];
  }

  remove(tabId: number): TargetRecord | undefined {
    const record = this.byTab.get(tabId);
    if (!record) return undefined;
    this.byTab.delete(tabId);
    this.byTarget.delete(record.targetId);
    return record;
  }

  setOwner(tabId: number, owner: TargetOwner): TargetRecord | undefined {
    const record = this.byTab.get(tabId);
    if (record) record.owner = owner;
    return record;
  }

  touch(tabId: number): void {
    const record = this.byTab.get(tabId);
    if (record) record.lastUsedAt = Date.now();
  }

  /**
   * A client sees agent targets from its own session, and user-lent targets.
   * With no client session (a bare local CLI), only lent tabs are visible
   * unless the relay explicitly trusts local clients.
   */
  visible(
    clientSessionId: string | undefined,
    record: TargetRecord,
    opts: { trustLocal?: boolean } = {},
  ): boolean {
    if (record.owner.kind === "user") return true;
    if (clientSessionId !== undefined) {
      return record.owner.sessionId === clientSessionId;
    }
    return opts.trustLocal === true;
  }

  listVisible(
    clientSessionId: string | undefined,
    opts: { trustLocal?: boolean } = {},
  ): TargetRecord[] {
    return this.all().filter((r) => this.visible(clientSessionId, r, opts));
  }

  info(record: TargetRecord): TargetInfo {
    return {
      targetId: record.targetId,
      type: "page",
      title: record.title,
      url: record.url,
      attached: record.attachedTo.size > 0,
      canAccessOpener: false,
      browserContextId: DEFAULT_BROWSER_CONTEXT_ID,
    };
  }
}
