/**
 * Run the relay in the same process as the MCP server.
 *
 * This is what makes `docker compose up` enough: the container publishes one
 * port (19988) for the browser extension, and the MCP server in the same
 * process reaches the relay on loopback. If the port is already served by a
 * standalone relay, that is the normal shared case, not an error.
 */
import { startRelay, type RelayHandle } from "./server";

let handle: RelayHandle | undefined;

export function maybeStartEmbeddedRelay(): RelayHandle | undefined {
  if (process.env.EFFING_RELAY_EMBEDDED !== "1") return undefined;
  if (handle) return handle;
  const port = Number(process.env.EFFING_RELAY_PORT ?? 19988);
  const hostname = process.env.EFFING_RELAY_HOST ?? "127.0.0.1";
  try {
    handle = startRelay({ port, hostname });
    console.error(`[effing-use] embedded relay on 127.0.0.1:${handle.port}`);
    return handle;
  } catch (error) {
    console.error(
      `[effing-use] embedded relay not started (${error instanceof Error ? error.message : String(error)}); using the existing relay`,
    );
    return undefined;
  }
}
