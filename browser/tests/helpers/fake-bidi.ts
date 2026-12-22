/**
 * A minimal fake WebDriver BiDi server, shared by the BiDi client tests and
 * the Zen page adapter tests. It speaks just enough of the protocol for those
 * tests: session lifecycle, context tree, navigation, screenshots and script
 * evaluation. It records what the client sent so tests can assert on retries,
 * on `session.end` arriving exactly once, and on which context a command used.
 *
 * `handle` runs before the built-in commands, so a test can take over any
 * method (and see every call) without changing the defaults the other suite
 * relies on.
 */

export interface FakeBidiMessage {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

export type FakeBidiReply = (result: unknown) => void;
export type FakeBidiFail = (error: string, message: string) => void;

export interface FakeBidiOptions {
  sessionNewFailures?: number;
  endError?: boolean;
  endNoReply?: boolean;
  omitSessionId?: boolean;
  /** Return true when the message was handled. Runs before the defaults. */
  handle?: (
    msg: FakeBidiMessage,
    reply: FakeBidiReply,
    fail: FakeBidiFail,
  ) => boolean;
}

export interface FakeBidiCall {
  method: string;
  params?: Record<string, unknown>;
}

export interface FakeBidi {
  url: string;
  state: {
    sessionNewAttempts: number;
    ended: number;
    liveConnections: number;
  };
  /** Every message the client sent, in order. */
  calls: FakeBidiCall[];
  stop(): void;
}

export const SCREENSHOT_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export function startFakeBidi(opts: FakeBidiOptions = {}): FakeBidi {
  const state = { sessionNewAttempts: 0, ended: 0, liveConnections: 0 };
  const calls: FakeBidiCall[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req)) return;
      return new Response("expected a websocket", { status: 400 });
    },
    websocket: {
      open() {
        state.liveConnections++;
      },
      close() {
        state.liveConnections--;
      },
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as FakeBidiMessage;
        calls.push(
          msg.params === undefined
            ? { method: msg.method }
            : { method: msg.method, params: msg.params },
        );
        const reply = (result: unknown): void => {
          ws.send(JSON.stringify({ type: "success", id: msg.id, result }));
        };
        const fail = (error: string, message: string): void => {
          ws.send(
            JSON.stringify({ type: "error", id: msg.id, error, message }),
          );
        };
        if (opts.handle?.(msg, reply, fail)) return;
        switch (msg.method) {
          case "session.new": {
            state.sessionNewAttempts++;
            if (state.sessionNewAttempts <= (opts.sessionNewFailures ?? 0)) {
              fail(
                "session not created",
                "session not created: Maximum number of active sessions",
              );
              return;
            }
            reply(
              opts.omitSessionId
                ? { capabilities: {} }
                : { sessionId: "fake-session-42", capabilities: {} },
            );
            return;
          }
          case "session.end": {
            state.ended++;
            if (opts.endNoReply) return;
            if (opts.endError) {
              fail("no such session", "no such session: fake-session-42");
              return;
            }
            reply({});
            return;
          }
          case "browsingContext.getTree": {
            reply({
              contexts: [
                {
                  context: "ctx-main",
                  url: "https://example.com/index.html",
                  userContext: "default",
                  clientWindow: "win-1",
                  children: [
                    {
                      context: "ctx-private",
                      url: "https://example.com/secret.html",
                      userContext: "default",
                      clientWindow: "win-2",
                    },
                  ],
                },
              ],
            });
            return;
          }
          case "browsingContext.navigate": {
            reply({ navigation: "nav-1", url: msg.params?.url });
            return;
          }
          case "browsingContext.captureScreenshot": {
            reply({ data: SCREENSHOT_BYTES.toString("base64") });
            return;
          }
          case "script.evaluate": {
            if (msg.params?.expression === "void 0") {
              reply({ result: { type: "undefined" } });
              return;
            }
            if (msg.params?.expression === "null result") {
              reply({ result: null });
              return;
            }
            reply({ result: { type: "number", value: 42 } });
            return;
          }
          case "test.noReply": {
            // Deliberately silent: lets a test leave a call pending.
            return;
          }
          case "test.badFrame": {
            // Deliberately not JSON: exercises the client's frame handling.
            ws.send("this is not a JSON frame");
            return;
          }
          default: {
            fail("unknown command", `unknown command: ${msg.method}`);
          }
        }
      },
    },
  });
  return {
    url: `ws://127.0.0.1:${server.port}/session`,
    state,
    calls,
    stop: () => void server.stop(true),
  };
}
