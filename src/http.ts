import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createUpapiToolSpecs, type CreateToolsOptions, type ToolCallResult } from './tools.js';
import {
  createFacadeEntries,
  toolForbidden,
  toolNotFound,
  CALL_OP_TOOL_NAME,
  EXECUTE_FORBIDDEN_MESSAGE,
  SEARCH_FORBIDDEN_MESSAGE,
  SEARCH_OPS_TOOL_NAME,
  type SearchOutcome,
  type UnavailableOps,
} from './facade.js';
import { parseToolMode, selectListedTools, type McpToolMode } from './table.js';
import { createAccountToolEntries, type AccountCaller } from './account-tools.js';
import type { Tier } from './tiers.js';
import { SERVER_ICONS, SERVER_NAME, SERVER_VERSION } from './meta.js';
import { isModernEra, serveModernEra } from './modern-era.js';
import { refuseUnsupportedProtocolVersion } from './protocol-version.js';

/**
 * MCP over streamable HTTP, for a web-standard `Request` → `Response` handler
 * (a Next.js route, a Worker, Hono).
 *
 * Built on the MCP SDK's low-level `Server` rather than Mastra's `MCPServer`
 * because Mastra's HTTP transports speak Node's `http` or Hono, while a Next
 * route handler is handed a `Request` — and because the low-level server lets
 * each operation's JSON Schema go onto the wire verbatim.
 *
 * STATELESS, one server + transport per request. The hosted endpoint runs behind
 * a load balancer across container instances, so any in-memory session would be
 * a coin flip on which instance the client's next request landed. Statelessness
 * also matters for authorization: the caller's identity is re-established from
 * their access token on EVERY request, so a tool can never execute against a
 * session that outlived the token that opened it.
 *
 * FOUR TOOL TABLES, ONE ACCESS DECISION. `?tools=full` serves one tool per
 * operation; `?tools=directory` (the ChatGPT listing) and `?tools=claude` (the
 * Claude listing) serve curated, named, read/write-separated listings an AI
 * marketplace reviews (see `directory.ts`); the default serves the compact
 * facade (`search_ops` + `call_op` + a few always-on operations) so a
 * connection does not re-send tens of kilobytes of JSON Schema on every turn.
 * All four are built from the SAME filtered `specs` by the SAME
 * `selectListedTools`, so the mode changes what is ADVERTISED and never what is
 * reachable.
 *
 * This module imports NOTHING from Mastra, and must not start: it is reachable
 * as the `@upapi/mcp/http` subpath precisely so a host that file-traces its
 * route bundle (Next's `output: 'standalone'`) ships only the MCP SDK. Reaching
 * for a constant or a type in `./mastra.js` from here would put @mastra/core and
 * @mastra/mcp back in a production image that never runs a Mastra agent.
 */

export type McpHttpOptions = CreateToolsOptions & {
  /** Runs account-surface tools. Absent = no account tools are listed or served. */
  accountCaller?: AccountCaller | undefined;
  /** Tiers this connection holds; account tools outside them are refused before the caller runs. */
  tiers?: ReadonlySet<Tier> | undefined;
  name?: string | undefined;
  version?: string | undefined;
  /**
   * The MCP `instructions` this server answers `initialize` with. Absent = none. upAPI's hosted
   * route passes `HOSTED_CONNECTION_INSTRUCTIONS` (./account-tools.ts) for OAuth connections.
   */
  instructions?: string | undefined;
  /** Overrides the `?tools=` query parameter. Defaults to `resolveToolMode(request)`. */
  mode?: McpToolMode | undefined;
  /**
   * Whether this caller may RUN operations. False lists no operation
   * and refuses a call to one; the host decides what that means (upAPI maps it
   * to the access token's `ops:execute` scope). Defaults to true so a host that
   * has no scope model is unaffected.
   */
  canExecute?: boolean | undefined;
  /** Whether this caller may SEARCH the catalog. Defaults to true. */
  canSearch?: boolean | undefined;
  /** Which operations a search marks as failing right now. Absent = none is marked. */
  unavailableOps?: UnavailableOps | undefined;
  /**
   * Tool names `tools/list` leaves out for this request, whatever the mode.
   * A presentation decision like every other listing choice here: an unlisted
   * tool stays callable by name, under the same tiers. upAPI's hosted route
   * passes the tools OpenAI's review refused when the caller is ChatGPT
   * (apps/web/src/lib/mcp/chatgpt-listing.ts).
   */
  unlistedTools?: ReadonlySet<string> | undefined;
  /**
   * Called when a `tools/call` names a tool this request does not serve, just
   * before the `NOT_FOUND` result goes back — so a client still calling a name
   * from an older tool list leaves a trace instead of failing silently.
   * Observability only: it cannot change the answer, and anything it throws is
   * swallowed. `name` is caller-chosen; cap it before logging it.
   */
  onUnknownTool?: ((name: string, mode: McpToolMode) => void) | undefined;
  /**
   * Called when a request is refused for asking for a protocol version this
   * server does not speak (the -32022 answer, see `./protocol-version.ts`), just
   * before that answer goes back — so the refusal leaves a trace. Observability
   * only, like `onUnknownTool`: anything it throws is swallowed. Both values are
   * caller-chosen; cap them before logging them. `method` is null for a batch or a
   * bodiless request.
   */
  onUnsupportedProtocolVersion?: ((requested: string, method: string | null) => void) | undefined;
  /**
   * Called for every `tools/call` the host's operation `caller` never sees, just
   * before its answer goes back: a catalog search (`search_ops`), an account tool,
   * and a call refused because the grant lacks the tier (SCOPE_MISSING). Without
   * it those calls leave no trace, so a connection that searched the catalog and
   * stopped reads exactly like one that never called anything (upAPI on ChatGPT,
   * 2026-12-14: 11 connections reached the server, 3 ever ran an operation, and
   * nothing could say what the other 8 did). Operations that reach `caller` are
   * the host's to trace there, and unknown names go to `onUnknownTool`.
   * Observability only, like the other hooks: anything it throws is swallowed.
   */
  onToolCallOutsideCaller?: ((call: ToolCallOutsideCaller) => void) | undefined;
  /**
   * Called when a `tools/list` is answered, just before the list goes back, with
   * how many tools it advertised. It is the one step between "the connection
   * reached the server" and "it called a tool" that left no trace: on 2026-12-17,
   * 37 of the 50 ChatGPT connections that reached upAPI had never called a tool,
   * and only 3 of them were ever refused for their protocol version, so nothing
   * could say whether the other 34 saw the tools and chose none, or never got a
   * list. Observability only, like the other hooks: anything it throws is swallowed.
   */
  onToolsListed?: ((listed: ToolsListed) => void) | undefined;
  /**
   * Called when the 2026-07-28 handler reports an error. Without it such an error is a console
   * line only, so a client failing after a successful `server/discover` leaves no trace. The Error
   * is the SDK's own and may carry request text in its message: report its name and code, never
   * the message. Observability only.
   */
  onModernEraError?: ((error: Error, protocolVersion: string) => void) | undefined;
  /**
   * Called when a 2026-07-28 `server/discover` is answered, the modern path's only connection
   * step (it leaves no other trace: no `initialize`, and `tools/list` may never follow).
   * Observability only.
   */
  onModernDiscover?: ((protocolVersion: string) => void) | undefined;
};

/** A `tools/list` answer (see `onToolsListed`). */
export type ToolsListed = {
  /** How many tools the list advertised. */
  count: number;
  mode: McpToolMode;
};

/** A `tools/call` answered without the operation `caller` (see `onToolCallOutsideCaller`). */
export type ToolCallOutsideCaller = {
  /** The tool name as served: a fixed table name, never caller-invented. */
  name: string;
  /** `search` = catalog search, `account` = an account tool, `refused` = SCOPE_MISSING before any work. */
  kind: 'search' | 'account' | 'refused';
  isError: boolean;
  mode: McpToolMode;
  /**
   * What a catalog search found, as counts only (never the query). Present for
   * `kind: 'search'`: without it an empty search and a full one are the same
   * event, and nobody can see what people look for and do not find.
   */
  search?: SearchOutcome;
};

/**
 * Re-exported so a host can type its `caller` off this subpath alone — importing
 * it from the barrel would defeat the point of the subpath (see above).
 */
export type { Caller } from './tools.js';

/**
 * The tool table's own building blocks, re-exported here for the same reason
 * `Caller` is: a host that must assemble its OWN table — the in-app AI copilot
 * builds AI SDK tools rather than MCP tools — needs the specs and the facade,
 * and reaching for them through the barrel would put @mastra/core back into a
 * traced production bundle. Everything below comes from `./tools.js`,
 * `./facade.js`, and `./errors.js`, none of which import Mastra; adding a
 * re-export from `./mastra.js` here would silently undo that.
 *
 * There is exactly ONE tool registry in this product and this is how a second
 * transport consumes it. A host that copies the catalog into a table of its own
 * has forked the registry, and the two will disagree the first time an operation
 * is added.
 */
export {
  createUpapiToolSpecs,
  OPERATION_ANNOTATIONS,
  type CreateToolsOptions,
  type McpToolAnnotations,
  type ToolCallResult,
  type ToolContent,
  type ToolFilter,
  type UpapiToolSpec,
} from './tools.js';

export {
  createFacadeEntries,
  toolForbidden,
  toolNotFound,
  ALWAYS_ON_SLUGS,
  CALL_OP_TOOL_NAME,
  SEARCH_OPS_TOOL_NAME,
  EXECUTE_FORBIDDEN_MESSAGE,
  SEARCH_FORBIDDEN_MESSAGE,
  type McpToolEntry,
  type SearchOutcome,
  type UnavailableOps,
} from './facade.js';

export {
  CLAUDE_LISTING_SLUGS,
  createClaudeEntries,
  createDirectoryEntries,
  DIRECTORY_FLAGSHIP_SLUGS,
  OWN_FILES_NOTICE,
  type DirectoryEntries,
} from './directory.js';

export {
  parseToolMode,
  selectListedTools,
  type McpToolMode,
  type SelectListedToolsOptions,
} from './table.js';

export {
  createAccountToolEntries,
  ACCOUNT_TOOL_DEFS,
  type AccountCaller,
} from './account-tools.js';
export { formatToolFailure, toToolFailure, type ToolFailure } from './errors.js';
export {
  denial,
  DenialError,
  renderDenial,
  withDefaultNext,
  type Denial,
  type DenialCode,
} from './denial.js';

/**
 * The mode a request asks for: `?tools=full`, `?tools=directory`,
 * `?tools=claude`, else compact.
 *
 * A query parameter rather than a header or a separate route because an MCP
 * client is configured with ONE URL and re-sends it verbatim; anything that
 * cannot be expressed in that URL cannot be chosen by the user who installs it.
 * Unknown values fall back to compact rather than erroring — a typo must not
 * take a working connection down, and compact is the safe default.
 */
export function resolveToolMode(request: Request): McpToolMode {
  try {
    return parseToolMode(new URL(request.url).searchParams.get('tools')) ?? 'compact';
  } catch {
    return 'compact';
  }
}

/** Runs the host's `onUnknownTool` hook; a failing hook never changes the answer. */
function reportUnknownTool(
  hook: McpHttpOptions['onUnknownTool'],
  name: string,
  mode: McpToolMode,
): void {
  try {
    hook?.(name, mode);
  } catch {
    // Observability must not be able to fail a call.
  }
}

/** Runs the host's `onUnsupportedProtocolVersion` hook; a failing hook never changes the answer. */
function reportUnsupportedProtocolVersion(
  hook: McpHttpOptions['onUnsupportedProtocolVersion'],
  requested: string,
  method: string | null,
): void {
  try {
    hook?.(requested, method);
  } catch {
    // Observability must not be able to fail a call.
  }
}

/** Runs the host's `onToolCallOutsideCaller` hook; a failing hook never changes the answer. */
function reportToolCallOutsideCaller(
  hook: McpHttpOptions['onToolCallOutsideCaller'],
  call: ToolCallOutsideCaller,
): void {
  try {
    hook?.(call);
  } catch {
    // Observability must not be able to fail a call.
  }
}

/** Runs the host's `onToolsListed` hook; a failing hook never changes the answer. */
function reportToolsListed(hook: McpHttpOptions['onToolsListed'], listed: ToolsListed): void {
  try {
    hook?.(listed);
  } catch {
    // Observability must not be able to fail a call.
  }
}

/**
 * Serve one MCP request. Build the `caller` from the AUTHENTICATED identity of
 * this request and pass it in — that is the whole mechanism by which the hosted
 * endpoint stays tied to the platform's own auth and metering.
 */
export async function handleUpapiMcpRequest(
  request: Request,
  options: McpHttpOptions,
): Promise<Response> {
  // A protocol version the SDK does not speak (claude.ai opens at 2026-07-28) gets
  // the spec's -32022 listing ours, so the client retries instead of giving up
  // (T-13340). The host authenticates before calling this, so an anonymous request
  // has already had its 401 challenge and never reaches the check.
  const refusal = await refuseUnsupportedProtocolVersion(request);
  if (refusal) {
    reportUnsupportedProtocolVersion(
      options.onUnsupportedProtocolVersion,
      refusal.requested,
      refusal.method,
    );
    return refusal.response;
  }

  // Every public operation is served, exactly as on the stdio server (owner
  // decision, 2026-09-26: the hosted MCP withholds no category and no slug). A
  // host's own `filter` may still narrow it. How much of it a MODE advertises is
  // `selectListedTools`'s decision below, and `directory` stays the curated set.
  const specs = createUpapiToolSpecs(options);
  const byName = new Map(specs.map((spec) => [spec.name, spec]));

  const canExecute = options.canExecute ?? true;
  const canSearch = options.canSearch ?? true;
  const mode = options.mode ?? resolveToolMode(request);
  const { searchWithOutcome, call } = createFacadeEntries(specs, {
    canExecute,
    unavailableOps: options.unavailableOps,
  });

  // What tools/list ADVERTISES. Dispatch below is deliberately wider — see
  // `selectListedTools`, which owns this decision for both transports.
  const accountEntries = options.accountCaller
    ? createAccountToolEntries({ caller: options.accountCaller, tiers: options.tiers })
    : [];
  const accountByName = new Map(accountEntries.map((e) => [e.name, e]));
  const unlisted = options.unlistedTools;
  const listed = selectListedTools(specs, {
    mode,
    canExecute,
    canSearch,
    accountTools: accountEntries,
  }).filter((tool) => !unlisted?.has(tool.name));

  const serverInfo = {
    name: options.name ?? SERVER_NAME,
    title: options.name ?? SERVER_NAME,
    version: options.version ?? SERVER_VERSION,
    icons: SERVER_ICONS,
  };

  // One low-level server holding this request's tools. Built here, not inline, because TWO transports
  // build it: the 2025-era streamable transport below, and the 2026-07-28 bridge (./modern-era.ts),
  // which forwards its `tools/list` and `tools/call` to a fresh one per call. Both therefore run the
  // same handlers, tool tables, tier checks and telemetry hooks, so the protocol revision can never
  // change what a caller may reach.
  const buildServer = (): Server => {
    const server = new Server(serverInfo, {
      capabilities: { tools: {} },
      ...(options.instructions ? { instructions: options.instructions } : {}),
    });

    server.setRequestHandler(ListToolsRequestSchema, () => {
      reportToolsListed(options.onToolsListed, { count: listed.length, mode });
      return {
        tools: listed.map((spec) => ({
          name: spec.name,
          title: spec.title,
          description: spec.description,
          inputSchema: spec.inputSchema,
          // The four behavioural hints go on the wire so a client deciding whether
          // it may run a tool unattended reads upAPI's own declaration
          // (OPERATION_ANNOTATIONS in ./tools.ts) instead of inferring one from the
          // tool's name. Copied rather than passed by reference because one
          // annotations object is shared by every operation in its class, and a
          // handler downstream that mutated it would relabel all of them.
          annotations: { ...spec.annotations },
        })),
      };
    });

    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const name = req.params.name;
      const args = req.params.arguments ?? {};
      const outsideCaller = (
        kind: ToolCallOutsideCaller['kind'],
        result: ToolCallResult,
        searchOutcome?: SearchOutcome,
      ): ToolCallResult => {
        reportToolCallOutsideCaller(options.onToolCallOutsideCaller, {
          name,
          kind,
          isError: result.isError === true,
          mode,
          ...(searchOutcome ? { search: searchOutcome } : {}),
        });
        return result;
      };

      if (name === SEARCH_OPS_TOOL_NAME) {
        if (!canSearch) return outsideCaller('refused', toolForbidden(SEARCH_FORBIDDEN_MESSAGE));
        const { result, outcome } = await searchWithOutcome(args);
        return outsideCaller('search', result, outcome);
      }
      if (name === CALL_OP_TOOL_NAME) {
        return canExecute
          ? call.call(args)
          : outsideCaller('refused', toolForbidden(EXECUTE_FORBIDDEN_MESSAGE));
      }

      const accountTool = accountByName.get(name);
      if (accountTool) return outsideCaller('account', await accountTool.call(args));

      const spec = byName.get(name);
      // A tool the caller cannot see is reported as a failed CALL, not a protocol
      // error, and the text says nothing about why it is absent — the tool table
      // is already filtered to what this caller may invoke.
      if (!spec) {
        reportUnknownTool(options.onUnknownTool, name, mode);
        return toolNotFound(name);
      }
      // A REAL tool withheld for lack of authorization says so, unlike an absent
      // one: this caller holds the token, so naming the reason costs no secret and
      // is the difference between "fix your grant" and "upAPI is broken".
      if (!canExecute) return outsideCaller('refused', toolForbidden(EXECUTE_FORBIDDEN_MESSAGE));
      return spec.call(args);
    });
    return server;
  };

  // MCP 2026-07-28 (claude.ai's Claude-User speaks only that): served by the 2.x SDK over the same
  // server, after the host has authenticated. Everything else takes the 2025-era transport below.
  if (await isModernEra(request)) {
    return serveModernEra(request, buildServer, serverInfo, options.instructions, {
      onError: options.onModernEraError,
      onDiscover: options.onModernDiscover,
    });
  }
  const server = buildServer();

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    // Answer with a plain JSON body instead of opening an SSE stream: there is
    // nothing to stream (a tool call is one request/one result) and a long-lived
    // stream through the edge is a liability, not a feature, on this deployment.
    enableJsonResponse: true,
  });

  await server.connect(transport);

  const response = await transport.handleRequest(request);

  // JSON responses are fully materialized, so buffer and tear down rather than
  // leaving a transport (and its timers) alive per request. An event-stream
  // response would still be open, so it is passed through untouched.
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    return response;
  }
  const body = await response.text();
  await transport.close();
  await server.close();
  return new Response(body.length > 0 ? body : null, {
    status: response.status,
    headers: response.headers,
  });
}
