/**
 * WebDriver BiDi client for the Zen (Firefox-based) lane.
 *
 * WHY THIS EXISTS
 * ---------------
 * The Chrome lane drives Playwright. Zen speaks WebDriver BiDi over a single
 * websocket (`ws://127.0.0.1:9222/session`), which is a different protocol:
 * JSON-RPC with numeric ids, a `session.new` handshake and per-call replies.
 * This module is the transport and the handshake, nothing more. The engine
 * wiring comes later.
 *
 * TWO HARD FACTS FROM THE BROWSER
 * ------------------------------
 * 1. Only one BiDi client at a time. A socket closed without `session.end`
 *    leaves a zombie session, and the next `session.new` fails with
 *    "Maximum number of active sessions" until the browser restarts. So
 *    `close()` always sends `session.end`. `connect()` retries that error a few
 *    times, which only covers a session the browser is still releasing
 *    asynchronously, not a real zombie: a zombie survives until the browser
 *    restarts and no retry can clear it.
 * 2. A private window is an ordinary context (same `userContext`), so callers
 *    must select a context explicitly. `selectContext()` refuses to guess
 *    between several matches and never selects by array index.
 *
 * Every error is either propagated or handled with a stated reason. There is
 * no empty `catch`.
 */

/** A browsing context as reported by `browsingContext.getTree`. */
export interface BidiContext {
  context: string;
  url: string;
  userContext: string;
  clientWindow?: string;
}

/** How to pick one context. `context` wins over `url` when both are given. */
export interface BidiSelector {
  /** Exact context id. Wins over url when both are given. */
  context?: string;
  /** String means prefix match (e.g. "https://example.com"); RegExp is tested. */
  url?: string | RegExp;
}

/** Default per-call timeout, ms. */
const DEFAULT_TIMEOUT_MS = 15_000;

/** How long `session.end` may take during `close()`, ms. */
const CLOSE_TIMEOUT_MS = 1_000;

/** Wait between zombie-session retries, ms. */
const RETRY_DELAY_MS = 500;

/** WebSocket readyState values, from the WHATWG spec. */
const WS_OPEN = 1;
const WS_CLOSED = 3;

/** A BiDi protocol error reply, as opposed to a transport failure. */
class BidiProtocolError extends Error {
  constructor(code: string, message: string) {
    super(`BiDi ${code}: ${message}`);
    this.name = "BidiProtocolError";
  }
}

/** Raw context node from the protocol, including nested children. */
interface RawContext {
  context: string;
  url: string;
  userContext: string;
  clientWindow?: string;
  children?: RawContext[];
}

/** A call waiting for its reply. */
interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** A protocol reply. `id` is absent on events. */
interface BidiReply {
  type: "success" | "error" | "event";
  id?: number;
  result?: unknown;
  error?: string;
  message?: string;
}

/** Sleep, used only between connect retries. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Open a websocket and resolve once it is open, reject on error or timeout.
 * The timeout is the same budget as a call, so a dead endpoint cannot hang.
 */
function openSocket(url: string, timeoutMs: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      reject(
        new Error(`BiDi websocket did not open within ${timeoutMs} ms: ${url}`),
      );
      ws.close();
    }, timeoutMs);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve(ws);
    };
    ws.onerror = () => {
      clearTimeout(timer);
      // Abandon the half-open socket so the failed attempt leaks nothing.
      ws.close();
      reject(new Error(`BiDi websocket failed to connect: ${url}`));
    };
    ws.onclose = () => {
      clearTimeout(timer);
      reject(new Error(`BiDi websocket closed before it opened: ${url}`));
    };
  });
}

/** Render contexts for an error message. */
function describeContexts(contexts: BidiContext[]): string {
  if (contexts.length === 0) return "no contexts are open";
  return contexts.map((c) => `${c.context} (${c.url})`).join(", ");
}

/** One BiDi session over one websocket. Create it with {@link BidiClient.connect}. */
export class BidiClient {
  #ws: WebSocket;
  #sessionId = "";
  #nextId = 0;
  #pending = new Map<number, Pending>();
  #timeoutMs: number;
  #closed = false;
  #closePromise: Promise<void> | null = null;

  private constructor(ws: WebSocket, timeoutMs: number) {
    this.#ws = ws;
    this.#timeoutMs = timeoutMs;
    ws.onmessage = (event: MessageEvent) => {
      const raw =
        typeof event.data === "string" ? event.data : String(event.data);
      this.#handleMessage(raw);
    };
    ws.onclose = () => {
      this.#closed = true;
      this.#rejectAll(
        new Error("BiDi connection closed before the reply arrived"),
      );
    };
    ws.onerror = () => {
      // A live-phase error usually precedes close. Reject what is pending now;
      // the socket is left alone so close() can still send session.end instead
      // of leaving a zombie session behind.
      this.#rejectAll(
        new Error("BiDi websocket errored before the reply arrived"),
      );
    };
  }

  /** The session id returned by `session.new`. */
  get sessionId(): string {
    return this.#sessionId;
  }

  /**
   * Open a socket and start a session. The "Maximum number of active
   * sessions" handshake error is retried up to `retries` times, 500 ms apart,
   * for a session the browser is still releasing asynchronously. A real
   * zombie survives until the browser restarts, so retries cannot clear it.
   * Any other handshake error propagates.
   */
  static async connect(
    url: string,
    options: { timeoutMs?: number; retries?: number } = {},
  ): Promise<BidiClient> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const retries = options.retries ?? 3;
    let attempt = 0;
    for (;;) {
      const ws = await openSocket(url, timeoutMs);
      const client = new BidiClient(ws, timeoutMs);
      try {
        const result = await client.call<{ sessionId?: unknown }>(
          "session.new",
          { capabilities: {} },
        );
        if (typeof result.sessionId !== "string" || result.sessionId === "") {
          throw new Error(
            `BiDi protocol error: session.new reply has no sessionId (${JSON.stringify(result)})`,
          );
        }
        client.#sessionId = result.sessionId;
        return client;
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        // The socket must go either way: a second BiDi client is not allowed.
        ws.close();
        if (
          text.includes("Maximum number of active sessions") &&
          attempt < retries
        ) {
          attempt++;
          await delay(RETRY_DELAY_MS);
          continue;
        }
        throw error;
      }
    }
  }

  /** Send one command and await its reply. Rejects on error reply, timeout or close. */
  call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    return this.#call<T>(method, params, this.#timeoutMs);
  }

  /** All open contexts, flattened from the tree (parents first, then children). */
  async contexts(): Promise<BidiContext[]> {
    const tree = await this.call<{ contexts?: RawContext[] }>(
      "browsingContext.getTree",
    );
    const out: BidiContext[] = [];
    const walk = (nodes: RawContext[]): void => {
      for (const node of nodes) {
        const ctx: BidiContext = {
          context: node.context,
          url: node.url,
          userContext: node.userContext,
        };
        if (node.clientWindow !== undefined)
          ctx.clientWindow = node.clientWindow;
        out.push(ctx);
        if (node.children?.length) walk(node.children);
      }
    };
    walk(tree.contexts ?? []);
    return out;
  }

  /**
   * Pick exactly one context. An exact id wins. Otherwise the url is matched
   * as a prefix (string) or tested (RegExp). Zero matches and several matches
   * both throw, because a private window looks like any other context.
   */
  async selectContext(selector: BidiSelector): Promise<BidiContext> {
    const all = await this.contexts();
    if (selector.context !== undefined) {
      const hit = all.find((c) => c.context === selector.context);
      if (!hit) {
        throw new Error(
          `No browsing context with id "${selector.context}". Open: ${describeContexts(all)}`,
        );
      }
      return hit;
    }
    if (selector.url === undefined) {
      throw new Error("selectContext needs either a context id or a url");
    }
    const url = selector.url;
    const matches = (candidate: string): boolean => {
      if (typeof url === "string") return candidate.startsWith(url);
      // A global/sticky RegExp keeps lastIndex between calls; reset it so each
      // candidate is tested from the start.
      url.lastIndex = 0;
      return url.test(candidate);
    };
    const hits = all.filter((c) => matches(c.url));
    if (hits.length === 0) {
      throw new Error(
        `No browsing context matches ${
          typeof url === "string" ? `url prefix "${url}"` : `url ${String(url)}`
        }. Open: ${describeContexts(all)}`,
      );
    }
    if (hits.length > 1) {
      throw new Error(
        `${hits.length} browsing contexts match ${
          typeof url === "string" ? `url prefix "${url}"` : `url ${String(url)}`
        }: ${describeContexts(hits)}. Pass an exact context id or a narrower url.`,
      );
    }
    return hits[0];
  }

  /** Navigate a context and wait for load. */
  async navigate(
    context: string,
    url: string,
  ): Promise<{ navigation: string; url: string }> {
    const result = await this.call<{ navigation: string; url: string }>(
      "browsingContext.navigate",
      { context, url, wait: "complete" },
    );
    return { navigation: result.navigation, url: result.url };
  }

  /** Capture a viewport screenshot and decode it to bytes. */
  async screenshot(context: string): Promise<Buffer> {
    const result = await this.call<{ data: string }>(
      "browsingContext.captureScreenshot",
      {
        context,
      },
    );
    return Buffer.from(result.data, "base64");
  }

  /**
   * Run an expression in a context. Returns the serialized value, or the whole
   * result when the value is absent (undefined, for instance).
   */
  async evaluate(context: string, expression: string): Promise<unknown> {
    const reply = await this.call<{
      result?: { value?: unknown } | null;
    }>("script.evaluate", {
      expression,
      target: { context },
      awaitPromise: true,
    });
    const result = reply.result;
    if (result !== undefined && result !== null && "value" in result) {
      return result.value;
    }
    return result;
  }

  /**
   * End the session best-effort and close the socket. Idempotent, including
   * concurrent calls. A failing `session.end` is not fatal: the browser may
   * already be gone, and the socket close below is what really matters.
   */
  close(): Promise<void> {
    if (this.#closePromise === null) {
      this.#closePromise = this.#doClose().catch((error: unknown) => {
        // Do not cache a rejection: #doClose has already closed the socket,
        // so a later close() can finish cleanly. This caller still sees it.
        this.#closePromise = null;
        throw error;
      });
    }
    return this.#closePromise;
  }

  async #doClose(): Promise<void> {
    let failure: unknown;
    if (!this.#closed) {
      try {
        await this.#call(
          "session.end",
          {},
          Math.min(this.#timeoutMs, CLOSE_TIMEOUT_MS),
        );
      } catch (error) {
        // A protocol error means the browser answered and the session is
        // already gone; a dead socket means there is nothing left to end.
        // Both are tolerated. Anything else (a timeout on a live socket, a
        // send failure) is a real failure and is rethrown after the socket
        // is closed, so callers never lose it.
        const browserGone =
          error instanceof BidiProtocolError ||
          this.#ws.readyState === WS_CLOSED;
        if (!browserGone) failure = error;
      }
    }
    this.#closed = true;
    this.#ws.close();
    this.#rejectAll(new Error("BiDi client closed before the reply arrived"));
    if (failure !== undefined) throw failure;
  }

  #call<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<T> {
    if (this.#closed || this.#ws.readyState !== WS_OPEN) {
      return Promise.reject(
        new Error(`BiDi socket is not open; cannot call ${method}`),
      );
    }
    const id = ++this.#nextId;
    const payload = JSON.stringify({ id, method, params });
    const promise = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new Error(`BiDi call ${method} timed out after ${timeoutMs} ms`),
        );
      }, timeoutMs);
      this.#pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
    });
    try {
      this.#ws.send(payload);
    } catch (error) {
      const pending = this.#pending.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.#pending.delete(id);
        pending.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    }
    return promise;
  }

  #handleMessage(raw: string): void {
    let reply: BidiReply;
    try {
      reply = JSON.parse(raw) as BidiReply;
    } catch (error) {
      // A frame we cannot parse means the connection is unusable. Reject every
      // pending call with the reason, mark the client closed and drop the
      // socket. Never let this escape as an unhandled error in the handler.
      const detail = error instanceof Error ? error.message : String(error);
      this.#closed = true;
      this.#rejectAll(
        new Error(
          `BiDi server sent an invalid frame (not JSON): ${raw.slice(0, 200)} (${detail})`,
        ),
      );
      this.#ws.close();
      return;
    }
    if (reply.id === undefined) return; // an event, not a reply
    const pending = this.#pending.get(reply.id);
    if (!pending) return; // late reply after timeout or close
    this.#pending.delete(reply.id);
    clearTimeout(pending.timer);
    if (reply.type === "error") {
      pending.reject(
        new BidiProtocolError(
          reply.error ?? "error",
          reply.message ?? "no message",
        ),
      );
      return;
    }
    pending.resolve(reply.result);
  }

  #rejectAll(error: Error): void {
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error(`${error.message} (${pending.method})`));
    }
  }
}
