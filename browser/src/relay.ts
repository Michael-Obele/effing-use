#!/usr/bin/env bun
/**
 * effing-use-relay: the loopback endpoint the browser extension connects to and
 * the MCP server attaches to over CDP.
 *
 *   effing-use-relay                 # 127.0.0.1:19988
 *   EFFING_RELAY_PORT=20000 effing-use-relay
 *   EFFING_ALLOW_PRIVATE_PEERS=1 effing-use-relay   # Docker-published port
 */
import { startRelay } from "./relay/server.js";
import { newPairingCode } from "./relay/pairing.js";

const port = Number(process.env.EFFING_RELAY_PORT ?? 19988);
const hostname = process.env.EFFING_RELAY_HOST ?? "127.0.0.1";
// A relay on another computer can require a code. Local Docker does not need
// one: the peer is a trusted private address and the extension Origin is checked.
const pairingToken =
  process.env.EFFING_RELAY_TOKEN ??
  (process.env.EFFING_PAIRING === "1" ? newPairingCode() : undefined);
const relay = startRelay({ port, hostname, ...(pairingToken ? { relayToken: pairingToken } : {}) });

console.log(
  `effing-use relay listening on ${hostname}:${relay.port}\n` +
    `  extension: ws://127.0.0.1:${relay.port}/extension\n` +
    `  agent CDP: http://127.0.0.1:${relay.port}\n` +
    `  status:    curl http://127.0.0.1:${relay.port}/v1/status` +
    (pairingToken ? `\n  pairing code: ${pairingToken}` : ""),
);

const shutdown = () => {
  relay.stop(true);
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
