import { describe, expect, it, vi } from 'vitest';
import {
  Client as ModernClient,
  StreamableHTTPClientTransport as ModernTransport,
} from '@modelcontextprotocol/client';
import { handleUpapiMcpRequest, type Caller, type McpHttpOptions } from '../http.js';

/**
 * MCP 2026-07-28 is SERVED, not refused (T-13340 follow-up, ported from voicelabs#1687).
 *
 * claude.ai's `Claude-User` speaks only 2026-07-28 and has no `initialize` to fall back to. The
 * 1.x SDK tops out at 2025-11-25, so it was answered -32022 listing 2025-era versions only and
 * never reached a tool. Driven here with the REAL 2.x client pinned to 2026-07-28 against the
 * real `handleUpapiMcpRequest`, with the same options a host passes.
 */

const MODERN = '2026-07-28';
const ENDPOINT = new URL('https://app.upapi.io/api/mcp');

const caller: Caller = vi.fn(async () => ({ ok: true }));

function route(options: Partial<McpHttpOptions> = {}): typeof fetch {
  return (input, init) => handleUpapiMcpRequest(new Request(input, init), { caller, ...options });
}

async function connect(options: Partial<McpHttpOptions> = {}): Promise<ModernClient> {
  const client = new ModernClient(
    { name: 'claude-ai-like', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: MODERN } } },
  );
  await client.connect(new ModernTransport(ENDPOINT, { fetch: route(options) }));
  return client;
}

describe('a client that only speaks 2026-07-28', () => {
  it('connects with no fallback and lists the same tools a 2025-era client is shown', async () => {
    const onToolsListed = vi.fn();
    const client = await connect({ onToolsListed });
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(['search_ops', 'call_op']),
      );
      expect(onToolsListed).toHaveBeenCalledTimes(1);
      expect(onToolsListed.mock.calls[0]?.[0]).toMatchObject({ count: tools.length });
    } finally {
      await client.close();
    }
  });

  it('calls a tool through the same handlers, and the host hook sees the call', async () => {
    const onToolCallOutsideCaller = vi.fn();
    const client = await connect({ onToolCallOutsideCaller });
    try {
      const result = await client.callTool({ name: 'search_ops', arguments: { query: 'search' } });
      expect(result.isError).not.toBe(true);
      expect(onToolCallOutsideCaller).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'search_ops', kind: 'search' }),
      );
    } finally {
      await client.close();
    }
  });

  it('is told a tool is unknown as an error result, with the host hook called', async () => {
    const onUnknownTool = vi.fn();
    const client = await connect({ onUnknownTool });
    try {
      const result = await client.callTool({ name: 'no_such_tool', arguments: {} });
      expect(result.isError).toBe(true);
      expect(onUnknownTool).toHaveBeenCalledWith('no_such_tool', expect.any(String));
    } finally {
      await client.close();
    }
  });

  it('is never reported as an unsupported protocol version', async () => {
    const onUnsupportedProtocolVersion = vi.fn();
    const client = await connect({ onUnsupportedProtocolVersion });
    try {
      await client.listTools();
    } finally {
      await client.close();
    }
    expect(onUnsupportedProtocolVersion).not.toHaveBeenCalled();
  });
});

describe('a 2025-era client carrying the modern header on its initialize', () => {
  it('is still negotiated by the SDK from the body', async () => {
    const res = await handleUpapiMcpRequest(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': MODERN,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'claude-ai', version: '1.0.0' },
          },
        }),
      }),
      { caller },
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('2025-06-18');
  });
});
