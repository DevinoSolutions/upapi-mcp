// Serves MCP protocol 2026-07-28 next to the 2025-era transport behind POST /api/mcp.
//
// WHY. `@modelcontextprotocol/sdk` 1.x tops out at 2025-11-25. A client that opens at 2026-07-28
// (claude.ai's `Claude-User`, some ChatGPT builds) was answered `-32022 UnsupportedProtocolVersionError`
// listing only 2025-era versions (T-13340). The 2026-07-28 spec reads that error as "this is a modern
// server, retry on a version from `data.supported`": a client that speaks ONLY modern versions has
// nothing to retry on and stops, so it connected, the user consented, and no tool call ever happened.
// Only serving the version fixes that. Pattern ported from DevinoSolutions/snapvisor#963 and
// DevinoSolutions/voicelabs#1687.
//
// HOW. The 2.x SDK (`@modelcontextprotocol/server`) answers the 2026-07-28 protocol itself
// (`server/discover`, the per-request `_meta` envelope, header validation, typed errors). Rewriting the
// tools and the Code Mode surface for the v2 registration API would fork the tool layer, so this module
// is a thin facade: the v2 handler owns the protocol, and its `tools/list` and `tools/call` are
// forwarded to a v1 `Server` built by the SAME `buildServer` function the 2025 path uses
// (tool tables, tiers, the audited handlers, the telemetry hooks), over an in-memory transport. Auth was already resolved once by `route.ts` and is closed over by that closure, so scopes,
// audit rows and analytics run in exactly the same code for both eras.
//
// LIFETIME. The v1 pair is built per forwarded call and closed when that call settles, so nothing
// outlives a request.
//
// Routing (`isModernEraRequest`): a request is modern when it names 2026-07-28 in `MCP-Protocol-Version`
// or carries the per-request `_meta` envelope. `initialize` is never modern (it is the 2025 handshake a
// modern client falls back to, possibly still carrying the modern header). A version nobody serves still
// gets the traced -32022 refusal (`unsupportedProtocolVersionResponse` in ./mcp-protocol-version.ts).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { McpError, type Implementation } from '@modelcontextprotocol/sdk/types.js';
import {
  createMcpHandler,
  ProtocolError,
  Server as ModernServer,
} from '@modelcontextprotocol/server';

/** The one modern (per-request envelope) revision this endpoint serves. */
export const MODERN_PROTOCOL_VERSION = '2026-07-28';

/** The `_meta` key a 2026-07-28 request carries its protocol revision under. */
const ENVELOPE_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';

/** The SDK transport's own body limit: anything larger is its 413 to give. */
const MAX_INSPECTED_BODY_BYTES = 4 * 1024 * 1024;

/**
 * The longest a forwarded `tools/call` may run before the bridge gives up on it. The v1 client's own
 * default is 60 s, which would cut a long Code Mode program short. The request's abort signal still
 * ends a call the moment the client hangs up; this is the backstop for one that never returns.
 */
const BRIDGED_CALL_TIMEOUT_MS = 5 * 60 * 1000;

/** Builds the v1 server holding this request's tools, handlers installed, not yet connected. */
export type BuildServer = () => Server;

/** Host observers for the modern path. Observability only: a hook that throws never changes an answer. */
export type ModernEraHooks = {
  /** The 2.x handler reported an error (what used to be only a console line). */
  onError?: ((error: Error, protocolVersion: string) => void) | undefined;
  /** A `server/discover` was answered (status below 400). Fires once per answered discover. */
  onDiscover?: ((protocolVersion: string) => void) | undefined;
};

function observe(run: () => void): void {
  try {
    run();
  } catch {
    // Observability must not be able to fail a request.
  }
}

function messageField(message: unknown, field: string): unknown {
  return typeof message === 'object' && message !== null ? Reflect.get(message, field) : undefined;
}

/** Whether any JSON-RPC message in the body carries the per-request `_meta` envelope. */
function carriesEnvelope(messages: readonly unknown[]): boolean {
  return messages.some((message) => {
    const params = messageField(message, 'params');
    const meta = messageField(params, '_meta');
    return typeof messageField(meta, ENVELOPE_VERSION_KEY) === 'string';
  });
}

/**
 * Whether this request belongs to the 2026-07-28 path. `messages` is the already-parsed body, or null
 * when it was not JSON or was over the size limit (the 2025 transport then answers it as ever). A bare
 * unknown header with no envelope is NOT modern: it is left to the refusal, whose answer lists what is
 * served.
 */
function isModernEraRequest(requestedVersion: string | null, messages: unknown[] | null): boolean {
  if (messages === null) return false;
  if (messages.some((message) => messageField(message, 'method') === 'initialize')) {
    return false;
  }
  return requestedVersion === MODERN_PROTOCOL_VERSION || carriesEnvelope(messages);
}

/** The body's JSON-RPC messages, read from a CLONE; null when too large or not JSON. */
async function readMessages(req: Request): Promise<unknown[] | null> {
  if (req.method !== 'POST') return null;
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > MAX_INSPECTED_BODY_BYTES) return null;
  const text = await req.clone().text();
  if (text.length > MAX_INSPECTED_BODY_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    // Not JSON: the 2025 transport answers that itself, with its own parse error.
    return null;
  }
}

/** An upstream (v1) JSON-RPC failure, re-raised with its code on the modern wire. */
function toProtocolError(error: unknown): unknown {
  return error instanceof McpError
    ? new ProtocolError(error.code, error.message, error.data)
    : error;
}

/**
 * Runs `runWith` against a v1 client connected to a fresh v1 server holding this request's tools, and
 * closes both when it settles, whichever way.
 */
async function withUpstream<T>(
  buildServer: BuildServer,
  runWith: (client: Client) => Promise<T>,
): Promise<T> {
  const upstream = buildServer();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: 'upapi-modern-era-bridge', version: '1.0.0' },
    { capabilities: {} },
  );
  await upstream.connect(serverSide);
  await client.connect(clientSide);
  try {
    return await runWith(client);
  } finally {
    await client.close();
    await upstream.close();
  }
}

/** One v2 server for one request, forwarding its tool requests to a v1 server for the same caller. */
function buildBridgeServer(
  buildServer: BuildServer,
  serverInfo: Implementation,
  instructions: string | undefined,
): ModernServer {
  const server = new ModernServer(serverInfo, {
    capabilities: { tools: {} },
    ...(instructions === undefined ? {} : { instructions }),
  });

  server.setRequestHandler('tools/list', async (request) => {
    try {
      return (await withUpstream(buildServer, (client) =>
        client.listTools(
          request.params?.cursor === undefined ? undefined : { cursor: request.params.cursor },
        ),
      )) as never;
    } catch (error) {
      throw toProtocolError(error);
    }
  });

  server.setRequestHandler('tools/call', async (request, handlerCtx) => {
    try {
      const result = await withUpstream(buildServer, (client) =>
        client.callTool(
          {
            name: request.params.name,
            ...(request.params.arguments === undefined
              ? {}
              : { arguments: request.params.arguments }),
          },
          undefined,
          { signal: handlerCtx.mcpReq.signal, timeout: BRIDGED_CALL_TIMEOUT_MS },
        ),
      );
      return server.projectCallToolResult(result as never, undefined);
    } catch (error) {
      throw toProtocolError(error);
    }
  });

  return server;
}

/**
 * Answers one modern-era request through the v2 handler. `req` must be the original, unread request:
 * the caller read a CLONE of the body to route on it.
 */
function serveModernEraRequest(
  req: Request,
  buildServer: BuildServer,
  serverInfo: Implementation,
  instructions: string | undefined,
  hooks: ModernEraHooks,
): Promise<Response> {
  // A modern client mirrors the JSON-RPC method in `Mcp-Method` and the handler refuses a request whose
  // header and body disagree, so the header is enough to tell a discover without parsing the body twice.
  const discover = req.method === 'POST' && req.headers.get('mcp-method') === 'server/discover';
  // One handler per request, which is also what the v2 SDK expects: its factory builds a fresh server
  // each time it is called.
  const handler = createMcpHandler(() => buildBridgeServer(buildServer, serverInfo, instructions), {
    // Modern traffic only: 2025-era requests never reach this handler.
    legacy: 'reject',
    responseMode: 'sse',
    onerror: (error) => {
      console.warn('[upapi:mcp-modern-era-error]', error);
      observe(() => hooks.onError?.(error, MODERN_PROTOCOL_VERSION));
    },
  });
  return handler.fetch(req).then((response) => {
    if (discover && response.status < 400) {
      observe(() => hooks.onDiscover?.(MODERN_PROTOCOL_VERSION));
    }
    return response;
  });
}

/**
 * Whether `req` belongs to the 2026-07-28 path, read from a CLONE so `req` itself stays unread.
 * `handleUpapiMcpRequest` asks this after the version refusal and before it builds a 2025-era server.
 */
export async function isModernEra(req: Request): Promise<boolean> {
  const messages = await readMessages(req);
  return isModernEraRequest(req.headers.get('mcp-protocol-version'), messages);
}

/** Answers a modern-era request (`isModernEra` was true) through the 2.x SDK. */
export function serveModernEra(
  req: Request,
  buildServer: BuildServer,
  serverInfo: Implementation,
  instructions: string | undefined,
  hooks: ModernEraHooks = {},
): Promise<Response> {
  return serveModernEraRequest(req, buildServer, serverInfo, instructions, hooks);
}
