/**
 * The effing-use relay.
 *
 * Two WebSocket audiences and one HTTP surface:
 *
 *   /extension              the companion MV3 extension dials OUT to us
 *   /devtools/browser/:id   Playwright connects to us as if we were Chrome
 *   /json/version           what Playwright fetches before the WS
 *   /v1/*                   control plane for the MCP server (handoff, status)
 *
 * The relay owns the target model: which tab belongs to which agent session,
 * which tabs the user lent, and which CDP sessions may see them. The extension
 * is a dumb-but-honest executor of `chrome.debugger` commands; the relay is
 * where the browser-shaped illusion lives.
 */
import type { Server, ServerWebSocket } from "bun";
import {
  RELAY_PROTOCOL_VERSION,
  isJsonObject,
  parseExtensionEvent,
  parseExtensionResponse,
  type ExtensionCommand,
  type ExtensionEvent,
  type ExtensionSettings,
  type HelloParams,
  type JsonObject,
  type JsonValue,
  type PageStatus,
  type TabInfo,
} from "./protocol.js";
import { TargetRegistry, DEFAULT_BROWSER_CONTEXT_ID, type TargetRecord } from "./target-registry.js";
import {
  hasForwardedHeaders,
  isAllowedExtensionOrigin,
  isLoopbackPeer,
  parseExtensionId,
  peerAllowed,
} from "./security.js";
import { tokenMatches } from "./pairing.js";

export interface RelayOptions {
  port?: number;
  hostname?: string;
  /** Extension origins allowed to connect. */
  allowedExtensionIds?: string[];
  /** Accept Docker-published / LAN peers (still Origin-checked). Default false. */
  allowPrivatePeers?: boolean;
  /** Accept any chrome-extension:// origin, not just the allowlist. Default false. */
  allowAnyExtension?: boolean;
  /** Bearer code required on /extension when set (remote relays). */
  relayToken?: string;
  /** Trust CDP clients with no session id. Default false. */
  trustLocalClients?: boolean;
  /** Extra log line sink. */
  log?: (line: string) => void;
  /** Default handoff wait, ms. */
  handoffTimeoutMs?: number;
}

interface ExtensionWsData {
  kind: "extension";
  originId?: string;
}
interface ClientWsData {
  kind: "client";
  clientId: string;
  sessionId?: string;
}
type WsData = ExtensionWsData | ClientWsData;
type Ws = ServerWebSocket<WsData>;

interface CdpSession {
  sessionId: string;
  targetId: string;
  tabId: number;
}

interface ClientState {
  id: string;
  ws: Ws;
  sessionId?: string;
  discover: boolean;
  autoAttach: boolean;
  flatten: boolean;
  sessions: Map<string, CdpSession>;
  sessionByTarget: Map<string, string>;
  /** In-flight attach promises, so two CDP calls cannot attach one target twice. */
  pendingAttach: Map<string, Promise<string>>;
}

interface PendingCommand {
  resolve: (value: JsonObject) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

export interface RelayHandle {
  server: Server<WsData>;
  port: number;
  stop: (close?: boolean) => void;
  status: () => JsonObject;
}

/** Omit that distributes over a union, so each command keeps its own params. */
type DistributedOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type CommandInput = DistributedOmit<ExtensionCommand, "id">;

const CHROME_VERSION = "159.0.0.0";

function cdpError(message: string, code = -32000): { code: number; message: string } {
  return { code, message };
}

/** Methods a read-only lend may not run. Reads and Runtime.evaluate stay. */
export function isMutatingMethod(method: string): boolean {
  return (
    method.startsWith("Input.") ||
    method === "Page.navigate" ||
    method === "Page.reload" ||
    method === "Page.navigateToHistoryEntry" ||
    method === "DOM.setFileInputFiles"
  );
}

/** Synthetic at the relay: answered here, never forwarded to chrome.debugger. */
function isSyntheticSessionMethod(method: string): boolean {
  return (
    method === "Runtime.runIfWaitingForDebugger" ||
    method === "Inspector.enable" ||
    method === "Target.setAutoAttach" ||
    method === "Target.setDiscoverTargets" ||
    method === "Target.getTargetInfo" ||
    method === "Browser.setDownloadBehavior"
  );
}

export function startRelay(opts: RelayOptions = {}): RelayHandle {
  const port = opts.port ?? Number(process.env.EFFING_RELAY_PORT ?? 19988);
  const hostname = opts.hostname ?? "127.0.0.1";
  const allowedExtensionIds =
    opts.allowedExtensionIds ??
    (process.env.EFFING_EXTENSION_IDS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  const allowPrivatePeers =
    opts.allowPrivatePeers ?? process.env.EFFING_ALLOW_PRIVATE_PEERS === "1";
  const allowAnyExtension =
    opts.allowAnyExtension ?? process.env.EFFING_ALLOW_ANY_EXTENSION === "1";
  const relayToken = opts.relayToken ?? process.env.EFFING_RELAY_TOKEN;
  const trustLocalClients =
    opts.trustLocalClients ?? process.env.EFFING_RELAY_TRUST_LOCAL === "1";
  const handoffTimeoutMs = opts.handoffTimeoutMs ?? 600_000;
  const log = opts.log ?? ((line: string) => console.error(`[relay] ${line}`));

  const startedAt = Date.now();
  const registry = new TargetRegistry();
  const clients = new Map<string, ClientState>();
  const handoffs = new Map<
    string,
    {
      tabId: number;
      resolve: (outcome: string) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  // --- extension side ------------------------------------------------------
  let extensionWs: Ws | undefined;
  let extensionHello: HelloParams | undefined;
  let extensionOriginId: string | undefined;
  let nextCommandId = 1;
  const pendingCommands = new Map<number, PendingCommand>();

  function extensionSend(
    command: CommandInput,
    timeoutMs = command.method === "debugger.sendCommand" ? 60_000 : 15_000,
  ): Promise<JsonObject> {
    const ws = extensionWs;
    if (!ws) {
      return Promise.reject(
        new Error(
          "The effing-use browser extension is not connected. Open the relay's setup page or the extension's Options and connect it.",
        ),
      );
    }
    const id = nextCommandId++;
    const message = { ...command, id } as ExtensionCommand;
    return new Promise<JsonObject>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingCommands.delete(id);
        reject(new Error(`Extension command timed out after ${timeoutMs}ms: ${command.method}`));
      }, timeoutMs);
      pendingCommands.set(id, { resolve, reject, timer, method: command.method });
      try {
        ws.send(JSON.stringify(message));
      } catch (error) {
        clearTimeout(timer);
        pendingCommands.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  function rejectPendingExtension(error: Error): void {
    for (const [, pending] of pendingCommands) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    pendingCommands.clear();
  }

  // --- client notifications ------------------------------------------------
  function send(client: ClientState, message: JsonObject): void {
    try {
      client.ws.send(JSON.stringify(message));
    } catch {
      /* the socket's close handler cleans up */
    }
  }

  function sendEvent(client: ClientState, method: string, params: JsonObject, sessionId?: string): void {
    if (process.env.EFFING_RELAY_DEBUG) log(`S2C ${method}${sessionId ? " [session]" : ""}`);
    send(client, {
      method,
      params,
      ...(sessionId ? { sessionId } : {}),
    });
  }

  function targetInfo(record: TargetRecord): JsonObject {
    return registry.info(record) as unknown as JsonObject;
  }

  function clientsForTab(tabId: number): Array<{ client: ClientState; session: CdpSession }> {
    const out: Array<{ client: ClientState; session: CdpSession }> = [];
    for (const client of clients.values()) {
      for (const session of client.sessions.values()) {
        if (session.tabId === tabId) out.push({ client, session });
      }
    }
    return out;
  }

  async function ensureAttached(client: ClientState, record: TargetRecord): Promise<string> {
    const existing = client.sessionByTarget.get(record.targetId);
    if (existing) return existing;
    const pendingKey = `${client.id}:${record.targetId}`;
    const pending = client.pendingAttach.get(pendingKey);
    if (pending) return pending;
    const work = (async () => {
      const alreadyAttached = record.attachedTo.size > 0;
      if (!alreadyAttached) {
        await extensionSend({ method: "debugger.attach", params: { tabId: record.tabId } });
      }
      const sessionId = crypto.randomUUID();
      client.sessions.set(sessionId, {
        sessionId,
        targetId: record.targetId,
        tabId: record.tabId,
      });
      client.sessionByTarget.set(record.targetId, sessionId);
      record.attachedTo.add(client.id);
      registry.touch(record.tabId);
      sendEvent(
        client,
        "Target.attachedToTarget",
        {
          sessionId,
          targetInfo: targetInfo(record),
          waitingForDebugger: false,
        },
        undefined,
      );
      return sessionId;
    })();
    client.pendingAttach.set(pendingKey, work);
    try {
      return await work;
    } finally {
      client.pendingAttach.delete(pendingKey);
    }
  }

  async function detach(client: ClientState, session: CdpSession): Promise<void> {
    client.sessions.delete(session.sessionId);
    client.sessionByTarget.delete(session.targetId);
    const record = registry.get(session.tabId);
    if (record) {
      const stillAttached = [...clients.values()].some((c) =>
        [...c.sessions.values()].some((s) => s.tabId === session.tabId),
      );
      if (!stillAttached) {
        record.attachedTo.clear();
        await extensionSend({ method: "debugger.detach", params: { tabId: session.tabId } }).catch(
          () => undefined,
        );
      }
    }
    sendEvent(client, "Target.detachedFromTarget", { sessionId: session.sessionId, targetId: session.targetId });
  }

  function notifyTargetCreated(record: TargetRecord): void {
    for (const client of clients.values()) {
      if (!registry.visible(client.sessionId, record, { trustLocal: trustLocalClients })) continue;
      if (client.discover) {
        sendEvent(client, "Target.targetCreated", { targetInfo: targetInfo(record) });
      }
      if (client.autoAttach && !client.sessionByTarget.has(record.targetId)) {
        void ensureAttached(client, record).catch((error) => {
          log(`auto-attach failed for tab ${record.tabId}: ${String(error)}`);
        });
      }
    }
  }

  function notifyTargetInfoChanged(record: TargetRecord): void {
    for (const client of clients.values()) {
      if (!registry.visible(client.sessionId, record, { trustLocal: trustLocalClients })) continue;
      sendEvent(client, "Target.targetInfoChanged", { targetInfo: targetInfo(record) });
    }
  }

  function notifyTargetDestroyed(record: TargetRecord): void {
    for (const client of clients.values()) {
      const sessionId = client.sessionByTarget.get(record.targetId);
      if (sessionId) {
        client.sessionByTarget.delete(record.targetId);
        client.sessions.delete(sessionId);
        sendEvent(client, "Target.detachedFromTarget", { sessionId, targetId: record.targetId });
      }
      if (client.discover) {
        sendEvent(client, "Target.targetDestroyed", { targetId: record.targetId });
      }
    }
    record.attachedTo.clear();
  }

  /** Merge a tab reported by the extension into the registry. */
  function upsertTab(tab: TabInfo): TargetRecord {
    const owner =
      tab.owner === "agent" && tab.sessionId
        ? ({ kind: "agent", sessionId: tab.sessionId } as const)
        : ({ kind: "user", access: tab.readOnly ? "read-only" : "control" } as const);
    const existing = registry.get(tab.tabId);
    const record = registry.add({ ...tab, owner });
    if (!existing) notifyTargetCreated(record);
    else if (existing.url !== record.url || existing.title !== record.title) {
      notifyTargetInfoChanged(record);
    }
    return record;
  }

  function removeTab(tabId: number): void {
    const record = registry.remove(tabId);
    if (record) notifyTargetDestroyed(record);
  }

  async function handleExtensionEvent(event: ExtensionEvent): Promise<void> {
    switch (event.method) {
      case "hello":
        extensionHello = event.params;
        log(
          `extension ${event.params.extensionVersion} protocol ${event.params.protocolVersion} (${event.params.browserName}) pairing=${event.params.pairing}`,
        );
        if (event.params.protocolVersion !== RELAY_PROTOCOL_VERSION) {
          log(
            `protocol mismatch: relay ${RELAY_PROTOCOL_VERSION}, extension ${event.params.protocolVersion}`,
          );
        }
        break;
      case "ready": {
        const tabs = event.params?.tabs ?? [];
        for (const tab of tabs) if (tab.targetId) upsertTab(tab);
        log(`extension ready with ${tabs.length} tab(s)`);
        break;
      }
      case "tabs.snapshot":
        for (const tab of event.params.tabs) if (tab.targetId) upsertTab(tab);
        break;
      case "tabs.created":
      case "tabs.updated":
        upsertTab(event.params);
        break;
      case "tabs.removed":
        removeTab(event.params.tabId);
        break;
      case "toolbar.clicked": {
        if (event.params.attached) {
          let info = event.params.info;
          if (!info?.targetId) {
            const attached = await extensionSend({
              method: "debugger.attach",
              params: { tabId: event.params.tabId },
            }).catch(() => undefined);
            info = {
              tabId: event.params.tabId,
              url: info?.url ?? "",
              title: info?.title,
              owner: "user",
              access: "control",
              ...(typeof attached?.targetId === "string" ? { targetId: attached.targetId } : {}),
            };
          }
          const record = upsertTab(info);
          log(`user lent tab ${record.tabId}`);
        } else {
          log(`user took back tab ${event.params.tabId}`);
          removeTab(event.params.tabId);
        }
        break;
      }
      case "debugger.event": {
        const { tabId, method, params } = event.params;
        if (process.env.EFFING_RELAY_DEBUG) log(`EXT event ${method} tab=${tabId}`);
        for (const { client, session } of clientsForTab(tabId)) {
          sendEvent(client, method, params, session.sessionId);
        }
        break;
      }
      case "debugger.detached": {
        const tabId = event.params.tabId;
        const reason = event.params.reason ?? "unknown";
        log(`debugger detached tab=${tabId} reason=${reason}`);
        const record = registry.get(tabId);
        // A user who cancelled debugging, or DevTools taking over, is honoured.
        if (record && /target_closed|unknown/i.test(reason)) {
          // Chrome drops the debugger across a renderer swap. The tab and the
          // page survive; the CDP session's execution contexts do not. Keep
          // Playwright's page, re-attach, and force Runtime to replay its
          // contexts (a plain Runtime.enable is a no-op on an already-enabled
          // target, so disable first).
          for (let attempt = 0; attempt < 6; attempt++) {
            const reattached = await extensionSend({
              method: "debugger.attach",
              params: { tabId },
            }).catch(() => undefined);
            const targetId =
              typeof reattached?.targetId === "string" ? reattached.targetId : undefined;
            if (!targetId) {
              await new Promise((resolve) => setTimeout(resolve, 250));
              continue;
            }
            if (targetId !== record.targetId) {
              record.targetId = targetId;
            }
            await extensionSend({
              method: "debugger.sendCommand",
              params: { tabId, method: "Runtime.disable" },
            }).catch(() => undefined);
            await extensionSend({
              method: "debugger.sendCommand",
              params: { tabId, method: "Runtime.enable" },
            }).catch(() => undefined);
            await extensionSend({
              method: "debugger.sendCommand",
              params: { tabId, method: "Page.enable" },
            }).catch(() => undefined);
            log(`re-attached tab ${tabId} and reset Runtime (attempt ${attempt + 1})`);
            break;
          }
          break;
        }
        for (const { client, session } of clientsForTab(tabId)) {
          client.sessions.delete(session.sessionId);
          client.sessionByTarget.delete(session.targetId);
          sendEvent(client, "Target.detachedFromTarget", {
            sessionId: session.sessionId,
            targetId: session.targetId,
          });
        }
        if (record) record.attachedTo.clear();
        break;
      }
      case "handoff.completed": {
        const handoff = handoffs.get(event.params.handoffId);
        if (handoff) {
          clearTimeout(handoff.timer);
          handoffs.delete(event.params.handoffId);
          handoff.resolve("continued");
        }
        break;
      }
      case "pong":
        break;
      case "log":
        log(`extension: ${event.params.message}`);
        break;
      default:
        break;
    }
  }

  // --- client message handling --------------------------------------------
  function respond(client: ClientState, id: number, result?: JsonObject, error?: { code: number; message: string }, sessionId?: string): void {
    if (process.env.EFFING_RELAY_DEBUG) log(`S2C resp ${id}${error ? " error: " + error.message : ""}${sessionId ? " [session]" : ""}`);
    send(client, {
      id,
      ...(error ? { error } : { result: result ?? {} }),
      ...(sessionId ? { sessionId } : {}),
    });
  }

  function sessionFor(client: ClientState, sessionId: string | undefined): CdpSession | undefined {
    return sessionId ? client.sessions.get(sessionId) : undefined;
  }

  function recordFor(client: ClientState, session: CdpSession): TargetRecord | undefined {
    const record = registry.get(session.tabId);
    if (!record) return undefined;
    return registry.visible(client.sessionId, record, { trustLocal: trustLocalClients })
      ? record
      : undefined;
  }

  function handoffForTab(tabId: number): string | undefined {
    for (const [id, handoff] of handoffs) if (handoff.tabId === tabId) return id;
    return undefined;
  }

  async function attachNewSession(
    client: ClientState,
    record: TargetRecord,
    parentSessionId?: string,
  ): Promise<string> {
    const alreadyAttached = [...clients.values()].some((c) =>
      [...c.sessions.values()].some((s) => s.tabId === record.tabId),
    );
    if (!alreadyAttached) {
      await extensionSend({ method: "debugger.attach", params: { tabId: record.tabId } });
    }
    const sessionId = crypto.randomUUID();
    client.sessions.set(sessionId, { sessionId, targetId: record.targetId, tabId: record.tabId });
    record.attachedTo.add(client.id);
    registry.touch(record.tabId);
    sendEvent(
      client,
      "Target.attachedToTarget",
      { sessionId, targetInfo: targetInfo(record), waitingForDebugger: false },
      parentSessionId,
    );
    return sessionId;
  }

  async function handleSessionCommand(
    client: ClientState,
    id: number,
    method: string,
    params: JsonObject | undefined,
    session: CdpSession,
  ): Promise<void> {
    const record = recordFor(client, session);
    if (!record) {
      respond(client, id, undefined, cdpError("The tab is no longer available to this session."), session.sessionId);
      return;
    }
    if (isSyntheticSessionMethod(method)) {
      if (method === "Target.getTargetInfo") {
        respond(client, id, { targetInfo: targetInfo(record) }, undefined, session.sessionId);
        return;
      }
      respond(client, id, {}, undefined, session.sessionId);
      return;
    }
    if (
      record.owner.kind === "user" &&
      record.owner.access === "read-only" &&
      isMutatingMethod(method)
    ) {
      respond(
        client,
        id,
        undefined,
        cdpError("This tab was lent read-only; input and navigation are refused.", -32001),
        session.sessionId,
      );
      return;
    }
    // While the human is driving, the agent must not fight them for the page.
    if (isMutatingMethod(method) && handoffForTab(record.tabId)) {
      respond(
        client,
        id,
        undefined,
        cdpError("Waiting for the user to finish in this tab. The agent resumes after Continue.", -32002),
        session.sessionId,
      );
      return;
    }
    try {
      const result = await extensionSend({
        method: "debugger.sendCommand",
        params: { tabId: record.tabId, method, ...(params ? { params } : {}) },
      });
      registry.touch(record.tabId);
      respond(client, id, result, undefined, session.sessionId);
    } catch (error) {
      respond(
        client,
        id,
        undefined,
        cdpError(error instanceof Error ? error.message : String(error)),
        session.sessionId,
      );
    }
  }

  async function handleBrowserCommand(
    client: ClientState,
    id: number,
    method: string,
    params: JsonObject | undefined,
    viaSessionId?: string,
  ): Promise<void> {
    const reply = (result?: JsonObject, error?: { code: number; message: string }): void =>
      respond(client, id, result, error, viaSessionId);
    switch (method) {
      case "Browser.getVersion":
        reply( {
          protocolVersion: "1.3",
          product: `Chrome/${CHROME_VERSION}`,
          revision: "@effing-use",
          userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_VERSION} Safari/537.36`,
          jsVersion: "12.9",
        });
        return;
      case "Browser.getBrowserCommandLine":
        reply( { arguments: [] });
        return;
      case "Browser.setDownloadBehavior":
        reply( {});
        return;
      case "Target.getBrowserContexts":
        reply( { browserContextIds: [DEFAULT_BROWSER_CONTEXT_ID] });
        return;
      case "Target.setDiscoverTargets":
        client.discover = params?.discover === true;
        if (client.discover) {
          for (const record of registry.listVisible(client.sessionId, { trustLocal: trustLocalClients })) {
            sendEvent(client, "Target.targetCreated", { targetInfo: targetInfo(record) });
          }
        }
        reply( {});
        return;
      case "Target.getTargets":
        reply( {
          targetInfos: registry
            .listVisible(client.sessionId, { trustLocal: trustLocalClients })
            .map(targetInfo),
        });
        return;
      case "Target.getTargetInfo": {
        const targetId = typeof params?.targetId === "string" ? params.targetId : undefined;
        if (!targetId) {
          // Chrome answers with the browser target when no id is given;
          // Playwright asks for it during connect.
          reply( {
            targetInfo: {
              targetId: "effing-use-browser",
              type: "browser",
              title: "",
              url: "",
              attached: true,
              canAccessOpener: false,
            },
          });
          return;
        }
        const record = registry.getByTargetId(targetId);
        if (!record || !registry.visible(client.sessionId, record, { trustLocal: trustLocalClients })) {
          reply( undefined, cdpError("No target with given id found"));
          return;
        }
        reply( { targetInfo: targetInfo(record) });
        return;
      }
      case "Target.setAutoAttach": {
        if (process.env.EFFING_RELAY_DEBUG) log(`setAutoAttach ${JSON.stringify(params)}`);
        client.autoAttach = params?.autoAttach === true;
        client.flatten = params?.flatten !== false;
        if (client.autoAttach) {
          for (const record of registry.listVisible(client.sessionId, { trustLocal: trustLocalClients })) {
            await ensureAttached(client, record).catch((error) => log(`auto-attach: ${String(error)}`));
          }
        }
        reply( {});
        return;
      }
      case "Target.attachToTarget": {
        const targetId = typeof params?.targetId === "string" ? params.targetId : undefined;
        const record = targetId ? registry.getByTargetId(targetId) : undefined;
        if (!record || !registry.visible(client.sessionId, record, { trustLocal: trustLocalClients })) {
          reply( undefined, cdpError("No target with given id found"));
          return;
        }
        const sessionId = await attachNewSession(client, record, viaSessionId);
        reply( { sessionId });
        return;
      }
      case "Target.attachToBrowserTarget": {
        reply( { sessionId: "browser" });
        return;
      }
      case "Target.detachFromTarget": {
        const sessionId = typeof params?.sessionId === "string" ? params.sessionId : undefined;
        const session = sessionId ? client.sessions.get(sessionId) : undefined;
        if (session) await detach(client, session);
        reply( {});
        return;
      }
      case "Target.createTarget": {
        const url = typeof params?.url === "string" ? params.url : "about:blank";
        try {
          const created = await extensionSend({
            method: "tabs.create",
            params: {
              url,
              active: false,
              ...(client.sessionId ? { sessionId: client.sessionId } : {}),
            },
          });
          const tabId = Number(created.tabId);
          if (!Number.isFinite(tabId)) throw new Error("extension did not return a tabId");
          // Attach first: Chrome's target id is the main frame id, and
          // Playwright assumes the target id it was given equals the frame id
          // Page.getFrameTree reports. A synthetic id detaches the frame.
          const attached = await extensionSend({ method: "debugger.attach", params: { tabId } });
          const targetId = typeof attached.targetId === "string" ? attached.targetId : undefined;
          if (!targetId) throw new Error("extension did not return Chrome's target id");
          const record = registry.add({
            tabId,
            targetId,
            url: typeof created.url === "string" ? created.url : url,
            title: typeof created.title === "string" ? created.title : "",
            owner: client.sessionId
              ? { kind: "agent", sessionId: client.sessionId }
              : { kind: "user", access: "control" },
            windowId: typeof created.windowId === "number" ? created.windowId : undefined,
          });
          notifyTargetCreated(record);
          if (client.autoAttach) await ensureAttached(client, record);
          reply( { targetId: record.targetId });
        } catch (error) {
          reply( undefined, cdpError(error instanceof Error ? error.message : String(error)));
        }
        return;
      }
      case "Target.activateTarget": {
        const targetId = typeof params?.targetId === "string" ? params.targetId : undefined;
        const record = targetId ? registry.getByTargetId(targetId) : undefined;
        if (!record) {
          reply( undefined, cdpError("No target with given id found"));
          return;
        }
        await extensionSend({ method: "tabs.activate", params: { tabId: record.tabId } }).catch(() => undefined);
        reply( {});
        return;
      }
      case "Target.closeTarget": {
        const targetId = typeof params?.targetId === "string" ? params.targetId : undefined;
        const record = targetId ? registry.getByTargetId(targetId) : undefined;
        if (!record) {
          reply( undefined, cdpError("No target with given id found"));
          return;
        }
        if (record.owner.kind === "user") {
          reply( undefined, cdpError("The user lent this tab; it cannot be closed by the agent."));
          return;
        }
        await extensionSend({ method: "tabs.remove", params: { tabId: record.tabId } });
        removeTab(record.tabId);
        reply( { success: true });
        return;
      }
      default:
        reply( undefined, cdpError(`Method not supported at the browser level: ${method}`));
    }
  }

  function handleClientMessage(client: ClientState, raw: string): void {
    let message: { id?: unknown; method?: unknown; params?: unknown; sessionId?: unknown };
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof message.id !== "number" || typeof message.method !== "string") return;
    const id = message.id;
    const method = message.method;
    if (process.env.EFFING_RELAY_DEBUG) log(`C2S ${method}${message.sessionId ? " [session]" : ""}`);
    const params = isJsonObject(message.params) ? message.params : undefined;
    const sessionId = typeof message.sessionId === "string" ? message.sessionId : undefined;
    // The browser alias from Target.attachToBrowserTarget has no tab.
    if (sessionId === "browser") {
      void handleBrowserCommand(client, id, method, params, "browser");
      return;
    }
    const session = sessionFor(client, sessionId);
    if (sessionId && session) {
      void handleSessionCommand(client, id, method, params, session);
      return;
    }
    if (sessionId) {
      respond(client, id, undefined, cdpError(`Unknown CDP session ${sessionId} for ${method}`), sessionId);
      return;
    }
    void handleBrowserCommand(client, id, method, params);
  }

  // --- control plane -------------------------------------------------------
  async function readJson(req: Request): Promise<JsonObject> {
    try {
      const body = (await req.json()) as unknown;
      return isJsonObject(body) ? body : {};
    } catch {
      return {};
    }
  }

  async function handleHandoff(req: Request): Promise<Response> {
    const body = await readJson(req);
    const sessionId = typeof body.sessionId === "string" ? body.sessionId : undefined;
    const message = typeof body.message === "string" ? body.message : "Finish this step, then continue.";
    const timeoutMs =
      typeof body.timeoutMs === "number" && body.timeoutMs > 0 ? body.timeoutMs : handoffTimeoutMs;
    if (!extensionWs) {
      return Response.json({ ok: false, error: "The browser extension is not connected." }, { status: 409 });
    }
    // The tab the agent is working in: newest attached target for this session.
    let target: TargetRecord | undefined;
    for (const record of registry.all()) {
      if (record.owner.kind !== "agent") continue;
      if (sessionId && record.owner.sessionId !== sessionId) continue;
      if (!target || record.lastUsedAt > target.lastUsedAt) target = record;
    }
    if (!target) {
      return Response.json(
        { ok: false, error: "No tab is attached for this session yet." },
        { status: 409 },
      );
    }
    const handoffId = crypto.randomUUID();
    const outcome = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => {
        handoffs.delete(handoffId);
        resolve("timeout");
      }, timeoutMs);
      handoffs.set(handoffId, { tabId: target.tabId, resolve, timer });
      void extensionSend({
        method: "pageStatus.set",
        params: {
          tabId: target.tabId,
          status: {
            state: "waiting",
            owner: "session",
            message,
            handoffId,
            ...(sessionId ? { sessionId } : {}),
          } satisfies PageStatus,
        },
      }).catch((error) => {
        clearTimeout(timer);
        handoffs.delete(handoffId);
        resolve(`error: ${String(error)}`);
      });
    });
    await extensionSend({ method: "pageStatus.clear", params: { tabId: target.tabId } }).catch(() => undefined);
    const clean = outcome.startsWith("error:") ? "error" : outcome;
    return Response.json(
      { ok: clean !== "error", outcome: clean, ...(clean === "error" ? { error: outcome.slice(7) } : {}) },
      { status: clean === "error" ? 502 : 200 },
    );
  }

  function status(): JsonObject {
    const sessions: JsonValue[] = [];
    const bySession = new Map<string, TargetRecord[]>();
    for (const record of registry.all()) {
      if (record.owner.kind !== "agent") continue;
      const list = bySession.get(record.owner.sessionId) ?? [];
      list.push(record);
      bySession.set(record.owner.sessionId, list);
    }
    for (const [id, records] of bySession) {
      sessions.push({
        id,
        targets: records.map((r) => ({
          tabId: r.tabId,
          url: r.url,
          title: r.title,
          attached: r.attachedTo.size > 0,
          owner: "agent",
        })),
      });
    }
    for (const record of registry.all()) {
      if (record.owner.kind === "user") {
        sessions.push({
          id: "user-lent",
          targets: [
            {
              tabId: record.tabId,
              url: record.url,
              title: record.title,
              attached: record.attachedTo.size > 0,
              owner: "user",
              access: record.owner.access,
            },
          ],
        });
      }
    }
    return {
      ok: true,
      relay: {
        port,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        protocolVersion: RELAY_PROTOCOL_VERSION,
        allowPrivatePeers,
        allowAnyExtension,
        pairingRequired: relayToken !== undefined,
      },
      extension: extensionWs
        ? {
            connected: true,
            id: extensionOriginId ?? null,
            protocolVersion: extensionHello?.protocolVersion ?? null,
            version: extensionHello?.extensionVersion ?? null,
            browserName: extensionHello?.browserName ?? null,
            pairing: extensionHello?.pairing ?? "unpaired",
          }
        : { connected: false },
      sessions,
    };
  }

  // --- HTTP + upgrade routing ---------------------------------------------
  function guard(req: Request): string | undefined {
    if (hasForwardedHeaders(req.headers)) {
      return "forwarded headers are not accepted (the relay must see the real peer)";
    }
    const info = server.requestIP(req);
    if (!peerAllowed(info?.address, { allowPrivatePeers })) {
      return `peer ${info?.address ?? "unknown"} is not allowed (loopback only unless EFFING_ALLOW_PRIVATE_PEERS=1)`;
    }
    return undefined;
  }

  let server!: Server<WsData>;
  server = Bun.serve<WsData>({
    port,
    hostname,
    fetch(req, srv) {
      const url = new URL(req.url);
      const path = url.pathname.replace(/\/$/, "") || "/";
      const refusal = guard(req);

      if (path === "/extension") {
        if (refusal) return new Response(`relay: ${refusal}\n`, { status: 403 });
        const origin = req.headers.get("origin");
        if (!isAllowedExtensionOrigin(origin, allowedExtensionIds, allowAnyExtension)) {
          return new Response(
            `relay: extension origin ${origin ?? "(none)"} is not allowed. Allowed: ${allowAnyExtension ? "(any chrome-extension origin)" : allowedExtensionIds.join(", ") || "(none configured)"}\n`,
            { status: 403 },
          );
        }
        if (relayToken && !tokenMatches(url.searchParams.get("token"), relayToken)) {
          return new Response("relay: pairing code required\n", { status: 401 });
        }
        if (!srv.upgrade(req, { data: { kind: "extension", originId: parseExtensionId(origin) } })) {
          return new Response("relay: expected a WebSocket upgrade\n", { status: 400 });
        }
        return undefined;
      }

      if (path === "/json/version" || path === "/json/list") {
        if (refusal) return new Response(`relay: ${refusal}\n`, { status: 403 });
        const boundPort: number = server.port ?? port;
        const base = `http://127.0.0.1:${boundPort}`;
        if (path === "/json/version") {
          return Response.json({
            Browser: `Chrome/${CHROME_VERSION}`,
            "Protocol-Version": "1.3",
            "User-Agent": `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_VERSION} Safari/537.36`,
            "V8-Version": "12.9",
            "WebKit-Version": "537.36",
            webSocketDebuggerUrl: `ws://127.0.0.1:${boundPort}/devtools/browser/effing-use${new URL(req.url).search}`,
          });
        }
        return Response.json(
          registry.listVisible(undefined, { trustLocal: trustLocalClients }).map((record) => ({
            id: record.targetId,
            type: "page",
            title: record.title,
            url: record.url,
            webSocketDebuggerUrl: `ws://127.0.0.1:${boundPort}/devtools/page/${record.targetId}`,
            devtoolsFrontendUrl: base,
          })),
        );
      }

      if (path.startsWith("/devtools/browser/")) {
        if (refusal) return new Response(`relay: ${refusal}\n`, { status: 403 });
        const sessionId = url.searchParams.get("session") ?? undefined;
        if (!srv.upgrade(req, { data: { kind: "client", clientId: crypto.randomUUID(), sessionId } })) {
          return new Response("relay: expected a WebSocket upgrade\n", { status: 400 });
        }
        return undefined;
      }

      if (path === "/v1/status") {
        if (refusal) return new Response(`relay: ${refusal}\n`, { status: 403 });
        return Response.json(status());
      }

      if (path === "/v1/handoff" && req.method === "POST") {
        if (refusal) return new Response(`relay: ${refusal}\n`, { status: 403 });
        return handleHandoff(req);
      }

      if (path === "/v1/settings") {
        if (refusal) return new Response(`relay: ${refusal}\n`, { status: 403 });
        if (req.method === "GET") {
          return extensionSend({ method: "settings.get" })
            .then((result) => Response.json(result))
            .catch((error) => Response.json({ ok: false, error: String(error) }, { status: 409 }));
        }
        if (req.method === "PATCH" || req.method === "POST") {
          return readJson(req).then((body) =>
            extensionSend({ method: "settings.set", params: { settings: body as Partial<ExtensionSettings> } })
              .then((result) => Response.json(result))
              .catch((error) => Response.json({ ok: false, error: String(error) }, { status: 409 })),
          );
        }
      }

      if (path === "/healthz") return Response.json({ ok: true, name: "effing-use-relay" });
      return new Response("Not Found", { status: 404 });
    },
    websocket: {
      open(ws) {
        const data = ws.data;
        if (data.kind === "extension") {
          if (extensionWs) {
            try {
              extensionWs.close(4001, "Extension replaced");
            } catch {
              /* ignore */
            }
            rejectPendingExtension(new Error("Extension replaced by a newer connection"));
          }
          extensionWs = ws;
          extensionHello = undefined;
          extensionOriginId = data.originId;
          log(`extension connected from ${ws.remoteAddress} (${data.originId ?? "unknown id"})`);
        } else {
          const client: ClientState = {
            id: data.clientId,
            ws,
            sessionId: data.sessionId,
            discover: false,
            autoAttach: false,
            flatten: true,
            sessions: new Map(),
            sessionByTarget: new Map(),
            pendingAttach: new Map(),
          };
          clients.set(client.id, client);
          log(`CDP client ${client.id} connected${client.sessionId ? ` (session ${client.sessionId})` : ""}`);
        }
      },
      message(ws, message) {
        const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
        if (ws.data.kind === "extension") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            return;
          }
          if (isJsonObject(parsed) && typeof parsed.id === "number") {
            let response;
            try {
              response = parseExtensionResponse(raw);
            } catch (error) {
              log(`bad extension response: ${String(error)}`);
              return;
            }
            const pending = pendingCommands.get(response.id);
            if (!pending) return;
            pendingCommands.delete(response.id);
            clearTimeout(pending.timer);
            if ("error" in response) pending.reject(new Error(response.error));
            else pending.resolve(response.result);
            if (process.env.EFFING_RELAY_DEBUG) log(`EXT resp ${pending.method}`);
            return;
          }
          try {
            const event = parseExtensionEvent(raw);
            // Another browser extension on the same port is not ours. The
            // protocol version and the hello shape are the discriminator; the
            // Origin id is logged so the mismatch is diagnosable.
            if (
              event.method === "hello" &&
              (event.params.protocolVersion !== RELAY_PROTOCOL_VERSION ||
                typeof event.params.pairing !== "string")
            ) {
              log(
                `rejected foreign extension hello: protocol ${String(event.params.protocolVersion)} from ${extensionOriginId ?? "unknown id"}`,
              );
              if (extensionWs === ws) {
                extensionWs = undefined;
                extensionHello = undefined;
                extensionOriginId = undefined;
              }
              ws.close(4003, "Not an effing-use extension");
              return;
            }
            void handleExtensionEvent(event).catch((error) =>
              log(`extension event failed: ${String(error)}`),
            );
          } catch (error) {
            log(`bad extension event: ${String(error)}`);
          }
          return;
        }
        const client = clients.get(ws.data.clientId);
        if (client) handleClientMessage(client, raw);
      },
      close(ws, code, reason) {
        if (ws.data.kind === "extension") {
          if (extensionWs === ws) {
            extensionWs = undefined;
            extensionHello = undefined;
            extensionOriginId = undefined;
            rejectPendingExtension(new Error("The browser extension disconnected."));
            log(`extension disconnected (${code}${reason ? ` ${reason}` : ""})`);
          }
          return;
        }
        const client = clients.get(ws.data.clientId);
        if (!client) return;
        for (const session of client.sessions.values()) {
          const record = registry.get(session.tabId);
          record?.attachedTo.delete(client.id);
        }
        clients.delete(client.id);
        log(`CDP client ${client.id} disconnected`);
      },
    },
  });

  return {
    server,
    port: server.port ?? port,
    stop(close = false) {
      for (const handoff of handoffs.values()) {
        clearTimeout(handoff.timer);
        handoff.resolve("cancelled");
      }
      handoffs.clear();
      rejectPendingExtension(new Error("Relay stopped"));
      server.stop(close);
    },
    status,
  };
}
