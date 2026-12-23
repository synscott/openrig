import { DaemonClient } from "../../src/client.js";
import { nodeHttpFetch } from "../../src/long-request-fetch.js";
import type { McpHttpOptions } from "../../src/mcp-http.js";

/** Clients for a daemon served in this test. A client names its caller only to a daemon that says within a second that it
 *  is this host's. A test about something else mustn't depend on that limit, which a busy machine can miss, so
 *  `route`, the test daemon's own request handler, is asked for /healthz directly. Every other request goes over HTTP. */
export function confirmedDaemonClients(route: (request: Request) => Response | Promise<Response>): NonNullable<McpHttpOptions["clientFactory"]> {
  return (url, sessionName, principal, fileRoots) => new DaemonClient(url, { sessionName, principal, fileRoots, longFetchImpl: nodeHttpFetch,
    fetchImpl: async (input, init) => String(input).endsWith("/healthz") ? route(new Request(String(input), { headers: init?.headers })) : fetch(input, init) });
}
