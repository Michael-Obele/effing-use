#!/usr/bin/env bun
import { StdioTransport } from "@tmcp/transport-stdio";
import { server } from "./server.js";
import { maybeStartEmbeddedRelay } from "./relay/embedded.js";

maybeStartEmbeddedRelay();

const transport = new StdioTransport(server);
transport.listen();
